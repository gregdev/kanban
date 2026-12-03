export interface ViewerRestorePlan {
	generation: number;
	forced: boolean;
}

export interface ViewerRestoreTracker {
	/**
	 * Reserve a generation for a restore.
	 *
	 * Returns `null` when the consecutive forced-restore budget is spent, which tells
	 * the caller to evict the viewer instead of re-restoring it forever.
	 */
	beginRestore: (options?: { forced?: boolean }) => ViewerRestorePlan | null;
	/** Record that the reserved generation actually reached the socket. */
	noteRestoreSent: (generation: number) => void;
	/** True when a snapshot for this generation is still allowed to be sent. */
	isCurrentGeneration: (generation: number) => boolean;
	/** Returns true once the viewer is fully restored again. */
	completeRestore: (restoreGeneration?: number) => boolean;
	resetForControlConnection: () => void;
	isRestored: () => boolean;
}

export interface ViewerRestoreTrackerOptions {
	/** A viewer that never finishes restoring is evicted after this many forced retries. */
	maxConsecutiveForcedRestores: number;
}

/**
 * Restore bookkeeping for one viewer.
 *
 * A viewer may be re-restored mid-stream (a pause-budget breach or an overflowing
 * pre-restore buffer), so restores can overlap: the snapshot for one generation may
 * still be in flight when a newer one is requested. Generations exist so a late,
 * stale snapshot can never overwrite a newer one, and so an older `restore_complete`
 * cannot re-open the output gate while a newer restore is still being applied.
 *
 * The forced-restore counter is the convergence guarantee: a viewer that never sends
 * `restore_complete` (a frozen tab) would otherwise loop "overflow -> re-restore ->
 * overflow" forever, so past the budget the bridge evicts it instead.
 */
export function createViewerRestoreTracker({
	maxConsecutiveForcedRestores,
}: ViewerRestoreTrackerOptions): ViewerRestoreTracker {
	let generation = 0;
	let minimumAcceptedGeneration = 0;
	let lastSentGeneration = 0;
	let outstandingRestores = 0;
	let restored = false;
	let consecutiveForcedRestores = 0;

	return {
		beginRestore: ({ forced = false } = {}) => {
			if (forced && consecutiveForcedRestores >= maxConsecutiveForcedRestores) {
				return null;
			}
			if (forced) {
				consecutiveForcedRestores += 1;
			}
			generation += 1;
			// The client resets its buffer when the snapshot lands, so nothing may be
			// streamed into it until the matching `restore_complete` arrives.
			restored = false;
			return { generation, forced };
		},
		noteRestoreSent: (sentGeneration) => {
			if (sentGeneration !== generation) {
				return;
			}
			lastSentGeneration = sentGeneration;
			outstandingRestores += 1;
		},
		isCurrentGeneration: (candidate) => candidate === generation,
		completeRestore: (restoreGeneration) => {
			if (restoreGeneration !== undefined) {
				if (restoreGeneration < minimumAcceptedGeneration) {
					// Left over from the previous control socket.
					return restored;
				}
				if (restoreGeneration > lastSentGeneration) {
					// Never sent: not evidence that anything was applied.
					return restored;
				}
			}
			outstandingRestores = Math.max(0, outstandingRestores - 1);
			if (outstandingRestores > 0) {
				return restored;
			}
			restored = true;
			consecutiveForcedRestores = 0;
			return true;
		},
		resetForControlConnection: () => {
			// Invalidate anything still in flight so a snapshot from the previous socket
			// cannot land after the fresh restore the new socket is waiting for.
			generation += 1;
			minimumAcceptedGeneration = generation;
			outstandingRestores = 0;
			consecutiveForcedRestores = 0;
			restored = false;
		},
		isRestored: () => restored,
	};
}

// Rate limiter for usage-driven session-summary emits.
//
// Usage events arrive once per model request, and every summary emit fans out
// over the runtime state socket and re-renders a board card. Rather than
// letting a fast tool loop drive that at request rate, the session service asks
// this throttle for permission: one emit immediately, then at most one per
// interval with a trailing flush so the final number always lands.
export const CLINE_USAGE_EMIT_INTERVAL_MS = 1_000;

export interface ClineUsageEmitThrottle {
	/**
	 * Ask to emit `emit` for `taskId`. The callback runs immediately when the
	 * interval has elapsed; otherwise the latest callback is kept and run once
	 * when the interval expires.
	 */
	request(taskId: string, emit: () => void): void;
	/**
	 * Drop any pending flush for `taskId` and restart its interval. Called when
	 * a full summary (which already carries the current usage) was emitted, so
	 * the trailing flush would only duplicate the value.
	 */
	cancel(taskId: string): void;
	dispose(): void;
}

export interface ClineUsageEmitThrottleOptions {
	intervalMs?: number;
	now?: () => number;
	setTimer?: (callback: () => void, delayMs: number) => unknown;
	clearTimer?: (handle: unknown) => void;
}

interface PendingEmit {
	emit: () => void;
	timer: unknown;
}

export function createClineUsageEmitThrottle(options: ClineUsageEmitThrottleOptions = {}): ClineUsageEmitThrottle {
	const intervalMs = options.intervalMs ?? CLINE_USAGE_EMIT_INTERVAL_MS;
	const now = options.now ?? (() => Date.now());
	const setTimer =
		options.setTimer ??
		((callback: () => void, delayMs: number) => {
			const timer = setTimeout(callback, delayMs);
			// Never hold the process open just to flush a badge.
			timer.unref?.();
			return timer;
		});
	const clearTimer =
		options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const lastEmitAtByTaskId = new Map<string, number>();
	const pendingByTaskId = new Map<string, PendingEmit>();

	const flush = (taskId: string): void => {
		const pending = pendingByTaskId.get(taskId);
		if (!pending) {
			return;
		}
		pendingByTaskId.delete(taskId);
		lastEmitAtByTaskId.set(taskId, now());
		pending.emit();
	};

	return {
		request(taskId: string, emit: () => void): void {
			const pending = pendingByTaskId.get(taskId);
			if (pending) {
				// The scheduled flush reads the live entry, so keeping only the
				// newest callback is enough; the timer itself must not be reset or
				// a steady stream of events would starve it forever.
				pending.emit = emit;
				return;
			}
			const lastEmitAt = lastEmitAtByTaskId.get(taskId);
			const elapsed = lastEmitAt === undefined ? intervalMs : now() - lastEmitAt;
			if (elapsed >= intervalMs) {
				lastEmitAtByTaskId.set(taskId, now());
				emit();
				return;
			}
			const timer = setTimer(() => flush(taskId), intervalMs - elapsed);
			pendingByTaskId.set(taskId, { emit, timer });
		},
		cancel(taskId: string): void {
			const pending = pendingByTaskId.get(taskId);
			if (pending) {
				clearTimer(pending.timer);
				pendingByTaskId.delete(taskId);
			}
			lastEmitAtByTaskId.set(taskId, now());
		},
		dispose(): void {
			for (const pending of pendingByTaskId.values()) {
				clearTimer(pending.timer);
			}
			pendingByTaskId.clear();
			lastEmitAtByTaskId.clear();
		},
	};
}

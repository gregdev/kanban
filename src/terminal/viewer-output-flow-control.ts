export type ViewerPauseBudgetExceededReason = "pause_bytes" | "pause_time";

export interface ViewerOutputFlowControlDeps {
	isSocketOpen: () => boolean;
	getBufferedAmount: () => number;
	sendBytes: (chunk: Buffer) => void;
	/** Subscribe to the transport `drain` event; returns an unsubscribe function. */
	subscribeToDrain: (listener: () => void) => () => void;
	/** This viewer became the (or another) reason the shared PTY is paused. */
	onBackpressureStart: () => void;
	/** This viewer no longer holds the shared PTY paused. */
	onBackpressureEnd: () => void;
	onPauseBudgetExceeded: (reason: ViewerPauseBudgetExceededReason, heldBytes: number) => void;
	onAckStalled: () => void;
}

export interface ViewerOutputFlowControlOptions {
	batchIntervalMs: number;
	lowLatencyChunkBytes: number;
	lowLatencyIdleWindowMs: number;
	bufferHighWaterMarkBytes: number;
	bufferLowWaterMarkBytes: number;
	ackHighWaterMarkBytes: number;
	ackLowWaterMarkBytes: number;
	resumeCheckIntervalMs: number;
	/** Bytes a single viewer may hold the shared PTY paused for. */
	pauseBudgetBytes: number;
	/** Wall-clock time a single viewer may hold the shared PTY paused. */
	pauseBudgetMs: number;
	/** Longest a backpressured viewer may go without acknowledging any output. */
	ackStallTimeoutMs: number;
}

export interface ViewerOutputFlowControl {
	enqueueOutput: (chunk: Buffer) => void;
	acknowledgeOutput: (bytes: number) => void;
	isBackpressured: () => boolean;
	/** Drop unsent output and forget unacknowledged bytes. Returns dropped bytes. */
	discardBufferedOutput: () => number;
	/** Release the shared pause, if this viewer holds it, and clear the timers. */
	releaseBackpressure: () => boolean;
	dispose: () => void;
}

export const DEFAULT_VIEWER_OUTPUT_FLOW_CONTROL_OPTIONS: ViewerOutputFlowControlOptions = {
	batchIntervalMs: 4,
	lowLatencyChunkBytes: 256,
	lowLatencyIdleWindowMs: 5,
	bufferHighWaterMarkBytes: 16 * 1024,
	bufferLowWaterMarkBytes: 4 * 1024,
	ackHighWaterMarkBytes: 100_000,
	ackLowWaterMarkBytes: 5_000,
	resumeCheckIntervalMs: 16,
	pauseBudgetBytes: 512 * 1024,
	pauseBudgetMs: 2_000,
	ackStallTimeoutMs: 30_000,
};

/**
 * Per-viewer output flow control for one terminal io socket.
 *
 * Same idea as VS Code terminal flow control: count output that has been sent but
 * not yet acknowledged as committed by the terminal renderer, and pause the shared
 * PTY once a watermark is crossed. Two wrinkles belong to Kanban:
 *
 * - The pause is shared by every viewer of the same PTY, so this controller only
 *   reports its own transitions and the bridge decides when the PTY is resumed.
 * - The pause is *budgeted*. A viewer that never drains and never acks cannot hold
 *   the agent process in `write(2)` forever: the byte/time budget asks the bridge
 *   to re-restore that viewer, and the ack-stall watchdog asks it to evict one that
 *   is alive but frozen (a suspended tab still answers pings).
 */
export function createViewerOutputFlowControl(
	deps: ViewerOutputFlowControlDeps,
	overrides: Partial<ViewerOutputFlowControlOptions> = {},
): ViewerOutputFlowControl {
	const options: ViewerOutputFlowControlOptions = { ...DEFAULT_VIEWER_OUTPUT_FLOW_CONTROL_OPTIONS, ...overrides };

	let pendingOutputChunks: Buffer[] = [];
	let outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
	let lastOutputSentAt = 0;
	let backpressured = false;
	let bytesWhilePaused = 0;
	let resumeCheckTimer: ReturnType<typeof setTimeout> | null = null;
	let pauseBudgetTimer: ReturnType<typeof setTimeout> | null = null;
	let ackStallTimer: ReturnType<typeof setTimeout> | null = null;
	let unsubscribeDrain: (() => void) | null = null;
	let unacknowledgedOutputBytes = 0;

	const clearOutputFlush = () => {
		if (outputFlushTimer !== null) {
			clearTimeout(outputFlushTimer);
			outputFlushTimer = null;
		}
	};

	const clearResumeCheck = () => {
		if (resumeCheckTimer !== null) {
			clearTimeout(resumeCheckTimer);
			resumeCheckTimer = null;
		}
		unsubscribeDrain?.();
		unsubscribeDrain = null;
	};

	const clearPauseBudgetTimer = () => {
		if (pauseBudgetTimer !== null) {
			clearTimeout(pauseBudgetTimer);
			pauseBudgetTimer = null;
		}
	};

	const clearAckStallTimer = () => {
		if (ackStallTimer !== null) {
			clearTimeout(ackStallTimer);
			ackStallTimer = null;
		}
	};

	const releaseBackpressure = (): boolean => {
		if (!backpressured) {
			return false;
		}
		backpressured = false;
		bytesWhilePaused = 0;
		clearResumeCheck();
		clearPauseBudgetTimer();
		clearAckStallTimer();
		deps.onBackpressureEnd();
		return true;
	};

	const shouldPauseOutput = () =>
		deps.getBufferedAmount() >= options.bufferHighWaterMarkBytes ||
		unacknowledgedOutputBytes >= options.ackHighWaterMarkBytes;

	const canResumeOutput = () =>
		deps.getBufferedAmount() < options.bufferLowWaterMarkBytes &&
		unacknowledgedOutputBytes < options.ackLowWaterMarkBytes;

	const scheduleResumeCheck = () => {
		if (!backpressured) {
			return;
		}
		clearResumeCheck();
		unsubscribeDrain = deps.subscribeToDrain(checkResumeAfterBackpressure);
		resumeCheckTimer = setTimeout(() => {
			resumeCheckTimer = null;
			checkResumeAfterBackpressure();
		}, options.resumeCheckIntervalMs);
	};

	const checkResumeAfterBackpressure = () => {
		if (!backpressured) {
			clearResumeCheck();
			return;
		}
		if (!deps.isSocketOpen()) {
			return;
		}
		if (canResumeOutput()) {
			releaseBackpressure();
			return;
		}
		scheduleResumeCheck();
	};

	const armAckStallWatchdog = () => {
		clearAckStallTimer();
		ackStallTimer = setTimeout(() => {
			ackStallTimer = null;
			if (!backpressured) {
				return;
			}
			// Alive but frozen: pings may still be answered from the peer's network
			// stack, so only an actual acknowledgement proves the renderer is draining.
			releaseBackpressure();
			deps.onAckStalled();
		}, options.ackStallTimeoutMs);
	};

	const armPauseBudget = () => {
		clearPauseBudgetTimer();
		pauseBudgetTimer = setTimeout(() => {
			pauseBudgetTimer = null;
			if (!backpressured) {
				return;
			}
			// Slow but alive: hand the PTY back and let this viewer re-restore instead of
			// pinning the agent process to one browser's render speed.
			const heldBytes = bytesWhilePaused;
			releaseBackpressure();
			deps.onPauseBudgetExceeded("pause_time", heldBytes);
		}, options.pauseBudgetMs);
	};

	// The chunk that trips the high water mark is already on its way to the viewer, so
	// it counts against the byte budget too.
	const enterBackpressure = (trippingChunkBytes: number) => {
		backpressured = true;
		bytesWhilePaused = trippingChunkBytes;
		deps.onBackpressureStart();
		armPauseBudget();
		armAckStallWatchdog();
		scheduleResumeCheck();
		checkPauseBudgetBytes();
	};

	const checkPauseBudgetBytes = () => {
		if (bytesWhilePaused < options.pauseBudgetBytes) {
			return;
		}
		const heldBytes = bytesWhilePaused;
		releaseBackpressure();
		deps.onPauseBudgetExceeded("pause_bytes", heldBytes);
	};

	const checkBackpressureAfterSend = (chunk: Buffer) => {
		if (!deps.isSocketOpen()) {
			return;
		}
		if (backpressured) {
			bytesWhilePaused += chunk.byteLength;
			checkPauseBudgetBytes();
			return;
		}
		unacknowledgedOutputBytes += chunk.byteLength;
		if (shouldPauseOutput()) {
			enterBackpressure(chunk.byteLength);
		}
	};

	const sendOutputChunk = (chunk: Buffer) => {
		if (!deps.isSocketOpen()) {
			return;
		}
		deps.sendBytes(chunk);
		lastOutputSentAt = Date.now();
		checkBackpressureAfterSend(chunk);
	};

	const flushOutputBatch = () => {
		outputFlushTimer = null;
		if (pendingOutputChunks.length === 0 || !deps.isSocketOpen()) {
			pendingOutputChunks = [];
			return;
		}
		const batch = pendingOutputChunks;
		pendingOutputChunks = [];
		sendOutputChunk(Buffer.concat(batch));
	};

	return {
		enqueueOutput: (chunk: Buffer) => {
			const now = Date.now();
			const shouldSendImmediately =
				pendingOutputChunks.length === 0 &&
				outputFlushTimer === null &&
				chunk.byteLength <= options.lowLatencyChunkBytes &&
				now - lastOutputSentAt >= options.lowLatencyIdleWindowMs;
			if (shouldSendImmediately) {
				sendOutputChunk(chunk);
				return;
			}
			pendingOutputChunks.push(chunk);
			if (outputFlushTimer === null) {
				outputFlushTimer = setTimeout(flushOutputBatch, options.batchIntervalMs);
			}
		},
		acknowledgeOutput: (bytes: number) => {
			unacknowledgedOutputBytes = Math.max(0, unacknowledgedOutputBytes - Math.max(0, Math.floor(bytes)));
			if (backpressured) {
				// Any acknowledged byte is progress, so a slow-but-draining viewer is never
				// punished; only a fully stalled one reaches the watchdog.
				armAckStallWatchdog();
			}
			checkResumeAfterBackpressure();
		},
		isBackpressured: () => backpressured,
		discardBufferedOutput: () => {
			let discardedBytes = 0;
			for (const chunk of pendingOutputChunks) {
				discardedBytes += chunk.byteLength;
			}
			pendingOutputChunks = [];
			clearOutputFlush();
			// The viewer is about to re-restore from a snapshot, so the bytes it never
			// acknowledged are no longer ours to wait for.
			unacknowledgedOutputBytes = 0;
			return discardedBytes;
		},
		releaseBackpressure,
		dispose: () => {
			clearOutputFlush();
			pendingOutputChunks = [];
			releaseBackpressure();
			clearResumeCheck();
		},
	};
}

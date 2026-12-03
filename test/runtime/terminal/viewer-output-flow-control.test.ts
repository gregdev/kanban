import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createViewerOutputFlowControl } from "../../../src/terminal/viewer-output-flow-control";

interface FlowHarness {
	flow: ReturnType<typeof createViewerOutputFlowControl>;
	sent: Buffer[];
	setBufferedAmount: (bytes: number) => void;
	setSocketOpen: (open: boolean) => void;
	emitDrain: () => void;
	backpressureStart: ReturnType<typeof vi.fn>;
	backpressureEnd: ReturnType<typeof vi.fn>;
	pauseBudgetExceeded: ReturnType<typeof vi.fn>;
	ackStalled: ReturnType<typeof vi.fn>;
}

function createHarness(overrides: Parameters<typeof createViewerOutputFlowControl>[1] = {}): FlowHarness {
	const sent: Buffer[] = [];
	const drainListeners = new Set<() => void>();
	let bufferedAmount = 0;
	let socketOpen = true;
	const backpressureStart = vi.fn();
	const backpressureEnd = vi.fn();
	const pauseBudgetExceeded = vi.fn();
	const ackStalled = vi.fn();
	const flow = createViewerOutputFlowControl(
		{
			isSocketOpen: () => socketOpen,
			getBufferedAmount: () => bufferedAmount,
			sendBytes: (chunk) => {
				sent.push(chunk);
			},
			subscribeToDrain: (listener) => {
				drainListeners.add(listener);
				return () => {
					drainListeners.delete(listener);
				};
			},
			onBackpressureStart: backpressureStart,
			onBackpressureEnd: backpressureEnd,
			onPauseBudgetExceeded: pauseBudgetExceeded,
			onAckStalled: ackStalled,
		},
		{ lowLatencyIdleWindowMs: 0, ...overrides },
	);
	return {
		flow,
		sent,
		setBufferedAmount: (bytes) => {
			bufferedAmount = bytes;
		},
		setSocketOpen: (open) => {
			socketOpen = open;
		},
		emitDrain: () => {
			for (const listener of drainListeners) {
				listener();
			}
		},
		backpressureStart,
		backpressureEnd,
		pauseBudgetExceeded,
		ackStalled,
	};
}

describe("createViewerOutputFlowControl", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("coalesces a burst into one write per batch interval", () => {
		const harness = createHarness({ lowLatencyChunkBytes: 1 });
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		harness.flow.enqueueOutput(Buffer.alloc(300, "b"));

		expect(harness.sent).toHaveLength(0);

		vi.advanceTimersByTime(4);

		expect(harness.sent).toHaveLength(1);
		expect(harness.sent[0].byteLength).toBe(600);
	});

	it("does not write to a closed socket", () => {
		const harness = createHarness();
		harness.setSocketOpen(false);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));

		vi.advanceTimersByTime(10);

		expect(harness.sent).toHaveLength(0);
	});

	it("enters backpressure once buffered output crosses the high water mark", () => {
		const harness = createHarness({ bufferHighWaterMarkBytes: 10, bufferLowWaterMarkBytes: 4 });
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "b"));
		vi.advanceTimersByTime(4);

		expect(harness.backpressureStart).toHaveBeenCalledTimes(1);
		expect(harness.flow.isBackpressured()).toBe(true);
	});

	it("leaves backpressure once the socket drains", () => {
		const harness = createHarness({ bufferHighWaterMarkBytes: 10, bufferLowWaterMarkBytes: 4 });
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		expect(harness.flow.isBackpressured()).toBe(true);

		harness.setBufferedAmount(0);
		harness.emitDrain();

		expect(harness.flow.isBackpressured()).toBe(false);
		expect(harness.backpressureEnd).toHaveBeenCalledTimes(1);
	});

	it("releases the pause when the wall-clock budget expires", () => {
		const harness = createHarness({
			bufferHighWaterMarkBytes: 10,
			bufferLowWaterMarkBytes: 4,
			pauseBudgetMs: 50,
			ackStallTimeoutMs: 10_000,
		});
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		expect(harness.flow.isBackpressured()).toBe(true);

		vi.advanceTimersByTime(50);

		expect(harness.pauseBudgetExceeded).toHaveBeenCalledWith("pause_time", 300);
		expect(harness.backpressureEnd).toHaveBeenCalledTimes(1);
		expect(harness.flow.isBackpressured()).toBe(false);
	});

	it("releases the pause when the byte budget is spent", () => {
		const harness = createHarness({
			bufferHighWaterMarkBytes: 10,
			bufferLowWaterMarkBytes: 4,
			pauseBudgetBytes: 500,
			pauseBudgetMs: 10_000,
			ackStallTimeoutMs: 10_000,
		});
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		expect(harness.flow.isBackpressured()).toBe(true);

		harness.flow.enqueueOutput(Buffer.alloc(300, "b"));
		vi.advanceTimersByTime(4);

		expect(harness.pauseBudgetExceeded).toHaveBeenCalledWith("pause_bytes", 600);
		expect(harness.flow.isBackpressured()).toBe(false);
	});

	it("reports a viewer that never acknowledges output as stalled", () => {
		const harness = createHarness({
			bufferHighWaterMarkBytes: 10,
			bufferLowWaterMarkBytes: 4,
			ackStallTimeoutMs: 40,
			pauseBudgetMs: 10_000,
		});
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);

		vi.advanceTimersByTime(40);

		expect(harness.ackStalled).toHaveBeenCalledTimes(1);
		expect(harness.flow.isBackpressured()).toBe(false);
	});

	it("rearms the stall watchdog on every acknowledgement", () => {
		const harness = createHarness({
			bufferHighWaterMarkBytes: 10,
			bufferLowWaterMarkBytes: 4,
			ackHighWaterMarkBytes: 1_000,
			ackLowWaterMarkBytes: 900,
			ackStallTimeoutMs: 40,
			pauseBudgetMs: 10_000,
		});
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		expect(harness.flow.isBackpressured()).toBe(true);

		for (let step = 0; step < 4; step += 1) {
			vi.advanceTimersByTime(20);
			harness.flow.acknowledgeOutput(1);
		}

		expect(harness.ackStalled).not.toHaveBeenCalled();
	});

	it("drops buffered output on discard and forgets unacknowledged bytes", () => {
		const harness = createHarness({ bufferHighWaterMarkBytes: 10, bufferLowWaterMarkBytes: 4 });
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		harness.flow.enqueueOutput(Buffer.alloc(300, "b"));
		expect(harness.flow.discardBufferedOutput()).toBe(600);

		vi.advanceTimersByTime(10);
		expect(harness.sent).toHaveLength(0);
		expect(harness.flow.isBackpressured()).toBe(false);
	});

	it("releases a held pause on dispose", () => {
		const harness = createHarness({ bufferHighWaterMarkBytes: 10, bufferLowWaterMarkBytes: 4 });
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		expect(harness.flow.isBackpressured()).toBe(true);

		harness.flow.dispose();

		expect(harness.backpressureEnd).toHaveBeenCalledTimes(1);
		expect(harness.flow.isBackpressured()).toBe(false);
		expect(harness.flow.releaseBackpressure()).toBe(false);
	});

	it("does not fire the watchdogs after the pause is released", () => {
		const harness = createHarness({
			bufferHighWaterMarkBytes: 10,
			bufferLowWaterMarkBytes: 4,
			ackStallTimeoutMs: 40,
			pauseBudgetMs: 60,
		});
		harness.setBufferedAmount(64);
		harness.flow.enqueueOutput(Buffer.alloc(300, "a"));
		vi.advanceTimersByTime(4);
		expect(harness.flow.releaseBackpressure()).toBe(true);

		vi.advanceTimersByTime(500);

		expect(harness.ackStalled).not.toHaveBeenCalled();
		expect(harness.pauseBudgetExceeded).not.toHaveBeenCalled();
	});
});

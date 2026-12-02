import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CLINE_USAGE_EMIT_INTERVAL_MS,
	createClineUsageEmitThrottle,
} from "../../../src/cline-sdk/cline-usage-emit-throttle";

describe("createClineUsageEmitThrottle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("bounds a burst of rapid updates to one leading emit plus one trailing flush", () => {
		const throttle = createClineUsageEmitThrottle();
		const emitted: number[] = [];

		let lastIndex = 0;
		for (let index = 0; index < 50; index += 1) {
			lastIndex = index;
			throttle.request("task-1", () => emitted.push(index));
			vi.advanceTimersByTime(10);
		}

		// 50 usage events in 500ms must not produce 50 broadcasts.
		expect(emitted).toEqual([0]);

		vi.advanceTimersByTime(CLINE_USAGE_EMIT_INTERVAL_MS);
		// The trailing flush carries the newest callback, not the first one.
		expect(emitted).toEqual([0, lastIndex]);
	});

	it("emits immediately again once the interval has elapsed", () => {
		const throttle = createClineUsageEmitThrottle();
		const emitted: number[] = [];

		throttle.request("task-1", () => emitted.push(1));
		vi.advanceTimersByTime(CLINE_USAGE_EMIT_INTERVAL_MS);
		throttle.request("task-1", () => emitted.push(2));

		expect(emitted).toEqual([1, 2]);
	});

	it("cancel drops the pending flush and restarts the interval", () => {
		const throttle = createClineUsageEmitThrottle();
		const emitted: number[] = [];

		throttle.request("task-1", () => emitted.push(1));
		throttle.request("task-1", () => emitted.push(2));
		throttle.cancel("task-1");
		vi.advanceTimersByTime(CLINE_USAGE_EMIT_INTERVAL_MS / 2);

		// The dropped trailing flush never fires later.
		expect(emitted).toEqual([1]);

		// The interval restarted at cancel time, so this waits for the window.
		throttle.request("task-1", () => emitted.push(3));
		expect(emitted).toEqual([1]);
		vi.advanceTimersByTime(CLINE_USAGE_EMIT_INTERVAL_MS);
		expect(emitted).toEqual([1, 3]);
	});

	it("throttles each task independently", () => {
		const throttle = createClineUsageEmitThrottle();
		const emitted: string[] = [];

		throttle.request("task-1", () => emitted.push("task-1"));
		throttle.request("task-2", () => emitted.push("task-2"));

		expect(emitted).toEqual(["task-1", "task-2"]);
	});

	it("dispose clears every pending flush", () => {
		const throttle = createClineUsageEmitThrottle();
		const emitted: string[] = [];

		throttle.request("task-1", () => emitted.push("leading"));
		throttle.request("task-1", () => emitted.push("trailing"));
		throttle.dispose();
		vi.advanceTimersByTime(CLINE_USAGE_EMIT_INTERVAL_MS * 2);

		expect(emitted).toEqual(["leading"]);
	});
});

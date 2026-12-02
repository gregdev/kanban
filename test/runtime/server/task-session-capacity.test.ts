import { describe, expect, it } from "vitest";

import {
	describeTaskSessionCapacityLimit,
	evaluateTaskSessionCapacity,
} from "../../../src/server/task-session-capacity";

const REQUESTED_TASK_ID = "requested-task";

describe("evaluateTaskSessionCapacity", () => {
	it("allows a start while a slot is still free", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: ["running-a"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 3,
		});

		expect(evaluation.allowed).toBe(true);
		expect(evaluation.limit).toBe(3);
		expect(evaluation.runningTaskIds).toEqual(["running-a"]);
	});

	it("refuses a start when every slot is taken and reports the occupants", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: ["running-b", "running-a"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 2,
		});

		expect(evaluation.allowed).toBe(false);
		expect(evaluation.limit).toBe(2);
		expect(evaluation.runningTaskIds).toEqual(["running-a", "running-b"]);
	});

	it("treats a limit of 0 as unlimited", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: ["a", "b", "c", "d"],
			startingSessionIds: ["e"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 0,
		});

		expect(evaluation.allowed).toBe(true);
		expect(evaluation.limit).toBe(0);
		// The occupants are still reported: callers use them for messages even
		// when the start is allowed.
		expect(evaluation.runningTaskIds).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("allows restarting a task that already owns a slot, even at the cap", () => {
		const evaluation = evaluateTaskSessionCapacity({
			// The requested task is one of the running sessions: a restart
			// replaces its own slot instead of competing for a new one.
			runningSessionIds: [REQUESTED_TASK_ID, "other-running"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 2,
		});

		expect(evaluation.allowed).toBe(true);
		expect(evaluation.runningTaskIds).toEqual(["other-running"]);
	});

	it("still refuses a different task at the cap when the requested one is not running", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: ["other-running"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 1,
		});

		expect(evaluation.allowed).toBe(false);
		expect(evaluation.runningTaskIds).toEqual(["other-running"]);
	});

	it("counts in-flight starts, so two simultaneous starts cannot share one slot", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: [],
			// Another start already reserved the only slot but has no summary yet.
			startingSessionIds: ["starting-a"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 1,
		});

		expect(evaluation.allowed).toBe(false);
		expect(evaluation.runningTaskIds).toEqual(["starting-a"]);
	});

	it("does not double-count a task that is both running and starting", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: ["running-a"],
			startingSessionIds: ["running-a"],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 2,
		});

		expect(evaluation.allowed).toBe(true);
		expect(evaluation.runningTaskIds).toEqual(["running-a"]);
	});

	it("does not count the requested task's own in-flight reservation", () => {
		const evaluation = evaluateTaskSessionCapacity({
			runningSessionIds: [],
			startingSessionIds: [REQUESTED_TASK_ID],
			requestedTaskId: REQUESTED_TASK_ID,
			limit: 1,
		});

		expect(evaluation.allowed).toBe(true);
		expect(evaluation.runningTaskIds).toEqual([]);
	});
});

describe("describeTaskSessionCapacityLimit", () => {
	it("names the running tasks, the limit, and how to resolve it", () => {
		const message = describeTaskSessionCapacityLimit({
			running: ["running-b", "running-a"],
			limit: 2,
		});

		expect(message).toContain("limit of 2");
		expect(message).toContain("running-b, running-a");
		expect(message).toContain("Settings");
	});

	it("still reads sensibly when nothing is reported as running", () => {
		expect(describeTaskSessionCapacityLimit({ running: [], limit: 1 })).toContain("Running: none.");
	});
});

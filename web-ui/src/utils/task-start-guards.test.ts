import { describe, expect, it } from "vitest";

import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	describeTaskStartSkipMessage,
	getTaskSessionState,
	hasLiveTaskSession,
	isLiveTaskSessionState,
	shouldSkipTaskStartRollback,
} from "@/utils/task-start-guards";

function createSession(taskId: string, state: RuntimeTaskSessionSummary["state"]): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId: "cline",
		workspacePath: `/tmp/${taskId}`,
		pid: 1234,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

describe("task start guards", () => {
	it("treats only running and awaiting_review as a live session", () => {
		expect(isLiveTaskSessionState("running")).toBe(true);
		expect(isLiveTaskSessionState("awaiting_review")).toBe(true);
		expect(isLiveTaskSessionState("idle")).toBe(false);
		expect(isLiveTaskSessionState("failed")).toBe(false);
		expect(isLiveTaskSessionState("interrupted")).toBe(false);
		expect(isLiveTaskSessionState(null)).toBe(false);
		expect(isLiveTaskSessionState(undefined)).toBe(false);
	});

	it("refuses to roll an optimistic start back over a session that owns the task", () => {
		const running = { "task-1": createSession("task-1", "running") };
		const awaitingReview = { "task-1": createSession("task-1", "awaiting_review") };
		const interrupted = { "task-1": createSession("task-1", "interrupted") };

		expect(shouldSkipTaskStartRollback(running, "task-1")).toBe(true);
		expect(shouldSkipTaskStartRollback(awaitingReview, "task-1")).toBe(true);
		// An interrupted session is at rest: the card belongs wherever the start
		// flow put it, so the rollback still applies.
		expect(shouldSkipTaskStartRollback(interrupted, "task-1")).toBe(false);
		expect(shouldSkipTaskStartRollback({}, "task-1")).toBe(false);
		expect(hasLiveTaskSession({}, "task-1")).toBe(false);
		expect(getTaskSessionState(running, "task-1")).toBe("running");
		expect(getTaskSessionState(running, "task-2")).toBeNull();
	});

	it("explains every declined start except one a live session already satisfied", () => {
		expect(describeTaskStartSkipMessage({}, "task-1", null)).toContain("no longer on the board");
		expect(describeTaskStartSkipMessage({}, "task-1", "in_progress")).toContain("already in progress");
		expect(describeTaskStartSkipMessage({}, "task-1", "review")).toContain("already in review");
		expect(describeTaskStartSkipMessage({}, "task-1", "trash")).toContain("already done");
		expect(describeTaskStartSkipMessage({}, "task-1", "backlog")).not.toBeNull();
		expect(
			describeTaskStartSkipMessage({ "task-1": createSession("task-1", "running") }, "task-1", "in_progress"),
		).toBeNull();
	});
});

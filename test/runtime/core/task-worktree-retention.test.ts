import { describe, expect, it } from "vitest";

import { decideTaskWorktreeCleanup } from "../../../src/core/task-worktree-retention";

describe("decideTaskWorktreeCleanup", () => {
	it("removes the worktree on Done when the keep policy is off", () => {
		expect(decideTaskWorktreeCleanup({ keepTaskWorktreesOnDone: false })).toBe("remove");
	});

	it("retains the worktree on Done when the keep policy is on", () => {
		expect(decideTaskWorktreeCleanup({ keepTaskWorktreesOnDone: true })).toBe("retain");
	});

	it("always removes when the user explicitly asked for cleanup", () => {
		expect(decideTaskWorktreeCleanup({ keepTaskWorktreesOnDone: true, explicit: true })).toBe("remove");
	});

	it("treats an explicit remove as authoritative even with the policy off", () => {
		expect(decideTaskWorktreeCleanup({ keepTaskWorktreesOnDone: false, explicit: true })).toBe("remove");
	});
});

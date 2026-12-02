import { describe, expect, it } from "vitest";

import type { RuntimeTaskSessionInterruption } from "../../../src/core/api-contract";
import {
	createTaskSessionInterruption,
	describeInterruptedTaskForLog,
	describeTaskSessionInterruption,
} from "../../../src/core/task-interruption";

function createInterruption(overrides?: Partial<RuntimeTaskSessionInterruption>): RuntimeTaskSessionInterruption {
	return {
		interruptedAt: 1_700_000_000_000,
		cause: "runtime_restart",
		previousState: "running",
		worktreeRetained: true,
		...overrides,
	};
}

describe("createTaskSessionInterruption", () => {
	it("records the cause, the previous state and worktree retention", () => {
		expect(
			createTaskSessionInterruption({
				cause: "runtime_shutdown",
				previousState: "running",
				worktreeRetained: false,
				interruptedAt: 42,
			}),
		).toEqual({
			cause: "runtime_shutdown",
			previousState: "running",
			worktreeRetained: false,
			interruptedAt: 42,
		});
	});
});

describe("describeTaskSessionInterruption", () => {
	it("explains a restart and a kept worktree", () => {
		const description = describeTaskSessionInterruption(createInterruption());
		expect(description).toContain("the Kanban runtime stopped while this task was running");
		expect(description).toContain("worktree was kept");
	});

	it("explains a shutdown without a worktree", () => {
		const description = describeTaskSessionInterruption(
			createInterruption({ cause: "runtime_shutdown", worktreeRetained: false }),
		);
		expect(description).toContain("the Kanban runtime shut down while this task was running");
		expect(description).toContain("No worktree was found on disk");
	});
});

describe("describeInterruptedTaskForLog", () => {
	it("produces one line naming the task, the column, the cause and the worktree", () => {
		const line = describeInterruptedTaskForLog({
			taskId: "8d6ac",
			agentId: "cline",
			interruption: createInterruption(),
			worktree: { path: "/worktrees/8d6ac", retained: true },
			columnLabel: "Review",
		});

		expect(line).not.toContain("\n");
		expect(line).toContain('Interrupted task "8d6ac" (cline) in Review');
		expect(line).toContain("the Kanban runtime stopped while this task was running");
		expect(line).toContain("worktree kept at /worktrees/8d6ac");
		expect(line).toContain("The card stays where it was");
	});

	it("says so when no worktree is on disk", () => {
		const line = describeInterruptedTaskForLog({
			taskId: "8d6ac",
			agentId: null,
			interruption: createInterruption({ worktreeRetained: false }),
			worktree: { path: "/worktrees/8d6ac", retained: false },
			columnLabel: "In Progress",
		});

		expect(line).toContain('Interrupted task "8d6ac" (unknown agent) in In Progress');
		expect(line).toContain("no worktree on disk at /worktrees/8d6ac");
	});
});

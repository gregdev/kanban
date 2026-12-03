import { describe, expect, it } from "vitest";

import type { MissingWorktreeDiagnosis } from "../../../src/cline-sdk/cline-worktree-diagnosis";
import {
	createClineWorktreeFailureLog,
	createClineWorktreeFailureLogHooks,
	describeWorktreeFailureForLog,
} from "../../../src/cline-sdk/cline-worktree-failure-log";

function createDiagnosis(overrides: Partial<MissingWorktreeDiagnosis> = {}): MissingWorktreeDiagnosis {
	return {
		message: "Command execution failed because this task's worktree /gone is gone.",
		detail: "Command execution",
		worktreePath: "/home/me/.cline/worktrees/deadbeef/kanban",
		code: "ENOENT",
		...overrides,
	};
}

describe("describeWorktreeFailureForLog", () => {
	it("names the task, the worktree and the error code for the runtime journal", () => {
		expect(
			describeWorktreeFailureForLog({
				taskId: "task-9f2",
				diagnosis: createDiagnosis(),
			}),
		).toBe(
			"Task task-9f2: Command execution failed because worktree /home/me/.cline/worktrees/deadbeef/kanban is gone (ENOENT). " +
				"The agent was told to re-create the worktree instead of retrying.",
		);
	});
});

describe("createClineWorktreeFailureLog", () => {
	it("logs once per turn, not once per retry", () => {
		const lines: string[] = [];
		const failureLog = createClineWorktreeFailureLog({
			taskId: "task-1",
			log: (message) => lines.push(message),
		});

		// Six retries inside one turn, e.g. pwd, echo and git --version each
		// failing in parallel.
		for (let attempt = 0; attempt < 6; attempt += 1) {
			failureLog.record(createDiagnosis());
		}

		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("task-1");
		expect(lines[0]).toContain("/home/me/.cline/worktrees/deadbeef/kanban");
		expect(lines[0]).toContain("ENOENT");
	});

	it("logs again in the next turn", () => {
		const lines: string[] = [];
		const failureLog = createClineWorktreeFailureLog({
			taskId: "task-1",
			log: (message) => lines.push(message),
		});

		failureLog.record(createDiagnosis());
		failureLog.record(createDiagnosis());
		failureLog.beginTurn();
		failureLog.record(createDiagnosis());

		expect(lines).toHaveLength(2);
	});

	it("resets the turn from the beforeRun hook", async () => {
		const lines: string[] = [];
		const failureLog = createClineWorktreeFailureLog({
			taskId: "task-1",
			log: (message) => lines.push(message),
		});
		const hooks = createClineWorktreeFailureLogHooks(failureLog);

		failureLog.record(createDiagnosis());
		// A run boundary is what makes the next turn log again.
		await hooks.beforeRun?.({} as Parameters<NonNullable<typeof hooks.beforeRun>>[0]);
		failureLog.record(createDiagnosis());

		expect(lines).toHaveLength(2);
		expect(hooks.afterTool).toBeUndefined();
	});
});

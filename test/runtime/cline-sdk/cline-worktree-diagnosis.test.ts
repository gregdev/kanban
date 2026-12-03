import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
	buildMissingWorktreeMessage,
	diagnoseMissingWorktreeFailure,
	isMissingPathFailure,
} from "../../../src/cline-sdk/cline-worktree-diagnosis";

const isWindows = process.platform === "win32";

// Exactly what `spawn("/bin/bash", ["-c", "echo hi"], { cwd })` produces for a
// deleted cwd: Node reports it as ENOENT on the executable path.
function createSpawnEnoentError(executable = "/bin/bash"): Error & { code: string; path: string; syscall: string } {
	const error = new Error(`spawn ${executable} ENOENT`) as Error & {
		code: string;
		path: string;
		syscall: string;
	};
	error.code = "ENOENT";
	error.path = executable;
	error.syscall = `spawn ${executable}`;
	return error;
}

// @clinebot/core's bash executor throws this: the spawn error re-wrapped into a
// plain Error, so `code`/`path`/`syscall` are gone by the time Kanban sees it.
function createSdkWrappedSpawnError(executable = "/bin/bash"): Error {
	return new Error(`Failed to execute command: spawn ${executable} ENOENT`);
}

const missingCwd = "/tmp/kanban-worktree-that-does-not-exist";

describe("isMissingPathFailure", () => {
	it("accepts a raw ENOENT", () => {
		expect(isMissingPathFailure(createSpawnEnoentError())).toBe(true);
	});

	it("accepts the SDK's re-wrapped spawn error, which lost its code", () => {
		const wrapped = createSdkWrappedSpawnError();

		expect(wrapped).not.toHaveProperty("code");
		expect(isMissingPathFailure(wrapped)).toBe(true);
	});

	it("accepts an ENOENT that only appears in the cause chain", () => {
		const error = new Error("Command failed", { cause: createSpawnEnoentError() });

		expect(isMissingPathFailure(error)).toBe(true);
	});

	it("rejects non-ENOENT errors", () => {
		const permissionError = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });

		expect(isMissingPathFailure(permissionError)).toBe(false);
		expect(isMissingPathFailure(new Error("Command exited with code 1"))).toBe(false);
		expect(isMissingPathFailure("plain string failure")).toBe(false);
		expect(isMissingPathFailure(undefined)).toBe(false);
	});

	it("does not treat a command's own ENOENT output as a spawn failure", () => {
		// A command that merely prints ENOENT and exits non-zero keeps its output.
		expect(isMissingPathFailure(new Error("grep: ENOENT is not a valid pattern"))).toBe(false);
	});
});

describe("diagnoseMissingWorktreeFailure", () => {
	it("explains a deleted worktree when the spawn failed with ENOENT", () => {
		const diagnosis = diagnoseMissingWorktreeFailure({
			error: createSdkWrappedSpawnError(),
			cwd: missingCwd,
			detail: "Command execution",
		});

		expect(diagnosis).not.toBeNull();
		expect(diagnosis?.worktreePath).toBe(missingCwd);
		expect(diagnosis?.code).toBe("ENOENT");
		expect(diagnosis?.detail).toBe("Command execution");
		expect(diagnosis?.message).toContain(missingCwd);
		expect(diagnosis?.message).toContain("no longer exists");
		// Naming the likely causes and the next step is what stops the agent from
		// declaring the shell executor dead.
		expect(diagnosis?.message).toContain("moved to Done");
		expect(diagnosis?.message).toContain("restored or resumed in a different worktree");
		expect(diagnosis?.message).toContain("removed manually");
		expect(diagnosis?.message).toContain("re-create this task's worktree");
	});

	it("passes the error through untouched when ENOENT happens but the cwd exists", () => {
		// A missing binary inside a live worktree is genuinely a missing binary.
		expect(
			diagnoseMissingWorktreeFailure({
				error: createSpawnEnoentError("/nope/not-a-binary"),
				cwd: process.cwd(),
				detail: "Command execution",
			}),
		).toBeNull();
	});

	it("passes non-ENOENT failures through even when the cwd is gone", () => {
		expect(
			diagnoseMissingWorktreeFailure({
				error: new Error("Command exited with code 1"),
				cwd: missingCwd,
				detail: "Command execution",
			}),
		).toBeNull();
	});

	it("ignores an empty cwd instead of claiming a missing worktree", () => {
		expect(
			diagnoseMissingWorktreeFailure({
				error: createSpawnEnoentError(),
				cwd: "   ",
				detail: "Command execution",
			}),
		).toBeNull();
	});

	it("honours an injected existence probe instead of the filesystem", () => {
		const checked: string[] = [];
		const diagnosis = diagnoseMissingWorktreeFailure({
			error: createSpawnEnoentError(),
			cwd: "/worktrees/task-1",
			detail: "Reading /worktrees/task-1/AGENTS.md",
			directoryExists: (path) => {
				checked.push(path);
				return false;
			},
		});

		expect(checked).toEqual(["/worktrees/task-1"]);
		expect(diagnosis?.message).toContain("Reading /worktrees/task-1/AGENTS.md failed");
		expect(diagnosis?.message).toContain("/worktrees/task-1");
	});

	it("resolves a relative cwd against the runtime process before probing", () => {
		const relative = "some-worktree-that-does-not-exist";
		const diagnosis = diagnoseMissingWorktreeFailure({
			error: createSpawnEnoentError(),
			cwd: relative,
			detail: "Command execution",
		});

		expect(diagnosis?.worktreePath).toBe(resolve(relative));
		expect(diagnosis?.message).toContain(resolve(relative));
	});

	it.skipIf(isWindows)("treats a worktree symlink whose target was deleted as missing", () => {
		const root = mkdtempSync(join(tmpdir(), "kanban-worktree-diagnosis-"));
		const link = join(root, "worktree-link");
		try {
			// A dangling symlink: the target never existed, so the worktree is gone.
			symlinkSync(join(root, "deleted-worktree"), link, "dir");

			const diagnosis = diagnoseMissingWorktreeFailure({
				error: createSpawnEnoentError(),
				cwd: link,
				detail: "Command execution",
			});

			expect(diagnosis?.worktreePath).toBe(link);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(isWindows)("leaves a worktree reached through a live symlink alone", () => {
		const root = mkdtempSync(join(tmpdir(), "kanban-worktree-live-"));
		const link = join(root, "worktree-link");
		try {
			const target = join(root, "worktree");
			mkdirSync(target);
			symlinkSync(target, link, "dir");

			expect(
				diagnoseMissingWorktreeFailure({
					error: createSpawnEnoentError("/nope/not-a-binary"),
					cwd: link,
					detail: "Command execution",
				}),
			).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("buildMissingWorktreeMessage", () => {
	it("keeps the path, the causes and the next step in one paragraph", () => {
		const message = buildMissingWorktreeMessage({
			detail: "Reading /worktrees/task-7/package.json",
			worktreePath: "/worktrees/task-7",
		});

		expect(message).toBe(
			"Reading /worktrees/task-7/package.json failed because this task's worktree /worktrees/task-7 no longer exists. " +
				"A deleted working directory is reported as ENOENT on the command or file path, so the shell and the binaries are fine - the directory is gone. " +
				"Likely causes: the card was moved to Done and its worktree was cleaned up; the task was restored or resumed in a different worktree; the worktree was removed manually. " +
				"Next step: stop retrying commands here and ask the user to re-create this task's worktree (resuming the task does that) or restore the task, then retry.",
		);
	});
});

import { createDefaultExecutors, createDefaultTools } from "@cline/core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	createClineWorktreeFailureLog,
	type WorktreeFailureLog,
} from "../../../src/cline-sdk/cline-worktree-failure-log";
import { type ClineSdkExtraTool, createClineSdkToolOverrides } from "../../../src/cline-sdk/sdk-runtime-boundary";

const isWindows = process.platform === "win32";

const toolContext = { agentId: "agent-1", iteration: 1 };

function findTool(tools: ClineSdkExtraTool[], name: string): ClineSdkExtraTool {
	const tool = tools.find((candidate) => candidate.name === name);
	if (!tool) {
		throw new Error(`Expected an override for ${name}.`);
	}
	return tool;
}

function createRecordingFailureLog(taskId: string): { failureLog: WorktreeFailureLog; lines: string[] } {
	const lines: string[] = [];
	const failureLog = createClineWorktreeFailureLog({
		taskId,
		log: (message) => lines.push(message),
	});
	return { failureLog, lines };
}

describe("createClineSdkToolOverrides", () => {
	let root: string;
	let worktree: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kanban-worktree-overrides-"));
		worktree = join(root, "task-worktree");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("registers both the command and the read override for a live worktree", () => {
		const nameList = createClineSdkToolOverrides({ cwd: worktree, commandTimeoutMs: 5_000 }).map((tool) => tool.name);

		expect(nameList).toEqual(["read_files", "run_commands"]);
		// Without a configured command timeout the SDK's 30s builtin stays in place.
		expect(createClineSdkToolOverrides({ cwd: worktree }).map((tool) => tool.name)).toEqual(["read_files"]);
	});

	it("keeps the builtin schema for the tools it shadows", () => {
		// A shadowing tool replaces the builtin for the model too, so its
		// description, schema and timeout must stay identical to the SDK's.
		const builtinTools = createDefaultTools({ cwd: worktree, executors: createDefaultExecutors() });
		const overrides = createClineSdkToolOverrides({ cwd: worktree, commandTimeoutMs: 5_000 });

		for (const name of ["read_files", "run_commands"]) {
			const builtin = builtinTools.find((tool) => tool.name === name);
			const override = overrides.find((tool) => tool.name === name);

			expect(override?.description).toBe(builtin?.description);
			expect(override?.inputSchema).toEqual(builtin?.inputSchema);
			expect(override?.retryable).toBe(builtin?.retryable);
		}
	});

	it.skipIf(isWindows)("explains a removed worktree for run_commands instead of a bare spawn ENOENT", async () => {
		// The card was moved to Done and its worktree was cleaned up.
		rmSync(worktree, { recursive: true, force: true });
		const { failureLog, lines } = createRecordingFailureLog("task-8d6ac");
		const runCommands = findTool(
			createClineSdkToolOverrides({ cwd: worktree, commandTimeoutMs: 5_000, failureLog }),
			"run_commands",
		);

		const output = await runCommands.execute({ commands: ["pwd"] }, toolContext);
		const serialized = JSON.stringify(output);

		expect(serialized).toContain("no longer exists");
		expect(serialized).toContain(worktree);
		expect(serialized).toContain("re-create this task's worktree");
		// The misleading part is gone: no dead-binary/dead-shell wording survives.
		expect(serialized).not.toContain("spawn /bin/bash ENOENT");
		// One journal line with the task, the worktree and the error code, even
		// though the model may retry inside the turn.
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("task-8d6ac");
		expect(lines[0]).toContain(worktree);
		expect(lines[0]).toContain("ENOENT");
	});

	it("explains a removed worktree for file reads too", async () => {
		rmSync(worktree, { recursive: true, force: true });
		const { failureLog, lines } = createRecordingFailureLog("task-8d6ac");
		const readFiles = findTool(createClineSdkToolOverrides({ cwd: worktree, failureLog }), "read_files");

		const output = await readFiles.execute(
			{ files: [{ path: join(worktree, "AGENTS.md") }, { path: join(worktree, "package.json") }] },
			toolContext,
		);
		const results = output as Array<{ error?: string }>;
		const serialized = JSON.stringify(output);

		expect(serialized).toContain("no longer exists");
		expect(serialized).toContain(`Reading ${join(worktree, "AGENTS.md")} failed`);
		expect(serialized).toContain(`Reading ${join(worktree, "package.json")} failed`);
		// Both parallel reads share one worktree, so the journal line stays single.
		expect(lines).toHaveLength(1);
		expect(results[0]?.error).toContain(worktree);
	});

	it.skipIf(isWindows)("keeps a genuinely failing command's normal output", async () => {
		mkdirSync(worktree);
		const { failureLog, lines } = createRecordingFailureLog("task-8d6ac");
		const runCommands = findTool(
			createClineSdkToolOverrides({ cwd: worktree, commandTimeoutMs: 5_000, failureLog }),
			"run_commands",
		);

		const output = await runCommands.execute({ commands: ["echo boom >&2; exit 1"] }, toolContext);
		const results = output as Array<{ error?: string; success?: boolean }>;
		const serialized = JSON.stringify(output);

		expect(results[0]?.success).toBe(false);
		// @cline/core 0.2.x splits a failed command into a short `error` label and
		// the full output (stdout plus `[stderr]`) in `result`, so the model still
		// sees why the command failed.
		expect(results[0]?.error).toBe("Command exited with code 1");
		expect(serialized).toContain("boom");
		expect(serialized).not.toContain("no longer exists");
		expect(lines).toHaveLength(0);
	});

	it("keeps a missing file's plain error while the worktree still exists", async () => {
		mkdirSync(worktree);
		const { failureLog, lines } = createRecordingFailureLog("task-8d6ac");
		const readFiles = findTool(createClineSdkToolOverrides({ cwd: worktree, failureLog }), "read_files");

		const output = await readFiles.execute({ files: [{ path: join(worktree, "package.json") }] }, toolContext);
		const results = output as Array<{ error?: string }>;

		expect(results[0]?.error).toContain("ENOENT");
		expect(results[0]?.error).not.toContain("no longer exists");
		expect(lines).toHaveLength(0);
	});
});

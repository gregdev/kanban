import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { loadWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";
import { createGitTestEnv } from "../../utilities/git-env";
import { createTempDir } from "../../utilities/temp-dir";

function initGitRepository(path: string): void {
	const init = spawnSync("git", ["init"], { cwd: path, stdio: "ignore", env: createGitTestEnv() });
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
}

function createBoard(): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

function createSession(taskId: string, usage?: RuntimeTaskSessionSummary["usage"]): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "awaiting_review",
		agentId: "cline",
		workspacePath: `/tmp/${taskId}`,
		pid: null,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...(usage ? { usage } : {}),
	};
}

async function withWorkspace(run: (workspacePath: string) => Promise<void>): Promise<void> {
	const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-usage-");
	const { path: sandboxRoot, cleanup: cleanupSandbox } = createTempDir("kanban-usage-");
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	try {
		const workspacePath = join(sandboxRoot, "project");
		mkdirSync(workspacePath, { recursive: true });
		initGitRepository(workspacePath);
		await run(workspacePath);
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanupSandbox();
		cleanupHome();
	}
}

describe("session usage persistence", () => {
	it("round-trips accumulated usage through sessions.json", async () => {
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);
			const usage = {
				inputTokens: 42_000,
				outputTokens: 3_100,
				cacheReadTokens: 12_500,
				cacheWriteTokens: 900,
				totalCost: 0.1842,
				contextTokens: 21_000,
				contextWindowTokens: 200_000,
			};

			await saveWorkspaceState(workspacePath, {
				board: createBoard(),
				sessions: { "task-1": createSession("task-1", usage) },
				expectedRevision: initial.revision,
			});

			const reloaded = await loadWorkspaceState(workspacePath);

			expect(reloaded.sessions["task-1"]?.usage).toEqual(usage);
		});
	});

	it("keeps older summaries without usage readable", async () => {
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);

			await saveWorkspaceState(workspacePath, {
				board: createBoard(),
				sessions: { "task-legacy": createSession("task-legacy") },
				expectedRevision: initial.revision,
			});

			const reloaded = await loadWorkspaceState(workspacePath);

			expect(reloaded.sessions["task-legacy"]?.usage).toBeUndefined();
		});
	});
});

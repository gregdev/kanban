import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimeBoardColumnId, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { reconcileStartupWorkspaceSessions } from "../../../src/server/startup-session-reconciler";
import { loadWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createGitTestEnv } from "../../utilities/git-env";
import { createTempDir } from "../../utilities/temp-dir";

function initGitRepository(path: string): void {
	const init = spawnSync("git", ["init"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
}

function createCard(taskId: string) {
	return {
		id: taskId,
		title: `Task ${taskId}`,
		prompt: `Task ${taskId}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
}

function createBoard(cards: Partial<Record<RuntimeBoardColumnId, string[]>>): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: (cards.backlog ?? []).map(createCard) },
			{ id: "in_progress", title: "In Progress", cards: (cards.in_progress ?? []).map(createCard) },
			{ id: "review", title: "Review", cards: (cards.review ?? []).map(createCard) },
			{ id: "trash", title: "Done", cards: (cards.trash ?? []).map(createCard) },
		],
		dependencies: [],
	};
}

function createRunningSession(taskId: string, agentId: "claude" | "cline"): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId,
		workspacePath: `/tmp/${taskId}`,
		pid: 1234,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

/** Mirrors `TerminalSessionManager.reconcileStaleSessions()`, which flips the summary itself. */
function createTerminalManager(interrupted: RuntimeTaskSessionSummary[]): TerminalSessionManager {
	return {
		reconcileStaleSessions: () =>
			interrupted.map((summary) => ({
				...summary,
				state: "interrupted" as const,
				reviewReason: "interrupted" as const,
				pid: null,
			})),
	} as unknown as TerminalSessionManager;
}

function findColumn(board: RuntimeBoardData, columnId: RuntimeBoardColumnId): string[] {
	return (board.columns.find((column) => column.id === columnId)?.cards ?? []).map((card) => card.id);
}

async function withWorkspaceState(
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	run: (input: { workspacePath: string }) => Promise<void>,
): Promise<void> {
	const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-reconcile-");
	const { path: sandboxRoot, cleanup: cleanupSandbox } = createTempDir("kanban-reconcile-");
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	try {
		const workspacePath = join(sandboxRoot, "project");
		mkdirSync(workspacePath, { recursive: true });
		initGitRepository(workspacePath);
		const initial = await loadWorkspaceState(workspacePath);
		await saveWorkspaceState(workspacePath, {
			board,
			sessions,
			expectedRevision: initial.revision,
		});
		await run({ workspacePath });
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

describe("reconcileStartupWorkspaceSessions", () => {
	it("leaves an interrupted card where it was and flags it instead of moving it to Done", async () => {
		await withWorkspaceState(
			createBoard({ in_progress: ["terminal-running"], review: ["cline-running"] }),
			{
				"terminal-running": createRunningSession("terminal-running", "claude"),
				"cline-running": createRunningSession("cline-running", "cline"),
			},
			async ({ workspacePath }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					terminalManager: createTerminalManager([createRunningSession("terminal-running", "claude")]),
					persistedSessions: {
						"terminal-running": createRunningSession("terminal-running", "claude"),
						"cline-running": createRunningSession("cline-running", "cline"),
					},
					resolveTaskWorktree: async ({ taskId }) => ({
						path: `/worktrees/${taskId}`,
						exists: true,
					}),
					now: () => 1_700_000_000_000,
				});

				expect(result.persisted).toBe(true);
				expect(result.reconciledSummaries.map((summary) => summary.taskId).sort()).toEqual([
					"cline-running",
					"terminal-running",
				]);

				const persisted = await loadWorkspaceState(workspacePath);
				// The bug this guards: startup reconciliation used to move these cards to
				// Done, which ran the Done cleanup and deleted their worktrees.
				expect(findColumn(persisted.board, "in_progress")).toEqual(["terminal-running"]);
				expect(findColumn(persisted.board, "review")).toEqual(["cline-running"]);
				expect(findColumn(persisted.board, "trash")).toEqual([]);

				const terminalSummary = persisted.sessions["terminal-running"];
				expect(terminalSummary?.state).toBe("interrupted");
				expect(terminalSummary?.reviewReason).toBe("interrupted");
				expect(terminalSummary?.pid).toBeNull();
				expect(terminalSummary?.interruption).toEqual({
					cause: "runtime_restart",
					previousState: "running",
					worktreeRetained: true,
					interruptedAt: 1_700_000_000_000,
				});
				expect(persisted.sessions["cline-running"]?.interruption?.previousState).toBe("running");
			},
		);
	});

	it("does not rewrite a board where the user already moved the card to Done", async () => {
		await withWorkspaceState(
			createBoard({ trash: ["already-done"] }),
			{ "already-done": createRunningSession("already-done", "claude") },
			async ({ workspacePath }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					terminalManager: createTerminalManager([createRunningSession("already-done", "claude")]),
					persistedSessions: { "already-done": createRunningSession("already-done", "claude") },
					resolveTaskWorktree: async ({ taskId }) => ({ path: `/worktrees/${taskId}`, exists: false }),
					now: () => 10,
				});

				expect(result.reconciledSummaries).toHaveLength(1);
				const persisted = await loadWorkspaceState(workspacePath);
				expect(findColumn(persisted.board, "trash")).toEqual(["already-done"]);
				expect(findColumn(persisted.board, "in_progress")).toEqual([]);
				expect(persisted.sessions["already-done"]?.interruption?.worktreeRetained).toBe(false);
			},
		);
	});

	it("keeps the worktree of an interrupted card on disk and reports it as retained", async () => {
		const { path: worktreeRoot, cleanup: cleanupWorktree } = createTempDir("kanban-reconcile-worktree-");
		const dirtyWorktreePath = join(worktreeRoot, "task-dirty");
		mkdirSync(dirtyWorktreePath, { recursive: true });
		try {
			await withWorkspaceState(
				createBoard({ in_progress: ["task-dirty"] }),
				{ "task-dirty": createRunningSession("task-dirty", "claude") },
				async ({ workspacePath }) => {
					const result = await reconcileStartupWorkspaceSessions({
						workspacePath,
						terminalManager: createTerminalManager([createRunningSession("task-dirty", "claude")]),
						persistedSessions: { "task-dirty": createRunningSession("task-dirty", "claude") },
						resolveTaskWorktree: async () => ({ path: dirtyWorktreePath, exists: true }),
						now: () => 20,
					});

					expect(result.reconciledWorktrees).toEqual([
						{ taskId: "task-dirty", path: dirtyWorktreePath, retained: true },
					]);
					// The whole point of retaining it: reconciliation must not delete
					// interrupted work, because it may be the only copy.
					expect(existsSync(dirtyWorktreePath)).toBe(true);
					const persisted = await loadWorkspaceState(workspacePath);
					expect(persisted.sessions["task-dirty"]?.interruption?.worktreeRetained).toBe(true);
				},
			);
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true });
			cleanupWorktree();
		}
	});

	it("reports worktree retention for every reconciled task so the caller can log it", async () => {
		await withWorkspaceState(
			createBoard({ in_progress: ["with-worktree"], review: ["without-worktree"] }),
			{
				"with-worktree": createRunningSession("with-worktree", "claude"),
				"without-worktree": createRunningSession("without-worktree", "cline"),
			},
			async ({ workspacePath }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					terminalManager: createTerminalManager([createRunningSession("with-worktree", "claude")]),
					persistedSessions: {
						"with-worktree": createRunningSession("with-worktree", "claude"),
						"without-worktree": createRunningSession("without-worktree", "cline"),
					},
					resolveTaskWorktree: async ({ taskId }) => ({
						path: `/worktrees/${taskId}`,
						exists: taskId === "with-worktree",
					}),
					now: () => 30,
				});

				expect(result.reconciledWorktrees.map((entry) => [entry.taskId, entry.retained]).sort()).toEqual([
					["with-worktree", true],
					["without-worktree", false],
				]);
			},
		);
	});

	it("does nothing when no session was left running", async () => {
		await withWorkspaceState(createBoard({ review: ["idle-task"] }), {}, async ({ workspacePath }) => {
			const result = await reconcileStartupWorkspaceSessions({
				workspacePath,
				terminalManager: createTerminalManager([]),
				persistedSessions: {},
			});

			expect(result).toEqual({
				reconciledSummaries: [],
				reconciledWorktrees: [],
				persisted: false,
			});
		});
	});
});

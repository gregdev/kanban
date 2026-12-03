import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimeBoardColumnId, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { reconcileStartupWorkspaceSessions } from "../../../src/server/startup-session-reconciler";
import { loadWorkspaceContext, loadWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { getTaskWorktreePresence } from "../../../src/workspace/task-worktree";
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

function createAwaitingReviewSession(taskId: string): RuntimeTaskSessionSummary {
	return {
		...createRunningSession(taskId, "cline"),
		state: "awaiting_review",
		reviewReason: "exit",
	};
}

/**
 * Writes a contradictory board/session pair straight to the state directory.
 *
 * `saveWorkspaceState` now refuses to persist a card whose column contradicts its
 * session, so this is the only way to reproduce the legacy rows (task `e2877`)
 * that startup reconciliation has to repair.
 */
async function writeLegacyWorkspaceState(input: {
	workspacePath: string;
	board: RuntimeBoardData;
	sessions: Record<string, RuntimeTaskSessionSummary>;
}): Promise<void> {
	const context = await loadWorkspaceContext(input.workspacePath);
	await mkdir(context.statePath, { recursive: true });
	await writeFile(join(context.statePath, "board.json"), JSON.stringify(input.board));
	await writeFile(join(context.statePath, "sessions.json"), JSON.stringify(input.sessions));
}

async function withWorkspaceState(
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	run: (input: { workspacePath: string; board: RuntimeBoardData }) => Promise<void>,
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
		await run({ workspacePath, board });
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

async function withLegacyWorkspaceState(
	input: { board: RuntimeBoardData; sessions: Record<string, RuntimeTaskSessionSummary> },
	run: (input: { workspacePath: string; board: RuntimeBoardData }) => Promise<void>,
): Promise<void> {
	await withWorkspaceState(createBoard({}), {}, async ({ workspacePath, board }) => {
		await writeLegacyWorkspaceState({ workspacePath, ...input });
		await run({ workspacePath, board });
	});
}

describe("reconcileStartupWorkspaceSessions", () => {
	it("leaves an interrupted card where it was and flags it instead of moving it to Done", async () => {
		// Both cards sit in in_progress, which is what a `running` session implies -
		// a review card with a running session is itself a contradiction that the
		// save path now repairs, and that rule is covered separately.
		await withWorkspaceState(
			createBoard({ in_progress: ["terminal-running", "cline-running"] }),
			{
				"terminal-running": createRunningSession("terminal-running", "claude"),
				"cline-running": createRunningSession("cline-running", "cline"),
			},
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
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
				expect(findColumn(persisted.board, "in_progress")).toEqual(["terminal-running", "cline-running"]);
				expect(findColumn(persisted.board, "review")).toEqual([]);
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
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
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
				async ({ workspacePath, board }) => {
					const result = await reconcileStartupWorkspaceSessions({
						workspacePath,
						board,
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
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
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

	it("reports retained worktrees for Done cards without deleting them", async () => {
		await withWorkspaceState(createBoard({ trash: ["kept-done"] }), {}, async ({ workspacePath, board }) => {
			const presence = await getTaskWorktreePresence({ repoPath: workspacePath, taskId: "kept-done" });
			mkdirSync(presence.path, { recursive: true });

			const result = await reconcileStartupWorkspaceSessions({
				workspacePath,
				board,
				terminalManager: createTerminalManager([]),
				persistedSessions: {},
			});

			expect(result.retainedWorktreeCount).toBe(1);
			expect(result.retainedTaskWorktrees).toEqual([
				{ taskId: "kept-done", title: "Task kept-done", path: presence.path },
			]);
			// Noticed, counted, and deliberately left alone.
			expect(existsSync(presence.path)).toBe(true);
		});
	});

	it("does nothing when no session was left running", async () => {
		await withWorkspaceState(createBoard({ review: ["idle-task"] }), {}, async ({ workspacePath, board }) => {
			const result = await reconcileStartupWorkspaceSessions({
				workspacePath,
				board,
				terminalManager: createTerminalManager([]),
				persistedSessions: {},
			});

			expect(result).toEqual({
				reconciledSummaries: [],
				reconciledWorktrees: [],
				boardColumnCorrections: [],
				retainedTaskWorktrees: [],
				retainedWorktreeCount: 0,
				persisted: false,
			});
		});
	});

	it("repairs a legacy backlog card whose session is already awaiting review", async () => {
		// Task e2877: the auto-start did run, but a stale save put the card back in
		// backlog and the awaiting_review session was never reconciled (it is not
		// `running`, so nothing else touches it).
		await withLegacyWorkspaceState(
			{
				board: createBoard({ backlog: ["stale-card"] }),
				sessions: { "stale-card": createAwaitingReviewSession("stale-card") },
			},
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
					terminalManager: createTerminalManager([]),
					persistedSessions: { "stale-card": createAwaitingReviewSession("stale-card") },
				});

				expect(result.reconciledSummaries).toEqual([]);
				expect(result.boardColumnCorrections).toEqual([
					{
						taskId: "stale-card",
						requestedColumnId: "backlog",
						appliedColumnId: "review",
						sessionState: "awaiting_review",
					},
				]);
				expect(result.persisted).toBe(true);

				const persisted = await loadWorkspaceState(workspacePath);
				expect(findColumn(persisted.board, "review")).toEqual(["stale-card"]);
				expect(findColumn(persisted.board, "backlog")).toEqual([]);
			},
		);
	});

	it("brings an in_progress card that is already awaiting review up to Review", async () => {
		await withLegacyWorkspaceState(
			{
				board: createBoard({ in_progress: ["finished-turn"] }),
				sessions: { "finished-turn": createAwaitingReviewSession("finished-turn") },
			},
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
					terminalManager: createTerminalManager([]),
					persistedSessions: { "finished-turn": createAwaitingReviewSession("finished-turn") },
				});

				expect(result.boardColumnCorrections).toEqual([
					expect.objectContaining({ taskId: "finished-turn", appliedColumnId: "review" }),
				]);
				const persisted = await loadWorkspaceState(workspacePath);
				expect(findColumn(persisted.board, "review")).toEqual(["finished-turn"]);
			},
		);
	});

	it("pins a backlog card to in_progress when its PTY session survived reconciliation", async () => {
		// Not every persisted `running` summary is stale: a PTY session the terminal
		// manager did not reconcile stays live, and its card must match it.
		await withLegacyWorkspaceState(
			{
				board: createBoard({ backlog: ["still-running"] }),
				sessions: { "still-running": createRunningSession("still-running", "claude") },
			},
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
					terminalManager: createTerminalManager([]),
					persistedSessions: { "still-running": createRunningSession("still-running", "claude") },
				});

				expect(result.reconciledSummaries).toEqual([]);
				expect(result.boardColumnCorrections).toEqual([
					{
						taskId: "still-running",
						requestedColumnId: "backlog",
						appliedColumnId: "in_progress",
						sessionState: "running",
					},
				]);
				const persisted = await loadWorkspaceState(workspacePath);
				expect(findColumn(persisted.board, "in_progress")).toEqual(["still-running"]);
			},
		);
	});

	it("leaves an interrupted card in the column the session was interrupted in", async () => {
		// Interruption pins no column: a just-reconciled `interrupted` summary must
		// not be mistaken for a live one, or a backlog card would jump to
		// in_progress on every restart.
		await withLegacyWorkspaceState(
			{
				board: createBoard({ backlog: ["interrupted-card"] }),
				sessions: { "interrupted-card": createRunningSession("interrupted-card", "claude") },
			},
			async ({ workspacePath, board }) => {
				const result = await reconcileStartupWorkspaceSessions({
					workspacePath,
					board,
					terminalManager: createTerminalManager([createRunningSession("interrupted-card", "claude")]),
					persistedSessions: { "interrupted-card": createRunningSession("interrupted-card", "claude") },
					resolveTaskWorktree: async ({ taskId }) => ({ path: `/worktrees/${taskId}`, exists: true }),
					now: () => 40,
				});

				expect(result.reconciledSummaries).toHaveLength(1);
				expect(result.boardColumnCorrections).toEqual([]);
				const persisted = await loadWorkspaceState(workspacePath);
				expect(findColumn(persisted.board, "backlog")).toEqual(["interrupted-card"]);
				expect(findColumn(persisted.board, "in_progress")).toEqual([]);
			},
		);
	});
});

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionState,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import { loadWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";
import { createGitTestEnv } from "../../utilities/git-env";
import { createTempDir } from "../../utilities/temp-dir";

const TASK_ID = "e2877";

function createCard(taskId: string): RuntimeBoardCard {
	return {
		id: taskId,
		title: `Task ${taskId}`,
		prompt: `Task ${taskId}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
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

function createSession(taskId: string, state: RuntimeTaskSessionState): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId: "cline",
		workspacePath: `/tmp/${taskId}`,
		pid: state === "running" ? 1234 : null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: state === "awaiting_review" ? "exit" : null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function findColumn(board: RuntimeBoardData, columnId: RuntimeBoardColumnId): string[] {
	return (board.columns.find((column) => column.id === columnId)?.cards ?? []).map((card) => card.id);
}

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

async function withWorkspace(run: (workspacePath: string) => Promise<void>): Promise<void> {
	const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-session-columns-");
	const { path: sandboxRoot, cleanup: cleanupSandbox } = createTempDir("kanban-session-columns-");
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

describe("saveWorkspaceState session columns", () => {
	it("refuses to persist a live-session card in backlog and logs the correction", async () => {
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);
			await saveWorkspaceState(workspacePath, {
				board: createBoard({ in_progress: [TASK_ID] }),
				sessions: { [TASK_ID]: createSession(TASK_ID, "running") },
				expectedRevision: initial.revision,
			});
			const before = await loadWorkspaceState(workspacePath);

			// This is the save that clobbered task e2877: a stale browser board with
			// the card back in backlog, next to a still-running session.
			const log = vi.fn();
			const saved = await saveWorkspaceState(
				workspacePath,
				{
					board: createBoard({ backlog: [TASK_ID] }),
					sessions: { [TASK_ID]: createSession(TASK_ID, "running") },
					expectedRevision: before.revision,
				},
				{ log },
			);

			// Corrected in the same mutation, so the response the client stores is
			// already consistent.
			expect(findColumn(saved.board, "in_progress")).toEqual([TASK_ID]);
			expect(findColumn(saved.board, "backlog")).toEqual([]);
			expect(log).toHaveBeenCalledTimes(1);
			const [message] = log.mock.calls[0] as [string];
			expect(message).toContain(TASK_ID);
			expect(message).toContain("Backlog");
			expect(message).toContain("In Progress");
			expect(message).toContain("running");

			const persisted = await loadWorkspaceState(workspacePath);
			expect(findColumn(persisted.board, "in_progress")).toEqual([TASK_ID]);
			expect(findColumn(persisted.board, "backlog")).toEqual([]);
		});
	});

	it("moves an awaiting-review card out of backlog into review", async () => {
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);
			const log = vi.fn();
			const saved = await saveWorkspaceState(
				workspacePath,
				{
					board: createBoard({ backlog: [TASK_ID] }),
					sessions: { [TASK_ID]: createSession(TASK_ID, "awaiting_review") },
					expectedRevision: initial.revision,
				},
				{ log },
			);

			expect(findColumn(saved.board, "review")).toEqual([TASK_ID]);
			expect(log).toHaveBeenCalledTimes(1);
		});
	});

	it("still lets an idle card live in backlog", async () => {
		// The legitimate case: nothing is driving the card, so the column belongs to
		// the user (a drag, `kanban task move --to backlog`, a hand-edited board).
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);
			await saveWorkspaceState(workspacePath, {
				board: createBoard({ in_progress: [TASK_ID] }),
				sessions: {},
				expectedRevision: initial.revision,
			});
			const before = await loadWorkspaceState(workspacePath);

			const log = vi.fn();
			const saved = await saveWorkspaceState(
				workspacePath,
				{
					board: createBoard({ backlog: [TASK_ID] }),
					sessions: {},
					expectedRevision: before.revision,
				},
				{ log },
			);

			expect(findColumn(saved.board, "backlog")).toEqual([TASK_ID]);
			expect(findColumn(saved.board, "in_progress")).toEqual([]);
			expect(log).not.toHaveBeenCalled();

			// An explicitly idle summary pins nothing either.
			const idleSave = await saveWorkspaceState(
				workspacePath,
				{
					board: createBoard({ backlog: [TASK_ID] }),
					sessions: { [TASK_ID]: createSession(TASK_ID, "idle") },
					expectedRevision: saved.revision,
				},
				{ log },
			);
			expect(findColumn(idleSave.board, "backlog")).toEqual([TASK_ID]);
			expect(log).not.toHaveBeenCalled();
		});
	});

	it("leaves a card alone when its session does not contradict the save", async () => {
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);
			const log = vi.fn();
			const saved = await saveWorkspaceState(
				workspacePath,
				{
					board: createBoard({ review: [TASK_ID] }),
					sessions: { [TASK_ID]: createSession(TASK_ID, "awaiting_review") },
					expectedRevision: initial.revision,
				},
				{ log },
			);

			expect(findColumn(saved.board, "review")).toEqual([TASK_ID]);
			expect(log).not.toHaveBeenCalled();
		});
	});

	it("never resurrects a card the user moved to Done", async () => {
		// Done runs the task cleanup, so a stale `running` summary must not pull the
		// card back out (the same reason startup reconciliation leaves Done alone).
		await withWorkspace(async (workspacePath) => {
			const initial = await loadWorkspaceState(workspacePath);
			const log = vi.fn();
			const saved = await saveWorkspaceState(
				workspacePath,
				{
					board: createBoard({ trash: [TASK_ID] }),
					sessions: { [TASK_ID]: createSession(TASK_ID, "running") },
					expectedRevision: initial.revision,
				},
				{ log },
			);

			expect(findColumn(saved.board, "trash")).toEqual([TASK_ID]);
			expect(log).not.toHaveBeenCalled();
		});
	});
});

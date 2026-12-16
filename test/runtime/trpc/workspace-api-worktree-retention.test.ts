import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData } from "../../../src/core/api-contract";

const mocks = vi.hoisted(() => ({
	loadGlobalRuntimeConfig: vi.fn(),
	deleteTaskWorktree: vi.fn(),
	loadWorkspaceBoardById: vi.fn(),
	listRetainedTaskWorktrees: vi.fn(),
	cleanupRetainedTaskWorktrees: vi.fn(),
}));

vi.mock("../../../src/config/runtime-config.js", () => ({
	loadGlobalRuntimeConfig: mocks.loadGlobalRuntimeConfig,
	loadRuntimeConfig: vi.fn(),
}));

vi.mock("../../../src/workspace/task-worktree.js", () => ({
	deleteTaskWorktree: mocks.deleteTaskWorktree,
	ensureTaskWorktreeIfDoesntExist: vi.fn(),
	getTaskWorkspaceInfo: vi.fn(),
	resolveTaskCwd: vi.fn(),
}));

vi.mock("../../../src/workspace/retained-task-worktrees.js", () => ({
	listRetainedTaskWorktrees: mocks.listRetainedTaskWorktrees,
	cleanupRetainedTaskWorktrees: mocks.cleanupRetainedTaskWorktrees,
}));

vi.mock("../../../src/state/workspace-state.js", () => ({
	loadWorkspaceBoardById: mocks.loadWorkspaceBoardById,
	saveWorkspaceState: vi.fn(),
	WorkspaceStateConflictError: class WorkspaceStateConflictError extends Error {
		readonly currentRevision: number;
		constructor(message: string, currentRevision: number) {
			super(message);
			this.currentRevision = currentRevision;
		}
	},
}));

import { createWorkspaceApi } from "../../../src/trpc/workspace-api";

const scope = { workspaceId: "workspace-1", workspacePath: "/tmp/repo" };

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

function createApi() {
	return createWorkspaceApi({
		ensureTerminalManagerForWorkspace: vi.fn(),
		getScopedClineTaskSessionService: vi.fn(),
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastRuntimeProjectsUpdated: vi.fn(),
		buildWorkspaceStateSnapshot: vi.fn(),
	});
}

function mockPolicy(keepTaskWorktreesOnDone: boolean): void {
	mocks.loadGlobalRuntimeConfig.mockResolvedValue({ keepTaskWorktreesOnDone });
}

function createBoardWithDoneTask(baseRef = "main"): RuntimeBoardData {
	const board = createBoard();
	const doneColumn = board.columns.find((column) => column.id === "trash");
	doneColumn?.cards.push({
		id: "task-1",
		title: "Task 1",
		prompt: "Do work",
		startInPlanMode: false,
		baseRef,
		createdAt: 0,
		updatedAt: 0,
	});
	return board;
}

describe("workspace deleteWorktree keep policy", () => {
	beforeEach(() => {
		for (const mock of Object.values(mocks)) {
			mock.mockReset();
		}
		mocks.loadWorkspaceBoardById.mockResolvedValue(createBoard());
		mocks.deleteTaskWorktree.mockResolvedValue({ ok: true, removed: true });
	});

	it("retains the worktree when keepTaskWorktreesOnDone is on and the call is not explicit", async () => {
		mockPolicy(true);

		const result = await createApi().deleteWorktree(scope, { taskId: "task-1" });

		expect(result).toEqual({ ok: true, removed: false, retained: true });
		expect(mocks.deleteTaskWorktree).not.toHaveBeenCalled();
	});

	it("removes the worktree when keepTaskWorktreesOnDone is off", async () => {
		mockPolicy(false);
		mocks.loadWorkspaceBoardById.mockResolvedValue(createBoardWithDoneTask());

		const result = await createApi().deleteWorktree(scope, { taskId: "task-1" });

		expect(result).toEqual({ ok: true, removed: true });
		expect(mocks.deleteTaskWorktree).toHaveBeenCalledWith({
			repoPath: "/tmp/repo",
			taskId: "task-1",
			requireCleanWorktree: false,
			baseRef: "main",
			guardUnlandedCommits: true,
		});
	});

	it("keeps the worktree when the Done card's base ref cannot be resolved", async () => {
		mockPolicy(false);

		const result = await createApi().deleteWorktree(scope, { taskId: "task-1" });

		expect(result.ok).toBe(false);
		expect(result.removed).toBe(false);
		expect(result.error).toContain("base ref");
		expect(mocks.deleteTaskWorktree).not.toHaveBeenCalled();
	});

	it("lets an explicit cleanup win over the keep policy but refuses a dirty worktree", async () => {
		mockPolicy(true);

		await createApi().deleteWorktree(scope, { taskId: "task-1", force: true });

		expect(mocks.deleteTaskWorktree).toHaveBeenCalledWith({
			repoPath: "/tmp/repo",
			taskId: "task-1",
			requireCleanWorktree: true,
		});
	});

	it("allows an explicitly confirmed dirty cleanup", async () => {
		mockPolicy(true);

		await createApi().deleteWorktree(scope, { taskId: "task-1", force: true, confirmDirty: true });

		expect(mocks.deleteTaskWorktree).toHaveBeenCalledWith({
			repoPath: "/tmp/repo",
			taskId: "task-1",
			requireCleanWorktree: false,
		});
	});
});

describe("workspace retained worktree endpoints", () => {
	beforeEach(() => {
		for (const mock of Object.values(mocks)) {
			mock.mockReset();
		}
		mocks.loadWorkspaceBoardById.mockResolvedValue(createBoard());
	});

	it("lists retained worktrees from the persisted board", async () => {
		const worktrees = [{ taskId: "task-1", title: "Task 1", path: "/tmp/worktrees/task-1/repo" }];
		mocks.listRetainedTaskWorktrees.mockResolvedValue(worktrees);

		const result = await createApi().listRetainedWorktrees(scope);

		expect(result).toEqual({ worktrees });
		expect(mocks.listRetainedTaskWorktrees).toHaveBeenCalledWith({ repoPath: "/tmp/repo", board: createBoard() });
	});

	it("cleans up through the shared helper and reports dirty entries", async () => {
		mocks.cleanupRetainedTaskWorktrees.mockResolvedValue({
			removed: [{ taskId: "task-1", path: "/tmp/worktrees/task-1/repo" }],
			dirty: [{ taskId: "task-2", path: "/tmp/worktrees/task-2/repo" }],
			failed: [],
		});

		const result = await createApi().cleanupRetainedWorktrees(scope, {});

		expect(mocks.cleanupRetainedTaskWorktrees).toHaveBeenCalledWith({
			repoPath: "/tmp/repo",
			board: createBoard(),
			confirmDirty: false,
		});
		expect(result.ok).toBe(false);
		expect(result.removed).toHaveLength(1);
		expect(result.dirty).toHaveLength(1);
	});
});

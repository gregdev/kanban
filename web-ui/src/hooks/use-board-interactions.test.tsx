import { act, type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useBoardInteractions } from "@/hooks/use-board-interactions";
import {
	MAX_PROGRAMMATIC_CARD_MOVE_RETRIES,
	PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS,
} from "@/hooks/use-programmatic-card-moves";
import { updateTaskTitle } from "@/state/board-state";
import type { UseTaskSessionsResult } from "@/hooks/use-task-sessions";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { getTaskRestoreFailure, resetTaskRestoreFailures } from "@/stores/task-restore-failure-store";
import type { BoardCard, BoardData } from "@/types";

const notifyErrorMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());
const useLinkedBacklogTaskActionsMock = vi.hoisted(() => vi.fn());
const useProgrammaticCardMovesMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/app-toaster", () => ({
	notifyError: notifyErrorMock,
	showAppToast: showAppToastMock,
}));

vi.mock("@/hooks/use-linked-backlog-task-actions", () => ({
	useLinkedBacklogTaskActions: useLinkedBacklogTaskActionsMock,
}));

vi.mock("@/hooks/use-programmatic-card-moves", async (importOriginal) => {
	// The retry budget and the drop watchdog are real constants, not behaviour:
	// import them so the hook under test and this file cannot drift.
	const actual = await importOriginal<typeof import("@/hooks/use-programmatic-card-moves")>();
	return {
		...actual,
		useProgrammaticCardMoves: useProgrammaticCardMovesMock,
	};
});

function createTask(taskId: string, prompt: string, createdAt: number): BoardCard {
	return {
		id: taskId,
		title: prompt,
		prompt,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt,
		updatedAt: createdAt,
	};
}

function createBoard(): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [createTask("task-1", "Backlog task", 1)],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

function createSessionSummaryWithOverrides(
	overrides: Partial<RuntimeTaskSessionSummary> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId: "cline",
		workspacePath: "/tmp/task-1",
		pid: 1234,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

const NOOP_STOP_SESSION = async (): Promise<void> => {};
const NOOP_CLEANUP_WORKSPACE = async (): Promise<null> => null;
const NOOP_CLEANUP_RETAINED_WORKTREE = async (): Promise<null> => null;
const NOOP_SET_PENDING_DIRTY_WORKTREE_CLEANUP = () => {};
const NOOP_FETCH_WORKSPACE_INFO = async (): Promise<null> => null;
// Module-level so the handlers under test keep a stable identity, exactly like
// the real `useTaskSessions` callbacks (a fresh arrow would churn every render).
const NOOP_START_TASK_SESSIONS = async () => ({ started: [], queued: [], failed: [] });
const NOOP_CANCEL_QUEUED_TASK_START = async (): Promise<string[]> => [];
const NOOP_SEND_TASK_INPUT = async (): Promise<{ ok: boolean }> => ({ ok: true });
const NOOP_SET_SESSIONS: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>> = () => {};

const MOCK_PROGRAMMATIC_CARD_MOVES = {
	handleProgrammaticCardMoveReady: () => {},
	setRequestMoveTaskToTrashHandler: () => {},
	// No dnd wiring by default: the start path falls back to the immediate move.
	tryProgrammaticCardMove: () => "unavailable" as const,
	consumeProgrammaticCardMove: () => ({}),
	resolvePendingProgrammaticTrashMove: () => {},
	markProgrammaticTrashMoveConsumed: () => {},
	waitForProgrammaticCardMoveAvailability: async () => {},
	resetProgrammaticCardMoves: () => {},
	requestMoveTaskToTrashWithAnimation: async () => {},
	programmaticCardMoveCycle: 0,
};

const LINKED_TASK_ACTIONS = {
	handleCreateDependency: () => {},
	handleDeleteDependency: () => {},
	confirmMoveTaskToTrash: async () => {},
	requestMoveTaskToTrash: async () => {},
};

function createSessionSummary(taskId: string, state: RuntimeTaskSessionSummary["state"]): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId: "cline",
		workspacePath: `/tmp/${taskId}`,
		pid: 1234,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

async function flushMicrotasks(count = 20): Promise<void> {
	for (let index = 0; index < count; index++) {
		await Promise.resolve();
	}
}

function columnIdOf(board: BoardData, taskId: string): string | null {
	return board.columns.find((column) => column.cards.some((card) => card.id === taskId))?.id ?? null;
}

interface HookSnapshot {
	handleResumeTaskSession: (taskId: string) => void;
	handleStartTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	handleCardSelect: (taskId: string) => void;
	handleMoveCardToTrash: (taskId: string) => void;
	handleConfirmClearTrash: () => void;
	sessions: Record<string, RuntimeTaskSessionSummary>;
}

function createRect(width: number, height: number): DOMRect {
	return {
		x: 0,
		y: 0,
		left: 0,
		top: 0,
		width,
		height,
		right: width,
		bottom: height,
		toJSON: () => ({}),
	} as DOMRect;
}

function HookHarness({
	board,
	setBoard,
	ensureTaskWorkspace,
	startTaskSession,
	stopTaskSession = NOOP_STOP_SESSION,
	cleanupTaskWorkspace = NOOP_CLEANUP_WORKSPACE,
	fetchTaskWorkspaceInfo = NOOP_FETCH_WORKSPACE_INFO,
	cleanupRetainedWorktree = NOOP_CLEANUP_RETAINED_WORKTREE,
	selectedCard = null,
	setSelectedTaskIdOverride,
	initialSessions,
	sessionsOverride,
	onSnapshot,
}: {
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	ensureTaskWorkspace: UseTaskSessionsResult["ensureTaskWorkspace"];
	startTaskSession: UseTaskSessionsResult["startTaskSession"];
	stopTaskSession?: (taskId: string) => Promise<void>;
	cleanupTaskWorkspace?: UseTaskSessionsResult["cleanupTaskWorkspace"];
	cleanupRetainedWorktree?: UseTaskSessionsResult["cleanupRetainedWorktree"];
	fetchTaskWorkspaceInfo?: UseTaskSessionsResult["fetchTaskWorkspaceInfo"];
	selectedCard?: { card: BoardCard; column: { id: "backlog" | "in_progress" | "review" | "trash" } } | null;
	setSelectedTaskIdOverride?: Dispatch<SetStateAction<string | null>>;
	initialSessions?: Record<string, RuntimeTaskSessionSummary>;
	/**
	 * Controlled sessions, for tests that need the runtime to report a session
	 * while a start flow is already parked.
	 */
	sessionsOverride?: Record<string, RuntimeTaskSessionSummary>;
	onSnapshot?: (snapshot: HookSnapshot) => void;
}): null {
	const [internalSessions, setInternalSessions] = useState<Record<string, RuntimeTaskSessionSummary>>(
		initialSessions ?? {},
	);
	const sessions = sessionsOverride ?? internalSessions;
	const setSessions = sessionsOverride ? NOOP_SET_SESSIONS : setInternalSessions;
	const [, setSelectedTaskId] = useState<string | null>(null);
	const [, setIsClearTrashDialogOpen] = useState(false);
	const [, setIsGitHistoryOpen] = useState(false);

	const actions = useBoardInteractions({
		board,
		setBoard,
		sessions,
		setSessions,
		selectedCard,
		selectedTaskId: null,
		currentProjectId: "project-1",
		setSelectedTaskId: setSelectedTaskIdOverride ?? setSelectedTaskId,
		setIsClearTrashDialogOpen,
		setIsGitHistoryOpen,
		stopTaskSession,
		cleanupTaskWorkspace,
		cleanupRetainedWorktree,
		setPendingDirtyWorktreeCleanupTaskId: NOOP_SET_PENDING_DIRTY_WORKTREE_CLEANUP,
		ensureTaskWorkspace,
		startTaskSession,
		startTaskSessions: NOOP_START_TASK_SESSIONS,
		cancelQueuedTaskStart: NOOP_CANCEL_QUEUED_TASK_START,
		fetchTaskWorkspaceInfo,
		sendTaskSessionInput: NOOP_SEND_TASK_INPUT,
		readyForReviewNotificationsEnabled: false,
	});

	useEffect(() => {
		onSnapshot?.({
			handleResumeTaskSession: actions.handleResumeTaskSession,
			handleStartTask: actions.handleStartTask,
			handleStartAllBacklogTasks: actions.handleStartAllBacklogTasks,
			handleCardSelect: actions.handleCardSelect,
			handleMoveCardToTrash: actions.handleMoveCardToTrash,
			handleConfirmClearTrash: actions.handleConfirmClearTrash,
			sessions,
		});
	}, [
		actions.handleCardSelect,
		actions.handleConfirmClearTrash,
		actions.handleMoveCardToTrash,
		actions.handleResumeTaskSession,
		actions.handleStartAllBacklogTasks,
		actions.handleStartTask,
		onSnapshot,
		sessions,
	]);

	return null;
}

describe("useBoardInteractions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(performance, "now").mockImplementation(() => Date.now());
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
			return window.setTimeout(() => {
				callback(performance.now());
			}, 16);
		});
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation((handle: number) => {
			window.clearTimeout(handle);
		});
		notifyErrorMock.mockReset();
		showAppToastMock.mockReset();
		useLinkedBacklogTaskActionsMock.mockReset();
		useProgrammaticCardMovesMock.mockReset();
		resetTaskRestoreFailures();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		vi.useRealTimers();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("starts a backlog task even when the setBoard updater is deferred", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {
			// Simulate React deferring state updater execution.
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;
		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		await act(async () => {
			initialSnapshot.handleStartTask("task-1");
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(ensureTaskWorkspace).toHaveBeenCalledWith(backlogTask);
		expect(startTaskSession).toHaveBeenCalledWith(backlogTask);
	});

	it("waits for a new backlog card height to settle before starting animation", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const tryProgrammaticCardMove = vi.fn(() => "unavailable" as const);
		let measurementCount = 0;
		const boardElement = document.createElement("section");
		boardElement.className = "kb-board";
		const taskElement = document.createElement("div");
		taskElement.dataset.taskId = "task-1";
		vi.spyOn(taskElement, "getBoundingClientRect").mockImplementation(() => {
			measurementCount += 1;
			if (measurementCount === 1) {
				return createRect(160, 44);
			}
			return createRect(160, 96);
		});
		boardElement.appendChild(taskElement);
		document.body.appendChild(boardElement);

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES, tryProgrammaticCardMove });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
		});

		expect(tryProgrammaticCardMove).not.toHaveBeenCalled();

		await act(async () => {
			vi.advanceTimersByTime(32);
			await Promise.resolve();
		});

		expect(tryProgrammaticCardMove).not.toHaveBeenCalled();

		await act(async () => {
			vi.advanceTimersByTime(16);
			await Promise.resolve();
		});

		expect(tryProgrammaticCardMove).toHaveBeenCalledWith("task-1", "backlog", "in_progress");
		boardElement.remove();
	});

	it("starts backlog tasks immediately from detail view without waiting for card height to settle", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const tryProgrammaticCardMove = vi.fn(() => "unavailable" as const);
		let measurementCount = 0;
		const boardElement = document.createElement("section");
		boardElement.className = "kb-board";
		const taskElement = document.createElement("div");
		taskElement.dataset.taskId = "task-1";
		vi.spyOn(taskElement, "getBoundingClientRect").mockImplementation(() => {
			measurementCount += 1;
			if (measurementCount === 1) {
				return createRect(160, 44);
			}
			return createRect(160, 96);
		});
		boardElement.appendChild(taskElement);
		document.body.appendChild(boardElement);

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES, tryProgrammaticCardMove });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					selectedCard={{ card: board.columns[0]!.cards[0]!, column: { id: "backlog" } }}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
		});

		expect(tryProgrammaticCardMove).not.toHaveBeenCalled();
		expect(measurementCount).toBe(0);
		expect(setBoard).toHaveBeenCalled();
		expect(startTaskSession).toHaveBeenCalledWith(board.columns[0]!.cards[0]!);
		boardElement.remove();
	});

	it("shows a warning toast when restoring a trashed task with a saved patch warning", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const trashTask = createTask("task-trash", "Trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {
			// The optimistic move is not part of this assertion.
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-trash",
				baseRef: "main",
				baseCommit: "abc123",
				warning: "Saved task changes could not be reapplied automatically.",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleResumeTaskSession("task-trash");
			// resumeTaskSession is fire-and-forget (void), so flush enough
			// microtasks for ensureTaskWorkspace and startTaskSession to resolve.
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// moveTaskToColumn updates updatedAt with Date.now(), so match fields except updatedAt.
		const expectedTask = expect.objectContaining({
			id: trashTask.id,
			prompt: trashTask.prompt,
			baseRef: trashTask.baseRef,
			createdAt: trashTask.createdAt,
		});
		expect(ensureTaskWorkspace).toHaveBeenCalledWith(expectedTask);
		// A restore also pins the worktree it just ensured, so the runtime starts the
		// session in the new directory instead of whatever it believed was current.
		expect(startTaskSession).toHaveBeenCalledWith(expectedTask, {
			resumeFromTrash: true,
			workspacePath: "/tmp/task-trash",
		});
		expect(showAppToastMock).toHaveBeenCalledWith({
			intent: "warning",
			icon: "warning-sign",
			message: "Saved task changes could not be reapplied automatically.",
			timeout: 7000,
		});
	});

	it("preserves model fields when restoring a trashed task", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const trashTask: BoardCard = {
			id: "task-trash-model",
			title: "Trash task with model title",
			prompt: "Trash task with model",
			startInPlanMode: false,
			autoReviewEnabled: false,
			autoReviewMode: "commit",
			agentId: "codex",
			clineSettings: {
				providerId: "my-provider",
				modelId: "my-model",
			},
			baseRef: "main",
			createdAt: 2,
			updatedAt: 2,
		};
		let currentBoard: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			if (typeof nextBoard === "function") {
				currentBoard = nextBoard(currentBoard);
			} else {
				currentBoard = nextBoard;
			}
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-trash-model",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={currentBoard}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleResumeTaskSession("task-trash-model");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// After restore, disableTaskAutoReview is called via setBoard updater.
		// Verify model fields survived the restore flow.
		const reviewCards = currentBoard.columns.find((col) => col.id === "review")?.cards ?? [];
		const restoredTask = reviewCards.find((card) => card.id === "task-trash-model");
		expect(restoredTask).toBeDefined();
		expect(restoredTask?.clineSettings).toEqual({
			providerId: "my-provider",
			modelId: "my-model",
		});
		expect(restoredTask?.agentId).toBe("codex");
	});

	it("restores immediately instead of doing nothing when a programmatic card move is blocked", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			// Another card's drag animation is still running.
			tryProgrammaticCardMove: () => "blocked" as const,
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
		});

		const trashTask = createTask("task-blocked", "Blocked restore", 1);
		let currentBoard: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-blocked",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={currentBoard}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleResumeTaskSession("task-blocked");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// "blocked" must not bail out: the immediate path moves the card and starts
		// the session, which is the visible outcome the click promised.
		expect(ensureTaskWorkspace).toHaveBeenCalledTimes(1);
		expect(startTaskSession).toHaveBeenCalledTimes(1);
		expect(currentBoard.columns.find((column) => column.id === "review")?.cards.map((card) => card.id)).toEqual([
			"task-blocked",
		]);
		expect(currentBoard.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
		expect(notifyErrorMock).not.toHaveBeenCalled();
		expect(getTaskRestoreFailure("task-blocked")).toBeNull();
	});

	it("drops a stale phantom session summary and starts the restore in the ensured worktree", async () => {
		const snapshots: HookSnapshot[] = [];

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable" as const,
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
		});

		const trashTask = createTask("task-stale", "Stale restore", 1);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-stale-new",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const fetchTaskWorkspaceInfo = vi.fn(async () => ({
			taskId: "task-stale",
			path: "/tmp/task-stale-new",
			exists: true,
			baseRef: "main",
			branch: null,
			isDetached: true,
			headCommit: "abc123",
		}));
		const stopTaskSession = vi.fn(async (_taskId: string) => {});
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));
		// The shape from the incident: a phantom `running` summary (no pid) whose
		// workspace was deleted when the card was cleared to Done.
		const staleSummary = createSessionSummaryWithOverrides({
			taskId: "task-stale",
			state: "running",
			pid: null,
			workspacePath: "/tmp/deleted-worktree",
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					fetchTaskWorkspaceInfo={fetchTaskWorkspaceInfo}
					startTaskSession={startTaskSession}
					stopTaskSession={stopTaskSession}
					initialSessions={{ "task-stale": staleSummary }}
					onSnapshot={(snapshot) => {
						snapshots.push(snapshot);
					}}
				/>,
			);
		});

		const initialSnapshot = snapshots.at(-1);
		if (!initialSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}
		expect(initialSnapshot.sessions["task-stale"]).toEqual(staleSummary);

		await act(async () => {
			initialSnapshot.handleResumeTaskSession("task-stale");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// The stale summary is cleared before the session starts, so nothing resumes it.
		expect(stopTaskSession).toHaveBeenCalledWith("task-stale");
		expect(snapshots.at(-1)?.sessions["task-stale"]).toBeUndefined();
		// ...and the resumed session is pinned to the worktree `ensure` just created.
		expect(startTaskSession).toHaveBeenCalledWith(expect.objectContaining({ id: "task-stale" }), {
			resumeFromTrash: true,
			workspacePath: "/tmp/task-stale-new",
		});
	});

	it("fails visibly instead of starting a session when the restored worktree is missing", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable" as const,
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
		});

		const missingTask = createTask("task-missing-worktree", "Missing worktree", 1);
		let currentBoard: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [missingTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-missing-worktree",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const fetchTaskWorkspaceInfo = vi.fn(async () => ({
			taskId: "task-missing-worktree",
			path: "/tmp/task-missing-worktree",
			exists: false,
			baseRef: "main",
			branch: null,
			isDetached: true,
			headCommit: null,
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={currentBoard}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					fetchTaskWorkspaceInfo={fetchTaskWorkspaceInfo}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleResumeTaskSession("task-missing-worktree");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// No session in a directory that is not there...
		expect(startTaskSession).not.toHaveBeenCalled();
		expect(notifyErrorMock).toHaveBeenCalledWith(expect.stringContaining("/tmp/task-missing-worktree"));
		// ...the card goes back to Done...
		expect(currentBoard.columns.find((column) => column.id === "review")?.cards).toEqual([]);
		expect(currentBoard.columns.find((column) => column.id === "trash")?.cards.map((card) => card.id)).toEqual([
			"task-missing-worktree",
		]);
		// ...and the reason stays on the card instead of only in a toast.
		const failure = getTaskRestoreFailure("task-missing-worktree");
		expect(failure?.reason).toContain("/tmp/task-missing-worktree");
		expect(failure?.columnId).toBe("trash");
		expect(failure?.targetColumnId).toBe("review");
	});

	it("allows opening a completed task from the Done column", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const trashTask = createTask("task-trash", "Trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setSelectedTaskId = vi.fn<Dispatch<SetStateAction<string | null>>>();

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={() => board}
					ensureTaskWorkspace={async () => ({ ok: true as const })}
					startTaskSession={async () => ({ ok: true as const })}
					setSelectedTaskIdOverride={setSelectedTaskId}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleCardSelect("task-trash");
		});

		expect(setSelectedTaskId).toHaveBeenCalledWith("task-trash");
	});

	it("bounds clear-trash cleanup concurrency while still cleaning up every task", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });

		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const trashTaskCount = 25;
		const trashTasks = Array.from({ length: trashTaskCount }, (_, index) =>
			createTask(`task-trash-${index}`, `Trash task ${index}`, index + 1),
		);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: trashTasks },
			],
			dependencies: [],
		};

		// Track how many per-task cleanup chains (stop -> cleanup) run at once.
		let inFlight = 0;
		let maxInFlight = 0;
		const stopTaskSession = vi.fn(async (_taskId: string) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Promise.resolve();
		});
		const cleanupRetainedWorktree = vi.fn(async (_taskId: string, _options?: { confirmDirty?: boolean }) => {
			await Promise.resolve();
			inFlight -= 1;
			return null;
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={() => board}
					ensureTaskWorkspace={async () => ({ ok: true as const })}
					startTaskSession={async () => ({ ok: true as const })}
					stopTaskSession={stopTaskSession}
					cleanupRetainedWorktree={cleanupRetainedWorktree}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleConfirmClearTrash();
		});

		expect(stopTaskSession).toHaveBeenCalledTimes(trashTaskCount);
		expect(cleanupRetainedWorktree).toHaveBeenCalledTimes(trashTaskCount);
		expect(maxInFlight).toBeGreaterThan(0);
		expect(maxInFlight).toBeLessThanOrEqual(4);
		for (const task of trashTasks) {
			expect(stopTaskSession).toHaveBeenCalledWith(task.id);
			expect(cleanupRetainedWorktree).toHaveBeenCalledWith(task.id, { confirmDirty: true });
		}
	});

	it("leaves an interrupted card in its column instead of moving it to Done", async () => {
		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });
		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const reviewTask = createTask("task-interrupted", "Interrupted task", 1);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [reviewTask] },
				{ id: "trash", title: "Done", cards: [] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {});
		const stopTaskSession = vi.fn(NOOP_STOP_SESSION);
		const cleanupTaskWorkspace = vi.fn(NOOP_CLEANUP_WORKSPACE);

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={vi.fn(async () => ({ ok: true as const }))}
					startTaskSession={vi.fn(async () => ({ ok: true as const }))}
					stopTaskSession={stopTaskSession}
					cleanupTaskWorkspace={cleanupTaskWorkspace}
					initialSessions={{
						"task-interrupted": {
							taskId: "task-interrupted",
							state: "interrupted",
							agentId: "cline",
							workspacePath: "/tmp/task-interrupted",
							pid: null,
							startedAt: 1,
							updatedAt: 2,
							lastOutputAt: 1,
							reviewReason: "interrupted",
							exitCode: null,
							lastHookAt: null,
							latestHookActivity: null,
							interruption: {
								interruptedAt: 2,
								cause: "runtime_restart",
								previousState: "running",
								worktreeRetained: true,
							},
						},
					}}
				/>,
			);
		});

		// Moving the card to Done is what used to delete the worktree. Apply the
		// effect's own board update: the interrupted card must still be in review.
		const lastUpdater = setBoard.mock.calls.at(-1)?.[0];
		const nextBoard = typeof lastUpdater === "function" ? lastUpdater(board) : lastUpdater;
		expect(nextBoard?.columns.find((column) => column.id === "review")?.cards.map((card) => card.id)).toEqual([
			"task-interrupted",
		]);
		expect(nextBoard?.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
		expect(stopTaskSession).not.toHaveBeenCalled();
		expect(cleanupTaskWorkspace).not.toHaveBeenCalled();
	});

	it("keeps the handlers it passes to cards stable when the board changes", async () => {
		useProgrammaticCardMovesMock.mockReturnValue({
			...MOCK_PROGRAMMATIC_CARD_MOVES,
			tryProgrammaticCardMove: () => "unavailable" as const,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {});
		const ensureTaskWorkspace = vi.fn(async () => ({ ok: true as const }));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));
		const snapshots: HookSnapshot[] = [];
		const renderHarness = async (board: BoardData): Promise<void> => {
			await act(async () => {
				root.render(
					<HookHarness
						board={board}
						setBoard={setBoard}
						ensureTaskWorkspace={ensureTaskWorkspace}
						startTaskSession={startTaskSession}
						onSnapshot={(snapshot) => {
							snapshots.push(snapshot);
						}}
					/>,
				);
			});
		};

		await renderHarness(createBoard());
		const firstSnapshot = snapshots.at(-1);
		if (!firstSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await renderHarness(updateTaskTitle(createBoard(), "task-1", "Renamed task").board);
		expect(snapshots.length).toBeGreaterThan(1);

		for (const snapshot of snapshots) {
			expect(snapshot.handleStartTask).toBe(firstSnapshot.handleStartTask);
			expect(snapshot.handleStartAllBacklogTasks).toBe(firstSnapshot.handleStartAllBacklogTasks);
			expect(snapshot.handleCardSelect).toBe(firstSnapshot.handleCardSelect);
			expect(snapshot.handleMoveCardToTrash).toBe(firstSnapshot.handleMoveCardToTrash);
			expect(snapshot.handleResumeTaskSession).toBe(firstSnapshot.handleResumeTaskSession);
		}
	});

	it("starts the task without the animation when the dnd system never frees up", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const tryProgrammaticCardMove = vi.fn(() => "blocked" as const);
		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES, tryProgrammaticCardMove });
		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const board = createBoard();
		const backlogCard = board.columns[0]?.cards[0];
		if (!backlogCard) {
			throw new Error("Expected a backlog task.");
		}
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {})}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
			await flushMicrotasks();
		});

		// The retry budget is bounded, and giving up on the animation must not
		// drop the start the user asked for.
		expect(tryProgrammaticCardMove).toHaveBeenCalledTimes(MAX_PROGRAMMATIC_CARD_MOVE_RETRIES + 1);
		expect(startTaskSession).toHaveBeenCalledWith(backlogCard);
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("stayed busy") }),
		);
	});

	it("starts the task without the animation when the drop never lands", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		useProgrammaticCardMovesMock.mockReturnValue({
			...MOCK_PROGRAMMATIC_CARD_MOVES,
			tryProgrammaticCardMove: () => "started" as const,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const board = createBoard();
		const backlogCard = board.columns[0]?.cards[0];
		if (!backlogCard) {
			throw new Error("Expected a backlog task.");
		}
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {})}
					ensureTaskWorkspace={vi.fn(async () => ({ ok: true as const }))}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
			await flushMicrotasks();
		});
		expect(startTaskSession).not.toHaveBeenCalled();

		// No drag end arrives, so the watchdog has to take over.
		await act(async () => {
			vi.advanceTimersByTime(PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS);
			await flushMicrotasks();
		});

		expect(startTaskSession).toHaveBeenCalledTimes(1);
		expect(startTaskSession).toHaveBeenCalledWith(backlogCard);
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("timed out") }),
		);
	});

	it("explains why a start on a card that is not in the backlog did nothing", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		useProgrammaticCardMovesMock.mockReturnValue({ ...MOCK_PROGRAMMATIC_CARD_MOVES });
		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [createTask("task-1", "Running task", 1)] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
			dependencies: [],
		};
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {})}
					ensureTaskWorkspace={vi.fn(async () => ({ ok: true as const }))}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
			await flushMicrotasks();
		});

		expect(startTaskSession).not.toHaveBeenCalled();
		expect(showAppToastMock).toHaveBeenCalledWith(
			expect.objectContaining({ message: "This task is already in progress, so it was not started again." }),
		);
	});

	it("does not start a task whose session the runtime already started", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		useProgrammaticCardMovesMock.mockReturnValue({
			...MOCK_PROGRAMMATIC_CARD_MOVES,
			tryProgrammaticCardMove: () => "unavailable" as const,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);
		const ensureTaskWorkspace = vi.fn(async () => ({ ok: true as const }));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));
		let currentBoard = createBoard();
		const setBoard: Dispatch<SetStateAction<BoardData>> = (nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		};

		await act(async () => {
			root.render(
				<HookHarness
					board={currentBoard}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					sessionsOverride={{ "task-1": createSessionSummary("task-1", "awaiting_review") }}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
			await flushMicrotasks();
		});

		// Starting again would restart the agent the runtime already created, but
		// the card still has to agree with the session: the click moves it to the
		// column that session belongs to (awaiting_review -> review).
		expect(ensureTaskWorkspace).not.toHaveBeenCalled();
		expect(startTaskSession).not.toHaveBeenCalled();
		expect(columnIdOf(currentBoard, "task-1")).toBe("review");
	});

	it("only rolls the optimistic start back while no session owns the card", async () => {
		const runFailingStartScenario = async (
			sessionStartedWhileParked: RuntimeTaskSessionSummary["state"] | null,
		): Promise<BoardData> => {
			useProgrammaticCardMovesMock.mockReturnValue({
				...MOCK_PROGRAMMATIC_CARD_MOVES,
				tryProgrammaticCardMove: () => "unavailable" as const,
			});
			useLinkedBacklogTaskActionsMock.mockReturnValue(LINKED_TASK_ACTIONS);

			let currentBoard = createBoard();
			const setBoard: Dispatch<SetStateAction<BoardData>> = (nextBoard) => {
				currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
			};
			let releaseWorktreeSetup: () => void = () => {};
			const worktreeSetupGate = new Promise<void>((resolve) => {
				releaseWorktreeSetup = resolve;
			});
			const ensureTaskWorkspace = vi.fn(async () => {
				await worktreeSetupGate;
				return { ok: false as const, message: "Worktree setup failed." };
			});
			const backlogCard = currentBoard.columns[0]?.cards[0];
			if (!backlogCard) {
				throw new Error("Expected a backlog task.");
			}

			let snapshot: HookSnapshot | null = null;
			const renderHarness = async (sessions: Record<string, RuntimeTaskSessionSummary>): Promise<void> => {
				await act(async () => {
					root.render(
						<HookHarness
							board={currentBoard}
							setBoard={setBoard}
							ensureTaskWorkspace={ensureTaskWorkspace}
							startTaskSession={vi.fn(async () => ({ ok: true as const }))}
							// An open detail view selects the immediate start path, which is the
							// one that moves the card optimistically.
							selectedCard={{ card: backlogCard, column: { id: "backlog" } }}
							sessionsOverride={sessions}
							onSnapshot={(nextSnapshot) => {
								snapshot = nextSnapshot;
							}}
						/>,
					);
				});
			};

			await renderHarness({});
			if (!snapshot) {
				throw new Error("Expected a hook snapshot.");
			}

			await act(async () => {
				snapshot!.handleStartTask("task-1");
				await flushMicrotasks();
			});
			expect(columnIdOf(currentBoard, "task-1")).toBe("in_progress");

			// The runtime may start the same task by another path (a linked
			// prerequisite completing, another viewer) while this start is parked.
			await renderHarness(
				sessionStartedWhileParked ? { "task-1": createSessionSummary("task-1", sessionStartedWhileParked) } : {},
			);

			await act(async () => {
				releaseWorktreeSetup();
				await flushMicrotasks();
			});

			expect(notifyErrorMock).toHaveBeenCalledWith("Worktree setup failed.");
			return currentBoard;
		};

		// Rolling this card back to backlog is what left e2877/be604 sitting in
		// backlog with a live session and no card in the in-progress column.
		expect(columnIdOf(await runFailingStartScenario("running"), "task-1")).toBe("in_progress");

		// A genuine failure with no session still reverts the optimistic move.
		expect(columnIdOf(await runFailingStartScenario(null), "task-1")).toBe("backlog");
	});
});

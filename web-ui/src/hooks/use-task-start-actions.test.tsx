import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatStartAllQueueMessage, getBacklogStartPlan, useTaskStartActions } from "@/hooks/use-task-start-actions";
import type { BoardCard, BoardData, BoardDependency } from "@/types";

const showAppToastMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/app-toaster", () => ({
	showAppToast: showAppToastMock,
}));

function createCard(id: string, prompt = "Do something"): BoardCard {
	return {
		id,
		title: prompt,
		prompt,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
}

function createBoard({
	backlogCards,
	dependencies = [],
	inProgressCards = [],
}: {
	backlogCards: BoardCard[];
	dependencies?: BoardDependency[];
	inProgressCards?: BoardCard[];
}): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: backlogCards },
			{ id: "in_progress", title: "In Progress", cards: inProgressCards },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies,
	};
}

describe("getBacklogStartPlan", () => {
	it("starts every backlog task when there are no dependencies", () => {
		const board = createBoard({ backlogCards: [createCard("task-1"), createCard("task-2"), createCard("task-3")] });
		expect(getBacklogStartPlan(board)).toEqual({
			startableTaskIds: ["task-1", "task-2", "task-3"],
			waitingOnDependencyTaskIds: [],
		});
	});

	it("has nothing to do when the backlog is empty", () => {
		const board = createBoard({ backlogCards: [] });
		expect(getBacklogStartPlan(board)).toEqual({ startableTaskIds: [], waitingOnDependencyTaskIds: [] });
	});

	it("skips a dependent whose prerequisite is also in the backlog", () => {
		const board = createBoard({
			backlogCards: [createCard("task-a"), createCard("task-b")],
			dependencies: [{ id: "dep-1", fromTaskId: "task-a", toTaskId: "task-b", createdAt: 1 }],
		});
		expect(getBacklogStartPlan(board)).toEqual({
			startableTaskIds: ["task-b"],
			waitingOnDependencyTaskIds: ["task-a"],
		});
	});

	it("skips a dependent whose prerequisite is in progress", () => {
		const board = createBoard({
			backlogCards: [createCard("task-a")],
			dependencies: [{ id: "dep-1", fromTaskId: "task-a", toTaskId: "task-b", createdAt: 1 }],
			inProgressCards: [createCard("task-b")],
		});
		expect(getBacklogStartPlan(board)).toEqual({
			startableTaskIds: [],
			waitingOnDependencyTaskIds: ["task-a"],
		});
	});

	it("checks every prerequisite, not only the first one", () => {
		const board = createBoard({
			backlogCards: [createCard("task-a")],
			dependencies: [
				{ id: "dep-1", fromTaskId: "task-a", toTaskId: "done-task", createdAt: 1 },
				{ id: "dep-2", fromTaskId: "task-a", toTaskId: "running-task", createdAt: 2 },
			],
			inProgressCards: [createCard("running-task")],
		});
		expect(getBacklogStartPlan(board)).toEqual({
			startableTaskIds: [],
			waitingOnDependencyTaskIds: ["task-a"],
		});
	});

	it("does not hold back a dependent whose prerequisite is in review", () => {
		const board = createBoard({
			backlogCards: [createCard("task-a")],
			dependencies: [{ id: "dep-1", fromTaskId: "task-a", toTaskId: "review-task", createdAt: 1 }],
		});
		// Review prerequisites are deliberately not blocking: the start queue only
		// holds a task back for prerequisites that still have to run.
		expect(getBacklogStartPlan(board)).toEqual({
			startableTaskIds: ["task-a"],
			waitingOnDependencyTaskIds: [],
		});
	});
});

interface HookSnapshot {
	handleStartTaskFromBoard: (taskId: string) => void;
	handleStartAllBacklogTasksFromBoard: () => void;
}

function HookHarness({
	board,
	onSnapshot,
	handleStartTask,
	handleStartAllBacklogTasks,
}: {
	board: BoardData;
	onSnapshot: (snapshot: HookSnapshot) => void;
	handleStartTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
}): null {
	const actions = useTaskStartActions({
		board,
		handleCreateTask: () => null,
		handleCreateTasks: () => [],
		handleStartTask,
		handleStartAllBacklogTasks,
		setSelectedTaskId: () => {},
	});

	useEffect(() => {
		onSnapshot({
			handleStartTaskFromBoard: actions.handleStartTaskFromBoard,
			handleStartAllBacklogTasksFromBoard: actions.handleStartAllBacklogTasksFromBoard,
		});
	}, [actions.handleStartAllBacklogTasksFromBoard, actions.handleStartTaskFromBoard, onSnapshot]);

	return null;
}

describe("useTaskStartActions start feedback", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		showAppToastMock.mockReset();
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
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function toastMessages(): string[] {
		return showAppToastMock.mock.calls.map((call) => (call[0] as { message: string }).message);
	}

	async function renderHarness({
		board,
		handleStartTask = vi.fn(),
		handleStartAllBacklogTasks = vi.fn(),
	}: {
		board: BoardData;
		handleStartTask?: (taskId: string) => void;
		handleStartAllBacklogTasks?: (taskIds?: string[]) => void;
	}): Promise<HookSnapshot> {
		let snapshot: HookSnapshot | null = null;
		const onSnapshot = (next: HookSnapshot) => {
			snapshot = next;
		};
		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					onSnapshot={onSnapshot}
					handleStartTask={handleStartTask}
					handleStartAllBacklogTasks={handleStartAllBacklogTasks}
				/>,
			);
		});
		if (snapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		return snapshot;
	}

	it("reports how many dependents Start all skipped", async () => {
		const handleStartAllBacklogTasks = vi.fn();
		const board = createBoard({
			backlogCards: [createCard("task-1"), createCard("task-2"), createCard("task-waiting")],
			dependencies: [{ id: "dep-1", fromTaskId: "task-waiting", toTaskId: "task-running", createdAt: 1 }],
			inProgressCards: [createCard("task-running")],
		});
		const snapshot = await renderHarness({ board, handleStartAllBacklogTasks });

		await act(async () => {
			snapshot.handleStartAllBacklogTasksFromBoard();
		});

		expect(handleStartAllBacklogTasks).toHaveBeenCalledWith(["task-1", "task-2"]);
		expect(toastMessages()).toEqual(["Started 2 tasks · 1 waiting on dependencies"]);
	});

	it("reports the split when only the prerequisite is startable", async () => {
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		const board = createBoard({
			backlogCards: [createCard("task-waiting"), createCard("task-prerequisite")],
			dependencies: [{ id: "dep-1", fromTaskId: "task-waiting", toTaskId: "task-prerequisite", createdAt: 1 }],
		});
		const snapshot = await renderHarness({ board, handleStartTask, handleStartAllBacklogTasks });

		await act(async () => {
			snapshot.handleStartAllBacklogTasksFromBoard();
		});

		expect(handleStartTask).toHaveBeenCalledWith("task-prerequisite");
		expect(toastMessages()).toEqual(["Started 1 task · 1 waiting on dependencies"]);
	});

	it("reports that Start all started nothing", async () => {
		const handleStartTask = vi.fn();
		const handleStartAllBacklogTasks = vi.fn();
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [createCard("task-waiting")] },
				{ id: "in_progress", title: "In Progress", cards: [createCard("task-running")] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
			dependencies: [{ id: "dep-1", fromTaskId: "task-waiting", toTaskId: "task-running", createdAt: 1 }],
		};
		const snapshot = await renderHarness({ board, handleStartTask, handleStartAllBacklogTasks });

		await act(async () => {
			snapshot.handleStartAllBacklogTasksFromBoard();
		});

		expect(handleStartTask).not.toHaveBeenCalled();
		expect(handleStartAllBacklogTasks).not.toHaveBeenCalled();
		expect(toastMessages()).toEqual(["Nothing started · 1 waiting on dependencies"]);
	});

	it("stays quiet when Start all skipped nothing", async () => {
		const handleStartAllBacklogTasks = vi.fn();
		const board = createBoard({ backlogCards: [createCard("task-1"), createCard("task-2")] });
		const snapshot = await renderHarness({ board, handleStartAllBacklogTasks });

		await act(async () => {
			snapshot.handleStartAllBacklogTasksFromBoard();
		});

		expect(handleStartAllBacklogTasks).toHaveBeenCalledWith(["task-1", "task-2"]);
		expect(showAppToastMock).not.toHaveBeenCalled();
	});

	it("explains that starting a queued dependent pre-empts the auto-start", async () => {
		const handleStartTask = vi.fn();
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [createCard("task-waiting", "Add tests")] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [createCard("task-review", "Ship release")] },
				{ id: "trash", title: "Done", cards: [] },
			],
			dependencies: [{ id: "dep-1", fromTaskId: "task-waiting", toTaskId: "task-review", createdAt: 1 }],
		};
		const snapshot = await renderHarness({ board, handleStartTask });

		await act(async () => {
			snapshot.handleStartTaskFromBoard("task-waiting");
		});

		expect(handleStartTask).toHaveBeenCalledWith("task-waiting");
		expect(toastMessages()).toEqual(['Started now instead of when "Ship release" is marked done.']);
	});

	it("names the extra prerequisites of a multi-prerequisite task", async () => {
		const handleStartTask = vi.fn();
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [createCard("task-waiting", "Add tests")] },
				{
					id: "in_progress",
					title: "In Progress",
					cards: [createCard("task-running", "Ship release"), createCard("task-running-2", "Write docs")],
				},
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
			dependencies: [
				{ id: "dep-1", fromTaskId: "task-waiting", toTaskId: "task-running", createdAt: 1 },
				{ id: "dep-2", fromTaskId: "task-waiting", toTaskId: "task-running-2", createdAt: 2 },
			],
		};
		const snapshot = await renderHarness({ board, handleStartTask });

		await act(async () => {
			snapshot.handleStartTaskFromBoard("task-waiting");
		});

		expect(toastMessages()).toEqual(['Started now instead of when "Ship release" and 1 task are marked done.']);
	});

	it("does not explain anything for a task without prerequisites", async () => {
		const handleStartTask = vi.fn();
		const board = createBoard({ backlogCards: [createCard("task-1")] });
		const snapshot = await renderHarness({ board, handleStartTask });

		await act(async () => {
			snapshot.handleStartTaskFromBoard("task-1");
		});

		expect(handleStartTask).toHaveBeenCalledWith("task-1");
		expect(showAppToastMock).not.toHaveBeenCalled();
	});
});

describe("formatStartAllQueueMessage", () => {
	it("says nothing when nothing was queued", () => {
		expect(formatStartAllQueueMessage({ startedCount: 4, queuedCount: 0, limit: 10 })).toBeNull();
	});

	it("reports how many started and that the rest are queued", () => {
		const message = formatStartAllQueueMessage({ startedCount: 10, queuedCount: 4, limit: 10 });

		expect(message).toBe(
			"Started 10 tasks · 4 tasks queued: agent session limit of 10 reached. They start automatically as sessions finish.",
		);
	});

	it("does not claim a start when every card was queued", () => {
		const message = formatStartAllQueueMessage({ startedCount: 0, queuedCount: 3, limit: 2 });

		expect(message).toContain("Nothing started · 3 tasks queued");
		expect(message).toContain("agent session limit of 2 reached");
	});
});

import { describe, expect, it } from "vitest";

import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import { getLinkedTaskQueue, reuseUnchangedLinkedTaskQueue, type WaitingOnTask } from "@/utils/linked-task-queue";

const COLUMN_ORDER: BoardColumnId[] = ["backlog", "in_progress", "review", "trash"];

function createTask(id: string): BoardCard {
	return {
		id,
		title: id,
		prompt: id,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createBoard(input: {
	tasksByColumn: Partial<Record<BoardColumnId, string[]>>;
	dependencies?: Array<[fromTaskId: string, toTaskId: string]>;
}): BoardData {
	return {
		columns: COLUMN_ORDER.map((columnId) => ({
			id: columnId,
			title: columnId,
			cards: (input.tasksByColumn[columnId] ?? []).map(createTask),
		})),
		dependencies: (input.dependencies ?? []).map(([fromTaskId, toTaskId], index) => ({
			id: `dependency-${index}`,
			fromTaskId,
			toTaskId,
			createdAt: index,
		})),
	};
}

function taskIds(tasks: BoardCard[] | undefined): string[] {
	return (tasks ?? []).map((task) => task.id);
}

function waitingOnSummaries(tasks: WaitingOnTask[] | undefined): string[] {
	return (tasks ?? []).map((task) => `${task.card.id}:${task.columnId}`);
}

describe("getLinkedTaskQueue next-up direction", () => {
	it("queues backlog tasks behind a review task that gates them", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["task-b", "task-c"],
				review: ["task-a"],
			},
			dependencies: [
				["task-b", "task-a"],
				["task-c", "task-a"],
			],
		});

		const { nextUpTasksByTaskId } = getLinkedTaskQueue(board);

		expect(taskIds(nextUpTasksByTaskId.get("task-a"))).toEqual(["task-b", "task-c"]);
	});

	it("queues backlog tasks behind an in-progress task", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["task-b"],
				in_progress: ["task-a"],
			},
			dependencies: [["task-b", "task-a"]],
		});

		expect(taskIds(getLinkedTaskQueue(board).nextUpTasksByTaskId.get("task-a"))).toEqual(["task-b"]);
	});

	it("preserves backlog order rather than dependency creation order", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["task-c", "task-b"],
				review: ["task-a"],
			},
			dependencies: [
				["task-b", "task-a"],
				["task-c", "task-a"],
			],
		});

		expect(taskIds(getLinkedTaskQueue(board).nextUpTasksByTaskId.get("task-a"))).toEqual(["task-c", "task-b"]);
	});

	it("ignores links between two backlog tasks", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["task-a", "task-b"],
			},
			dependencies: [["task-b", "task-a"]],
		});

		expect(getLinkedTaskQueue(board).nextUpTasksByTaskId.size).toBe(0);
	});

	it("ignores links to done tasks and non-backlog waiting tasks", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["task-b"],
				in_progress: ["task-c"],
				review: ["task-a"],
				trash: ["task-d"],
			},
			dependencies: [
				["task-b", "task-d"],
				["task-c", "task-a"],
			],
		});

		expect(getLinkedTaskQueue(board).nextUpTasksByTaskId.size).toBe(0);
	});

	it("ignores dependencies that reference missing tasks", () => {
		const board = createBoard({
			tasksByColumn: {
				review: ["task-a"],
			},
			dependencies: [["missing-task", "task-a"]],
		});

		expect(getLinkedTaskQueue(board).nextUpTasksByTaskId.size).toBe(0);
	});

	it("attributes queued tasks to each gating task independently", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["task-b", "task-c"],
				review: ["task-a", "task-d"],
			},
			dependencies: [
				["task-b", "task-a"],
				["task-c", "task-d"],
			],
		});

		const { nextUpTasksByTaskId } = getLinkedTaskQueue(board);

		expect(taskIds(nextUpTasksByTaskId.get("task-a"))).toEqual(["task-b"]);
		expect(taskIds(nextUpTasksByTaskId.get("task-d"))).toEqual(["task-c"]);
	});
});

describe("getLinkedTaskQueue waiting-on direction", () => {
	it("reports the prerequisite queueing a backlog task, with its column", () => {
		// The reported case: a backlog task queued behind an in-progress task.
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
				in_progress: ["running-task"],
			},
			dependencies: [["waiting-task", "running-task"]],
		});

		const { waitingOnTasksByTaskId } = getLinkedTaskQueue(board);

		expect(waitingOnSummaries(waitingOnTasksByTaskId.get("waiting-task"))).toEqual(["running-task:in_progress"]);
		expect(waitingOnTasksByTaskId.has("running-task")).toBe(false);
	});

	it("states the column of a prerequisite in each blocking column", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-b", "waiting-i", "waiting-r", "backlog-prerequisite"],
				in_progress: ["in-progress-prerequisite"],
				review: ["review-prerequisite"],
			},
			dependencies: [
				["waiting-b", "backlog-prerequisite"],
				["waiting-i", "in-progress-prerequisite"],
				["waiting-r", "review-prerequisite"],
			],
		});

		const { waitingOnTasksByTaskId } = getLinkedTaskQueue(board);

		expect(waitingOnSummaries(waitingOnTasksByTaskId.get("waiting-b"))).toEqual(["backlog-prerequisite:backlog"]);
		expect(waitingOnSummaries(waitingOnTasksByTaskId.get("waiting-i"))).toEqual([
			"in-progress-prerequisite:in_progress",
		]);
		expect(waitingOnSummaries(waitingOnTasksByTaskId.get("waiting-r"))).toEqual(["review-prerequisite:review"]);
	});

	it("lists every unfinished prerequisite in dependency order", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task", "backlog-prerequisite"],
				review: ["review-prerequisite"],
			},
			dependencies: [
				["waiting-task", "backlog-prerequisite"],
				["waiting-task", "review-prerequisite"],
			],
		});

		const { waitingOnTasksByTaskId } = getLinkedTaskQueue(board);

		expect(waitingOnSummaries(waitingOnTasksByTaskId.get("waiting-task"))).toEqual([
			"backlog-prerequisite:backlog",
			"review-prerequisite:review",
		]);
	});

	it("ignores a prerequisite that was already marked done", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
				trash: ["done-prerequisite"],
			},
			dependencies: [["waiting-task", "done-prerequisite"]],
		});

		expect(getLinkedTaskQueue(board).waitingOnTasksByTaskId.size).toBe(0);
	});

	it("keeps only the still-blocking prerequisites of a task", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
				in_progress: ["running-prerequisite"],
				trash: ["done-prerequisite"],
			},
			dependencies: [
				["waiting-task", "done-prerequisite"],
				["waiting-task", "running-prerequisite"],
			],
		});

		expect(waitingOnSummaries(getLinkedTaskQueue(board).waitingOnTasksByTaskId.get("waiting-task"))).toEqual([
			"running-prerequisite:in_progress",
		]);
	});

	it("has no entries without dependencies", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
				in_progress: ["running-task"],
			},
		});

		const { nextUpTasksByTaskId, waitingOnTasksByTaskId } = getLinkedTaskQueue(board);

		expect(nextUpTasksByTaskId.size).toBe(0);
		expect(waitingOnTasksByTaskId.size).toBe(0);
	});

	it("only keys backlog tasks, because only they can be queued", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["backlog-task"],
				in_progress: ["running-task"],
				review: ["review-task"],
			},
			dependencies: [
				["backlog-task", "running-task"],
				["running-task", "review-task"],
			],
		});

		const { waitingOnTasksByTaskId } = getLinkedTaskQueue(board);

		expect([...waitingOnTasksByTaskId.keys()]).toEqual(["backlog-task"]);
		expect(waitingOnSummaries(waitingOnTasksByTaskId.get("backlog-task"))).toEqual(["running-task:in_progress"]);
	});

	it("ignores dependencies whose prerequisite is no longer on the board", () => {
		const board = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
			},
			dependencies: [["waiting-task", "missing-task"]],
		});

		expect(getLinkedTaskQueue(board).waitingOnTasksByTaskId.size).toBe(0);
	});
});

describe("reuseUnchangedLinkedTaskQueue", () => {
	function createQueueBoard(): BoardData {
		return createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
				review: ["gating-task"],
			},
			dependencies: [["waiting-task", "gating-task"]],
		});
	}

	it("keeps both list directions when the board is rebuilt unchanged", () => {
		const board = createQueueBoard();
		const previous = getLinkedTaskQueue(board);
		const rebuilt = getLinkedTaskQueue(board);

		// Fresh lists from the rebuilt board would look like changed props to a
		// memoized card, even though the queued and waited-on cards are the same.
		expect(rebuilt.nextUpTasksByTaskId.get("gating-task")).not.toBe(previous.nextUpTasksByTaskId.get("gating-task"));
		expect(rebuilt.waitingOnTasksByTaskId.get("waiting-task")).not.toBe(
			previous.waitingOnTasksByTaskId.get("waiting-task"),
		);

		const stable = reuseUnchangedLinkedTaskQueue(previous, rebuilt);

		expect(stable.nextUpTasksByTaskId.get("gating-task")).toBe(previous.nextUpTasksByTaskId.get("gating-task"));
		expect(stable.waitingOnTasksByTaskId.get("waiting-task")).toBe(
			previous.waitingOnTasksByTaskId.get("waiting-task"),
		);
	});

	it("replaces a list whose cards changed", () => {
		const board = createQueueBoard();
		const previous = getLinkedTaskQueue(board);
		// Renaming a queued task keeps it in the same place but gives it a new card
		// object, so the gating card has to re-render with the new title.
		const renamedBoard = createBoard({
			tasksByColumn: {
				backlog: ["waiting-task"],
				review: ["gating-task"],
			},
			dependencies: [["waiting-task", "gating-task"]],
		});
		const backlogCard = renamedBoard.columns[0]?.cards[0];
		if (!backlogCard) {
			throw new Error("Expected a backlog card.");
		}
		backlogCard.title = "Renamed";

		const next = reuseUnchangedLinkedTaskQueue(previous, getLinkedTaskQueue(renamedBoard));

		expect(next.nextUpTasksByTaskId.get("gating-task")).not.toBe(previous.nextUpTasksByTaskId.get("gating-task"));
		expect(taskIds(next.nextUpTasksByTaskId.get("gating-task"))).toEqual(["waiting-task"]);
	});
});

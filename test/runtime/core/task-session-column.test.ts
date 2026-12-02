import { describe, expect, it } from "vitest";

import type {
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionState,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import {
	applySessionColumnsToBoard,
	describeSessionColumnCorrection,
	findSessionColumnMismatch,
	resolveSessionColumnId,
} from "../../../src/core/task-session-column";

function createCard(taskId: string) {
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

function createSummary(taskId: string, state: RuntimeTaskSessionState): RuntimeTaskSessionSummary {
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

describe("resolveSessionColumnId", () => {
	it("pins only a live or awaiting-review session", () => {
		expect(resolveSessionColumnId("running")).toBe("in_progress");
		expect(resolveSessionColumnId("awaiting_review")).toBe("review");
		expect(resolveSessionColumnId("idle")).toBeNull();
		expect(resolveSessionColumnId("failed")).toBeNull();
		// Interruption is not completion: it never decides a column.
		expect(resolveSessionColumnId("interrupted")).toBeNull();
		expect(resolveSessionColumnId(null)).toBeNull();
	});
});

describe("applySessionColumnsToBoard", () => {
	it("moves a running card to in_progress and an awaiting-review card to review", () => {
		const board = createBoard({ backlog: ["running-task", "reviewing-task"] });
		const result = applySessionColumnsToBoard(board, {
			"running-task": createSummary("running-task", "running"),
			"reviewing-task": createSummary("reviewing-task", "awaiting_review"),
		});

		expect(findColumn(result.board, "in_progress")).toEqual(["running-task"]);
		expect(findColumn(result.board, "review")).toEqual(["reviewing-task"]);
		expect(findColumn(result.board, "backlog")).toEqual([]);
		expect(result.corrections).toEqual([
			{
				taskId: "running-task",
				requestedColumnId: "backlog",
				appliedColumnId: "in_progress",
				sessionState: "running",
			},
			{
				taskId: "reviewing-task",
				requestedColumnId: "backlog",
				appliedColumnId: "review",
				sessionState: "awaiting_review",
			},
		]);
	});

	it("leaves cards alone when no session pins their column", () => {
		const board = createBoard({ backlog: ["idle-task"], in_progress: ["interrupted-task"], review: ["failed-turn"] });
		const result = applySessionColumnsToBoard(board, {
			"idle-task": createSummary("idle-task", "idle"),
			"interrupted-task": createSummary("interrupted-task", "interrupted"),
			"failed-turn": createSummary("failed-turn", "failed"),
		});

		expect(result.board).toBe(board);
		expect(result.corrections).toEqual([]);
	});

	it("leaves an already-matching card (and a card with no session) untouched", () => {
		const board = createBoard({ in_progress: ["running-task"], review: ["reviewing-task"], backlog: ["no-session"] });
		const result = applySessionColumnsToBoard(board, {
			"running-task": createSummary("running-task", "running"),
			"reviewing-task": createSummary("reviewing-task", "awaiting_review"),
		});

		expect(result.board).toBe(board);
		expect(result.corrections).toEqual([]);
	});

	it("never pulls a card out of Done", () => {
		// Done runs the task cleanup (the worktree is deleted), so it is a terminal,
		// user-owned decision - a stale `running` summary must not resurrect it.
		const board = createBoard({ trash: ["trashed-while-running"] });
		const result = applySessionColumnsToBoard(board, {
			"trashed-while-running": createSummary("trashed-while-running", "running"),
		});

		expect(result.board).toBe(board);
		expect(findColumn(result.board, "trash")).toEqual(["trashed-while-running"]);
		expect(result.corrections).toEqual([]);
	});

	it("keeps a review card whose auto-review commit turn is running", () => {
		// The auto-review commit/PR turn runs while the card sits in review, and that
		// exact state has to survive a restart - it is the incident that once deleted
		// a worktree. Treating `running` in review as a contradiction would drag every
		// arming review card back to In Progress.
		const board = createBoard({ review: ["committing-task"] });
		const result = applySessionColumnsToBoard(board, {
			"committing-task": createSummary("committing-task", "running"),
		});

		expect(result.board).toBe(board);
		expect(findColumn(result.board, "review")).toEqual(["committing-task"]);
		expect(result.corrections).toEqual([]);
	});

	it("brings a running card forward out of review is not a repair, but out of backlog is", () => {
		const board = createBoard({ review: ["reviewing"], backlog: ["parked"] });
		const result = applySessionColumnsToBoard(board, {
			reviewing: createSummary("reviewing", "running"),
			parked: createSummary("parked", "running"),
		});

		expect(findColumn(result.board, "review")).toEqual(["reviewing"]);
		expect(findColumn(result.board, "in_progress")).toEqual(["parked"]);
		expect(result.corrections).toEqual([
			{
				taskId: "parked",
				requestedColumnId: "backlog",
				appliedColumnId: "in_progress",
				sessionState: "running",
			},
		]);
	});

	it("keeps the cards it does not move in their columns", () => {
		const board = createBoard({ backlog: ["stale", "waiting-on-dependency"], trash: ["finished"] });
		const result = applySessionColumnsToBoard(board, {
			stale: createSummary("stale", "awaiting_review"),
		});

		expect(findColumn(result.board, "review")).toEqual(["stale"]);
		expect(findColumn(result.board, "backlog")).toEqual(["waiting-on-dependency"]);
		expect(findColumn(result.board, "trash")).toEqual(["finished"]);
	});
});

describe("findSessionColumnMismatch", () => {
	it("reports the column the session implies only when the shown column disagrees", () => {
		expect(findSessionColumnMismatch({ columnId: "backlog", sessionState: "awaiting_review" })).toBe("review");
		expect(findSessionColumnMismatch({ columnId: "backlog", sessionState: "running" })).toBe("in_progress");
		expect(findSessionColumnMismatch({ columnId: "in_progress", sessionState: "running" })).toBeNull();
		expect(findSessionColumnMismatch({ columnId: "review", sessionState: "awaiting_review" })).toBeNull();
		// The auto-review commit turn runs while the card sits in review.
		expect(findSessionColumnMismatch({ columnId: "review", sessionState: "running" })).toBeNull();
		expect(findSessionColumnMismatch({ columnId: "backlog", sessionState: "idle" })).toBeNull();
		expect(findSessionColumnMismatch({ columnId: "backlog", sessionState: "interrupted" })).toBeNull();
		// Same Done exemption as the repair pass.
		expect(findSessionColumnMismatch({ columnId: "trash", sessionState: "awaiting_review" })).toBeNull();
	});
});

describe("describeSessionColumnCorrection", () => {
	it("names the task, the requested column, the applied column and the session state", () => {
		const message = describeSessionColumnCorrection({
			taskId: "e2877",
			requestedColumnId: "backlog",
			appliedColumnId: "review",
			sessionState: "awaiting_review",
		});

		expect(message).toContain('"e2877"');
		expect(message).toContain("Backlog");
		expect(message).toContain("Review");
		expect(message).toContain("awaiting_review");
	});
});

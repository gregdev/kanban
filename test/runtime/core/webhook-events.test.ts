import { describe, expect, it } from "vitest";

import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api-contract";
import { collectBoardWebhookEvents, collectSessionWebhookEvents } from "../../../src/core/webhook-events";

function createCard(id: string): RuntimeBoardCard {
	return {
		id,
		title: `Task ${id}`,
		prompt: `Prompt ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createBoard(columns: Record<"backlog" | "in_progress" | "review" | "trash", string[]>): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: columns.backlog.map(createCard) },
			{ id: "in_progress", title: "In Progress", cards: columns.in_progress.map(createCard) },
			{ id: "review", title: "Review", cards: columns.review.map(createCard) },
			{ id: "trash", title: "Done", cards: columns.trash.map(createCard) },
		],
		dependencies: [],
	};
}

const EMPTY = { backlog: [], in_progress: [], review: [], trash: [] };

describe("collectBoardWebhookEvents", () => {
	it("emits nothing for the first board read after a restart", () => {
		expect(
			collectBoardWebhookEvents({
				occurredAt: 10,
				workspacePath: "/repo",
				previousBoard: null,
				nextBoard: createBoard({ ...EMPTY, backlog: ["a"] }),
			}),
		).toEqual([]);
	});

	it("emits task.created for cards that were not there before", () => {
		const payloads = collectBoardWebhookEvents({
			occurredAt: 10,
			workspacePath: "/repo",
			previousBoard: createBoard(EMPTY),
			nextBoard: createBoard({ ...EMPTY, backlog: ["a"] }),
		});
		expect(payloads).toHaveLength(1);
		expect(payloads[0]).toMatchObject({
			event: "task.created",
			taskId: "a",
			data: { task: { id: "a", title: "Task a", column: "backlog", baseRef: "main" } },
		});
	});

	it("emits task.moved with both columns and task.completed when landing in Done", () => {
		const moved = collectBoardWebhookEvents({
			occurredAt: 10,
			workspacePath: "/repo",
			previousBoard: createBoard({ ...EMPTY, backlog: ["a"] }),
			nextBoard: createBoard({ ...EMPTY, review: ["a"] }),
		});
		expect(moved).toHaveLength(1);
		expect(moved[0]).toMatchObject({ event: "task.moved", data: { from: "backlog", to: "review" } });

		const completed = collectBoardWebhookEvents({
			occurredAt: 10,
			workspacePath: "/repo",
			previousBoard: createBoard({ ...EMPTY, review: ["a"] }),
			nextBoard: createBoard({ ...EMPTY, trash: ["a"] }),
		});
		expect(completed.map((payload) => payload.event)).toEqual(["task.moved", "task.completed"]);
		expect(completed[1]).toMatchObject({ event: "task.completed", data: { from: "review", to: "trash" } });
	});

	it("ignores cards that only changed title or stayed put", () => {
		const previousBoard = createBoard({ ...EMPTY, backlog: ["a"] });
		const nextBoard = createBoard({ ...EMPTY, backlog: ["a"] });
		nextBoard.columns[0].cards[0].title = "Renamed";
		expect(collectBoardWebhookEvents({ occurredAt: 10, workspacePath: "/repo", previousBoard, nextBoard })).toEqual(
			[],
		);
	});
});

describe("collectSessionWebhookEvents", () => {
	const base = {
		taskId: "task-1",
		agentId: "cline" as const,
		mode: "act" as const,
		reviewReason: null,
		exitCode: null,
	};

	it("emits session.started only on the transition into running", () => {
		expect(
			collectSessionWebhookEvents({
				occurredAt: 10,
				workspacePath: "/repo",
				previousState: "idle",
				next: { ...base, state: "running" },
			}).map((payload) => payload.event),
		).toEqual(["session.started"]);

		expect(
			collectSessionWebhookEvents({
				occurredAt: 10,
				workspacePath: "/repo",
				previousState: "running",
				next: { ...base, state: "running" },
			}),
		).toEqual([]);
	});

	it("emits session.finished when leaving running, carrying the reason", () => {
		const payloads = collectSessionWebhookEvents({
			occurredAt: 10,
			workspacePath: "/repo",
			previousState: "running",
			next: { ...base, state: "awaiting_review", reviewReason: "hook" },
		});
		expect(payloads).toHaveLength(1);
		expect(payloads[0]).toMatchObject({
			event: "session.finished",
			taskId: "task-1",
			data: { state: "awaiting_review", reviewReason: "hook" },
		});
	});

	it("does not report an idle-to-idle update", () => {
		expect(
			collectSessionWebhookEvents({
				occurredAt: 10,
				workspacePath: "/repo",
				previousState: "idle",
				next: { ...base, state: "idle" },
			}),
		).toEqual([]);
	});
});

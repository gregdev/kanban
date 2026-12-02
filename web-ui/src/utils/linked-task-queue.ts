import type { BoardCard, BoardColumnId, BoardData } from "@/types";

/** Columns where a gating task is already running, so its dependents auto-start once it is done. */
const AUTO_START_SOURCE_COLUMN_IDS: ReadonlySet<BoardColumnId> = new Set(["in_progress", "review"]);

/** Columns where a prerequisite still blocks its dependent, because it has not finished yet. */
const BLOCKING_COLUMN_IDS: ReadonlySet<BoardColumnId> = new Set(["backlog", "in_progress", "review"]);

/** A prerequisite a backlog task is still waiting on, together with the column it sits in. */
export interface WaitingOnTask {
	card: BoardCard;
	columnId: BoardColumnId;
}

export interface LinkedTaskQueue {
	/** Gating task id -> backlog tasks queued to start once it is marked done. */
	nextUpTasksByTaskId: Map<string, BoardCard[]>;
	/** Waiting backlog task id -> the prerequisites it is still waiting on. */
	waitingOnTasksByTaskId: Map<string, WaitingOnTask[]>;
}

function appendToMapValue<T>(map: Map<string, T[]>, key: string, value: T): void {
	const values = map.get(key);
	if (values) {
		values.push(value);
		return;
	}
	map.set(key, [value]);
}

/**
 * Derives both directions of the linked-task queue from a single pass over the
 * board:
 *
 * - `nextUpTasksByTaskId` is keyed by the gating task (the dependency
 *   `toTaskId`) and lists the backlog tasks that start once it is marked done.
 *   Only gating tasks that are already running (`in_progress`/`review`) can
 *   auto-start anything.
 * - `waitingOnTasksByTaskId` is keyed by the waiting backlog task (the
 *   dependency `fromTaskId`) and lists the prerequisites it is still waiting
 *   on. Every prerequisite that has not finished yet (`backlog`,
 *   `in_progress`, `review`) belongs here, because each one keeps the
 *   dependent from auto-starting.
 *
 * Backlog card order is preserved for the gating direction and dependency
 * order is preserved for the waiting direction, so the UI renders stably.
 */
export function getLinkedTaskQueue(board: BoardData): LinkedTaskQueue {
	const nextUpTasksByTaskId = new Map<string, BoardCard[]>();
	const waitingOnTasksByTaskId = new Map<string, WaitingOnTask[]>();
	const queue: LinkedTaskQueue = { nextUpTasksByTaskId, waitingOnTasksByTaskId };

	if (board.dependencies.length === 0) {
		return queue;
	}
	const backlogColumn = board.columns.find((column) => column.id === "backlog");
	if (!backlogColumn || backlogColumn.cards.length === 0) {
		return queue;
	}

	const cardByTaskId = new Map<string, BoardCard>();
	const columnIdByTaskId = new Map<string, BoardColumnId>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			cardByTaskId.set(card.id, card);
			columnIdByTaskId.set(card.id, column.id);
		}
	}

	const gatingTaskIdsByWaitingTaskId = new Map<string, string[]>();
	for (const dependency of board.dependencies) {
		appendToMapValue(gatingTaskIdsByWaitingTaskId, dependency.fromTaskId, dependency.toTaskId);
	}

	for (const waitingTask of backlogColumn.cards) {
		for (const gatingTaskId of gatingTaskIdsByWaitingTaskId.get(waitingTask.id) ?? []) {
			const gatingCard = cardByTaskId.get(gatingTaskId);
			const gatingColumnId = columnIdByTaskId.get(gatingTaskId);
			if (!gatingCard || !gatingColumnId) {
				continue;
			}
			if (AUTO_START_SOURCE_COLUMN_IDS.has(gatingColumnId)) {
				appendToMapValue(nextUpTasksByTaskId, gatingTaskId, waitingTask);
			}
			if (BLOCKING_COLUMN_IDS.has(gatingColumnId)) {
				appendToMapValue(waitingOnTasksByTaskId, waitingTask.id, {
					card: gatingCard,
					columnId: gatingColumnId,
				});
			}
		}
	}

	return queue;
}

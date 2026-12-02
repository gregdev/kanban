// Pure translation of runtime transitions into webhook payloads.
//
// The runtime state hub owns the two inputs these functions need (a workspace
// state update carries the board, and session summary updates carry state
// transitions), so board diffing lives here rather than inside
// `workspace.saveState`, which is on a hot path.
import type { RuntimeBoardCard, RuntimeBoardData } from "./api-contract";
import {
	buildSessionFinishedWebhookPayload,
	buildSessionStartedWebhookPayload,
	buildTaskCompletedWebhookPayload,
	buildTaskCreatedWebhookPayload,
	buildTaskMovedWebhookPayload,
	type RuntimeWebhookPayload,
	type RuntimeWebhookSessionSnapshot,
	type RuntimeWebhookTaskSnapshot,
} from "./webhooks";

/** The column a card was moved into when it counts as completed. */
const COMPLETED_COLUMN_ID = "trash";

function toTaskSnapshot(card: RuntimeBoardCard, columnId: string): RuntimeWebhookTaskSnapshot {
	return {
		id: card.id,
		title: card.title ?? "",
		column: columnId,
		baseRef: card.baseRef,
	};
}

function indexBoardCards(board: RuntimeBoardData): Map<string, { columnId: string; card: RuntimeBoardCard }> {
	const index = new Map<string, { columnId: string; card: RuntimeBoardCard }>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			index.set(card.id, { columnId: column.id, card });
		}
	}
	return index;
}

/**
 * Card created/moved/completed events for one board update.
 *
 * Returns nothing when there is no previous board: the first read after a
 * runtime restart would otherwise report every existing card as created.
 */
export function collectBoardWebhookEvents(input: {
	occurredAt: number;
	workspacePath: string;
	previousBoard: RuntimeBoardData | null;
	nextBoard: RuntimeBoardData;
}): RuntimeWebhookPayload[] {
	if (!input.previousBoard) {
		return [];
	}
	const previousCards = indexBoardCards(input.previousBoard);
	const payloads: RuntimeWebhookPayload[] = [];
	for (const column of input.nextBoard.columns) {
		for (const card of column.cards) {
			const task = toTaskSnapshot(card, column.id);
			const previous = previousCards.get(card.id);
			if (!previous) {
				payloads.push(
					buildTaskCreatedWebhookPayload({
						occurredAt: input.occurredAt,
						workspacePath: input.workspacePath,
						task,
					}),
				);
				continue;
			}
			if (previous.columnId === column.id) {
				continue;
			}
			payloads.push(
				buildTaskMovedWebhookPayload({
					occurredAt: input.occurredAt,
					workspacePath: input.workspacePath,
					task,
					from: previous.columnId,
					to: column.id,
				}),
			);
			if (column.id === COMPLETED_COLUMN_ID) {
				payloads.push(
					buildTaskCompletedWebhookPayload({
						occurredAt: input.occurredAt,
						workspacePath: input.workspacePath,
						task,
						from: previous.columnId,
						to: column.id,
					}),
				);
			}
		}
	}
	return payloads;
}

/**
 * Session start/finish events for one summary transition. Only edges are
 * reported: summaries are re-emitted on every turn update, so anything else
 * would flood receivers.
 */
export function collectSessionWebhookEvents(input: {
	occurredAt: number;
	workspacePath: string;
	previousState: string | null;
	next: Omit<RuntimeWebhookSessionSnapshot, "previousState">;
}): RuntimeWebhookPayload[] {
	const session: RuntimeWebhookSessionSnapshot = {
		...input.next,
		previousState: input.previousState,
	};
	if (input.next.state === "running" && input.previousState !== "running") {
		return [
			buildSessionStartedWebhookPayload({
				occurredAt: input.occurredAt,
				workspacePath: input.workspacePath,
				session,
			}),
		];
	}
	if (input.previousState === "running" && input.next.state !== "running") {
		return [
			buildSessionFinishedWebhookPayload({
				occurredAt: input.occurredAt,
				workspacePath: input.workspacePath,
				session,
			}),
		];
	}
	return [];
}

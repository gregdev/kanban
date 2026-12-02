// Session-derived board columns.
//
// A card's column and its session summary both describe what the task is doing,
// but they live in two different files (`board.json` and `sessions.json`) with
// two different writers: the browser saves the board, the runtime owns the
// sessions. The board used to win by default, which is how task `e2877` ended up
// in backlog with an `awaiting_review` session after a linked-task auto-start:
// the start moved the card, then a later save carrying the pre-start card object
// replaced it, and nothing compared the two again.
//
// This module is the single mapping from a session state to the column it
// implies, plus the pure board pass that applies it. The runtime uses it when a
// save lands and when it reconciles at startup, and the web-ui uses it to mark a
// card whose shown column contradicts the session it already has.
//
// Scope is deliberately narrow: only a live (`running`) or `awaiting_review`
// session pins a card. `interrupted`, `failed` and `idle` never move anything -
// interruption is not completion, and once nothing is driving the task the
// column belongs to the user. Done is never overridden either, and Review is a
// legal home for a `running` session because that is the auto-review commit turn
// (see `isSessionColumnCompatible`).
import type {
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionState,
	RuntimeTaskSessionSummary,
} from "./api-contract";
import { moveTaskToColumn } from "./task-board-mutations";

/** The only two columns a live session pins a card to. */
export type SessionPinnedColumnId = Extract<RuntimeBoardColumnId, "in_progress" | "review">;

export const SESSION_PINNED_COLUMN_LABEL: Record<SessionPinnedColumnId, string> = {
	in_progress: "In Progress",
	review: "Review",
};

export const BOARD_COLUMN_LABEL: Record<RuntimeBoardColumnId, string> = {
	backlog: "Backlog",
	in_progress: "In Progress",
	review: "Review",
	trash: "Done",
};

/**
 * The column `state` implies, or `null` when the session does not pin a column.
 *
 * There is no separate "starting" state to map: a start is `running` from the
 * moment the runtime owns the session (`@clinebot/core` has no pre-run state and
 * a start that has not produced a summary yet is invisible to the board).
 */
export function resolveSessionColumnId(
	state: RuntimeTaskSessionState | null | undefined,
): SessionPinnedColumnId | null {
	switch (state) {
		case "running":
			return "in_progress";
		case "awaiting_review":
			return "review";
		default:
			return null;
	}
}

export interface SessionColumnCorrection {
	taskId: string;
	/** Column the board asked for, i.e. where the card actually was. */
	requestedColumnId: RuntimeBoardColumnId;
	/** Column the session implies, i.e. where the card now is. */
	appliedColumnId: SessionPinnedColumnId;
	sessionState: RuntimeTaskSessionState;
}

export interface ApplySessionColumnsResult {
	/** The same object as the input board when nothing contradicted a session. */
	board: RuntimeBoardData;
	corrections: SessionColumnCorrection[];
}

/**
 * Done is the one column a live session does not get to override.
 *
 * Reaching Done is a terminal, user-owned decision (or the auto-review
 * reconciler's evidence rule) and it runs the task cleanup, which deletes the
 * worktree. Pulling a card back out of Done because a stale `running` summary was
 * still around would resurrect a task whose work is gone - the same class of bug
 * that made interruption look like completion.
 */
function isColumnPinnedBySession(columnId: RuntimeBoardColumnId): boolean {
	return columnId !== "trash";
}

/**
 * Whether `columnId` can legitimately hold a session in `state`.
 *
 * The one column that can never hold a live session is `backlog`: a backlog card
 * means "not started", so any pinned session has to pull it out. That is the
 * invariant the stale-save bug violated (task `e2877` ran a whole turn in
 * backlog).
 *
 * `review` is deliberately compatible with `running`: the auto-review commit/PR
 * turn is sent to the session while the card sits in review, and that exact state
 * has to survive a restart - it is the incident that deleted a worktree once.
 * Treating it as a contradiction would yank every arming review card back to In
 * Progress on the next save.
 */
export function isSessionColumnCompatible(
	columnId: RuntimeBoardColumnId,
	state: RuntimeTaskSessionState | null | undefined,
): boolean {
	const impliedColumnId = resolveSessionColumnId(state);
	if (!impliedColumnId || !isColumnPinnedBySession(columnId)) {
		return true;
	}
	if (impliedColumnId === columnId) {
		return true;
	}
	return state === "running" && columnId === "review";
}

/**
 * Moves every card whose column contradicts its own session to the column the
 * session implies, and reports what it changed.
 *
 * Pure: it takes a board and a session record and returns the corrected board
 * plus one `SessionColumnCorrection` per moved card, so the runtime save path,
 * the startup reconciler and the tests all share one rule.
 */
export function applySessionColumnsToBoard(
	board: RuntimeBoardData,
	sessions: Readonly<Record<string, RuntimeTaskSessionSummary>>,
	now: number = Date.now(),
): ApplySessionColumnsResult {
	const corrections: SessionColumnCorrection[] = [];
	let nextBoard = board;
	// Iterate the input board so every card is examined exactly once, even after
	// it has already been moved on `nextBoard`.
	for (const column of board.columns) {
		if (!isColumnPinnedBySession(column.id)) {
			continue;
		}
		for (const card of column.cards) {
			const summary = sessions[card.id];
			const impliedColumnId = resolveSessionColumnId(summary?.state);
			if (!summary || !impliedColumnId || isSessionColumnCompatible(column.id, summary.state)) {
				continue;
			}
			const moved = moveTaskToColumn(nextBoard, card.id, impliedColumnId, now);
			if (!moved.moved) {
				continue;
			}
			nextBoard = moved.board;
			corrections.push({
				taskId: card.id,
				requestedColumnId: column.id,
				appliedColumnId: impliedColumnId,
				sessionState: summary.state,
			});
		}
	}
	return { board: nextBoard, corrections };
}

/**
 * The column a card should be in according to the session the client already
 * has, or `null` when the shown column agrees with it.
 *
 * Mirrors `applySessionColumnsToBoard` exactly (including the Done exemption) so
 * the board marker cannot disagree with the repair the runtime performs.
 */
export function findSessionColumnMismatch(input: {
	columnId: RuntimeBoardColumnId;
	sessionState: RuntimeTaskSessionState | null | undefined;
}): SessionPinnedColumnId | null {
	const impliedColumnId = resolveSessionColumnId(input.sessionState);
	if (!impliedColumnId || isSessionColumnCompatible(input.columnId, input.sessionState)) {
		return null;
	}
	return impliedColumnId;
}

/**
 * The single log line for a corrected card.
 *
 * A silent correction is how the original bug stayed invisible, so the line names
 * the task, the column the board asked for, the column that was applied and the
 * session state that decided it.
 */
export function describeSessionColumnCorrection(correction: SessionColumnCorrection): string {
	const requested = BOARD_COLUMN_LABEL[correction.requestedColumnId];
	const applied = BOARD_COLUMN_LABEL[correction.appliedColumnId];
	return `Task "${correction.taskId}" requested column ${requested} with session state "${correction.sessionState}"; applied column ${applied} so the card matches its session.`;
}

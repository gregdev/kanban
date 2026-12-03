import { resolveSessionColumnId } from "@runtime-task-session-column";

import type { RuntimeTaskSessionSummary, RuntimeTaskSessionState } from "@/runtime/types";
import type { BoardColumnId } from "@/types";

/**
 * Session states that already own the task.
 *
 * The runtime contract has no separate "starting" state - a start goes straight
 * to `running` - so `running` and `awaiting_review` are the whole set. `idle`,
 * `failed` and `interrupted` are at-rest states a start may proceed from (that
 * is exactly what resume does).
 *
 * Defined as "the session pins a column" rather than as its own list: a live
 * session is exactly a session that owns a column, and `task-session-column.ts`
 * is the one mapping of that (used here, by the runtime's board repair and by
 * the stale-card marker alike).
 */
export function isLiveTaskSessionState(state: RuntimeTaskSessionState | null | undefined): boolean {
	return resolveSessionColumnId(state) !== null;
}

export function getTaskSessionState(
	sessions: Record<string, RuntimeTaskSessionSummary>,
	taskId: string,
): RuntimeTaskSessionState | null {
	return sessions[taskId]?.state ?? null;
}

export function hasLiveTaskSession(sessions: Record<string, RuntimeTaskSessionSummary>, taskId: string): boolean {
	return isLiveTaskSessionState(getTaskSessionState(sessions, taskId));
}

/**
 * The optimistic backlog -> in_progress move exists only to stand in for the
 * start that is in flight, so it may only be reverted while no session owns the
 * task yet.
 *
 * A start flow parked earlier (an animation that stayed blocked, a slow
 * worktree setup) can outlive the runtime auto-starting the same card from a
 * linked prerequisite. Reverting then moves a task that is already running back
 * to backlog, which is exactly the inconsistency tasks e2877/be604 were left in:
 * card in backlog, session in awaiting_review, and no server-side error because
 * the server's own move had succeeded.
 */
export function shouldSkipTaskStartRollback(
	sessions: Record<string, RuntimeTaskSessionSummary>,
	taskId: string,
): boolean {
	return hasLiveTaskSession(sessions, taskId);
}

/**
 * Explains a start that will not happen, so no branch of the start path can end
 * silently. Returns `null` when the task already has a live session, which is a
 * visible outcome in its own right (the start is satisfied, not skipped).
 */
export function describeTaskStartSkipMessage(
	sessions: Record<string, RuntimeTaskSessionSummary>,
	taskId: string,
	columnId: BoardColumnId | null,
): string | null {
	if (hasLiveTaskSession(sessions, taskId)) {
		return null;
	}
	if (columnId === null) {
		return "This task is no longer on the board, so it was not started.";
	}
	switch (columnId) {
		case "backlog":
			return "The task is still in the backlog but the start did not go through. Try again.";
		case "in_progress":
			return "This task is already in progress, so it was not started again.";
		case "review":
			return "This task is already in review, so it was not started.";
		case "trash":
			return "This task is already done, so it was not started.";
	}
	return null;
}

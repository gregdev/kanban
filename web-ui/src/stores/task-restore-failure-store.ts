// Why a "Restore session in new worktree" click did not restore anything.
//
// A failed restore used to be a transient toast plus a card that snapped back to
// Done, which reads exactly like a dead button if the toast is missed. This keeps
// the reason attached to the task so the card can keep showing it until a later
// restore succeeds.
//
// Deliberately a store and not a board field: the board is written by
// `workspace.saveState`, so a UI-only reason would either be persisted as board
// data (and made permanent) or be clobbered by the next save. A tiny external
// store also keeps the reason off the memoized card's props.
import { useSyncExternalStore } from "react";

import type { BoardColumnId } from "@/types";

export interface TaskRestoreFailure {
	taskId: string;
	/** What stopped the restore, in the words the runtime gave us. */
	reason: string;
	/** Column the card is sitting in because the restore failed. */
	columnId: BoardColumnId;
	/** Column a successful restore would have moved the card to. */
	targetColumnId: BoardColumnId;
	/** `Date.now()` when the failure was recorded. */
	recordedAt: number;
}

type StoreListener = () => void;

let failuresByTaskId: Record<string, TaskRestoreFailure> = {};
const listeners = new Set<StoreListener>();

function emit(): void {
	for (const listener of listeners) {
		listener();
	}
}

function subscribe(listener: StoreListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function areFailuresEqual(left: TaskRestoreFailure | null, right: TaskRestoreFailure | null): boolean {
	if (left === right) {
		return true;
	}
	if (!left || !right) {
		return false;
	}
	return (
		left.taskId === right.taskId &&
		left.reason === right.reason &&
		left.columnId === right.columnId &&
		left.targetColumnId === right.targetColumnId &&
		left.recordedAt === right.recordedAt
	);
}

export function setTaskRestoreFailure(failure: TaskRestoreFailure): void {
	if (areFailuresEqual(failuresByTaskId[failure.taskId] ?? null, failure)) {
		return;
	}
	failuresByTaskId = {
		...failuresByTaskId,
		[failure.taskId]: failure,
	};
	emit();
}

export function clearTaskRestoreFailure(taskId: string): void {
	if (!(taskId in failuresByTaskId)) {
		return;
	}
	const { [taskId]: _removed, ...rest } = failuresByTaskId;
	failuresByTaskId = rest;
	emit();
}

export function getTaskRestoreFailure(taskId: string | null | undefined): TaskRestoreFailure | null {
	const normalizedTaskId = taskId?.trim();
	if (!normalizedTaskId) {
		return null;
	}
	return failuresByTaskId[normalizedTaskId] ?? null;
}

export function resetTaskRestoreFailures(): void {
	if (Object.keys(failuresByTaskId).length === 0) {
		return;
	}
	failuresByTaskId = {};
	emit();
}

export function useTaskRestoreFailure(taskId: string | null | undefined): TaskRestoreFailure | null {
	const normalizedTaskId = taskId?.trim() ?? "";
	return useSyncExternalStore(
		subscribe,
		() => getTaskRestoreFailure(normalizedTaskId),
		() => null,
	);
}

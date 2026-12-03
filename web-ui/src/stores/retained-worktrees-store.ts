// Client mirror of the server-owned "retained task worktree" list.
//
// The runtime decides which Done cards still have a worktree on disk (it owns
// the snapshot field). A tiny external store keeps that out of `BoardCard`'s
// props: cards are memoized, and threading a Set through every column would
// re-render all of them whenever the list changes. Actions also update it
// locally so "Clean up worktree" disappears immediately, before the next
// snapshot arrives.
import { useSyncExternalStore } from "react";

type StoreListener = () => void;

let retainedTaskIds: readonly string[] = [];
let retainedTaskIdSet: ReadonlySet<string> = new Set<string>();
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

function areSameIds(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) {
		return false;
	}
	return left.every((id, index) => id === right[index]);
}

function publish(nextIds: readonly string[]): void {
	retainedTaskIds = [...nextIds];
	retainedTaskIdSet = new Set(retainedTaskIds);
	emit();
}

/** Replaces the whole list from a workspace snapshot. */
export function setRetainedWorktreeTaskIds(nextIds: readonly string[]): void {
	const deduped = Array.from(new Set(nextIds));
	if (areSameIds(retainedTaskIds, deduped)) {
		return;
	}
	publish(deduped);
}

export function markTaskWorktreeRetained(taskId: string): void {
	if (retainedTaskIdSet.has(taskId)) {
		return;
	}
	publish([...retainedTaskIds, taskId]);
}

export function clearTaskWorktreeRetained(taskId: string): void {
	if (!retainedTaskIdSet.has(taskId)) {
		return;
	}
	publish(retainedTaskIds.filter((id) => id !== taskId));
}

export function resetRetainedWorktreeStore(): void {
	if (retainedTaskIds.length === 0) {
		return;
	}
	publish([]);
}

/** True when this Done card still has its worktree on disk. */
export function useIsTaskWorktreeRetained(taskId: string): boolean {
	return useSyncExternalStore(
		subscribe,
		() => retainedTaskIdSet.has(taskId),
		() => retainedTaskIdSet.has(taskId),
	);
}

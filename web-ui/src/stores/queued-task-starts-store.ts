// Client mirror of the server-owned "queued to start" list.
//
// The queue itself lives in the runtime (it survives restarts and is written by
// the sweeper, not the browser), so the UI only needs the ids to render a badge
// and a cancel action. A tiny external store keeps that out of the board card's
// props: cards are memoized, and threading a Set through every column would
// re-render all of them whenever the queue changes.
import { useSyncExternalStore } from "react";

type StoreListener = () => void;

let queuedTaskStartIds: readonly string[] = [];
let queuedTaskStartIdSet: ReadonlySet<string> = new Set<string>();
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

export function setQueuedTaskStartIds(nextIds: readonly string[]): void {
	if (areSameIds(queuedTaskStartIds, nextIds)) {
		return;
	}
	queuedTaskStartIds = [...nextIds];
	queuedTaskStartIdSet = new Set(queuedTaskStartIds);
	emit();
}

export function getQueuedTaskStartIds(): readonly string[] {
	return queuedTaskStartIds;
}

export function useQueuedTaskStartIds(): readonly string[] {
	return useSyncExternalStore(subscribe, getQueuedTaskStartIds, getQueuedTaskStartIds);
}

/** True when this task is waiting for a free agent-session slot. */
export function useIsTaskStartQueued(taskId: string): boolean {
	return useSyncExternalStore(
		subscribe,
		() => queuedTaskStartIdSet.has(taskId),
		() => queuedTaskStartIdSet.has(taskId),
	);
}

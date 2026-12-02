// Persisted "start this task as soon as a session slot frees" queue.
//
// Why a server-owned file instead of a card field: `workspace.saveState` writes
// the whole board from the browser, so anything the server stores on a card is
// one client round-trip away from being stripped or clobbered. This queue is
// written only by the runtime and read alongside the board/sessions files, which
// is why it also survives a restart for free.
//
// Entries are ordered by `enqueuedAt` (oldest first) and pruned by the
// configurable max age: the user asked for those tasks *now*, so a stale entry
// must not spawn an agent unattended hours later.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { lockedFileSystem } from "../fs/locked-file-system";
import { getWorkspaceDirectoryLockRequest, getWorkspaceDirectoryPath } from "./workspace-state";

export interface QueuedTaskStart {
	taskId: string;
	/** ms epoch; ordering key and expiry basis. */
	enqueuedAt: number;
}

interface QueuedTaskStartFileShape {
	entries?: Array<{ taskId?: unknown; enqueuedAt?: unknown }>;
}

const QUEUE_FILENAME = "queued-task-starts.json";

export function getWorkspaceTaskStartQueuePath(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), QUEUE_FILENAME);
}

function normalizeEntries(value: unknown): QueuedTaskStart[] {
	if (!value || typeof value !== "object") {
		return [];
	}
	const rawEntries = (value as QueuedTaskStartFileShape).entries;
	if (!Array.isArray(rawEntries)) {
		return [];
	}
	const byTaskId = new Map<string, QueuedTaskStart>();
	for (const entry of rawEntries) {
		const taskId = typeof entry?.taskId === "string" ? entry.taskId.trim() : "";
		const enqueuedAt = typeof entry?.enqueuedAt === "number" ? entry.enqueuedAt : Number.NaN;
		if (!taskId || !Number.isFinite(enqueuedAt)) {
			continue;
		}
		const existing = byTaskId.get(taskId);
		// Keep the oldest timestamp: the user's first click is the real intent.
		if (!existing || enqueuedAt < existing.enqueuedAt) {
			byTaskId.set(taskId, { taskId, enqueuedAt });
		}
	}
	return [...byTaskId.values()].sort(compareQueuedTaskStarts);
}

function compareQueuedTaskStarts(left: QueuedTaskStart, right: QueuedTaskStart): number {
	if (left.enqueuedAt !== right.enqueuedAt) {
		return left.enqueuedAt - right.enqueuedAt;
	}
	return left.taskId.localeCompare(right.taskId);
}

/** Reads the queue. A missing/corrupt file is an empty queue, never an error. */
export async function readQueuedTaskStarts(workspaceId: string): Promise<QueuedTaskStart[]> {
	try {
		const raw = await readFile(getWorkspaceTaskStartQueuePath(workspaceId), "utf8");
		return normalizeEntries(JSON.parse(raw) as unknown);
	} catch {
		return [];
	}
}

export function getQueuedTaskStartIdList(entries: readonly QueuedTaskStart[]): string[] {
	return entries.map((entry) => entry.taskId);
}

export function isQueuedTaskStartExpired(
	entry: QueuedTaskStart,
	maxAgeHours: number,
	now: number = Date.now(),
): boolean {
	const maxAgeMs = Math.max(0, maxAgeHours) * 60 * 60 * 1000;
	return now - entry.enqueuedAt > maxAgeMs;
}

/** Drops expired entries. Returns the kept entries (order preserved). */
export function pruneExpiredQueuedTaskStarts(
	entries: readonly QueuedTaskStart[],
	maxAgeHours: number,
	now: number = Date.now(),
): QueuedTaskStart[] {
	return entries.filter((entry) => !isQueuedTaskStartExpired(entry, maxAgeHours, now));
}

/** Appends `taskIds` that are not queued yet, keeping one entry per task. */
export function appendQueuedTaskStarts(
	entries: readonly QueuedTaskStart[],
	taskIds: readonly string[],
	now: number = Date.now(),
): QueuedTaskStart[] {
	const existing = new Set(entries.map((entry) => entry.taskId));
	const next = [...entries];
	for (const rawTaskId of taskIds) {
		const taskId = rawTaskId.trim();
		if (!taskId || existing.has(taskId)) {
			continue;
		}
		existing.add(taskId);
		next.push({ taskId, enqueuedAt: now });
	}
	return next.sort(compareQueuedTaskStarts);
}

export function removeQueuedTaskStarts(
	entries: readonly QueuedTaskStart[],
	taskIds: Iterable<string>,
): QueuedTaskStart[] {
	const removed = new Set(taskIds);
	return entries.filter((entry) => !removed.has(entry.taskId));
}

/**
 * Replaces the queue. Empty means "no file", so a drained queue leaves nothing
 * behind. Uses the workspace directory lock so a queue write cannot interleave
 * with a board/session save.
 */
export async function writeQueuedTaskStarts(
	workspaceId: string,
	entries: readonly QueuedTaskStart[],
): Promise<QueuedTaskStart[]> {
	const normalized = normalizeEntries({ entries });
	return await lockedFileSystem.withLock(getWorkspaceDirectoryLockRequest(workspaceId), async () => {
		const queuePath = getWorkspaceTaskStartQueuePath(workspaceId);
		if (normalized.length === 0) {
			await rm(queuePath, { force: true });
			return [];
		}
		await lockedFileSystem.writeJsonFileAtomic(queuePath, { entries: normalized }, { lock: null });
		return normalized;
	});
}

/** Appends tasks to the queue (dedup, oldest-first order). */
export async function enqueueQueuedTaskStarts(
	workspaceId: string,
	taskIds: readonly string[],
	now: number = Date.now(),
): Promise<QueuedTaskStart[]> {
	const current = await readQueuedTaskStarts(workspaceId);
	return await writeQueuedTaskStarts(workspaceId, appendQueuedTaskStarts(current, taskIds, now));
}

/** Removes tasks from the queue; returns the remaining entries. */
export async function dequeueQueuedTaskStarts(
	workspaceId: string,
	taskIds: Iterable<string>,
): Promise<QueuedTaskStart[]> {
	const current = await readQueuedTaskStarts(workspaceId);
	const next = removeQueuedTaskStarts(current, taskIds);
	if (next.length === current.length) {
		return current;
	}
	return await writeQueuedTaskStarts(workspaceId, next);
}

// Discovery and explicit cleanup for task worktrees kept on purpose.
//
// `keepTaskWorktreesOnDone` changes the Done transition from "delete the
// worktree" to "keep it so a reviewer can inspect it". Keeping it forever would
// let disk usage grow silently, so the kept worktrees are discoverable and can
// be removed later - one card at a time or all at once.
//
// Discovery deliberately stays a directory probe (`getTaskWorktreePresence`),
// never git: it runs on the startup path and on every state snapshot, and a
// missing worktree is normal. Removal goes through `deleteTaskWorktree`, the
// same helper the normal Done cleanup uses, so patch capture, the setup stamp
// and the cleanup of empty parent directories all keep working.

import type { RuntimeBoardData } from "../core/api-contract";
import { deleteTaskWorktree, getTaskWorktreePresence } from "./task-worktree";

export interface RetainedTaskWorktree {
	taskId: string;
	title: string;
	path: string;
}

export interface RetainedTaskWorktreeCleanupEntry {
	taskId: string;
	path: string;
}

export interface RetainedTaskWorktreeCleanupFailure extends RetainedTaskWorktreeCleanupEntry {
	error: string;
}

export interface CleanupRetainedTaskWorktreesResult {
	removed: RetainedTaskWorktreeCleanupEntry[];
	/** Refused because the worktree has uncommitted tracked changes. */
	dirty: RetainedTaskWorktreeCleanupEntry[];
	failed: RetainedTaskWorktreeCleanupFailure[];
}

function collectDoneTasks(board: RuntimeBoardData): Array<{ taskId: string; title: string }> {
	const doneColumn = board.columns.find((column) => column.id === "trash");
	return (doneColumn?.cards ?? []).map((card) => ({ taskId: card.id, title: card.title }));
}

/**
 * Done cards whose worktree still exists. A probe failure is treated as "not
 * retained" rather than failing the caller: startup reconciliation and the
 * state snapshot must never break because one directory was unreadable.
 */
export async function listRetainedTaskWorktrees(input: {
	repoPath: string;
	board: RuntimeBoardData;
}): Promise<RetainedTaskWorktree[]> {
	const candidates = collectDoneTasks(input.board);
	if (candidates.length === 0) {
		return [];
	}
	const retained = await Promise.all(
		candidates.map(async (candidate) => {
			const presence = await getTaskWorktreePresence({
				repoPath: input.repoPath,
				taskId: candidate.taskId,
			}).catch(() => null);
			if (!presence?.exists) {
				return null;
			}
			return {
				taskId: candidate.taskId,
				title: candidate.title,
				path: presence.path,
			} satisfies RetainedTaskWorktree;
		}),
	);
	return retained.filter((entry): entry is RetainedTaskWorktree => entry !== null);
}

/**
 * Removes every retained worktree for the given board.
 *
 * A worktree with uncommitted tracked changes is refused unless `confirmDirty`
 * is set, which only the explicit "remove anyway" confirmation passes. Runs
 * sequentially: these are git operations against one repository, and a burst
 * of them is exactly what makes a runtime unresponsive.
 */
export async function cleanupRetainedTaskWorktrees(input: {
	repoPath: string;
	board: RuntimeBoardData;
	confirmDirty?: boolean;
}): Promise<CleanupRetainedTaskWorktreesResult> {
	const result: CleanupRetainedTaskWorktreesResult = {
		removed: [],
		dirty: [],
		failed: [],
	};
	const retained = await listRetainedTaskWorktrees({ repoPath: input.repoPath, board: input.board });
	for (const worktree of retained) {
		const deleted = await deleteTaskWorktree({
			repoPath: input.repoPath,
			taskId: worktree.taskId,
			requireCleanWorktree: input.confirmDirty !== true,
		});
		const entry = { taskId: worktree.taskId, path: worktree.path };
		if (deleted.dirty) {
			result.dirty.push(entry);
			continue;
		}
		if (!deleted.ok) {
			result.failed.push({
				...entry,
				error: deleted.error ?? "Could not remove the task worktree.",
			});
			continue;
		}
		if (deleted.removed) {
			result.removed.push(entry);
		}
	}
	return result;
}

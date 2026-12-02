// Server-owned "start these tasks, queue what does not fit" service.
//
// "Start all" used to fan out one tRPC start per card from the browser, so the
// client had to guess what the global session cap would allow and the deferred
// cards were simply stranded in backlog. Now the server runs the batch: it
// starts what the cap allows, appends the rest to the persisted per-workspace
// queue, and reports both lists. The client moves only the started cards.
//
// The queue is drained by `sweepQueuedTaskStarts`, which runs whenever a session
// leaves `running` (a slot may have freed), after a board save, at startup, and
// after a settings save that raises the cap. Every start still goes through
// `startWorkspaceTaskSession`, so the capacity guard remains the only authority
// and a sweep can never over-start: it just gets refused and stops.
import type { RuntimeBoardCard, RuntimeBoardData, RuntimeTaskSessionSummary } from "../core/api-contract";
import { getTaskColumnId, moveTaskToColumn, updateTaskDependencies } from "../core/task-board-mutations";
import {
	dequeueQueuedTaskStarts,
	type QueuedTaskStart,
	readQueuedTaskStarts,
	writeQueuedTaskStarts,
} from "../state/workspace-task-start-queue";
import { mutateWorkspaceState } from "../state/workspace-state";

/** A queued entry is only started while its card is still waiting in backlog. */
export type QueuedTaskStartSkipReason = "missing_card" | "not_backlog" | "session_running" | "expired" | "start_failed";

export interface SkippedQueuedTaskStart {
	taskId: string;
	reason: QueuedTaskStartSkipReason;
	message: string;
}

export interface StartedQueuedTask {
	taskId: string;
}

export interface QueueSweepResult {
	started: StartedQueuedTask[];
	skipped: SkippedQueuedTaskStart[];
	/** Set when the sweep stopped because the cap refused the next entry. */
	stoppedAtCapacity: boolean;
}

export interface QueuedTaskStartWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface QueuedTaskStartSessionRequest {
	taskId: string;
	prompt: string;
	taskTitle?: string;
	startInPlanMode?: boolean;
	baseRef: string;
	agentId?: RuntimeBoardCard["agentId"];
	clineSettings?: RuntimeBoardCard["clineSettings"];
}

export interface QueuedTaskStartSessionResponse {
	ok: boolean;
	capacity?: unknown;
	error?: string;
	summary?: RuntimeTaskSessionSummary | null;
}

export interface QueuedTaskStartDependencies {
	/** Current board for a workspace. Must stay cheap (no git probes). */
	loadBoard: (scope: QueuedTaskStartWorkspaceScope) => Promise<RuntimeBoardData>;
	loadScopedRuntimeConfig: (scope: QueuedTaskStartWorkspaceScope) => Promise<{ queuedTaskStartMaxAgeHours: number }>;
	startTaskSession: (
		scope: QueuedTaskStartWorkspaceScope,
		request: QueuedTaskStartSessionRequest,
	) => Promise<QueuedTaskStartSessionResponse>;
	isTaskSessionRunning?: (scope: QueuedTaskStartWorkspaceScope, taskId: string) => boolean | Promise<boolean>;
	broadcastWorkspaceState: (scope: QueuedTaskStartWorkspaceScope) => void;
	warn: (message: string) => void;
	now?: () => number;
}

export function findQueuedTaskCard(board: RuntimeBoardData, taskId: string): RuntimeBoardCard | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return card;
		}
	}
	return null;
}

/**
 * Appends `taskIds` that could not start. Order is the caller's (the order the
 * user asked for them), and an entry keeps its first `enqueuedAt`, so a re-queue
 * cannot let a newer entry jump an older one.
 */
export async function enqueueDeferredTaskStarts(
	workspaceId: string,
	taskIds: readonly string[],
	now: number = Date.now(),
): Promise<QueuedTaskStart[]> {
	const current = await readQueuedTaskStarts(workspaceId);
	if (taskIds.length === 0) {
		return current;
	}
	const existing = new Set(current.map((entry) => entry.taskId));
	const appended = [...current];
	for (const taskId of taskIds) {
		const normalized = taskId.trim();
		if (!normalized || existing.has(normalized)) {
			continue;
		}
		existing.add(normalized);
		appended.push({ taskId: normalized, enqueuedAt: now });
	}
	return await writeQueuedTaskStarts(workspaceId, appended);
}

async function moveTaskToInProgress(workspacePath: string, taskId: string): Promise<boolean> {
	const response = await mutateWorkspaceState(workspacePath, (state) => {
		if (getTaskColumnId(state.board, taskId) !== "backlog") {
			return { board: state.board, value: false, save: false };
		}
		const moved = moveTaskToColumn(state.board, taskId, "in_progress");
		if (!moved.moved) {
			return { board: state.board, value: false, save: false };
		}
		return { board: updateTaskDependencies(moved.board), value: true };
	});
	return response.value;
}

/**
 * Starts one queued card from scratch. Used by the sweep, which may queue the
 * card again when the cap is still full.
 */
async function tryStartQueuedCard(
	deps: QueuedTaskStartDependencies,
	scope: QueuedTaskStartWorkspaceScope,
	card: RuntimeBoardCard,
): Promise<QueuedTaskStartSessionResponse> {
	return await deps.startTaskSession(scope, {
		taskId: card.id,
		prompt: card.prompt,
		taskTitle: card.title,
		startInPlanMode: card.startInPlanMode,
		baseRef: card.baseRef,
		agentId: card.agentId,
		clineSettings: card.clineSettings,
	});
}

/**
 * Tries to start queued entries, oldest first, across every workspace.
 *
 * One sweep is global on purpose: the cap is global, so the oldest queued intent
 * anywhere should win the next free slot. A capacity refusal stops the sweep
 * immediately (every later attempt would be refused too); any other failure
 * drops just that entry so it cannot wedge the queue behind it.
 */
export async function sweepQueuedTaskStarts(
	deps: QueuedTaskStartDependencies,
	workspaces: readonly QueuedTaskStartWorkspaceScope[],
): Promise<QueueSweepResult> {
	const result: QueueSweepResult = { started: [], skipped: [], stoppedAtCapacity: false };
	const now = deps.now?.() ?? Date.now();
	const pending: Array<{ scope: QueuedTaskStartWorkspaceScope; entry: QueuedTaskStart }> = [];

	for (const scope of workspaces) {
		let entries: QueuedTaskStart[];
		try {
			entries = await readQueuedTaskStarts(scope.workspaceId);
			if (entries.length === 0) {
				continue;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn(`Could not read queued task starts for ${scope.workspacePath}. ${message}`);
			continue;
		}

		let maxAgeHours: number;
		try {
			maxAgeHours = (await deps.loadScopedRuntimeConfig(scope)).queuedTaskStartMaxAgeHours;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn(`Could not read the runtime config for ${scope.workspacePath}. ${message}`);
			maxAgeHours = Number.POSITIVE_INFINITY;
		}

		const liveEntries: QueuedTaskStart[] = [];
		for (const entry of entries) {
			if (now - entry.enqueuedAt > maxAgeHours * 60 * 60 * 1000) {
				result.skipped.push({
					taskId: entry.taskId,
					reason: "expired",
					message: `Queued start for task "${entry.taskId}" expired and was dropped.`,
				});
				continue;
			}
			liveEntries.push(entry);
		}
		if (liveEntries.length !== entries.length) {
			await writeQueuedTaskStarts(scope.workspaceId, liveEntries).catch(() => undefined);
		}
		for (const entry of liveEntries) {
			pending.push({ scope, entry });
		}
	}

	if (pending.length === 0) {
		return result;
	}
	pending.sort((left, right) => {
		if (left.entry.enqueuedAt !== right.entry.enqueuedAt) {
			return left.entry.enqueuedAt - right.entry.enqueuedAt;
		}
		return left.entry.taskId.localeCompare(right.entry.taskId);
	});

	const boardByWorkspaceId = new Map<string, RuntimeBoardData>();
	for (const { scope, entry } of pending) {
		let board = boardByWorkspaceId.get(scope.workspaceId);
		if (!board) {
			try {
				board = await deps.loadBoard(scope);
				boardByWorkspaceId.set(scope.workspaceId, board);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.warn(`Could not read the board for ${scope.workspacePath}. ${message}`);
				continue;
			}
		}

		const card = findQueuedTaskCard(board, entry.taskId);
		if (!card) {
			await dequeueQueuedTaskStarts(scope.workspaceId, [entry.taskId]);
			result.skipped.push({
				taskId: entry.taskId,
				reason: "missing_card",
				message: `Queued task "${entry.taskId}" is no longer on the board.`,
			});
			continue;
		}
		if (getTaskColumnId(board, entry.taskId) !== "backlog") {
			// The user moved or started it themselves: their action wins.
			await dequeueQueuedTaskStarts(scope.workspaceId, [entry.taskId]);
			result.skipped.push({
				taskId: entry.taskId,
				reason: "not_backlog",
				message: `Queued task "${entry.taskId}" is no longer in backlog.`,
			});
			continue;
		}

		let response: QueuedTaskStartSessionResponse;
		try {
			response = await tryStartQueuedCard(deps, scope, card);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await dequeueQueuedTaskStarts(scope.workspaceId, [entry.taskId]);
			result.skipped.push({ taskId: entry.taskId, reason: "start_failed", message });
			deps.warn(`Could not start queued task "${entry.taskId}". ${message}`);
			continue;
		}

		if (!response.ok && response.capacity) {
			// Still full: keep this entry (and everything after it) queued.
			result.stoppedAtCapacity = true;
			break;
		}
		if (!response.ok || !response.summary) {
			const message = response.error ?? "Could not start the queued task.";
			await dequeueQueuedTaskStarts(scope.workspaceId, [entry.taskId]);
			result.skipped.push({ taskId: entry.taskId, reason: "start_failed", message });
			deps.warn(`Could not start queued task "${entry.taskId}". ${message}`);
			continue;
		}

		await dequeueQueuedTaskStarts(scope.workspaceId, [entry.taskId]);
		try {
			if (await moveTaskToInProgress(scope.workspacePath, entry.taskId)) {
				// The board changed, so later entries must re-read it.
				boardByWorkspaceId.delete(scope.workspaceId);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn(`Started queued task "${entry.taskId}" but could not move it to in_progress. ${message}`);
		}
		result.started.push({ taskId: entry.taskId });
		deps.broadcastWorkspaceState(scope);
	}

	return result;
}

export interface StartTaskSessionBatchDependencies extends QueuedTaskStartDependencies {
	/**
	 * Worktree preparation, run before the first start so the batch keeps the
	 * per-card worktree warning the single-start path shows.
	 */
	ensureWorktree: (
		scope: QueuedTaskStartWorkspaceScope,
		card: RuntimeBoardCard,
	) => Promise<{ ok: boolean; warning?: string; error?: string }>;
}

export interface StartTaskSessionBatchResult {
	started: Array<{ taskId: string; warning?: string }>;
	queued: string[];
	failed: Array<{ taskId: string; error: string }>;
	capacity?: { running: string[]; limit: number } | null;
}

/**
 * Runs "start these tasks" server-side, oldest request order preserved.
 *
 * Stops *starting* at the first capacity refusal and queues that task plus every
 * task after it - the user asked for all of them, so the tail is deferred intent,
 * not a failure. Cards that are no longer in backlog are ignored (someone else
 * already moved them), and non-capacity failures are reported per card.
 */
export async function startTaskSessionBatch(
	deps: StartTaskSessionBatchDependencies,
	scope: QueuedTaskStartWorkspaceScope,
	taskIds: readonly string[],
	now: number = Date.now(),
): Promise<StartTaskSessionBatchResult> {
	const result: StartTaskSessionBatchResult = { started: [], queued: [], failed: [] };
	const requestedTaskIds = [...new Set(taskIds.map((taskId) => taskId.trim()).filter(Boolean))];
	if (requestedTaskIds.length === 0) {
		return result;
	}

	const board = await deps.loadBoard(scope);
	const cards: RuntimeBoardCard[] = [];
	for (const taskId of requestedTaskIds) {
		const card = findQueuedTaskCard(board, taskId);
		if (!card || getTaskColumnId(board, taskId) !== "backlog") {
			// Not waiting in backlog any more: nothing to start, nothing to queue.
			continue;
		}
		cards.push(card);
	}
	if (cards.length === 0) {
		return result;
	}

	for (const [index, card] of cards.entries()) {
		const ensured = await deps.ensureWorktree(scope, card);
		if (!ensured.ok) {
			result.failed.push({ taskId: card.id, error: ensured.error ?? "Could not set up task workspace." });
			continue;
		}

		let response: QueuedTaskStartSessionResponse;
		try {
			response = await tryStartQueuedCard(deps, scope, card);
		} catch (error) {
			result.failed.push({
				taskId: card.id,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}

		if (!response.ok && response.capacity) {
			const remaining = cards.slice(index).map((candidate) => candidate.id);
			await enqueueDeferredTaskStarts(scope.workspaceId, remaining, now);
			result.queued.push(...remaining);
			result.capacity = response.capacity as { running: string[]; limit: number };
			break;
		}
		if (!response.ok || !response.summary) {
			result.failed.push({
				taskId: card.id,
				error: response.error ?? "Could not start task session.",
			});
			continue;
		}

		result.started.push({ taskId: card.id, ...(ensured.warning ? { warning: ensured.warning } : {}) });
	}

	return result;
}

/**
 * The queue surface the runtime API talks to. Implemented in `runtime-server.ts`
 * so the sweeper, the batch and the cancel action all share one instance.
 */
export interface RuntimeTaskStartQueue {
	startBatch(scope: QueuedTaskStartWorkspaceScope, taskIds: readonly string[]): Promise<StartTaskSessionBatchResult>;
	/** Queue a single task that hit the cap (explicit user start only). */
	enqueue(scope: QueuedTaskStartWorkspaceScope, taskId: string): Promise<void>;
	/** Explicit cancel; resolves with the remaining queue. */
	cancel(scope: QueuedTaskStartWorkspaceScope, taskId: string): Promise<string[]>;
	list(workspaceId: string): Promise<string[]>;
	/**
	 * Drops entries the board no longer has in backlog (the user moved,
	 * started or deleted them) and returns the remaining queue.
	 */
	syncWithBoard(scope: QueuedTaskStartWorkspaceScope, board: RuntimeBoardData): Promise<string[]>;
	sweepNow(): void;
}

import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import { findCardSelection } from "@/state/board-state";
import type { BoardData } from "@/types";
import { getLinkedTaskQueue, type WaitingOnTask } from "@/utils/linked-task-queue";
import { useLatestRef } from "@/utils/react-use";
import { getTaskDisplayTitle } from "@/utils/task-prompt";

interface UseTaskStartActionsInput {
	board: BoardData;
	handleCreateTask: (options?: { keepDialogOpen?: boolean }) => string | null;
	handleCreateTasks: (prompts: string[], options?: { keepDialogOpen?: boolean }) => string[];
	handleStartTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
}

export interface UseTaskStartActionsResult {
	handleCreateAndStartTask: (options?: { keepDialogOpen?: boolean }) => string | null;
	handleCreateAndStartTasks: (prompts: string[], options?: { keepDialogOpen?: boolean }) => string[];
	handleCreateStartAndOpenTask: (options?: { keepDialogOpen?: boolean }) => string | null;
	handleStartTaskFromBoard: (taskId: string) => void;
	handleStartAllBacklogTasksFromBoard: () => void;
}

export interface BacklogStartPlan {
	/** Backlog tasks whose prerequisites do not block them, so they can start now. */
	startableTaskIds: string[];
	/** Backlog tasks held back because a prerequisite is still in backlog or in progress. */
	waitingOnDependencyTaskIds: string[];
}

/**
 * Splits the backlog into the tasks "Start all" may start and the dependents it
 * has to skip. A prerequisite in backlog or in progress has not run yet, so
 * starting its dependent now would pre-empt the linked-task queue; a
 * prerequisite in review is about to be marked done and does not block.
 *
 * Every dependency of a card is checked, not just the first one: a task with two
 * prerequisites is only startable when none of them still blocks it.
 */
export function getBacklogStartPlan(board: BoardData): BacklogStartPlan {
	const backlogCards = board.columns.find((column) => column.id === "backlog")?.cards ?? [];
	const backlogTaskIds = new Set(backlogCards.map((card) => card.id));
	const inProgressTaskIds = new Set(
		board.columns.find((column) => column.id === "in_progress")?.cards.map((card) => card.id) ?? [],
	);
	const plan: BacklogStartPlan = { startableTaskIds: [], waitingOnDependencyTaskIds: [] };

	for (const card of backlogCards) {
		const isWaitingOnDependency = board.dependencies.some(
			(dependency) =>
				dependency.fromTaskId === card.id &&
				(backlogTaskIds.has(dependency.toTaskId) || inProgressTaskIds.has(dependency.toTaskId)),
		);
		if (isWaitingOnDependency) {
			plan.waitingOnDependencyTaskIds.push(card.id);
		} else {
			plan.startableTaskIds.push(card.id);
		}
	}

	return plan;
}

function formatTaskCount(count: number): string {
	return `${count} task${count === 1 ? "" : "s"}`;
}

/**
 * Explains a manual start that pre-empts the linked-task queue: the task would
 * otherwise have started automatically once its prerequisite was marked done.
 * Returns null when the task is not waiting on anything.
 */
export function formatDependencyPreemptedMessage(waitingOnTasks: WaitingOnTask[]): string | null {
	const primaryTask = waitingOnTasks[0];
	if (!primaryTask) {
		return null;
	}
	const primaryTitle = getTaskDisplayTitle(primaryTask.card);
	const otherTaskCount = waitingOnTasks.length - 1;
	if (otherTaskCount === 0) {
		return `Started now instead of when "${primaryTitle}" is marked done.`;
	}
	return `Started now instead of when "${primaryTitle}" and ${formatTaskCount(otherTaskCount)} are marked done.`;
}

/**
 * Reports the "Start all" split so skipped dependents are never silent.
 * Returns null when nothing was skipped.
 */
export function formatStartAllBacklogMessage({
	startedCount,
	waitingCount,
}: {
	startedCount: number;
	waitingCount: number;
}): string | null {
	if (waitingCount === 0) {
		return null;
	}
	const waiting = `${waitingCount} waiting on dependencies`;
	if (startedCount === 0) {
		return `Nothing started · ${waiting}`;
	}
	return `Started ${formatTaskCount(startedCount)} · ${waiting}`;
}

/**
 * Reports a "Start all" batch the global session cap cut short.
 *
 * The deferred cards are queued by the runtime and start on their own as
 * sessions finish, so the message must say that rather than telling the user to
 * start them by hand. Returns null when nothing was queued.
 */
export function formatStartAllQueueMessage({
	startedCount,
	queuedCount,
	limit,
}: {
	startedCount: number;
	queuedCount: number;
	limit: number;
}): string | null {
	if (queuedCount === 0) {
		return null;
	}
	const queued = `${formatTaskCount(queuedCount)} queued`;
	const reason = limit > 0 ? `agent session limit of ${limit} reached` : "agent session limit reached";
	const nextStep = "They start automatically as sessions finish.";
	if (startedCount === 0) {
		return `Nothing started · ${queued}: ${reason}. ${nextStep}`;
	}
	return `Started ${formatTaskCount(startedCount)} · ${queued}: ${reason}. ${nextStep}`;
}

export function useTaskStartActions({
	board,
	handleCreateTask,
	handleCreateTasks,
	handleStartTask,
	handleStartAllBacklogTasks,
	setSelectedTaskId,
}: UseTaskStartActionsInput): UseTaskStartActionsResult {
	const [pendingTaskStartAfterCreateIds, setPendingTaskStartAfterCreateIds] = useState<string[] | null>(null);
	// These handlers are card props, so they read the board from a ref: closing
	// over it would give every card a new `onStart` on each board change.
	const latestBoardRef = useLatestRef(board);

	const startBacklogTasks = useCallback(
		(taskIds: string[]) => {
			const backlogTaskIds = [...new Set(taskIds.filter((taskId) => taskId.trim().length > 0))].filter((taskId) => {
				const selection = findCardSelection(latestBoardRef.current, taskId);
				return selection?.column.id === "backlog";
			});

			if (backlogTaskIds.length === 0) {
				return;
			}

			if (backlogTaskIds.length === 1) {
				const firstTaskId = backlogTaskIds[0];
				if (!firstTaskId) {
					return;
				}
				handleStartTask(firstTaskId);
				return;
			}
			handleStartAllBacklogTasks(backlogTaskIds);
		},
		[handleStartAllBacklogTasks, handleStartTask, latestBoardRef],
	);

	const handleStartTaskFromBoard = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(latestBoardRef.current, taskId);
			if (!selection || selection.column.id !== "backlog") {
				handleStartTask(taskId);
				return;
			}
			// Starting a queued dependent by hand is legitimate, but it pre-empts
			// the auto-start and nothing else on screen says the task was waiting.
			const waitingOnTasks = getLinkedTaskQueue(latestBoardRef.current).waitingOnTasksByTaskId.get(taskId) ?? [];
			startBacklogTasks([taskId]);
			const message = formatDependencyPreemptedMessage(waitingOnTasks);
			if (message) {
				showAppToast({ message, timeout: 6000 });
			}
		},
		[handleStartTask, latestBoardRef, startBacklogTasks],
	);

	const handleStartAllBacklogTasksFromBoard = useCallback(() => {
		const plan = getBacklogStartPlan(latestBoardRef.current);
		if (plan.startableTaskIds.length > 0) {
			startBacklogTasks(plan.startableTaskIds);
		}
		const message = formatStartAllBacklogMessage({
			startedCount: plan.startableTaskIds.length,
			waitingCount: plan.waitingOnDependencyTaskIds.length,
		});
		if (message) {
			showAppToast({ message, timeout: 6000 });
		}
	}, [latestBoardRef, startBacklogTasks]);

	const handleCreateAndStartTask = useCallback(
		(options?: { keepDialogOpen?: boolean }): string | null => {
			const taskId = handleCreateTask(options);
			if (!taskId) {
				return null;
			}
			setPendingTaskStartAfterCreateIds([taskId]);
			return taskId;
		},
		[handleCreateTask],
	);

	const handleCreateAndStartTasks = useCallback(
		(prompts: string[], options?: { keepDialogOpen?: boolean }): string[] => {
			const taskIds = handleCreateTasks(prompts, options);
			if (taskIds.length === 0) {
				return [];
			}
			setPendingTaskStartAfterCreateIds(taskIds);
			return taskIds;
		},
		[handleCreateTasks],
	);

	const handleCreateStartAndOpenTask = useCallback(
		(options?: { keepDialogOpen?: boolean }): string | null => {
			const taskId = handleCreateTask(options);
			if (!taskId) {
				return null;
			}
			setPendingTaskStartAfterCreateIds([taskId]);
			if (!options?.keepDialogOpen) {
				setSelectedTaskId(taskId);
			}
			return taskId;
		},
		[handleCreateTask, setSelectedTaskId],
	);

	useEffect(() => {
		if (!pendingTaskStartAfterCreateIds || pendingTaskStartAfterCreateIds.length === 0) {
			return;
		}
		const allInBacklog = pendingTaskStartAfterCreateIds.every((taskId) => {
			const selection = findCardSelection(board, taskId);
			return selection?.column.id === "backlog";
		});
		if (!allInBacklog) {
			return;
		}
		startBacklogTasks(pendingTaskStartAfterCreateIds);
		setPendingTaskStartAfterCreateIds(null);
	}, [board, pendingTaskStartAfterCreateIds, startBacklogTasks]);

	return {
		handleCreateAndStartTask,
		handleCreateAndStartTasks,
		handleCreateStartAndOpenTask,
		handleStartTaskFromBoard,
		handleStartAllBacklogTasksFromBoard,
	};
}

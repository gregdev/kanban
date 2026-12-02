import type { BoardColumnId } from "@/types";
import type { WaitingOnTask } from "@/utils/linked-task-queue";
import { getTaskDisplayTitle } from "@/utils/task-prompt";

/** Matches the cap `NextUpTasksBadge` applies to its tooltip list. */
export const MAX_LISTED_WAITING_ON_TASKS = 6;

export interface WaitingOnTaskChipCopy {
	/** Verb phrase rendered before the prerequisite title. */
	prefix: string;
	/** Short column hint rendered after the title, so the chip states where the prerequisite is. */
	stateHint: string | null;
}

/**
 * Chip wording for a waiting backlog task. The prerequisite's column has to be
 * visible because that is what tells the reader how soon the task can start: a
 * prerequisite in backlog has not even begun, while one in progress or review
 * is about to unblock the dependent.
 */
export function getWaitingOnTaskChipCopy(columnId: BoardColumnId): WaitingOnTaskChipCopy {
	switch (columnId) {
		case "in_progress":
			return { prefix: "Waiting on", stateHint: "running" };
		case "review":
			return { prefix: "Waiting on", stateHint: "in review" };
		case "backlog":
			return { prefix: "Queued behind", stateHint: null };
		default:
			return { prefix: "Waiting on", stateHint: null };
	}
}

/** Column hint used for the extra prerequisites listed in the tooltip. */
export function getWaitingOnTaskStateLabel(columnId: BoardColumnId): string {
	switch (columnId) {
		case "in_progress":
			return "running";
		case "review":
			return "in review";
		case "backlog":
			return "in Backlog";
		default:
			return "done";
	}
}

export interface WaitingOnTasksTooltipCopy {
	/** Explains the auto-start that a manual start would pre-empt. */
	intro: string;
	/** The remaining prerequisites, oldest dependency first and capped for compactness. */
	listedOtherTasks: WaitingOnTask[];
	hiddenOtherTaskCount: number;
}

export function getWaitingOnTasksTooltipCopy(tasks: WaitingOnTask[]): WaitingOnTasksTooltipCopy {
	const primaryTask = tasks[0];
	if (!primaryTask) {
		return { intro: "", listedOtherTasks: [], hiddenOtherTaskCount: 0 };
	}
	const otherTasks = tasks.slice(1);
	const listedOtherTasks = otherTasks.slice(0, MAX_LISTED_WAITING_ON_TASKS);
	return {
		intro: `Starts automatically when ${getTaskDisplayTitle(primaryTask.card)} is marked done.`,
		listedOtherTasks,
		hiddenOtherTaskCount: otherTasks.length - listedOtherTasks.length,
	};
}

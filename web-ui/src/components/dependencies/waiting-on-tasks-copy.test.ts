import { describe, expect, it } from "vitest";

import {
	getWaitingOnTaskChipCopy,
	getWaitingOnTaskStateLabel,
	getWaitingOnTasksTooltipCopy,
	MAX_LISTED_WAITING_ON_TASKS,
} from "@/components/dependencies/waiting-on-tasks-copy";
import type { BoardCard, BoardColumnId } from "@/types";
import type { WaitingOnTask } from "@/utils/linked-task-queue";

function createWaitingOnTask(id: string, title: string, columnId: BoardColumnId): WaitingOnTask {
	const card: BoardCard = {
		id,
		title,
		prompt: title,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
	return { card, columnId };
}

describe("getWaitingOnTaskChipCopy", () => {
	it("states the column of each blocking prerequisite", () => {
		expect(getWaitingOnTaskChipCopy("backlog")).toEqual({ prefix: "Queued behind", stateHint: null });
		expect(getWaitingOnTaskChipCopy("in_progress")).toEqual({ prefix: "Waiting on", stateHint: "running" });
		expect(getWaitingOnTaskChipCopy("review")).toEqual({ prefix: "Waiting on", stateHint: "in review" });
	});
});

describe("getWaitingOnTaskStateLabel", () => {
	it("labels each prerequisite column", () => {
		expect(getWaitingOnTaskStateLabel("backlog")).toBe("in Backlog");
		expect(getWaitingOnTaskStateLabel("in_progress")).toBe("running");
		expect(getWaitingOnTaskStateLabel("review")).toBe("in review");
	});
});

describe("getWaitingOnTasksTooltipCopy", () => {
	it("explains the auto-start for the primary prerequisite", () => {
		const copy = getWaitingOnTasksTooltipCopy([createWaitingOnTask("task-a", "Fix login bug", "in_progress")]);

		expect(copy.intro).toBe("Starts automatically when Fix login bug is marked done.");
		expect(copy.listedOtherTasks).toEqual([]);
		expect(copy.hiddenOtherTaskCount).toBe(0);
	});

	it("lists the other prerequisites", () => {
		const copy = getWaitingOnTasksTooltipCopy([
			createWaitingOnTask("task-a", "Fix login bug", "in_progress"),
			createWaitingOnTask("task-b", "Add tests", "review"),
			createWaitingOnTask("task-c", "Update docs", "backlog"),
		]);

		expect(copy.listedOtherTasks.map((task) => task.card.id)).toEqual(["task-b", "task-c"]);
		expect(copy.hiddenOtherTaskCount).toBe(0);
	});

	it(`caps the list at ${MAX_LISTED_WAITING_ON_TASKS} and counts the rest`, () => {
		// One primary prerequisite plus MAX + 3 others: the list is capped and the
		// remainder is reported as "and N more".
		const tasks = Array.from({ length: MAX_LISTED_WAITING_ON_TASKS + 4 }, (_unused, index) =>
			createWaitingOnTask(`task-${index}`, `Task ${index}`, "in_progress"),
		);

		const copy = getWaitingOnTasksTooltipCopy(tasks);

		expect(copy.listedOtherTasks).toHaveLength(MAX_LISTED_WAITING_ON_TASKS);
		expect(copy.hiddenOtherTaskCount).toBe(3);
	});

	it("has no copy without a primary prerequisite", () => {
		expect(getWaitingOnTasksTooltipCopy([])).toEqual({
			intro: "",
			listedOtherTasks: [],
			hiddenOtherTaskCount: 0,
		});
	});
});

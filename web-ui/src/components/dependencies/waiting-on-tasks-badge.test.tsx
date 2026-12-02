import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WaitingOnTasksBadge } from "@/components/dependencies/waiting-on-tasks-badge";
import { TooltipProvider } from "@/components/ui/tooltip";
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

describe("WaitingOnTasksBadge", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderBadge(tasks: WaitingOnTask[]): Promise<void> {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<WaitingOnTasksBadge tasks={tasks} />
				</TooltipProvider>,
			);
		});
	}

	it("queues a card behind a prerequisite that is still in the backlog", async () => {
		await renderBadge([createWaitingOnTask("task-a", "Fix login bug", "backlog")]);

		expect(container.textContent).toContain("Queued behind");
		expect(container.textContent).toContain("Fix login bug");
		expect(container.textContent).not.toContain("running");
		expect(container.textContent).not.toContain("in review");
	});

	it("waits on a prerequisite that is running", async () => {
		await renderBadge([createWaitingOnTask("task-a", "Fix login bug", "in_progress")]);

		expect(container.textContent).toContain("Waiting on");
		expect(container.textContent).toContain("Fix login bug");
		expect(container.textContent).toContain("(running)");
	});

	it("waits on a prerequisite that is in review", async () => {
		await renderBadge([createWaitingOnTask("task-a", "Fix login bug", "review")]);

		expect(container.textContent).toContain("Waiting on");
		expect(container.textContent).toContain("Fix login bug");
		expect(container.textContent).toContain("(in review)");
	});

	it("shows how many more prerequisites are waiting", async () => {
		await renderBadge([
			createWaitingOnTask("task-a", "Fix login bug", "in_progress"),
			createWaitingOnTask("task-b", "Add tests", "review"),
			createWaitingOnTask("task-c", "Update docs", "backlog"),
		]);

		expect(container.textContent).toContain("Fix login bug");
		expect(container.textContent).toContain("+2");
	});

	it("lists the other prerequisites in its tooltip, capped like the up-next badge", async () => {
		const tasks = Array.from({ length: 10 }, (_unused, index) =>
			createWaitingOnTask(`task-${index}`, `Prerequisite ${index}`, "in_progress"),
		);
		await renderBadge(tasks);

		const trigger = container.querySelector<HTMLElement>('span[tabindex="0"]');
		expect(trigger).toBeInstanceOf(HTMLSpanElement);
		await act(async () => {
			trigger?.focus();
			await new Promise((resolve) => setTimeout(resolve, 500));
		});

		const tooltip = document.querySelector('[role="tooltip"]');
		expect(tooltip).toBeInstanceOf(HTMLElement);
		// The primary prerequisite is named in the trigger, so the tooltip lists
		// only the nine others, capped at six, and counts the remaining three.
		expect(tooltip?.textContent).toContain("Starts automatically when Prerequisite 0 is marked done.");
		expect(tooltip?.textContent).toContain("Prerequisite 6");
		expect(tooltip?.textContent).not.toContain("Prerequisite 7");
		expect(tooltip?.textContent).toContain("and 3 more");
	});

	it("renders nothing when the card is not waiting on anything", async () => {
		await renderBadge([]);

		expect(container.textContent).toBe("");
	});
});

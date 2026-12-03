import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RestoreFailedBadge } from "@/components/restore-failed-badge";
import type { TaskRestoreFailure } from "@/stores/task-restore-failure-store";

function createFailure(overrides: Partial<TaskRestoreFailure> = {}): TaskRestoreFailure {
	return {
		taskId: "task-1",
		reason: "the task worktree is missing at /tmp/task-1.",
		columnId: "trash",
		targetColumnId: "review",
		recordedAt: 1,
		...overrides,
	};
}

describe("RestoreFailedBadge", () => {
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

	it("keeps the reason and both columns reachable without a toast", async () => {
		await act(async () => {
			root.render(<RestoreFailedBadge failure={createFailure()} />);
		});

		expect(container.textContent).toContain("Restore failed");
		// The visible label is short, so the full story lives in the tooltip/sr-only text.
		expect(container.textContent).toContain("/tmp/task-1");
		expect(container.textContent).toContain("Done");
		expect(container.textContent).toContain("Review");
		expect(container.querySelector("[title]")?.getAttribute("title")).toContain("/tmp/task-1");
	});

	it("names the column the card is actually in", async () => {
		await act(async () => {
			root.render(
				<RestoreFailedBadge
					failure={createFailure({ columnId: "review", targetColumnId: "in_progress", reason: "boom" })}
				/>,
			);
		});

		const description = container.querySelector("[title]")?.getAttribute("title") ?? "";
		expect(description).toContain("still in Review");
		expect(description).toContain("moves it to In Progress");
	});
});

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TaskUsageBadge } from "@/components/task-usage-badge";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionUsage } from "@/runtime/types";

function usage(patch: Partial<RuntimeTaskSessionUsage> = {}): RuntimeTaskSessionUsage {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalCost: 0,
		contextTokens: null,
		contextWindowTokens: null,
		...patch,
	};
}

describe("TaskUsageBadge", () => {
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

	async function renderBadge(badge: ReactNode): Promise<void> {
		await act(async () => {
			root.render(<TooltipProvider>{badge}</TooltipProvider>);
		});
	}

	async function openTooltip(): Promise<HTMLElement | null> {
		const trigger = container.querySelector<HTMLElement>("[aria-label^='Context usage']");
		await act(async () => {
			trigger?.focus();
			await new Promise((resolve) => setTimeout(resolve, 500));
		});
		return document.querySelector<HTMLElement>('[role="tooltip"]');
	}

	it("renders nothing before a request reports usage", async () => {
		await renderBadge(<TaskUsageBadge usage={usage({ contextWindowTokens: 200_000 })} />);

		expect(container.querySelector("[aria-label^='Context usage']")).toBeNull();
	});

	it("renders the context percentage when the window is known", async () => {
		await renderBadge(
			<TaskUsageBadge
				usage={usage({
					inputTokens: 40_000,
					outputTokens: 20,
					contextTokens: 40_000,
					contextWindowTokens: 200_000,
				})}
			/>,
		);

		expect(container.textContent).toContain("20%");
	});

	it("falls back to a token count when the window is unknown", async () => {
		await renderBadge(
			<TaskUsageBadge usage={usage({ inputTokens: 12_400, outputTokens: 5, contextTokens: 12_400 })} />,
		);

		expect(container.textContent).toContain("12.4k");
	});

	it("lists the token breakdown and hides an unresolved cost", async () => {
		await renderBadge(
			<TaskUsageBadge
				usage={usage({
					inputTokens: 1_000,
					outputTokens: 200,
					cacheReadTokens: 300,
					cacheWriteTokens: 40,
					totalCost: 0,
					contextTokens: 1_000,
					contextWindowTokens: 10_000,
				})}
			/>,
		);

		const tooltip = await openTooltip();

		expect(tooltip?.textContent).toContain("1k of 10k tokens");
		expect(tooltip?.textContent).toContain("Input: 1k");
		expect(tooltip?.textContent).toContain("Output: 200");
		expect(tooltip?.textContent).toContain("Cache read: 300");
		expect(tooltip?.textContent).toContain("Cache write: 40");
		// 0 is the "not resolved" sentinel: never render it as $0.00.
		expect(tooltip?.textContent).not.toContain("Cost:");
	});

	it("shows the cost when the SDK resolved one", async () => {
		await renderBadge(
			<TaskUsageBadge
				usage={usage({
					inputTokens: 1_000,
					outputTokens: 200,
					totalCost: 0.1234,
					contextTokens: 1_000,
					contextWindowTokens: 10_000,
				})}
			/>,
		);

		expect((await openTooltip())?.textContent).toContain("Cost: $0.1234");
	});
});

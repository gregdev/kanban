import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ClineChatMessageItem } from "@/components/detail-panels/cline-chat-message-item";
import type { ClineChatMessage } from "@/hooks/use-cline-chat-session";

/** A streaming reasoning message starts expanded, so its body is mounted. */
function createReasoningMessage(content: string): ClineChatMessage {
	return {
		id: "reasoning-1",
		role: "reasoning",
		content,
		createdAt: 1,
		meta: { hookEventName: "reasoning_delta", streamType: "reasoning" },
	};
}

describe("ClineChatMessageItem reasoning inline code", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
		globals.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		if (previousActEnvironment === undefined) {
			delete globals.IS_REACT_ACT_ENVIRONMENT;
		} else {
			globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
		}
	});

	function renderReasoning(content: string): void {
		act(() => {
			root.render(<ClineChatMessageItem message={createReasoningMessage(content)} isScrollPinned />);
		});
	}

	it("renders a closed span as a code chip with no visible backticks", () => {
		renderReasoning("Check `useTaskScroll` before the edit");

		const code = container.querySelector("code");
		expect(code?.textContent).toBe("useTaskScroll");
		expect(code?.className).toContain("font-mono");
		expect(code?.className).toContain("not-italic");
		expect(container.textContent).toContain("Check useTaskScroll before the edit");
		expect(container.textContent).not.toContain("`");
		// The surrounding reasoning text keeps its italic styling.
		expect(code?.parentElement?.className).toContain("italic");
	});

	it("renders an incomplete opener literally", () => {
		renderReasoning("Check `useTaskScr");

		expect(container.querySelector("code")).toBeNull();
		expect(container.textContent).toContain("`useTaskScr");
	});

	it("turns a literal opener into a chip as soon as its closer streams in", () => {
		renderReasoning("Check `useTaskScr");
		expect(container.querySelector("code")).toBeNull();

		renderReasoning("Check `useTaskScroll`");
		expect(container.querySelector("code")?.textContent).toBe("useTaskScroll");
	});

	it("keeps assistant markdown inline code rendering as the same chip", () => {
		act(() => {
			root.render(
				<ClineChatMessageItem
					message={{
						id: "assistant-1",
						role: "assistant",
						content: "Use `useTaskScroll` here",
						createdAt: 2,
					}}
					isScrollPinned
				/>,
			);
		});

		const code = container.querySelector("code");
		expect(code?.textContent).toBe("useTaskScroll");
		expect(code?.className).toContain("font-mono");
		expect(container.textContent).not.toContain("`");
	});
});

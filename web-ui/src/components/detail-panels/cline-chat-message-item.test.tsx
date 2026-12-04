import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CLINE_CHAT_TRANSCRIPT_ROW_CLASS } from "@/components/detail-panels/cline-agent-chat-panel";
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

function createUserMessage(content: string, meta?: ClineChatMessage["meta"]): ClineChatMessage {
	return { id: "user-1", role: "user", content, createdAt: 2, meta };
}

function classNames(element: HTMLElement): string[] {
	return element.className.split(/\s+/).filter(Boolean);
}

describe("ClineChatMessageItem", () => {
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

	/** Renders a single message and returns the element the item renders at its root. */
	function renderMessage(message: ClineChatMessage): HTMLElement {
		act(() => {
			root.render(<ClineChatMessageItem message={message} isScrollPinned />);
		});
		const rendered = container.firstElementChild;
		if (!(rendered instanceof HTMLElement)) {
			throw new Error("Expected the message item to render a root element");
		}
		return rendered;
	}

	describe("reasoning inline code", () => {
		function renderReasoning(content: string): void {
			renderMessage(createReasoningMessage(content));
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
			renderMessage({
				id: "assistant-1",
				role: "assistant",
				content: "Use `useTaskScroll` here",
				createdAt: 2,
			});

			const code = container.querySelector("code");
			expect(code?.textContent).toBe("useTaskScroll");
			expect(code?.className).toContain("font-mono");
			expect(container.textContent).not.toContain("`");
		});
	});

	describe("reasoning fenced code blocks", () => {
		it("renders a fenced block as a code block rather than literal backticks", () => {
			renderMessage(createReasoningMessage("Plan:\n```ts\nconst answer = 1;\n```\nDone"));

			const pre = container.querySelector("pre.kb-markdown-code");
			expect(pre).not.toBeNull();
			expect(pre?.querySelector("code.language-typescript")).not.toBeNull();
			expect(pre?.querySelector(".token.keyword")?.textContent).toBe("const");
			expect(container.textContent).not.toContain("`");
			expect(container.textContent).toContain("Plan:");
			expect(container.textContent).toContain("Done");
		});

		it("keeps the block upright inside the italic reasoning body", () => {
			renderMessage(createReasoningMessage("```md\nx\n```"));

			const pre = container.querySelector("pre");
			expect(pre?.className).toContain("not-italic");
			expect(pre?.parentElement?.className).toContain("italic");
		});

		it("still renders a block while it streams without its closing fence", () => {
			renderMessage(createReasoningMessage("```ts\nconst answer = 1;"));

			expect(container.querySelector("pre.kb-markdown-code")?.textContent).toBe("const answer = 1;");
			expect(container.textContent).not.toContain("`");
		});
	});

	// jsdom has no layout, so these assert the width contract on the classes: `w-fit`
	// (width: fit-content) shrinks the block to its content while `max-w-[85%]` still caps
	// and wraps a long message, and `ml-auto` right-aligns it without a flex parent.
	describe("bubble sizing", () => {
		it("lets a short user message shrink to its content", () => {
			const classes = classNames(renderMessage(createUserMessage("Ship it")));

			expect(classes).toContain("w-fit");
			expect(classes).toContain("ml-auto");
			expect(classes).toContain("max-w-[85%]");
		});

		it("keeps the queued and canceled user bubble variants", () => {
			const pending = classNames(renderMessage(createUserMessage("Ship it", { deliveryState: "pending" })));
			expect(pending).toEqual(expect.arrayContaining(["w-fit", "transition-opacity", "opacity-50"]));

			const canceled = classNames(renderMessage(createUserMessage("Ship it", { deliveryState: "canceled" })));
			expect(canceled).toEqual(expect.arrayContaining(["w-fit", "transition-opacity", "opacity-60"]));
		});

		it("lets a system notice shrink to its content", () => {
			const classes = classNames(
				renderMessage({ id: "system-1", role: "system", content: "Session restarted", createdAt: 3 }),
			);

			expect(classes).toContain("w-fit");
			expect(classes).toContain("max-w-[85%]");
		});
	});

	// The bubbles size themselves, so the shared row wrapper has to stay a plain block
	// box. A flex row would turn them into shrink-refusing flex items, and a wide code
	// block inside a message would push the whole transcript sideways instead of
	// scrolling inside its own <pre>.
	describe("shared transcript row", () => {
		it("is not a flex or grid container", () => {
			const classes = CLINE_CHAT_TRANSCRIPT_ROW_CLASS.split(/\s+/).filter(Boolean);

			expect(classes).not.toContain("flex");
			expect(classes).not.toContain("inline-flex");
			expect(classes).not.toContain("grid");
			expect(classes).not.toContain("inline-grid");
			expect(classes.filter((name) => name.startsWith("flex-"))).toEqual([]);
		});
	});
});

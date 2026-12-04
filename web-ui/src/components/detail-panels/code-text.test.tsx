import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CodeText } from "@/components/detail-panels/code-text";

function fence(language: string, source: string): string {
	return ["```" + language, source, "```"].join("\n");
}

describe("CodeText", () => {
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

	function renderContent(content: string): void {
		act(() => {
			root.render(<CodeText content={content} />);
		});
	}

	it("renders inline code as a chip", () => {
		renderContent("Check `useTaskScroll` first");

		const code = container.querySelector("code");
		expect(code?.textContent).toBe("useTaskScroll");
		expect(code?.className).toContain("not-italic");
		expect(container.textContent).toBe("Check useTaskScroll first");
	});

	it("renders a fenced block as a code block instead of literal backticks", () => {
		renderContent(`Before\n${fence("ts", "const answer = 1;")}\nAfter`);

		const pre = container.querySelector("pre.kb-markdown-code");
		expect(pre).not.toBeNull();
		expect(pre?.querySelector("code.language-typescript")).not.toBeNull();
		// Prism tokenized the source, so the block is coloured, not plain text.
		expect(pre?.querySelector(".token.keyword")?.textContent).toBe("const");
		expect(container.textContent).not.toContain("`");
		expect(container.textContent).toContain("Before");
		expect(container.textContent).toContain("const answer = 1;");
		expect(container.textContent).toContain("After");
	});

	it("keeps a streamed block monospace but uncoloured until it closes", () => {
		renderContent("```ts\nconst answer = 1;");

		const pre = container.querySelector("pre.kb-markdown-code");
		expect(pre?.textContent).toBe("const answer = 1;");
		expect(pre?.querySelector("code.language-typescript")).toBeNull();
		expect(pre?.querySelector(".token")).toBeNull();
		// Still a monospace block, so it reads as code while it streams.
		expect(pre?.querySelector("code")?.className).toContain("font-mono");
	});

	it("renders an unlabelled fence without highlighting", () => {
		renderContent(fence("", "plain text"));

		const pre = container.querySelector("pre.kb-markdown-code");
		expect(pre?.textContent).toBe("plain text");
		expect(pre?.querySelector("code")?.className).not.toContain("language-");
	});

	it("keeps the block upright and non-wrapping inside italic prose", () => {
		renderContent(fence("md", "| a | b |"));

		const pre = container.querySelector("pre");
		expect(pre?.className).toContain("not-italic");
		expect(pre?.className).toContain("break-normal");
		expect(pre?.className).toContain("overflow-x-auto");
		expect(pre?.className).toContain("whitespace-pre");
	});
});

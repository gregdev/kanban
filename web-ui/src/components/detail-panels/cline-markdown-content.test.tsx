import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	CLINE_MARKDOWN_CONTENT_THROTTLE_MS,
	ClineMarkdownContent,
} from "@/components/detail-panels/cline-markdown-content";
import { extractLanguageTag, highlightFencedCode } from "@/components/detail-panels/markdown-code-highlight";

const markdownRenderCount = vi.hoisted(() => ({ value: 0 }));
const componentRenderCount = vi.hoisted(() => ({ value: 0 }));

/**
 * Count invocations of the real markdown renderer, then render through it.
 *
 * A markdown parse plus Prism highlight is exactly the work the memo boundary and
 * the stream throttle exist to avoid, so "did `ReactMarkdown` run again?" is the
 * observable form of "did this component re-parse the message?".
 */
vi.mock("react-markdown", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react-markdown")>();
	const ActualReactMarkdown = actual.default;

	function CountingReactMarkdown(props: ComponentProps<typeof ActualReactMarkdown>) {
		markdownRenderCount.value += 1;
		return <ActualReactMarkdown {...props} />;
	}

	return { default: CountingReactMarkdown };
});

/**
 * The component's body is unobservable from the outside (its output is memoised on
 * the throttled text), so the first hook it calls counts its renders.
 */
vi.mock("@/hooks/use-throttled-value", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/hooks/use-throttled-value")>();

	return {
		...actual,
		useThrottledValue<T>(value: T, intervalMs: number): T {
			componentRenderCount.value += 1;
			return actual.useThrottledValue(value, intervalMs);
		},
	};
});

function fence(language: string, source: string): string {
	return ["```" + language, source, "```"].join("\n");
}

let container: HTMLDivElement;
let root: Root;
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	markdownRenderCount.value = 0;
	componentRenderCount.value = 0;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	// Restore real timers after unmounting so the component's cleanup clears the
	// fake timer instead of a real one that happens to share its id.
	vi.useRealTimers();
	container.remove();
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	if (previousActEnvironment === undefined) {
		delete globals.IS_REACT_ACT_ENVIRONMENT;
	} else {
		globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	}
});

function renderMarkdown(content: string): void {
	act(() => {
		root.render(<ClineMarkdownContent content={content} />);
	});
}

function advanceThrottle(ms = CLINE_MARKDOWN_CONTENT_THROTTLE_MS): void {
	act(() => {
		vi.advanceTimersByTime(ms);
	});
}

describe("ClineMarkdownContent fenced code", () => {
	it("highlights a vue fence with markup and script colours", () => {
		renderMarkdown(
			fence(
				"vue",
				[
					"<template>",
					'  <div class="card">{{ count }}</div>',
					"</template>",
					'<script setup lang="ts">',
					"const count: number = 0;",
					"</script>",
				].join("\n"),
			),
		);

		const code = container.querySelector("pre.kb-markdown-code code.language-vue");
		expect(code).toBeInstanceOf(HTMLElement);
		expect(code?.innerHTML).toContain("token tag");
		expect(code?.innerHTML).toContain("token attr-name");
		expect(code?.innerHTML).toContain("token keyword");
		expect(code?.textContent).toContain("const count: number = 0;");
	});

	it("highlights svelte and astro fences through the same resolver", () => {
		renderMarkdown(fence("svelte", ['<script lang="ts">', "let a: number = 1;", "</script>"].join("\n")));
		expect(container.querySelector("code.language-svelte")?.innerHTML).toContain("token keyword");

		renderMarkdown(fence("astro", ['<style lang="scss">', ".a { color: red; }", "</style>"].join("\n")));
		const astroCode = container.querySelector("code.language-astro");
		expect(astroCode?.innerHTML).toContain("token property");
	});

	it("keeps single-grammar highlighting for other languages", () => {
		renderMarkdown(fence("ts", "const a: number = 1;"));

		const code = container.querySelector("pre.kb-markdown-code code.language-typescript");
		expect(code).toBeInstanceOf(HTMLElement);
		expect(code?.innerHTML).toContain("token keyword");
		expect(code?.textContent).toBe("const a: number = 1;");
	});

	it("falls back to plain code when Prism has no grammar", () => {
		renderMarkdown(fence("nonsense", "a ?? b"));

		const code = container.querySelector("code.language-nonsense");
		expect(code).toBeInstanceOf(HTMLElement);
		expect(code?.querySelectorAll("span.token").length).toBe(0);
		expect(code?.textContent).toBe("a ?? b");
	});

	it("renders exactly one pre per code block, labelled or not", () => {
		renderMarkdown(
			[fence("ts", "const a: number = 1;"), "```", "unlabelled fence", "```", "", "    indented code block"].join(
				"\n",
			),
		);

		// react-markdown's default `pre` used to wrap the renderer's own `<pre>`,
		// which pushed the scroll container one level deeper and left the outer
		// element reporting `overflow: visible`.
		expect(container.querySelector("pre pre")).toBeNull();

		const pres = Array.from(container.querySelectorAll("pre"));
		expect(pres).toHaveLength(3);
		expect(pres.map((pre) => pre.textContent)).toEqual([
			"const a: number = 1;",
			"unlabelled fence",
			"indented code block",
		]);
		for (const pre of pres) {
			// The element that actually scrolls has to be the one carrying the
			// styles, so every block keeps both classes.
			expect(pre.classList.contains("kb-markdown-code")).toBe(true);
			expect(pre.classList.contains("overflow-x-auto")).toBe(true);
		}
	});

	it("keeps an unlabelled fence and an indented block as plain block code", () => {
		renderMarkdown(["```", "unlabelled fence", "```", "", "    indented code block"].join("\n"));

		const codes = Array.from(container.querySelectorAll("pre.kb-markdown-code > code"));
		expect(codes.map((code) => code.textContent)).toEqual(["unlabelled fence", "indented code block"]);
		// Neither block has a language, so neither may fall back to the inline chip
		// (which wraps and pads like a code span instead of scrolling as a block).
		for (const code of codes) {
			expect(code.className).toBe("font-mono");
		}
	});

	it("does not leak react-markdown's node prop onto rendered elements", () => {
		renderMarkdown(
			[
				"# Title",
				"## Subtitle",
				"### Section",
				"Paragraph with `inline code` and [a link](https://example.com).",
				"- bullet",
				"1. numbered",
				"> quote",
				"---",
				"| a | b |",
				"| --- | --- |",
				"| 1 | 2 |",
				fence("ts", "const a: number = 1;"),
			].join("\n\n"),
		);

		const leaking = Array.from(container.querySelectorAll("*")).filter((element) => element.hasAttribute("node"));
		expect(leaking).toHaveLength(0);
	});
});

// Assistant content is re-sent in full on every streamed delta, so two properties
// keep the transcript responsive: an unchanged message never re-renders, and a
// burst of deltas costs at most one markdown parse per throttle interval.
describe("ClineMarkdownContent render cost", () => {
	it("does not re-render when the content is shallow-equal", () => {
		renderMarkdown("Ship `it`");
		expect(componentRenderCount.value).toBe(1);
		expect(markdownRenderCount.value).toBe(1);

		renderMarkdown("Ship `it`");
		expect(componentRenderCount.value).toBe(1);
		expect(markdownRenderCount.value).toBe(1);
		expect(container.textContent).toBe("Ship it");
	});

	it("re-renders when the content actually changes", () => {
		renderMarkdown("First message");
		renderMarkdown("Second message");

		// Committing the change costs one extra (cheap) render plus one real parse.
		expect(componentRenderCount.value).toBeGreaterThan(1);
		expect(markdownRenderCount.value).toBe(2);
		expect(container.textContent).toBe("Second message");
	});

	it("parses at most once per interval while the content streams", () => {
		vi.useFakeTimers();

		renderMarkdown("Reviewing");
		renderMarkdown("Reviewing the");
		expect(markdownRenderCount.value).toBe(2);

		renderMarkdown("Reviewing the diff");
		renderMarkdown("Reviewing the diff now");
		// Deltas inside the interval re-render the component but must not re-parse.
		expect(markdownRenderCount.value).toBe(2);
		expect(container.textContent).toBe("Reviewing the");

		advanceThrottle();
		expect(markdownRenderCount.value).toBe(3);
		expect(container.textContent).toBe("Reviewing the diff now");

		// The settled text keeps rendering without another parse.
		advanceThrottle();
		expect(markdownRenderCount.value).toBe(3);
		expect(container.textContent).toBe("Reviewing the diff now");
	});

	it("lands the final fenced code with its highlighting after a throttled burst", () => {
		vi.useFakeTimers();

		renderMarkdown("Done");
		renderMarkdown("Done:");
		renderMarkdown(fence("ts", "const a: number = 1;"));
		advanceThrottle();

		const code = container.querySelector("pre.kb-markdown-code code.language-typescript");
		expect(code).toBeInstanceOf(HTMLElement);
		expect(code?.innerHTML).toContain("token keyword");
		expect(code?.textContent).toBe("const a: number = 1;");
	});
});

describe("markdown-code-highlight", () => {
	it("extracts the lowercased fence language", () => {
		expect(extractLanguageTag("language-Vue")).toBe("vue");
		expect(extractLanguageTag("hljs language-ts extra")).toBe("ts");
		expect(extractLanguageTag(undefined)).toBeNull();
		expect(extractLanguageTag("not-a-language")).toBeNull();
	});

	it("returns null when Prism has no grammar for the fence", () => {
		expect(highlightFencedCode("a", "nonsense")).toBeNull();
	});

	it("keeps the resolved language id for aliased fences", () => {
		const highlighted = highlightFencedCode("const a = 1;", "ts");
		expect(highlighted?.language).toBe("typescript");
		expect(highlighted?.html).toContain("token keyword");
	});
});

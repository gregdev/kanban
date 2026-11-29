import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ClineMarkdownContent } from "@/components/detail-panels/cline-markdown-content";
import { extractLanguageTag, highlightFencedCode } from "@/components/detail-panels/markdown-code-highlight";

function fence(language: string, source: string): string {
	return ["```" + language, source, "```"].join("\n");
}

describe("ClineMarkdownContent fenced code", () => {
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

	function renderMarkdown(content: string): void {
		act(() => {
			root.render(<ClineMarkdownContent content={content} />);
		});
	}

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

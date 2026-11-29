import Prism from "prismjs";

import "@/components/shared/prism-languages";
import { highlightSourceLines, resolveSfcLineGrammars } from "@/components/shared/prism-line-highlight";
import { isSfcLanguageTag } from "@/components/shared/sfc-language";

const PRISM_LANGUAGE_ALIASES: Record<string, string> = {
	bash: "bash",
	c: "c",
	cpp: "cpp",
	cs: "csharp",
	css: "css",
	go: "go",
	handlebars: "handlebars",
	hbs: "handlebars",
	html: "markup",
	java: "java",
	js: "javascript",
	json: "json",
	jsx: "jsx",
	less: "less",
	md: "markdown",
	mdx: "markdown",
	php: "php",
	py: "python",
	rb: "ruby",
	rs: "rust",
	sass: "sass",
	scss: "scss",
	sh: "bash",
	sql: "sql",
	swift: "swift",
	ts: "typescript",
	tsx: "tsx",
	typescript: "typescript",
	xml: "markup",
	yaml: "yaml",
	yml: "yaml",
	zsh: "bash",
};

const LANGUAGE_CLASS_PATTERN = /language-([A-Za-z0-9_-]+)/;

export interface HighlightedMarkdownCode {
	html: string;
	/** Language id rendered as the `language-*` class (the raw fence tag for SFCs). */
	language: string;
}

export function extractLanguageTag(className: string | undefined): string | null {
	if (!className) {
		return null;
	}
	const match = LANGUAGE_CLASS_PATTERN.exec(className);
	return match?.[1]?.toLowerCase() ?? null;
}

/**
 * Highlight a fenced code block. Single-file-component fences (`vue`, `svelte`,
 * `astro`) have no Prism grammar, so they are highlighted line by line with the
 * grammar of whichever block each line belongs to. Every other language keeps
 * using a single grammar for the whole block.
 */
export function highlightFencedCode(code: string, requestedLanguage: string): HighlightedMarkdownCode | null {
	if (isSfcLanguageTag(requestedLanguage)) {
		const lines = code.split("\n");
		const html = highlightSourceLines(lines, resolveSfcLineGrammars(lines));
		// An empty block keeps the plain rendering path, like every other language.
		return html ? { html, language: requestedLanguage } : null;
	}

	const language = PRISM_LANGUAGE_ALIASES[requestedLanguage] ?? requestedLanguage;
	const grammar = Prism.languages[language];
	if (!grammar) {
		return null;
	}
	const html = Prism.highlight(code, grammar, language);
	return html ? { html, language } : null;
}

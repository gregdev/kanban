import Prism from "prismjs";

import "@/components/shared/prism-languages";
import { resolveSfcLineLanguages } from "@/components/shared/sfc-language";

/**
 * A Prism grammar together with the language id it was resolved from.
 *
 * Highlighting happens line by line in both the diff viewer and chat code
 * blocks, so the grammar has to be resolved per line: a single `.vue` file uses
 * markup for its template and TypeScript/CSS for its script/style blocks.
 */
export interface LineGrammar {
	grammar: Prism.Grammar | null;
	language: string | null;
}

export const NO_LINE_GRAMMAR: LineGrammar = { grammar: null, language: null };

export function lineGrammarForLanguage(language: string | null): LineGrammar {
	if (!language) {
		return NO_LINE_GRAMMAR;
	}
	const grammar = Prism.languages[language] ?? null;
	return grammar ? { grammar, language } : NO_LINE_GRAMMAR;
}

/** Resolve a grammar for every line of a single-file component. */
export function resolveSfcLineGrammars(lines: readonly string[]): LineGrammar[] {
	return resolveSfcLineLanguages(lines).map((language) => lineGrammarForLanguage(language));
}

export function getLineGrammarAt(grammars: readonly LineGrammar[], lineNumber: number | null): LineGrammar {
	if (lineNumber == null) {
		return NO_LINE_GRAMMAR;
	}
	return grammars[lineNumber - 1] ?? NO_LINE_GRAMMAR;
}

export function getHighlightedLineHtml(
	line: string,
	grammar: Prism.Grammar | null,
	language: string | null,
): string | null {
	if (!grammar || !language) {
		return null;
	}
	return Prism.highlight(line.length > 0 ? line : " ", grammar, language);
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

export function escapeHtmlText(text: string): string {
	return text.replace(/[&<>]/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * Highlight a whole source block line by line, joining the results with
 * newlines. Lines without a grammar are escaped as plain text, so a missing
 * grammar degrades to uncoloured code instead of injecting raw markup.
 */
export function highlightSourceLines(lines: readonly string[], grammars: readonly LineGrammar[]): string {
	const highlighted: string[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const lineGrammar = grammars[index] ?? NO_LINE_GRAMMAR;
		if (!lineGrammar.grammar || !lineGrammar.language) {
			highlighted.push(escapeHtmlText(line));
			continue;
		}
		highlighted.push(Prism.highlight(line, lineGrammar.grammar, lineGrammar.language));
	}
	return highlighted.join("\n");
}

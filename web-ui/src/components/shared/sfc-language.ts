/**
 * Line-based language resolver for single-file components (`.vue`, `.svelte`,
 * `.astro`).
 *
 * Those files mix several languages in one file: markup in the template,
 * TypeScript/JavaScript inside `<script>` and CSS-ish rules inside `<style>`.
 * Prism ships no grammar for any of them, and colouring the whole file as
 * `markup` would leave `<script lang="ts">` bodies uncoloured. So instead of
 * guessing one language for the file we label every line and let callers
 * highlight each line with the grammar that belongs to its block.
 *
 * This is deliberately a line scanner, not a parser - the same trade-off the
 * composer's fence scanner makes. Only top-level `<template>`/`<script>` /
 * `<style>` blocks are tracked, and a block whose closing tag never shows up is
 * not coloured at all (a malformed file gets markup rather than a wrong guess).
 * HTML comments are skipped, but attribute values are not: a block tag spelled
 * inside an attribute (`<div title="</template>">`) is read as a real tag.
 */

const SFC_EXTENSIONS = new Set(["vue", "svelte", "astro"]);

const BLOCK_NAMES = ["template", "script", "style"] as const;

type SfcBlockName = (typeof BLOCK_NAMES)[number];

const LONGEST_BLOCK_NAME = BLOCK_NAMES.reduce((longest, name) => Math.max(longest, name.length), 0);

/** Language used for every line that is not inside a coloured block. */
export const SFC_DEFAULT_LANGUAGE = "markup";

const TAG_NAME_CHAR_PATTERN = /[a-z0-9:_.-]/;

/**
 * Attribute text of a single tag can legitimately span lines; if it grows past
 * this the "tag" is really malformed markup (`<script` never closed), so stop
 * instead of buffering the rest of the file.
 */
const MAX_TAG_ATTRIBUTE_LENGTH = 4096;

const LANG_ATTRIBUTE_PATTERN = /(?:^|\s)lang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

const SCRIPT_LANGUAGE_BY_LANG: Record<string, string> = {
	cjs: "javascript",
	js: "javascript",
	javascript: "javascript",
	jsx: "jsx",
	mjs: "javascript",
	ts: "typescript",
	tsx: "tsx",
	typescript: "typescript",
};

const STYLE_LANGUAGE_BY_LANG: Record<string, string> = {
	css: "css",
	less: "less",
	postcss: "css",
	sass: "sass",
	scss: "scss",
};

export function getPathExtension(path: string): string | null {
	const basename = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
	const dotIndex = basename.lastIndexOf(".");
	if (dotIndex < 0 || dotIndex === basename.length - 1) {
		return null;
	}
	return basename.slice(dotIndex + 1);
}

/** True when the tag is a single-file-component format (`vue`, `svelte`, `astro`). */
export function isSfcLanguageTag(tag: string): boolean {
	return SFC_EXTENSIONS.has(tag.trim().toLowerCase());
}

export function isSfcPath(path: string): boolean {
	const extension = getPathExtension(path);
	return extension != null && isSfcLanguageTag(extension);
}

interface BlockTagNameMatch {
	name: SfcBlockName;
	isClosing: boolean;
	/** Offset just past the tag name, i.e. where its attribute text starts. */
	nameEnd: number;
}

function matchBlockTagName(line: string, openAngle: number): BlockTagNameMatch | null {
	let offset = openAngle + 1;
	const isClosing = line.charAt(offset) === "/";
	if (isClosing) {
		offset += 1;
	}
	// Case-insensitive tag names, without lowercasing the whole (possibly long) line.
	const candidate = line.slice(offset, offset + LONGEST_BLOCK_NAME).toLowerCase();
	if (!candidate) {
		return null;
	}
	for (const name of BLOCK_NAMES) {
		if (!candidate.startsWith(name)) {
			continue;
		}
		const nextChar = line.charAt(offset + name.length);
		if (nextChar && TAG_NAME_CHAR_PATTERN.test(nextChar)) {
			// `<scripts>` / `<script-loader>` are not block tags.
			continue;
		}
		return { name, isClosing, nameEnd: offset + name.length };
	}
	return null;
}

interface BlockTagBody {
	attributes: string;
	selfClosing: boolean;
	/** Line the tag's `>` sits on (the tag may have started on an earlier line). */
	endLine: number;
	/** Offset just past the `>` in `endLine`. */
	endOffset: number;
}

function readBlockTagBody(lines: readonly string[], startLine: number, startOffset: number): BlockTagBody | null {
	let attributes = "";
	let quote: string | null = null;

	for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
		const line = lines[lineIndex] ?? "";
		const lineStart = lineIndex === startLine ? startOffset : 0;
		for (let offset = lineStart; offset < line.length; offset += 1) {
			const char = line.charAt(offset);
			if (quote) {
				attributes += char;
				if (char === quote) {
					quote = null;
				}
				continue;
			}
			if (char === '"' || char === "'") {
				quote = char;
				attributes += char;
				continue;
			}
			if (char === ">") {
				return {
					attributes,
					selfClosing: attributes.trimEnd().endsWith("/"),
					endLine: lineIndex,
					endOffset: offset + 1,
				};
			}
			attributes += char;
			if (attributes.length > MAX_TAG_ATTRIBUTE_LENGTH) {
				return null;
			}
		}
		if (attributes.length > MAX_TAG_ATTRIBUTE_LENGTH) {
			return null;
		}
		// The tag (or an attribute value) continues on the next line.
		attributes += "\n";
	}
	return null;
}

function readLangAttribute(attributes: string): string | null {
	const match = LANG_ATTRIBUTE_PATTERN.exec(attributes);
	const raw = match?.[1] ?? match?.[2] ?? match?.[3];
	const lang = raw?.trim().toLowerCase();
	return lang ? lang : null;
}

function resolveBlockLanguage(name: SfcBlockName, attributes: string): string {
	const lang = readLangAttribute(attributes);
	if (name === "script") {
		return (lang && SCRIPT_LANGUAGE_BY_LANG[lang]) || "javascript";
	}
	if (name === "style") {
		return (lang && STYLE_LANGUAGE_BY_LANG[lang]) || "css";
	}
	return SFC_DEFAULT_LANGUAGE;
}

interface OpenSfcBlock {
	name: SfcBlockName;
	/** Template blocks nest, so the close tag only ends the block at depth 0. */
	depth: number;
	language: string;
	/** First line index that belongs to the block body. */
	bodyStart: number;
}

interface SfcBlockSpan {
	start: number;
	/** Exclusive: the line holding the closing tag stays markup. */
	end: number;
	language: string;
}

/**
 * Resolve a Prism language id for every line of an SFC.
 *
 * `<template>` (and anything before the first block) resolves to `markup`,
 * `<script>` to javascript/typescript/tsx/jsx according to its `lang` attribute
 * and `<style>` to css/scss/sass/less. Unknown or unclosed blocks fall back to
 * `markup`.
 */
export function resolveSfcLineLanguages(lines: readonly string[]): (string | null)[] {
	const languages: (string | null)[] = lines.map(() => SFC_DEFAULT_LANGUAGE);
	const spans: SfcBlockSpan[] = [];
	let openBlock: OpenSfcBlock | null = null;
	let inComment = false;
	let lineIndex = 0;
	let offset = 0;

	while (lineIndex < lines.length) {
		const line = lines[lineIndex] ?? "";

		if (inComment) {
			const commentEnd = line.indexOf("-->", offset);
			if (commentEnd < 0) {
				lineIndex += 1;
				offset = 0;
				continue;
			}
			inComment = false;
			offset = commentEnd + 3;
			continue;
		}

		if (offset >= line.length) {
			lineIndex += 1;
			offset = 0;
			continue;
		}

		const openAngle = line.indexOf("<", offset);
		if (openAngle < 0) {
			lineIndex += 1;
			offset = 0;
			continue;
		}

		if (line.startsWith("<!--", openAngle)) {
			inComment = true;
			offset = openAngle + 4;
			continue;
		}

		const tagName = matchBlockTagName(line, openAngle);
		if (!tagName) {
			offset = openAngle + 1;
			continue;
		}

		const tagStartLine = lineIndex;
		const body = readBlockTagBody(lines, lineIndex, tagName.nameEnd);
		if (!body) {
			// Unterminated opening tag at EOF: nothing left to trust.
			break;
		}

		if (!tagName.isClosing && !body.selfClosing) {
			if (!openBlock) {
				openBlock = {
					name: tagName.name,
					depth: 1,
					language: resolveBlockLanguage(tagName.name, body.attributes),
					bodyStart: body.endLine + 1,
				};
			} else if (openBlock.name === "template" && tagName.name === "template") {
				// Nested `<template>` inside a template must not end the outer block.
				openBlock.depth += 1;
			}
			// Any other tag inside an open block is content, not a new block.
		} else if (tagName.isClosing && openBlock?.name === tagName.name) {
			openBlock.depth -= 1;
			if (openBlock.depth <= 0) {
				if (tagStartLine > openBlock.bodyStart) {
					spans.push({ start: openBlock.bodyStart, end: tagStartLine, language: openBlock.language });
				}
				openBlock = null;
			}
		}

		lineIndex = body.endLine;
		offset = body.endOffset;
	}

	for (const span of spans) {
		const end = Math.min(span.end, languages.length);
		for (let index = span.start; index < end; index += 1) {
			languages[index] = span.language;
		}
	}

	return languages;
}

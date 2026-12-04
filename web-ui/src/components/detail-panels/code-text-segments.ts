/**
 * Lightweight code-aware splitting for surfaces that cannot afford a markdown
 * parse per streamed delta.
 *
 * The reasoning block re-renders on every `reasoning_delta` and the status
 * notices stream the same way, so a full markdown pass there would be expensive
 * and would flicker on half-written syntax. Instead these surfaces recognise
 * exactly two things:
 *
 * - Fenced code blocks, using the same CommonMark subset as the prompt composer
 *   (`analyzeFenceLines`: backtick and tilde fences, up to three leading spaces,
 *   a closing delimiter at least as long as the opener). They render as real
 *   blocks rather than literal backticks, and an unterminated fence keeps
 *   rendering its content while it streams.
 * - Inline code spans, via `splitInlineCode` (1- and 2-backtick runs).
 *
 * Everything else stays literal text, so surrounding layout such as
 * `whitespace-pre-wrap` keeps working.
 */

import { splitInlineCode } from "@/components/detail-panels/inline-code-spans";
import {
	analyzeFenceLines,
	findClosingLineIndex,
	parseFenceDelimiter,
	splitLineRanges,
	type FenceLineRange,
} from "@/components/prompt-composer/fence-analysis";

export interface CodeTextFenceSegment {
	type: "fence";
	/** Lowercased fence tag (`ts`), or `null` for an unlabelled fence. */
	language: string | null;
	/** Source between the delimiters, without a trailing newline. */
	code: string;
	/**
	 * False while the block is still streaming and has no closing delimiter yet.
	 * Consumers use it to hold off syntax highlighting until the source is whole.
	 */
	closed: boolean;
}

export type CodeTextSegment =
	| { type: "text"; value: string }
	| { type: "inlineCode"; value: string }
	| CodeTextFenceSegment;

/** A fence needs three of the same marker, so anything shorter skips the scan. */
function containsFenceMarker(text: string): boolean {
	return text.includes("```") || text.includes("~~~");
}

function pushProse(segments: CodeTextSegment[], text: string): void {
	if (text.length === 0) {
		return;
	}
	for (const segment of splitInlineCode(text)) {
		segments.push(
			segment.type === "code"
				? { type: "inlineCode", value: segment.value }
				: { type: "text", value: segment.value },
		);
	}
}

/** The fence's info string carries the language, e.g. ```` ```ts title="x" ````. */
function readFenceLanguage(line: string): string | null {
	const info = parseFenceDelimiter(line)?.info.trim() ?? "";
	const tag = info.split(/\s+/)[0] ?? "";
	return tag.length > 0 ? tag.toLowerCase() : null;
}

/**
 * The last line of a text that ends with a newline is an empty remainder, not a
 * blank line inside the block, so it must not become a trailing blank line.
 */
function trimTrailingBlankLine(lines: FenceLineRange[]): void {
	if (lines[lines.length - 1]?.text === "") {
		lines.pop();
	}
}

/**
 * Pushes the fenced block opened on `openerIndex` and returns the index of the
 * first line after it, which is where the next prose segment starts.
 */
function pushFence(
	segments: CodeTextSegment[],
	lines: readonly FenceLineRange[],
	states: ReturnType<typeof analyzeFenceLines>,
	openerIndex: number,
): number {
	const openerLine = lines[openerIndex];
	const closingIndex = findClosingLineIndex(states, openerIndex);
	const contentLines = lines.slice(openerIndex + 1, closingIndex ?? lines.length);
	if (closingIndex === null) {
		trimTrailingBlankLine(contentLines);
	}
	segments.push({
		type: "fence",
		language: openerLine ? readFenceLanguage(openerLine.text) : null,
		code: contentLines.map((entry) => entry.text).join("\n"),
		closed: closingIndex !== null,
	});
	return closingIndex === null ? lines.length : closingIndex + 1;
}

/**
 * Splits `text` into literal, inline-code and fenced-block segments. Text with
 * no fence marker returns only inline segments, without scanning lines.
 */
export function splitCodeText(text: string): CodeTextSegment[] {
	const segments: CodeTextSegment[] = [];
	if (!containsFenceMarker(text)) {
		pushProse(segments, text);
		return segments;
	}

	const lines = splitLineRanges(text);
	const states = analyzeFenceLines(text);
	let proseStart = 0;
	let index = 0;

	while (index < lines.length) {
		const line = lines[index];
		if (!line || !states[index]?.isOpeningMarker) {
			index += 1;
			continue;
		}
		if (line.start > proseStart) {
			// The newline before a fence only exists to start the fence's line; the
			// block below already breaks the line, so keeping it would add a gap.
			pushProse(segments, text.slice(proseStart, line.start).replace(/\n+$/, ""));
		}
		index = pushFence(segments, lines, states, index);
		proseStart = index < lines.length ? (lines[index]?.start ?? text.length) : text.length;
	}

	if (proseStart < text.length) {
		const rest = text.slice(proseStart);
		// Blank lines right after a closing fence are separator padding, not content.
		pushProse(segments, proseStart > 0 ? rest.replace(/^\n+/, "") : rest);
	}

	return segments;
}

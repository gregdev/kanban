/**
 * Cheap inline-code splitting for surfaces that cannot afford a markdown parse
 * per streamed delta.
 *
 * The reasoning block re-renders on every `reasoning_delta`, so parsing markdown
 * there would be expensive and would flicker on half-written syntax. This module
 * recognises only code spans:
 *
 * - A run of 1 or 2 backticks opens a span that closes on the next run of the
 *   same length, so ``double backtick`` delimiters keep working.
 * - Runs of 3 or more backticks are fenced-code markers, not spans, and stay
 *   literal so fences inside reasoning render exactly as they do today.
 * - A trailing unmatched opener stays literal (that is what a half-streamed span
 *   looks like) and becomes a styled span as soon as its closer arrives.
 * - A backslash-escaped backtick is not a delimiter; the text is left exactly as
 *   written, including the backslash.
 */

export type InlineCodeSegment = { type: "text"; value: string } | { type: "code"; value: string };

const BACKTICK = "`";
const BACKSLASH = "\\";
/** Runs longer than this are fences (` ``` `), not inline code. */
const MAX_INLINE_DELIMITER_LENGTH = 2;

function countBacktickRun(text: string, start: number): number {
	let end = start;
	while (text.startsWith(BACKTICK, end)) {
		end += 1;
	}
	return end - start;
}

/** True when the backtick at `index` is escaped by an odd run of backslashes. */
function isEscapedBacktick(text: string, index: number): boolean {
	let backslashes = 0;
	let cursor = index - 1;
	while (cursor >= 0 && text.startsWith(BACKSLASH, cursor)) {
		backslashes += 1;
		cursor -= 1;
	}
	return backslashes % 2 === 1;
}

function findClosingRun(text: string, from: number, delimiterLength: number): number | null {
	let index = from;
	while (index < text.length) {
		const runLength = text.startsWith(BACKTICK, index) ? countBacktickRun(text, index) : 0;
		if (runLength === 0) {
			index += 1;
			continue;
		}
		if (!isEscapedBacktick(text, index) && runLength === delimiterLength) {
			return index;
		}
		// Escaped backticks and differently sized runs (including fences) are
		// ordinary content inside the span, so keep looking for the closer.
		index += runLength;
	}
	return null;
}

/**
 * Splits `text` into literal and inline-code segments. Text without a backtick
 * returns a single text segment without allocating anything else.
 */
export function splitInlineCode(text: string): InlineCodeSegment[] {
	if (!text.includes(BACKTICK)) {
		return [{ type: "text", value: text }];
	}

	const segments: InlineCodeSegment[] = [];
	let literalStart = 0;
	let index = 0;

	while (index < text.length) {
		const runLength = text.startsWith(BACKTICK, index) ? countBacktickRun(text, index) : 0;
		if (runLength === 0) {
			index += 1;
			continue;
		}
		if (isEscapedBacktick(text, index)) {
			index += 1;
			continue;
		}
		if (runLength > MAX_INLINE_DELIMITER_LENGTH) {
			index += runLength;
			continue;
		}
		const closerIndex = findClosingRun(text, index + runLength, runLength);
		if (closerIndex === null) {
			// Unmatched opener: literal text until the closer streams in.
			index += runLength;
			continue;
		}
		if (index > literalStart) {
			segments.push({ type: "text", value: text.slice(literalStart, index) });
		}
		segments.push({ type: "code", value: text.slice(index + runLength, closerIndex) });
		index = closerIndex + runLength;
		literalStart = index;
	}

	if (literalStart < text.length) {
		segments.push({ type: "text", value: text.slice(literalStart) });
	}

	return segments;
}

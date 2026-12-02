import { startTransition, useEffect, useMemo, useReducer } from "react";

import { type DiffDisplayItem, type UnifiedDiffRow, resolvePrismLineGrammars } from "@/components/shared/diff-renderer";
import { getHighlightedLineHtml, getLineGrammarAt, type LineGrammar } from "@/components/shared/prism-line-highlight";

/**
 * Highlight-on-demand for rendered diff rows.
 *
 * `Prism.highlight` works one line at a time, so highlighting a whole file up
 * front costs two calls per line (~6000 for a 3000-line file) even though a
 * collapsed diff only renders a handful of hunks - and it all ran on the thread
 * that has to paint the file switch.
 *
 * This module inverts the dependency: the render decides what gets highlighted.
 * `collectHighlightTargets` turns the rendered `DiffDisplayItem`s into the rows
 * to highlight, results are cached per side and line (so re-renders, scrolling
 * and re-expanding a block never repeat the work), and `useDiffLineHighlight`
 * spreads a large batch over bounded chunks inside a transition. Rows that have
 * not been highlighted yet render as plain text instead of blocking.
 */

/** Which side of a diff a row shows. Removed rows read from the old text. */
export type DiffSide = "old" | "new";

export function diffSideForRow(row: UnifiedDiffRow): DiffSide {
	return row.variant === "removed" ? "old" : "new";
}

/** Seam for tests; production uses the Prism-backed helper. */
export type LineHighlightFn = typeof getHighlightedLineHtml;

export interface DiffLineHighlighterOptions {
	path: string;
	oldText: string | null | undefined;
	newText: string;
	/** Defaults to `getHighlightedLineHtml`; tests inject a recording double. */
	highlightLine?: LineHighlightFn;
}

export interface DiffLineHighlighter {
	/** Grammar the row renders with, resolving SFC blocks for the row's own side. */
	getGrammar(row: UnifiedDiffRow): LineGrammar;
	/** Highlighted HTML, or `null` until the row has been highlighted (or when it has no grammar). */
	getHighlightedHtml(row: UnifiedDiffRow): string | null;
	isHighlighted(row: UnifiedDiffRow): boolean;
	/** Highlight one row. Idempotent: an already highlighted row is left alone. */
	highlightRow(row: UnifiedDiffRow): void;
}

/**
 * Cache key for a row.
 *
 * The side is part of the key because the same line number exists on both sides
 * of a modified file, and a single-file component can resolve a different
 * grammar for each of them (`<script>` vs `<script lang="ts">`).
 */
function rowHighlightKey(row: UnifiedDiffRow): string | null {
	if (row.lineNumber == null) {
		return null;
	}
	return `${diffSideForRow(row)}:${row.lineNumber}`;
}

export function createDiffLineHighlighter({
	path,
	oldText,
	newText,
	highlightLine = getHighlightedLineHtml,
}: DiffLineHighlighterOptions): DiffLineHighlighter {
	const grammarsBySide: Record<DiffSide, readonly LineGrammar[]> = {
		old: resolvePrismLineGrammars(path, oldText),
		new: resolvePrismLineGrammars(path, newText),
	};
	const highlightedByKey = new Map<string, string | null>();

	const getGrammar = (row: UnifiedDiffRow): LineGrammar =>
		getLineGrammarAt(grammarsBySide[diffSideForRow(row)], row.lineNumber);

	return {
		getGrammar,
		getHighlightedHtml(row) {
			const key = rowHighlightKey(row);
			if (key == null) {
				return null;
			}
			return highlightedByKey.get(key) ?? null;
		},
		isHighlighted(row) {
			const key = rowHighlightKey(row);
			return key != null && highlightedByKey.has(key);
		},
		highlightRow(row) {
			const key = rowHighlightKey(row);
			if (key == null || highlightedByKey.has(key)) {
				return;
			}
			const grammar = getGrammar(row);
			highlightedByKey.set(key, highlightLine(row.text, grammar.grammar, grammar.language));
		},
	};
}

/**
 * The rows the diff actually renders.
 *
 * Rows inside a collapsed block are deliberately left out until the block is
 * expanded, which is what keeps a large file with a few hunks cheap: the work
 * follows the render, not the file.
 */
export function collectHighlightTargets(displayItems: readonly DiffDisplayItem[]): UnifiedDiffRow[] {
	const targets: UnifiedDiffRow[] = [];
	const seen = new Set<string>();

	const addRow = (row: UnifiedDiffRow): void => {
		const key = rowHighlightKey(row);
		if (key == null || seen.has(key)) {
			return;
		}
		seen.add(key);
		targets.push(row);
	};

	for (const item of displayItems) {
		if (item.type === "row") {
			addRow(item.row);
			continue;
		}
		if (item.block.expanded) {
			for (const row of item.block.rows) {
				addRow(row);
			}
		}
	}

	return targets;
}

/** Targets that still need a highlight, i.e. the ones an expansion or a re-render just revealed. */
export function pendingHighlightTargets(
	highlighter: DiffLineHighlighter,
	targets: readonly UnifiedDiffRow[],
): UnifiedDiffRow[] {
	return targets.filter((row) => !highlighter.isHighlighted(row));
}

/** Lines highlighted per chunk before yielding back to the browser. */
export const DIFF_HIGHLIGHT_CHUNK_SIZE = 200;

export interface DiffLineHighlight {
	getGrammar(row: UnifiedDiffRow): LineGrammar;
	getHighlightedHtml(row: UnifiedDiffRow): string | null;
}

export function useDiffLineHighlight({
	path,
	oldText,
	newText,
	displayItems,
}: {
	path: string;
	oldText: string | null | undefined;
	newText: string;
	displayItems: readonly DiffDisplayItem[];
}): DiffLineHighlight {
	const highlighter = useMemo(() => createDiffLineHighlighter({ path, oldText, newText }), [newText, oldText, path]);
	const targets = useMemo(() => collectHighlightTargets(displayItems), [displayItems]);
	const [, commitHighlightChunk] = useReducer((revision: number) => revision + 1, 0);

	useEffect(() => {
		const pending = pendingHighlightTargets(highlighter, targets);
		if (pending.length === 0) {
			return;
		}

		let cursor = 0;
		let timer: ReturnType<typeof setTimeout> | null = null;

		const highlightChunk = (): void => {
			timer = null;
			const end = Math.min(cursor + DIFF_HIGHLIGHT_CHUNK_SIZE, pending.length);
			for (; cursor < end; cursor += 1) {
				const row = pending[cursor];
				if (row) {
					highlighter.highlightRow(row);
				}
			}
			// Rows stay plain text until this render lands, and the commit is a
			// transition so it never competes with the click that opened the file.
			startTransition(commitHighlightChunk);
			if (cursor < pending.length) {
				timer = setTimeout(highlightChunk, 0);
			}
		};

		// A diff that fits in one chunk is highlighted right away so it looks
		// highlighted immediately; a big batch starts after the first paint, which
		// is what keeps switching files instant on a large change.
		if (pending.length <= DIFF_HIGHLIGHT_CHUNK_SIZE) {
			highlightChunk();
		} else {
			timer = setTimeout(highlightChunk, 0);
		}

		return () => {
			if (timer != null) {
				clearTimeout(timer);
			}
		};
	}, [highlighter, targets]);

	return useMemo(
		() => ({
			getGrammar: highlighter.getGrammar,
			getHighlightedHtml: highlighter.getHighlightedHtml,
		}),
		[highlighter],
	);
}

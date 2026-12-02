import { describe, expect, it } from "vitest";
import {
	type DiffLineHighlighter,
	type DiffLineHighlighterOptions,
	collectHighlightTargets,
	createDiffLineHighlighter,
	pendingHighlightTargets,
} from "@/components/shared/diff-line-highlight";
import {
	buildDisplayItems,
	buildUnifiedDiffRows,
	CONTEXT_RADIUS,
	type DiffDisplayItem,
	INCREMENTAL_EXPAND_STEP,
	INCREMENTAL_EXPAND_THRESHOLD,
	MIN_COLLAPSE_LINES,
	resolvePrismLanguage,
	resolvePrismLineGrammars,
	type UnifiedDiffRow,
} from "@/components/shared/diff-renderer";
import { getHighlightedLineHtml } from "@/components/shared/prism-line-highlight";

function makeContextRows(count: number, startLine = 1): UnifiedDiffRow[] {
	const rows: UnifiedDiffRow[] = [];
	for (let i = 0; i < count; i += 1) {
		const lineNumber = startLine + i;
		rows.push({
			key: `c-${lineNumber}-${lineNumber}`,
			lineNumber,
			variant: "context",
			text: `line ${lineNumber}`,
		});
	}
	return rows;
}

function makeRowsWithChange(beforeCount: number, afterCount: number): UnifiedDiffRow[] {
	const rows: UnifiedDiffRow[] = [];
	let lineNumber = 1;
	for (let i = 0; i < beforeCount; i += 1) {
		rows.push({ key: `c-${lineNumber}-${lineNumber}`, lineNumber, variant: "context", text: `line ${lineNumber}` });
		lineNumber += 1;
	}
	rows.push({ key: `n-${lineNumber}`, lineNumber, variant: "added", text: `added line ${lineNumber}` });
	lineNumber += 1;
	for (let i = 0; i < afterCount; i += 1) {
		rows.push({ key: `c-${lineNumber}-${lineNumber}`, lineNumber, variant: "context", text: `line ${lineNumber}` });
		lineNumber += 1;
	}
	return rows;
}

describe("buildDisplayItems", () => {
	describe("basic collapsing behavior", () => {
		it("shows all rows when fewer than MIN_COLLAPSE_LINES context-only rows exist", () => {
			const rows = makeContextRows(MIN_COLLAPSE_LINES - 1);
			const items = buildDisplayItems(rows, {});
			expect(items.every((item) => item.type === "row")).toBe(true);
			expect(items.length).toBe(MIN_COLLAPSE_LINES - 1);
		});

		it("collapses context-only rows when count >= MIN_COLLAPSE_LINES", () => {
			const rows = makeContextRows(MIN_COLLAPSE_LINES);
			const items = buildDisplayItems(rows, {});
			expect(items.length).toBe(1);
			expect(items[0]!.type).toBe("collapsed");
			if (items[0]!.type === "collapsed") {
				expect(items[0]!.block.count).toBe(MIN_COLLAPSE_LINES);
				expect(items[0]!.block.expanded).toBe(false);
			}
		});

		it("creates collapsed blocks for distant context around a change", () => {
			const rows = makeRowsWithChange(20, 20);
			const items = buildDisplayItems(rows, {});
			const collapsedItems = items.filter((item) => item.type === "collapsed");
			expect(collapsedItems.length).toBe(2);
		});
	});

	describe("context radius", () => {
		const countRowItems = (items: DiffDisplayItem[]): number => items.filter((item) => item.type === "row").length;

		it("falls back to the default radius when the caller does not pass one", () => {
			const rows = makeRowsWithChange(20, 20);
			expect(countRowItems(buildDisplayItems(rows, {}))).toBe(CONTEXT_RADIUS * 2 + 1);
			expect(countRowItems(buildDisplayItems(rows, {}, CONTEXT_RADIUS))).toBe(CONTEXT_RADIUS * 2 + 1);
		});

		it("keeps more context rows for a larger radius", () => {
			const rows = makeRowsWithChange(20, 20);
			// 20 context rows on each side of the change, 10 visible per side.
			expect(countRowItems(buildDisplayItems(rows, {}, 10))).toBe(21);
		});

		it("stops collapsing entirely once the radius reaches the surrounding context", () => {
			const rows = makeRowsWithChange(20, 20);
			const items = buildDisplayItems(rows, {}, 15);
			expect(items.every((item) => item.type === "row")).toBe(true);
			expect(countRowItems(items)).toBe(rows.length);
		});

		it("keeps fewer context rows for a smaller radius", () => {
			const rows = makeRowsWithChange(20, 20);
			expect(countRowItems(buildDisplayItems(rows, {}, 1))).toBe(3);
		});
	});

	describe("boolean expand (legacy)", () => {
		it("marks block as expanded when expandedBlocks has true for the block id", () => {
			const rows = makeContextRows(20);
			const items = buildDisplayItems(rows, {});
			expect(items.length).toBe(1);
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const expandedItems = buildDisplayItems(rows, { [blockId]: true });
			expect(expandedItems.length).toBe(1);
			if (expandedItems[0]!.type === "collapsed") {
				expect(expandedItems[0]!.block.expanded).toBe(true);
				expect(expandedItems[0]!.block.rows.length).toBe(20);
			}
		});
	});

	describe("incremental expand from top", () => {
		it("reveals N lines from the top and reduces the collapsed block count", () => {
			const rows = makeContextRows(50);
			const items = buildDisplayItems(rows, {});
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const result = buildDisplayItems(rows, { [blockId]: { top: 10, bottom: 0 } });
			const visibleRows = result.filter((item) => item.type === "row");
			const collapsedBlocks = result.filter((item) => item.type === "collapsed");
			expect(visibleRows.length).toBe(10);
			expect(collapsedBlocks.length).toBe(1);
			if (collapsedBlocks[0]!.type === "collapsed") {
				expect(collapsedBlocks[0]!.block.count).toBe(40);
			}
			for (let i = 0; i < 10; i += 1) {
				const item = result[i]!;
				expect(item.type).toBe("row");
				if (item.type === "row") {
					expect(item.row.lineNumber).toBe(i + 1);
				}
			}
		});
	});

	describe("incremental expand from bottom", () => {
		it("reveals N lines from the bottom and reduces the collapsed block count", () => {
			const rows = makeContextRows(50);
			const items = buildDisplayItems(rows, {});
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const result = buildDisplayItems(rows, { [blockId]: { top: 0, bottom: 10 } });
			const visibleRows = result.filter((item) => item.type === "row");
			const collapsedBlocks = result.filter((item) => item.type === "collapsed");
			expect(visibleRows.length).toBe(10);
			expect(collapsedBlocks.length).toBe(1);
			if (collapsedBlocks[0]!.type === "collapsed") {
				expect(collapsedBlocks[0]!.block.count).toBe(40);
			}
			for (let i = 0; i < 10; i += 1) {
				const item = result[result.length - 10 + i]!;
				expect(item.type).toBe("row");
				if (item.type === "row") {
					expect(item.row.lineNumber).toBe(41 + i);
				}
			}
		});
	});

	describe("incremental expand from both ends", () => {
		it("reveals lines from both top and bottom simultaneously", () => {
			const rows = makeContextRows(60);
			const items = buildDisplayItems(rows, {});
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const result = buildDisplayItems(rows, { [blockId]: { top: 15, bottom: 10 } });
			const visibleRows = result.filter((item) => item.type === "row");
			const collapsedBlocks = result.filter((item) => item.type === "collapsed");
			expect(visibleRows.length).toBe(25);
			expect(collapsedBlocks.length).toBe(1);
			if (collapsedBlocks[0]!.type === "collapsed") {
				expect(collapsedBlocks[0]!.block.count).toBe(35);
			}
		});

		it("fully resolves when top + bottom >= total count", () => {
			const rows = makeContextRows(30);
			const items = buildDisplayItems(rows, {});
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const result = buildDisplayItems(rows, { [blockId]: { top: 20, bottom: 20 } });
			expect(result.filter((item) => item.type === "collapsed").length).toBe(0);
			expect(result.filter((item) => item.type === "row").length).toBe(30);
		});
	});

	describe("edge cases", () => {
		it("handles top reveal exceeding block count", () => {
			const rows = makeContextRows(20);
			const items = buildDisplayItems(rows, {});
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const result = buildDisplayItems(rows, { [blockId]: { top: 100, bottom: 0 } });
			expect(result.filter((item) => item.type === "collapsed").length).toBe(0);
			expect(result.length).toBe(20);
		});

		it("preserves block id across incremental expansions", () => {
			const rows = makeContextRows(50);
			const items = buildDisplayItems(rows, {});
			const blockId = items[0]!.type === "collapsed" ? items[0]!.block.id : "";
			const result1 = buildDisplayItems(rows, { [blockId]: { top: 10, bottom: 0 } });
			const remainingBlock1 = result1.find((item) => item.type === "collapsed");
			expect(remainingBlock1).toBeDefined();
			if (remainingBlock1 && remainingBlock1.type === "collapsed") {
				expect(remainingBlock1.block.id).toBe(blockId);
			}
			const result2 = buildDisplayItems(rows, { [blockId]: { top: 20, bottom: 0 } });
			const remainingBlock2 = result2.find((item) => item.type === "collapsed");
			if (remainingBlock2 && remainingBlock2.type === "collapsed") {
				expect(remainingBlock2.block.id).toBe(blockId);
				expect(remainingBlock2.block.count).toBe(30);
			}
		});

		it("handles empty rows", () => {
			expect(buildDisplayItems([], {}).length).toBe(0);
		});

		it("constants have expected values", () => {
			expect(CONTEXT_RADIUS).toBe(3);
			expect(MIN_COLLAPSE_LINES).toBe(8);
			expect(INCREMENTAL_EXPAND_STEP).toBe(20);
			expect(INCREMENTAL_EXPAND_THRESHOLD).toBe(40);
		});
	});
});

describe("single-file component highlighting", () => {
	const vueSource = [
		"<template>",
		'  <div class="card">{{ count }}</div>',
		"</template>",
		"",
		'<script setup lang="ts">',
		"const count: number = 0;",
		"</script>",
	].join("\n");

	it("resolves SFC paths to a sensible primary language", () => {
		expect(resolvePrismLanguage("src/App.vue")).toBe("markup");
		expect(resolvePrismLanguage("src/Button.svelte")).toBe("markup");
		expect(resolvePrismLanguage("src/Card.astro")).toBe("markup");
	});

	it("resolves a grammar for every line of a vue file", () => {
		const grammars = resolvePrismLineGrammars("src/App.vue", vueSource);
		expect(grammars).toHaveLength(7);
		expect(grammars.every((lineGrammar) => lineGrammar.grammar != null)).toBe(true);
		expect(grammars.map((lineGrammar) => lineGrammar.language)).toEqual([
			"markup",
			"markup",
			"markup",
			"markup",
			"markup",
			"typescript",
			"markup",
		]);
	});

	it("highlights template and script lines into token spans", () => {
		const rows = buildUnifiedDiffRows(null, vueSource);
		const highlighter = createDiffLineHighlighter({ path: "src/App.vue", oldText: null, newText: vueSource });
		for (const row of rows) {
			highlighter.highlightRow(row);
		}
		const templateLine = highlighter.getHighlightedHtml(rows[1]!) ?? "";
		expect(templateLine).toContain("token tag");
		expect(templateLine).toContain("token attr-name");
		const scriptLine = highlighter.getHighlightedHtml(rows[5]!) ?? "";
		expect(scriptLine).toContain("token keyword");
		expect(scriptLine).toContain("count");
	});

	it("keeps one grammar for every line of a plain file", () => {
		const source = "const a: number = 1;\nconst b = 2;";
		const grammars = resolvePrismLineGrammars("src/a.ts", source);
		expect(grammars).toHaveLength(2);
		expect(grammars.every((lineGrammar) => lineGrammar.language === "typescript")).toBe(true);

		const rows = buildUnifiedDiffRows(null, source);
		const highlighter = createDiffLineHighlighter({ path: "src/a.ts", oldText: null, newText: source });
		for (const row of rows) {
			highlighter.highlightRow(row);
		}
		expect(highlighter.getHighlightedHtml(rows[0]!)).toContain("token keyword");
	});

	it("resolves svelte and astro block grammars", () => {
		const svelteSource = ['<script lang="ts">', "let a: number = 1;", "</script>"].join("\n");
		expect(
			resolvePrismLineGrammars("src/Button.svelte", svelteSource).map((lineGrammar) => lineGrammar.language),
		).toEqual(["markup", "typescript", "markup"]);

		const astroSource = ["---", "const a = 1;", "---", '<style lang="scss">', ".a { color: red; }", "</style>"].join(
			"\n",
		);
		expect(
			resolvePrismLineGrammars("src/Card.astro", astroSource).map((lineGrammar) => lineGrammar.language),
		).toEqual(["markup", "markup", "markup", "markup", "scss", "markup"]);
	});
});

interface RecordedHighlight {
	line: string;
	language: string | null;
}

function createRecordingHighlighter(options: DiffLineHighlighterOptions): {
	highlighter: DiffLineHighlighter;
	calls: RecordedHighlight[];
} {
	const calls: RecordedHighlight[] = [];
	const highlighter = createDiffLineHighlighter({
		...options,
		highlightLine: (line, grammar, language) => {
			calls.push({ line, language });
			return getHighlightedLineHtml(line, grammar, language);
		},
	});
	return { highlighter, calls };
}

/** Every row the diff puts in the DOM, in render order. */
function renderedRowTexts(items: readonly DiffDisplayItem[]): string[] {
	const texts: string[] = [];
	for (const item of items) {
		if (item.type === "row") {
			texts.push(item.row.text);
			continue;
		}
		if (item.block.expanded) {
			texts.push(...item.block.rows.map((row) => row.text));
		}
	}
	return texts;
}

/** A source where every line is unique, so recorded highlight calls are identifiable. */
function makeUniqueLineSource(count: number): string[] {
	const lines: string[] = [];
	for (let index = 1; index <= count; index += 1) {
		lines.push(`const value${index} = ${index};`);
	}
	return lines;
}

function makeSingleChangeDiff(rowCount = 60): { oldText: string; newText: string; rows: UnifiedDiffRow[] } {
	const oldLines = makeUniqueLineSource(rowCount);
	const newLines = [...oldLines];
	newLines[rowCount / 2] = "const changed = true;";
	const oldText = oldLines.join("\n");
	const newText = newLines.join("\n");
	return { oldText, newText, rows: buildUnifiedDiffRows(oldText, newText) };
}

describe("visible-line highlighting", () => {
	it("requests highlighting only for the rows the diff renders", () => {
		const { oldText, newText, rows } = makeSingleChangeDiff();
		const displayItems = buildDisplayItems(rows, {});
		const { highlighter, calls } = createRecordingHighlighter({ path: "src/a.ts", oldText, newText });

		// Nothing is highlighted up front: until the render asks for a row it
		// shows plain text, which is what keeps a file switch instant.
		expect(highlighter.getHighlightedHtml(rows[0]!)).toBeNull();

		const targets = collectHighlightTargets(displayItems);
		for (const row of targets) {
			highlighter.highlightRow(row);
		}

		// 61 diff rows for the whole file, but the collapsed context leaves one
		// hunk plus CONTEXT_RADIUS of surrounding context on screen.
		expect(rows).toHaveLength(61);
		expect(calls).toHaveLength(8);
		expect(calls.map((call) => call.line)).toEqual(renderedRowTexts(displayItems));
		expect(highlighter.getHighlightedHtml(targets[0]!)).toContain("token keyword");

		const collapsedBlock = displayItems.flatMap((item) => (item.type === "collapsed" ? [item.block] : []))[0];
		if (!collapsedBlock) {
			throw new Error("expected a collapsed context block");
		}
		expect(collapsedBlock.count).toBe(27);
		expect(collapsedBlock.rows.every((row) => !highlighter.isHighlighted(row))).toBe(true);
		expect(highlighter.getHighlightedHtml(collapsedBlock.rows[0]!)).toBeNull();
	});

	it("highlights a collapsed block's rows exactly once when it is expanded", () => {
		const { oldText, newText, rows } = makeSingleChangeDiff();
		const collapsedItems = buildDisplayItems(rows, {});
		const block = collapsedItems.flatMap((item) => (item.type === "collapsed" ? [item.block] : []))[0];
		if (!block) {
			throw new Error("expected a collapsed context block");
		}

		const { highlighter, calls } = createRecordingHighlighter({ path: "src/a.ts", oldText, newText });
		for (const row of collectHighlightTargets(collapsedItems)) {
			highlighter.highlightRow(row);
		}
		const highlightedWhileCollapsed = calls.length;

		const expandedItems = buildDisplayItems(rows, { [block.id]: true });
		const expandedBlock = expandedItems.flatMap((item) =>
			item.type === "collapsed" && item.block.expanded ? [item.block] : [],
		)[0];
		// Expanding reveals the same rows, with the same content, that were hidden.
		expect(expandedBlock?.rows.map((row) => row.text)).toEqual(block.rows.map((row) => row.text));

		const pending = pendingHighlightTargets(highlighter, collectHighlightTargets(expandedItems));
		expect(pending).toHaveLength(block.count);
		for (const row of pending) {
			highlighter.highlightRow(row);
		}
		expect(calls).toHaveLength(highlightedWhileCollapsed + block.count);

		// Rendering the expanded block again (a re-render, a scroll, collapsing
		// and re-expanding) adds no work: the cache is per side and line.
		const secondPass = pendingHighlightTargets(
			highlighter,
			collectHighlightTargets(buildDisplayItems(rows, { [block.id]: true })),
		);
		expect(secondPass).toHaveLength(0);
		for (const row of secondPass) {
			highlighter.highlightRow(row);
		}
		expect(calls).toHaveLength(highlightedWhileCollapsed + block.count);
	});

	it("uses the grammar of the side each vue row shows", () => {
		const oldText = [
			"<template>",
			'  <p class="card">hi</p>',
			"</template>",
			"<script>",
			"const count = 1;",
			"</script>",
		].join("\n");
		const newText = [
			"<template>",
			'  <p class="card">hi</p>',
			"</template>",
			'<script lang="ts">',
			"const count: number = 2;",
			"</script>",
		].join("\n");

		const rows = buildUnifiedDiffRows(oldText, newText);
		const displayItems = buildDisplayItems(rows, {});
		const { highlighter, calls } = createRecordingHighlighter({ path: "src/App.vue", oldText, newText });
		for (const row of collectHighlightTargets(displayItems)) {
			highlighter.highlightRow(row);
		}

		expect(calls).toContainEqual({ line: '  <p class="card">hi</p>', language: "markup" });
		expect(calls).toContainEqual({ line: "const count = 1;", language: "javascript" });
		expect(calls).toContainEqual({ line: "const count: number = 2;", language: "typescript" });

		const removedRow = rows.find((row) => row.variant === "removed" && row.text === "const count = 1;");
		const addedRow = rows.find((row) => row.variant === "added" && row.text === "const count: number = 2;");
		// Same line number on both sides, but the old `<script>` block is plain
		// javascript while the new one is typescript, so the cache is per side.
		expect(removedRow?.lineNumber).toBe(5);
		expect(addedRow?.lineNumber).toBe(5);
		expect(removedRow && highlighter.getGrammar(removedRow).language).toBe("javascript");
		expect(addedRow && highlighter.getGrammar(addedRow).language).toBe("typescript");
		expect(highlighter.getHighlightedHtml(addedRow!)).toContain("token builtin");
	});
});

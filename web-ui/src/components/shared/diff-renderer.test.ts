import { describe, expect, it } from "vitest";
import {
	buildDisplayItems,
	buildHighlightedLineMap,
	CONTEXT_RADIUS,
	INCREMENTAL_EXPAND_STEP,
	INCREMENTAL_EXPAND_THRESHOLD,
	MIN_COLLAPSE_LINES,
	resolvePrismLanguage,
	resolvePrismLineGrammars,
	type UnifiedDiffRow,
} from "@/components/shared/diff-renderer";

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
		const highlighted = buildHighlightedLineMap(vueSource, resolvePrismLineGrammars("src/App.vue", vueSource));
		const templateLine = highlighted.get(2) ?? "";
		expect(templateLine).toContain("token tag");
		expect(templateLine).toContain("token attr-name");
		const scriptLine = highlighted.get(6) ?? "";
		expect(scriptLine).toContain("token keyword");
		expect(scriptLine).toContain("count");
	});

	it("keeps one grammar for every line of a plain file", () => {
		const source = "const a: number = 1;\nconst b = 2;";
		const grammars = resolvePrismLineGrammars("src/a.ts", source);
		expect(grammars).toHaveLength(2);
		expect(grammars.every((lineGrammar) => lineGrammar.language === "typescript")).toBe(true);
		expect(buildHighlightedLineMap(source, grammars).get(1)).toContain("token keyword");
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

import { describe, expect, it } from "vitest";

import { isSfcLanguageTag, isSfcPath, resolveSfcLineLanguages } from "@/components/shared/sfc-language";

function resolve(source: string | string[]): (string | null)[] {
	return resolveSfcLineLanguages(Array.isArray(source) ? source : source.split("\n"));
}

describe("isSfcPath", () => {
	it("accepts vue, svelte and astro paths in any case", () => {
		expect(isSfcPath("src/App.vue")).toBe(true);
		expect(isSfcPath("src/lib/Widget.svelte")).toBe(true);
		expect(isSfcPath("src/pages/index.astro")).toBe(true);
		expect(isSfcPath("src/App.VUE")).toBe(true);
	});

	it("rejects other extensions and paths without one", () => {
		expect(isSfcPath("src/App.ts")).toBe(false);
		expect(isSfcPath("src/index.html")).toBe(false);
		expect(isSfcPath("src/vue")).toBe(false);
		expect(isSfcPath("Makefile")).toBe(false);
	});

	it("recognises the fence language tags used by markdown", () => {
		expect(isSfcLanguageTag("vue")).toBe(true);
		expect(isSfcLanguageTag("Svelte")).toBe(true);
		expect(isSfcLanguageTag("astro")).toBe(true);
		expect(isSfcLanguageTag("html")).toBe(false);
	});
});

describe("resolveSfcLineLanguages", () => {
	it("returns markup for a template-only file", () => {
		expect(resolve(["<template>", '  <div class="a">hi</div>', "</template>"])).toEqual([
			"markup",
			"markup",
			"markup",
		]);
	});

	it("splits a full SFC into template, script and style blocks", () => {
		const source = [
			"<template>",
			'  <div class="a">{{ count }}</div>',
			"</template>",
			"",
			'<script setup lang="ts">',
			"const count: number = 0;",
			"</script>",
			"",
			'<style lang="scss" scoped>',
			".a { color: red; }",
			"</style>",
		].join("\n");

		expect(resolve(source)).toEqual([
			"markup",
			"markup",
			"markup",
			"markup",
			"markup",
			"typescript",
			"markup",
			"markup",
			"markup",
			"scss",
			"markup",
		]);
	});

	it("defaults a script without lang to javascript", () => {
		expect(resolve(["<script>", "const a = 1;", "</script>"])).toEqual(["markup", "javascript", "markup"]);
	});

	it("handles <script setup> with and without lang", () => {
		expect(resolve(["<script setup>", "const a = 1;", "</script>"])).toEqual(["markup", "javascript", "markup"]);
		expect(resolve(["<script setup lang='ts'>", "const a = 1;", "</script>"])).toEqual([
			"markup",
			"typescript",
			"markup",
		]);
	});

	it("maps tsx and jsx script flavours", () => {
		expect(resolve(['<script lang="tsx">', "const el = <div />;", "</script>"])).toEqual(["markup", "tsx", "markup"]);
		expect(resolve(['<script lang="jsx">', "const el = <div />;", "</script>"])).toEqual(["markup", "jsx", "markup"]);
	});

	it("maps style dialects and defaults to css", () => {
		expect(resolve(["<style scoped>", "a { color: red; }", "</style>"])).toEqual(["markup", "css", "markup"]);
		expect(resolve(['<style lang="scss">', "a { color: red; }", "</style>"])).toEqual(["markup", "scss", "markup"]);
		expect(resolve(['<style lang="sass">', "a", "  color: red", "</style>"])).toEqual([
			"markup",
			"sass",
			"sass",
			"markup",
		]);
		expect(resolve(['<style lang="less">', "a { color: red; }", "</style>"])).toEqual(["markup", "less", "markup"]);
	});

	it("keeps an opening tag spread over several lines in the previous block", () => {
		const source = ["<script", "  setup", '  lang="ts"', ">", "const a = 1;", "</script>"].join("\n");
		expect(resolve(source)).toEqual(["markup", "markup", "markup", "markup", "typescript", "markup"]);
	});

	it("does not leave a template block early on a nested template", () => {
		const source = [
			"<template>",
			'  <template v-if="a">',
			"    <span>x</span>",
			"  </template>",
			"  <script>",
			"    const nested = 1;",
			"  </script>",
			"</template>",
		].join("\n");

		// The nested `<script>` is template content, not a script block.
		expect(resolve(source)).toEqual(Array.from({ length: 8 }, () => "markup"));
	});

	it("only ends a block on its own closing tag", () => {
		const source = ["<script>", 'const tpl = "</template>";', "const a = 1;", "</script>"].join("\n");
		expect(resolve(source)).toEqual(["markup", "javascript", "javascript", "markup"]);
	});

	it("falls back to markup for an unclosed block at EOF", () => {
		const source = ["<template>", "  <div>x</div>", "</template>", '<script lang="ts">', "const a = 1;"].join("\n");
		expect(resolve(source)).toEqual(["markup", "markup", "markup", "markup", "markup"]);
	});

	it("falls back to the block default for unknown lang values", () => {
		expect(resolve(['<script lang="coffee">', "a = 1", "</script>"])).toEqual(["markup", "javascript", "markup"]);
		expect(resolve(['<style lang="stylus">', "a", "  color: red", "</style>"])).toEqual([
			"markup",
			"css",
			"css",
			"markup",
		]);
	});

	it("matches tag names case-insensitively", () => {
		expect(resolve(["<SCRIPT LANG='TS'>", "const a = 1;", "</SCRIPT>"])).toEqual(["markup", "typescript", "markup"]);
	});

	it("ignores block tags inside comments", () => {
		const source = [
			"<!-- <script lang='ts'> -->",
			"<template>",
			"  <div>x</div>",
			"</template>",
			'<script lang="ts">',
			"const a = 1;",
			"</script>",
		].join("\n");

		expect(resolve(source)).toEqual(["markup", "markup", "markup", "markup", "markup", "typescript", "markup"]);
	});

	it("resolves svelte and astro sources with the same rules", () => {
		const source = [
			'<script lang="ts">',
			"let count = 0;",
			"</script>",
			"",
			"<button>{count}</button>",
			"",
			"<style>",
			"button { color: red; }",
			"</style>",
		].join("\n");

		expect(resolve(source)).toEqual([
			"markup",
			"typescript",
			"markup",
			"markup",
			"markup",
			"markup",
			"markup",
			"css",
			"markup",
		]);
		expect(isSfcPath("src/Button.svelte")).toBe(true);
		expect(isSfcPath("src/Card.astro")).toBe(true);
	});
});

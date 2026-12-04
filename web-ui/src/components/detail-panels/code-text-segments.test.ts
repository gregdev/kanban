import { describe, expect, it } from "vitest";

import { splitCodeText } from "@/components/detail-panels/code-text-segments";

function fence(language: string, source: string): string {
	return ["```" + language, source, "```"].join("\n");
}

describe("splitCodeText", () => {
	it("returns inline segments only when there is no fence", () => {
		expect(splitCodeText("run `pnpm test` first")).toEqual([
			{ type: "text", value: "run " },
			{ type: "inlineCode", value: "pnpm test" },
			{ type: "text", value: " first" },
		]);
	});

	it("splits a fenced block out of surrounding prose", () => {
		expect(splitCodeText(`Before\n${fence("ts", "const a = 1;")}\nAfter`)).toEqual([
			{ type: "text", value: "Before" },
			{ type: "fence", language: "ts", code: "const a = 1;", closed: true },
			{ type: "text", value: "After" },
		]);
	});

	it("drops the blank lines that only separate prose from a block", () => {
		expect(splitCodeText(`Before\n\n${fence("", "x")}\n\nAfter`)).toEqual([
			{ type: "text", value: "Before" },
			{ type: "fence", language: null, code: "x", closed: true },
			{ type: "text", value: "After" },
		]);
	});

	it("keeps the block's own blank lines and indentation", () => {
		expect(splitCodeText(fence("py", "def f():\n\n    return 1"))).toEqual([
			{ type: "fence", language: "py", code: "def f():\n\n    return 1", closed: true },
		]);
	});

	it("keeps a still-streaming block open until its delimiter arrives", () => {
		expect(splitCodeText("```ts\nconst a = 1;\n")).toEqual([
			{ type: "fence", language: "ts", code: "const a = 1;", closed: false },
		]);
		expect(splitCodeText("```ts\nconst a = 1;\n```")[0]).toEqual({
			type: "fence",
			language: "ts",
			code: "const a = 1;",
			closed: true,
		});
	});

	it("renders an empty open fence without inventing a blank line", () => {
		expect(splitCodeText("```\n")).toEqual([{ type: "fence", language: null, code: "", closed: false }]);
	});

	it("reads the language from the first word of the info string", () => {
		expect(splitCodeText('```ts title="x"\nconst a = 1;\n```')).toEqual([
			{ type: "fence", language: "ts", code: "const a = 1;", closed: true },
		]);
	});

	it("handles tilde fences and up to three leading spaces", () => {
		expect(splitCodeText("~~~js\nx\n~~~")).toEqual([{ type: "fence", language: "js", code: "x", closed: true }]);
		expect(splitCodeText("  ```js\nx\n  ```")).toEqual([{ type: "fence", language: "js", code: "x", closed: true }]);
	});

	it("does not split inline code inside a fenced block", () => {
		expect(splitCodeText(fence("md", "`x`"))).toEqual([{ type: "fence", language: "md", code: "`x`", closed: true }]);
	});

	it("handles several blocks in one message", () => {
		expect(splitCodeText(`a\n${fence("", "one")}\nmid\n${fence("", "two")}\nb`)).toEqual([
			{ type: "text", value: "a" },
			{ type: "fence", language: null, code: "one", closed: true },
			{ type: "text", value: "mid" },
			{ type: "fence", language: null, code: "two", closed: true },
			{ type: "text", value: "b" },
		]);
	});

	it("leaves backticks mid-line literal, because a fence starts a line", () => {
		expect(splitCodeText("use ``` like this")).toEqual([{ type: "text", value: "use ``` like this" }]);
	});

	it("keeps inline spans between fences", () => {
		expect(splitCodeText(`\`a\`\n${fence("", "b")}\n\`c\``)).toEqual([
			{ type: "inlineCode", value: "a" },
			{ type: "fence", language: null, code: "b", closed: true },
			{ type: "inlineCode", value: "c" },
		]);
	});
});

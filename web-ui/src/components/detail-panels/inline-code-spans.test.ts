import { describe, expect, it } from "vitest";

import { splitInlineCode } from "@/components/detail-panels/inline-code-spans";

describe("splitInlineCode", () => {
	it("splits a single inline code span out of surrounding text", () => {
		expect(splitInlineCode("run `pnpm test` first")).toEqual([
			{ type: "text", value: "run " },
			{ type: "code", value: "pnpm test" },
			{ type: "text", value: " first" },
		]);
	});

	it("splits several spans on one line", () => {
		expect(splitInlineCode("use `a` then `b` ok")).toEqual([
			{ type: "text", value: "use " },
			{ type: "code", value: "a" },
			{ type: "text", value: " then " },
			{ type: "code", value: "b" },
			{ type: "text", value: " ok" },
		]);
	});

	it("keeps text without a backtick as one text segment", () => {
		expect(splitInlineCode("nothing but plain prose")).toEqual([{ type: "text", value: "nothing but plain prose" }]);
	});

	it("leaves an unmatched opener literal until its closer streams in", () => {
		expect(splitInlineCode("call `useTaskScr")).toEqual([{ type: "text", value: "call `useTaskScr" }]);
		expect(splitInlineCode("call `useTaskScroll` now")).toEqual([
			{ type: "text", value: "call " },
			{ type: "code", value: "useTaskScroll" },
			{ type: "text", value: " now" },
		]);
	});

	it("matches a double-backtick opener with a double-backtick closer only", () => {
		expect(splitInlineCode("``a ` b``")).toEqual([{ type: "code", value: "a ` b" }]);
	});

	it("treats an escaped backtick as literal text", () => {
		expect(splitInlineCode("write \\`not code\\` here")).toEqual([
			{ type: "text", value: "write \\`not code\\` here" },
		]);
	});

	it("keeps a newline inside a span", () => {
		expect(splitInlineCode("before `line one\nline two` after")).toEqual([
			{ type: "text", value: "before " },
			{ type: "code", value: "line one\nline two" },
			{ type: "text", value: " after" },
		]);
	});

	it("leaves fenced triple backticks literal", () => {
		const fenced = "```ts\nconst answer = 1;\n```";
		expect(splitInlineCode(fenced)).toEqual([{ type: "text", value: fenced }]);
	});

	it("still splits inline spans between fenced runs", () => {
		const text = "```\n`x`\n```";
		expect(splitInlineCode(text)).toEqual([
			{ type: "text", value: "```\n" },
			{ type: "code", value: "x" },
			{ type: "text", value: "\n```" },
		]);
	});
});

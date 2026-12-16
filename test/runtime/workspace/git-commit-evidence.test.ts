import { describe, expect, it } from "vitest";

import { parseGitCherryMissingCommitCount } from "../../../src/workspace/git-commit-evidence";

describe("parseGitCherryMissingCommitCount", () => {
	it("treats empty output as fully landed (ancestors in baseRef)", () => {
		expect(parseGitCherryMissingCommitCount("")).toBe(0);
	});

	it("treats every patch-equivalent '-' entry as landed", () => {
		expect(parseGitCherryMissingCommitCount("- 1111111\n- 2222222\n")).toBe(0);
	});

	it("counts every '+' entry as still missing from baseRef", () => {
		expect(parseGitCherryMissingCommitCount("- 1111111\n+ 2222222\n+ 3333333\n")).toBe(2);
	});
});

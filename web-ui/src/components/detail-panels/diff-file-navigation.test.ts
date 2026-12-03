import { describe, expect, it } from "vitest";

import { getAdjacentDiffFilePath, resolveDiffFileIndex } from "@/components/detail-panels/diff-file-navigation";

describe("diff file navigation", () => {
	const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];

	it("resolves the selected index and falls back to the first file", () => {
		expect(resolveDiffFileIndex(paths, "src/b.ts")).toBe(1);
		expect(resolveDiffFileIndex(paths, null)).toBe(0);
		expect(resolveDiffFileIndex(paths, "src/missing.ts")).toBe(0);
		expect(resolveDiffFileIndex([], "src/a.ts")).toBe(-1);
	});

	it("steps to the neighbouring file and stops at the ends", () => {
		expect(getAdjacentDiffFilePath(paths, "src/a.ts", 1)).toBe("src/b.ts");
		expect(getAdjacentDiffFilePath(paths, "src/b.ts", 1)).toBe("src/c.ts");
		expect(getAdjacentDiffFilePath(paths, "src/b.ts", -1)).toBe("src/a.ts");
		expect(getAdjacentDiffFilePath(paths, "src/a.ts", -1)).toBeNull();
		expect(getAdjacentDiffFilePath(paths, "src/c.ts", 1)).toBeNull();
	});

	it("restarts at the first file when the diff changes underneath the selection", () => {
		const nextPaths = ["src/new.ts", "src/other.ts"];
		expect(resolveDiffFileIndex(nextPaths, "src/b.ts")).toBe(0);
		expect(getAdjacentDiffFilePath(nextPaths, "src/b.ts", 1)).toBe("src/other.ts");
		expect(getAdjacentDiffFilePath(nextPaths, "src/b.ts", -1)).toBeNull();
	});
});

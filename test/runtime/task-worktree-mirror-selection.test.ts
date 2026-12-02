import { describe, expect, it } from "vitest";

import { selectIgnoredPathsToMirror } from "../../src/workspace/task-worktree";

const DEPENDENCY_SKIP_PATHS = ["node_modules", "web-ui/node_modules"];

/** What `git ls-files --others --ignored --exclude-per-directory=.gitignore --directory` returns here. */
const IGNORED_PATHS = ["node_modules/", "web-ui/node_modules/", ".env", ".husky/_/", "dist/"];

function select(
	mode: "all" | "except-dependencies" | "only-dependencies",
	overrides: { ignoredPaths?: string[]; turbopackSkipPaths?: string[] } = {},
): string[] {
	return selectIgnoredPathsToMirror({
		ignoredPaths: overrides.ignoredPaths ?? IGNORED_PATHS,
		turbopackNodeModulesSkipPaths: new Set(overrides.turbopackSkipPaths ?? []),
		dependencySkipPaths: DEPENDENCY_SKIP_PATHS,
		mode,
	}).sort();
}

describe("selectIgnoredPathsToMirror", () => {
	it("mirrors every ignored path when nothing prepares the worktree", () => {
		expect(select("all")).toEqual([".env", ".husky/_", "dist", "node_modules", "web-ui/node_modules"]);
	});

	it("leaves dependency directories to a setup command", () => {
		// Installing through a `node_modules` symlink is the corruption this
		// whole mechanism exists to prevent.
		expect(select("except-dependencies")).toEqual([".env", ".husky/_", "dist"]);
	});

	it("restores only dependency directories for the failed-install fallback", () => {
		// The fallback must not re-point source trees that are already checked
		// out in the worktree.
		expect(select("only-dependencies")).toEqual(["node_modules", "web-ui/node_modules"]);
	});

	it("never mirrors a collapsed directory that contains a dependency directory", () => {
		// `git ls-files --directory` collapses a fully untracked directory to its
		// root, so `web-ui/` has to be treated as a dependency path too.
		expect(select("except-dependencies", { ignoredPaths: ["web-ui/", ".env"] })).toEqual([".env"]);
		// The fallback mirrors the directories the install would have created, not
		// the collapsed parent: symlinking `web-ui/` over the worktree would
		// replace files it checked out.
		expect(select("only-dependencies", { ignoredPaths: ["web-ui/", ".env"] })).toEqual([
			"node_modules",
			"web-ui/node_modules",
		]);
	});

	it("keeps Turbopack app node_modules out of every mode", () => {
		// Next/Turbopack copies node_modules instead of sharing it, so a symlink
		// there breaks its resolution (see task-worktree-turbopack.ts).
		expect(select("except-dependencies", { turbopackSkipPaths: ["dist"] })).toEqual([".env", ".husky/_"]);
		expect(select("only-dependencies", { turbopackSkipPaths: ["web-ui/node_modules"] })).toEqual(["node_modules"]);
		expect(select("all", { turbopackSkipPaths: ["web-ui/node_modules"] })).toEqual([
			".env",
			".husky/_",
			"dist",
			"node_modules",
		]);
	});

	it("drops paths that must never be symlinked", () => {
		expect(select("all", { ignoredPaths: [".git/", "Thumbs.db", ".env"] })).toEqual([".env"]);
	});
});

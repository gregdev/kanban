// Repository guard: `.cline/kanban/config.json` is runtime-written local state,
// so it must stay out of git. The same applies to the restart command that
// `pnpm run rebuild` remembers in `.cline/kanban/rebuild.local.json`.
//
// It was tracked once, which made the app dirty the working tree on every
// settings change - and this repo's commit choreography stashes/pops pending
// changes in the base checkout, so a rewritten tracked file gets swept into a
// task commit. The ignore entry is the exact path, never the whole `.cline`
// directory: `.cline/kanban/config.example.json` is tracked on purpose.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RUNTIME_CONFIG_PATH = ".cline/kanban/config.json";
const REBUILD_STATE_PATH = ".cline/kanban/rebuild.local.json";
const EXAMPLE_CONFIG_PATH = ".cline/kanban/config.example.json";

function readIgnoreLines(): string[] {
	const raw = readFileSync(`${REPO_ROOT}.gitignore`, "utf8");
	return raw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
}

describe("runtime config gitignore guard", () => {
	it("ignores the exact runtime config path", () => {
		expect(readIgnoreLines()).toContain(RUNTIME_CONFIG_PATH);
	});

	it("ignores the rebuild restart-command cache", () => {
		// Machine-local state written by `pnpm run rebuild`; a tracked copy would
		// hand one machine's service command to the next checkout.
		expect(readIgnoreLines()).toContain(REBUILD_STATE_PATH);
	});

	it("does not ignore the whole .cline directory", () => {
		// A directory-wide rule would also swallow the tracked example and any
		// future genuinely shared file under `.cline/`.
		const directoryRules = [".cline", ".cline/", ".cline/*", ".cline/**", "/.cline", "/.cline/"];
		for (const rule of directoryRules) {
			expect(readIgnoreLines()).not.toContain(rule);
		}
	});

	it("ships the tracked example config that the ignore comment points at", () => {
		expect(existsSync(`${REPO_ROOT}${EXAMPLE_CONFIG_PATH}`)).toBe(true);
	});
});

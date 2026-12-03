import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/**
 * Guards the workspace against installing more than one copy of `vitest`.
 *
 * `vitest` declares `@opentelemetry/api` as an *optional peer*, and
 * `autoInstallPeers` resolves that range per importer. When one importer's
 * graph already carried 1.9.1 and another resolved the same range to 1.10.0,
 * pnpm wrote two peer-suffixed `vitest@5.1.1(...)` directories and therefore
 * two live copies of vitest's module-level runner state. A `web-ui` test file
 * whose `import "vitest"` landed on the copy that did not own the runner then
 * failed collection at its top-level `describe(...)` with
 * `TypeError: Cannot read properties of undefined (reading 'config')` - `0
 * test`, one failed suite, no assertion error - and whether a given file
 * tripped it changed when the file was renamed or a byte was appended.
 *
 * `pnpm-workspace.yaml` pins `@opentelemetry/api` to keep both graphs on the
 * same peer set. These assertions are the cheap tripwire: they read only the
 * committed lockfile, so they hold without an install and fail loudly if the
 * pin is dropped or a new importer resolves a different peer set.
 */
const LOCKFILE_PATH = new URL("../../pnpm-lock.yaml", import.meta.url);
/** `  vitest@5.1.1(@opentelemetry/api@1.9.1)(...)`: one entry per peer set. */
const PEER_SUFFIXED_VITEST_KEY = /^ {2}vitest@\d[^\n(]*\(/gm;

function readLockfile(): string {
	return readFileSync(LOCKFILE_PATH, "utf-8");
}

/**
 * Collects the `vitest` version each workspace importer resolved.
 *
 * A lockfile importer entry is an indented block (`    vitest:` followed by
 * `specifier:` and `version:`), so this walks the block instead of assuming a
 * line number or ordering.
 */
function collectImporterVitestVersions(lockfile: string): string[] {
	const lines = lockfile.split("\n");
	const versions: string[] = [];

	for (let index = 0; index < lines.length; index += 1) {
		const blockStart = /^( +)vitest:\s*$/.exec(lines[index]);
		if (!blockStart) {
			continue;
		}

		const blockIndent = blockStart[1].length;
		for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
			const line = lines[cursor];
			if (line.trim().length === 0) {
				continue;
			}

			const lineIndent = line.length - line.trimStart().length;
			if (lineIndent <= blockIndent) {
				break;
			}

			const version = /^\s*version:\s*(.+)$/.exec(line);
			if (version) {
				versions.push(version[1].trim());
				break;
			}
		}
	}

	return versions;
}

function countPeerSuffixedVitestEntries(lockfile: string): number {
	return lockfile.match(PEER_SUFFIXED_VITEST_KEY)?.length ?? 0;
}

/**
 * Fixture-shaped lockfile excerpt covering the two sections that matter:
 * per-importer resolutions, and the peer-suffixed `snapshots` keys.
 */
function buildFixture(importerVersions: Record<string, string>, peerSuffixes: string[]): string {
	const importers = Object.entries(importerVersions)
		.map(
			([name, version]) =>
				`  ${name}:\n    devDependencies:\n      vitest:\n        specifier: ^5.1.1\n        version: ${version}`,
		)
		.join("\n\n");
	const snapshots = peerSuffixes.map((suffix) => `  vitest@5.1.1(${suffix}):\n    resolution: {}`).join("\n");

	return `lockfileVersion: '9.0'\n\nimporters:\n\n${importers}\n\nsnapshots:\n\n${snapshots}\n`;
}

describe("workspace lockfile vitest resolution", () => {
	it("resolves one vitest version across every importer", () => {
		const versions = collectImporterVitestVersions(readLockfile());

		// The root and web-ui both declare vitest, so a green run cannot be an
		// artifact of the lockfile losing a workspace.
		expect(versions.length).toBeGreaterThanOrEqual(2);
		expect(new Set(versions).size, `importers resolved differing vitest copies: ${versions.join(" | ")}`).toBe(1);
	});

	it("installs exactly one vitest copy (peer-suffixed snapshot key)", () => {
		const entries = countPeerSuffixedVitestEntries(readLockfile());

		expect(entries).toBe(1);
	});

	it("detects the split that this guard exists for", () => {
		// Proves the helpers fail on the regressed shape rather than always
		// passing: two peer sets, importers disagreeing.
		const split = buildFixture(
			{
				".": "5.1.1(@opentelemetry/api@1.9.1)(@types/node@22.20.5)",
				"web-ui": "5.1.1(@opentelemetry/api@1.10.0)(@types/node@22.20.5)",
			},
			["@opentelemetry/api@1.9.1", "@opentelemetry/api@1.10.0"],
		);

		expect(new Set(collectImporterVitestVersions(split)).size).toBe(2);
		expect(countPeerSuffixedVitestEntries(split)).toBe(2);
	});
});

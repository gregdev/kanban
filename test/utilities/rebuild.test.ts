import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	DEFAULT_HEALTH_TIMEOUT_MS,
	REQUIRED_ARTIFACTS,
	findMissingArtifacts,
	isHealthResponseOk,
	parseRebuildArgs,
	pollHealth,
	resolveDefaultHealthUrl,
	swapBuildIntoPlace,
} from "../../scripts/rebuild.mjs";

import { createTempDir } from "./temp-dir";

const isWindows = process.platform === "win32";
const HEALTH_URL = "http://127.0.0.1:3484/";

/** A fake clock so the retry loop never waits in real time. */
function createClock(start = 0): { now: () => number; sleep: (milliseconds: number) => Promise<void> } {
	let current = start;
	return {
		now: () => current,
		sleep: async (milliseconds) => {
			current += milliseconds;
		},
	};
}

describe("rebuild argument parsing", () => {
	it("defaults to a restart at the runtime's own endpoint", () => {
		const options = parseRebuildArgs([], {});

		expect(options.help).toBe(false);
		expect(options.restart).toBe(true);
		expect(options.restartCommand).toBeNull();
		expect(options.healthUrl).toBe(HEALTH_URL);
		expect(options.healthTimeoutMs).toBe(DEFAULT_HEALTH_TIMEOUT_MS);
	});

	it("takes the machine-specific values from the environment", () => {
		const options = parseRebuildArgs([], {
			KANBAN_RESTART_CMD: "sudo systemctl restart kanban.service",
			KANBAN_HEALTH_URL: "http://127.0.0.1:3485/",
		});

		expect(options.restartCommand).toBe("sudo systemctl restart kanban.service");
		expect(options.healthUrl).toBe("http://127.0.0.1:3485/");
	});

	it("prefers flags over the environment", () => {
		const options = parseRebuildArgs(
			["--restart-cmd", "systemctl --user restart kanban", "--health-url", "http://127.0.0.1:9000/"],
			{ KANBAN_RESTART_CMD: "from-env", KANBAN_HEALTH_URL: "http://127.0.0.1:3485/" },
		);

		expect(options.restartCommand).toBe("systemctl --user restart kanban");
		expect(options.healthUrl).toBe("http://127.0.0.1:9000/");
	});

	it("lets --no-restart skip the restart without discarding the configured command", () => {
		const options = parseRebuildArgs(["--no-restart"], { KANBAN_RESTART_CMD: "systemctl restart kanban" });

		expect(options.restart).toBe(false);
		expect(options.restartCommand).toBe("systemctl restart kanban");
	});

	it("ignores the `--` separator pnpm forwards from `pnpm run rebuild -- …`", () => {
		const options = parseRebuildArgs(["--", "--no-restart"], {});

		expect(options.restart).toBe(false);
	});

	it("derives the default health URL from the runtime host and port", () => {
		expect(resolveDefaultHealthUrl({ KANBAN_RUNTIME_PORT: "3485" })).toBe("http://127.0.0.1:3485/");
		expect(resolveDefaultHealthUrl({ KANBAN_RUNTIME_HOST: "0.0.0.0", KANBAN_RUNTIME_PORT: "9000" })).toBe(
			"http://0.0.0.0:9000/",
		);
		expect(parseRebuildArgs([], { KANBAN_RUNTIME_PORT: "3485" }).healthUrl).toBe("http://127.0.0.1:3485/");
	});

	it("rejects an invalid runtime port instead of guessing a URL", () => {
		expect(() => parseRebuildArgs([], { KANBAN_RUNTIME_PORT: "not-a-port" })).toThrow(/KANBAN_RUNTIME_PORT/);
	});

	it("parses --health-timeout as seconds and rejects nonsense", () => {
		expect(parseRebuildArgs(["--health-timeout", "2.5"], {}).healthTimeoutMs).toBe(2_500);
		expect(() => parseRebuildArgs(["--health-timeout", "0"], {})).toThrow(/health-timeout/);
		expect(() => parseRebuildArgs(["--health-timeout", "soon"], {})).toThrow(/health-timeout/);
		expect(() => parseRebuildArgs(["--health-timeout"], {})).toThrow(/needs a value/);
	});

	it("rejects unknown flags and non-http health URLs", () => {
		expect(() => parseRebuildArgs(["--restart"], {})).toThrow(/Unknown argument/);
		expect(() => parseRebuildArgs(["--restart-cmd"], {})).toThrow(/needs a value/);
		expect(() => parseRebuildArgs(["--health-url", "ftp://127.0.0.1/"], {})).toThrow(/only http/);
		expect(() => parseRebuildArgs([], { KANBAN_HEALTH_URL: "not a url" })).toThrow(/Invalid health URL/);
	});

	it("prints help without validating the rest of the environment", () => {
		const options = parseRebuildArgs(["--help"], { KANBAN_HEALTH_URL: "not a url" });

		expect(options.help).toBe(true);
	});
});

describe("rebuild artefact verification", () => {
	it("lists every artefact when the output directory is empty", () => {
		const { path: outputDir, cleanup } = createTempDir("kanban-rebuild-artifacts-empty-");

		try {
			expect(findMissingArtifacts(outputDir)).toEqual([...REQUIRED_ARTIFACTS]);
		} finally {
			cleanup();
		}
	});

	it("passes once cli.js and web-ui/index.html exist", () => {
		const { path: outputDir, cleanup } = createTempDir("kanban-rebuild-artifacts-complete-");

		try {
			mkdirSync(join(outputDir, "web-ui"), { recursive: true });
			writeFileSync(join(outputDir, "cli.js"), "");
			writeFileSync(join(outputDir, "web-ui", "index.html"), "<html></html>");

			expect(findMissingArtifacts(outputDir)).toEqual([]);
		} finally {
			cleanup();
		}
	});

	it("does not accept a directory in place of an artefact", () => {
		const { path: outputDir, cleanup } = createTempDir("kanban-rebuild-artifacts-directories-");

		try {
			mkdirSync(join(outputDir, "cli.js"), { recursive: true });
			mkdirSync(join(outputDir, "web-ui", "index.html"), { recursive: true });

			expect(findMissingArtifacts(outputDir)).toEqual(["cli.js", "web-ui/index.html"]);
		} finally {
			cleanup();
		}
	});
});

describe("rebuild health polling", () => {
	it("counts anything that is not a server error as up", () => {
		expect(isHealthResponseOk(200)).toBe(true);
		expect(isHealthResponseOk(204)).toBe(true);
		// A passcode-protected runtime answers 401; that still proves it is listening.
		expect(isHealthResponseOk(401)).toBe(true);
		expect(isHealthResponseOk(404)).toBe(true);
		expect(isHealthResponseOk(500)).toBe(false);
		expect(isHealthResponseOk(503)).toBe(false);
	});

	it("returns after the first successful response", async () => {
		const clock = createClock();
		let calls = 0;
		const result = await pollHealth({
			url: HEALTH_URL,
			...clock,
			fetchImpl: async () => {
				calls += 1;
				return { status: 200 };
			},
		});

		expect(result).toMatchObject({ ok: true, attempts: 1, lastStatus: 200, lastError: null, elapsedMs: 0 });
		expect(calls).toBe(1);
	});

	it("retries while the endpoint is down and returns when it recovers", async () => {
		const clock = createClock();
		const statuses = [503, 502, 401];
		const result = await pollHealth({
			url: HEALTH_URL,
			timeoutMs: 5_000,
			intervalMs: 250,
			...clock,
			fetchImpl: async () => ({ status: statuses.shift() ?? 200 }),
		});

		expect(result.ok).toBe(true);
		expect(result.attempts).toBe(3);
		expect(result.lastStatus).toBe(401);
		expect(result.elapsedMs).toBe(500);
	});

	it("gives up when the budget expires and reports the last error", async () => {
		const clock = createClock();
		let calls = 0;
		const result = await pollHealth({
			url: HEALTH_URL,
			timeoutMs: 500,
			intervalMs: 100,
			...clock,
			fetchImpl: async () => {
				calls += 1;
				throw new Error("ECONNREFUSED 127.0.0.1:3484");
			},
		});

		expect(result.ok).toBe(false);
		expect(result.attempts).toBe(6);
		expect(result.elapsedMs).toBe(500);
		expect(result.lastError).toContain("ECONNREFUSED");
		expect(calls).toBe(6);
	});

	it("makes one attempt even with a zero budget", async () => {
		const clock = createClock();
		const result = await pollHealth({
			url: HEALTH_URL,
			timeoutMs: 0,
			intervalMs: 100,
			...clock,
			fetchImpl: async () => ({ status: 503 }),
		});

		expect(result.ok).toBe(false);
		expect(result.attempts).toBe(1);
	});
});

describe("rebuild directory swap", () => {
	function createBuild(root: string, name: string, cliContents: string): string {
		const dir = join(root, name);
		mkdirSync(join(dir, "web-ui"), { recursive: true });
		writeFileSync(join(dir, "cli.js"), cliContents);
		writeFileSync(join(dir, "web-ui", "index.html"), `<html>${cliContents}</html>`);
		return dir;
	}

	it("replaces the previous build and deletes it", () => {
		const { path: root, cleanup } = createTempDir("kanban-rebuild-swap-");

		try {
			const distDir = createBuild(root, "dist", "old");
			const stagingDir = createBuild(root, join(".rebuild", "staging-1"), "new");
			const previousDir = join(root, ".rebuild", "previous-1");

			swapBuildIntoPlace({ stagingDir, distDir, previousDir });

			expect(readFileSync(join(distDir, "cli.js"), "utf8")).toBe("new");
			expect(readFileSync(join(distDir, "web-ui", "index.html"), "utf8")).toBe("<html>new</html>");
			expect(existsSync(previousDir)).toBe(false);
			expect(existsSync(stagingDir)).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("installs the build when there is no previous dist", () => {
		const { path: root, cleanup } = createTempDir("kanban-rebuild-swap-fresh-");

		try {
			const distDir = join(root, "dist");
			const stagingDir = createBuild(root, join(".rebuild", "staging-1"), "first");

			swapBuildIntoPlace({ stagingDir, distDir, previousDir: join(root, ".rebuild", "previous-1") });

			expect(readFileSync(join(distDir, "cli.js"), "utf8")).toBe("first");
			expect(existsSync(stagingDir)).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("never deletes through a symlinked dist", () => {
		// A task worktree mirrors git-ignored paths, so `dist` can be a symlink into
		// another checkout: the swap must replace the link and leave that build alone.
		const { path: root, cleanup } = createTempDir("kanban-rebuild-swap-symlink-");

		try {
			const sharedDistDir = createBuild(root, join("other-checkout", "dist"), "other");
			const distDir = join(root, "dist");
			symlinkSync(sharedDistDir, distDir, isWindows ? "junction" : "dir");
			const stagingDir = createBuild(root, join(".rebuild", "staging-1"), "new");

			swapBuildIntoPlace({ stagingDir, distDir, previousDir: join(root, ".rebuild", "previous-1") });

			expect(lstatSync(distDir).isSymbolicLink()).toBe(false);
			expect(readFileSync(join(distDir, "cli.js"), "utf8")).toBe("new");
			expect(readFileSync(join(sharedDistDir, "cli.js"), "utf8")).toBe("other");
		} finally {
			cleanup();
		}
	});
});

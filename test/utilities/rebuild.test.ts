import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	DEFAULT_HEALTH_TIMEOUT_MS,
	REBUILD_STATE_RELATIVE_PATH,
	REQUIRED_ARTIFACTS,
	describeRestartCommandSource,
	findMissingArtifacts,
	forgetRememberedRestartCommand,
	formatEffectiveConfig,
	isHealthResponseOk,
	parseRebuildArgs,
	planRestartCommand,
	pollHealth,
	readRememberedRestartCommand,
	rememberRestartCommand,
	resolveDefaultHealthUrl,
	resolveRebuildStatePath,
	resolveRestartCommand,
	shouldRememberRestartCommand,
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

	it("tracks which layer supplied the restart command", () => {
		expect(parseRebuildArgs([], {}).restartCommandSource).toBeNull();
		expect(parseRebuildArgs([], { KANBAN_RESTART_CMD: "from-env" }).restartCommandSource).toBe("env");
		expect(
			parseRebuildArgs(["--restart-cmd", "from-flag"], { KANBAN_RESTART_CMD: "from-env" }).restartCommandSource,
		).toBe("flag");
	});

	it("accepts --show and --forget, but not together with each other or a new command", () => {
		const show = parseRebuildArgs(["--show"], {});
		expect(show.show).toBe(true);
		expect(show.forget).toBe(false);
		expect(show.restart).toBe(true);

		const forget = parseRebuildArgs(["--forget"], { KANBAN_RESTART_CMD: "from-env" });
		expect(forget.forget).toBe(true);
		expect(forget.show).toBe(false);

		expect(() => parseRebuildArgs(["--show", "--forget"], {})).toThrow(/cannot be combined/);
		expect(() => parseRebuildArgs(["--forget", "--restart-cmd", "x"], {})).toThrow(/cannot be combined/);
	});
});

describe("rebuild restart command memory", () => {
	const REMEMBERED = "sudo systemctl restart kanban.service";

	it("follows flag > environment > remembered > none end to end", () => {
		const plan = (argv: string[], env: NodeJS.ProcessEnv, rememberedCommand: string | null) =>
			planRestartCommand(parseRebuildArgs(argv, env), rememberedCommand);

		expect(plan(["--restart-cmd", "from-flag"], { KANBAN_RESTART_CMD: "from-env" }, REMEMBERED)).toEqual({
			command: "from-flag",
			source: "flag",
		});
		expect(plan([], { KANBAN_RESTART_CMD: "from-env" }, REMEMBERED)).toEqual({
			command: "from-env",
			source: "env",
		});
		expect(plan([], {}, REMEMBERED)).toEqual({ command: REMEMBERED, source: "remembered" });
		expect(plan([], {}, null)).toEqual({ command: null, source: null });
	});

	it("ignores blank layers instead of treating them as a command", () => {
		expect(resolveRestartCommand({ flagCommand: "   ", envCommand: "", rememberedCommand: REMEMBERED })).toEqual({
			command: REMEMBERED,
			source: "remembered",
		});
		expect(planRestartCommand(parseRebuildArgs([], {}), "   ")).toEqual({ command: null, source: null });
	});

	it("names the layer that supplied the command", () => {
		expect(describeRestartCommandSource("flag")).toBe("--restart-cmd");
		expect(describeRestartCommandSource("env")).toBe("KANBAN_RESTART_CMD");
		expect(describeRestartCommandSource("remembered")).toBe("remembered");
		expect(describeRestartCommandSource(null)).toBeNull();
	});

	it("remembers only an explicit command that actually restarted the service", () => {
		expect(shouldRememberRestartCommand({ restart: true, source: "flag", exitCode: 0 })).toBe(true);
		expect(shouldRememberRestartCommand({ restart: true, source: "env", exitCode: 0 })).toBe(true);
		// A failed restart is not evidence that later runs want that command.
		expect(shouldRememberRestartCommand({ restart: true, source: "flag", exitCode: 1 })).toBe(false);
		expect(shouldRememberRestartCommand({ restart: true, source: "env", exitCode: null })).toBe(false);
		// --no-restart never ran it, so nothing was proven.
		expect(shouldRememberRestartCommand({ restart: false, source: "flag", exitCode: 0 })).toBe(false);
		// An explicit command overwrites; an already-remembered one needs no rewrite.
		expect(shouldRememberRestartCommand({ restart: true, source: "remembered", exitCode: 0 })).toBe(false);
		expect(shouldRememberRestartCommand({ restart: true, source: null, exitCode: 0 })).toBe(false);
	});

	it("resolves the state file next to the project's other local state", () => {
		expect(REBUILD_STATE_RELATIVE_PATH).toBe(".cline/kanban/rebuild.local.json");
		expect(resolveRebuildStatePath("/repo")).toBe(join("/repo", ".cline", "kanban", "rebuild.local.json"));
	});
});

describe("rebuild remembered-command file", () => {
	const REMEMBERED = "sudo systemctl restart kanban.service";

	function createStateFile(): { filePath: string; cleanup: () => void } {
		const { path, cleanup } = createTempDir("kanban-rebuild-memory-file-");
		return { filePath: join(path, ...REBUILD_STATE_RELATIVE_PATH.split("/")), cleanup };
	}

	it("round-trips through a 0600 file, creating the directory", () => {
		const { filePath, cleanup } = createStateFile();

		try {
			expect(existsSync(filePath)).toBe(false);
			expect(readRememberedRestartCommand(filePath)).toEqual({ command: null, warning: null });

			rememberRestartCommand(filePath, `  ${REMEMBERED}  `);

			expect(readRememberedRestartCommand(filePath)).toEqual({ command: REMEMBERED, warning: null });
			expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ restartCommand: REMEMBERED });
			if (!isWindows) {
				expect(statSync(filePath).mode & 0o777).toBe(0o600);
			}
		} finally {
			cleanup();
		}
	});

	it("tightens an existing file to 0600 and overwrites the command", () => {
		const { filePath, cleanup } = createStateFile();

		try {
			mkdirSync(dirname(filePath), { recursive: true });
			writeFileSync(filePath, JSON.stringify({ restartCommand: "systemctl restart broken" }), { mode: 0o644 });

			rememberRestartCommand(filePath, REMEMBERED);

			expect(readRememberedRestartCommand(filePath).command).toBe(REMEMBERED);
			if (!isWindows) {
				expect(statSync(filePath).mode & 0o777).toBe(0o600);
			}
		} finally {
			cleanup();
		}
	});

	it("warns once and ignores a corrupt file instead of failing", () => {
		const { filePath, cleanup } = createStateFile();

		try {
			mkdirSync(dirname(filePath), { recursive: true });
			writeFileSync(filePath, "{ restartCommand: ");

			const remembered = readRememberedRestartCommand(filePath);

			expect(remembered.command).toBeNull();
			expect(remembered.warning).toContain("not valid JSON");
			expect(remembered.warning).toContain("--forget");
			// An ignored file leaves the rebuild exactly where the first run was.
			expect(planRestartCommand(parseRebuildArgs([], {}), remembered.command)).toEqual({
				command: null,
				source: null,
			});
		} finally {
			cleanup();
		}
	});

	it("ignores a file without a restartCommand string", () => {
		const { filePath, cleanup } = createStateFile();

		try {
			mkdirSync(dirname(filePath), { recursive: true });
			writeFileSync(filePath, JSON.stringify({ command: "systemctl restart kanban" }));

			const remembered = readRememberedRestartCommand(filePath);

			expect(remembered.command).toBeNull();
			expect(remembered.warning).toContain("restartCommand");
		} finally {
			cleanup();
		}
	});

	it("--forget clears the file and reports when there was nothing to clear", () => {
		const { filePath, cleanup } = createStateFile();

		try {
			rememberRestartCommand(filePath, REMEMBERED);

			expect(forgetRememberedRestartCommand(filePath)).toBe(true);
			expect(existsSync(filePath)).toBe(false);
			expect(forgetRememberedRestartCommand(filePath)).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("--forget deletes what a mirrored symlink points at, not just the link", () => {
		// A task worktree mirrors git-ignored paths as symlinks, so forgetting only
		// the link would leave the command remembered in the owning checkout.
		const { path: root, cleanup } = createTempDir("kanban-rebuild-memory-link-");

		try {
			const ownerPath = join(root, "checkout", ...REBUILD_STATE_RELATIVE_PATH.split("/"));
			rememberRestartCommand(ownerPath, REMEMBERED);

			const mirroredPath = join(root, ...REBUILD_STATE_RELATIVE_PATH.split("/"));
			mkdirSync(dirname(mirroredPath), { recursive: true });
			symlinkSync(ownerPath, mirroredPath, isWindows ? "file" : undefined);

			expect(forgetRememberedRestartCommand(mirroredPath)).toBe(true);
			expect(existsSync(ownerPath)).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("leaves no file when the restart failed or was skipped", () => {
		// Mirrors the CLI guard (`shouldRememberRestartCommand` then the write), so
		// the behaviour is covered without spawning systemctl.
		const { filePath, cleanup } = createStateFile();
		const runRestartStep = (restart: boolean, exitCode: number | null) => {
			if (shouldRememberRestartCommand({ restart, source: "flag", exitCode })) {
				rememberRestartCommand(filePath, REMEMBERED);
			}
		};

		try {
			runRestartStep(true, 1);
			expect(existsSync(filePath)).toBe(false);

			runRestartStep(false, 0);
			expect(existsSync(filePath)).toBe(false);

			runRestartStep(true, 0);
			expect(readRememberedRestartCommand(filePath).command).toBe(REMEMBERED);
		} finally {
			cleanup();
		}
	});

	it("--show prints the command, its source and the health URL", () => {
		const text = formatEffectiveConfig({
			restart: true,
			restartCommand: REMEMBERED,
			restartSource: "remembered",
			healthUrl: HEALTH_URL,
			healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
			statePath: REBUILD_STATE_RELATIVE_PATH,
			remembered: true,
		}).join("\n");

		expect(text).toContain(`${REMEMBERED} (remembered)`);
		expect(text).toContain(HEALTH_URL);
		expect(text).toContain("60.0s");
		expect(text).toContain(REBUILD_STATE_RELATIVE_PATH);
		expect(text).not.toContain("(absent)");
	});

	it("--show explains the first run instead of printing an empty command", () => {
		const text = formatEffectiveConfig({
			restart: false,
			restartCommand: null,
			restartSource: null,
			healthUrl: HEALTH_URL,
			healthTimeoutMs: 1_000,
			statePath: REBUILD_STATE_RELATIVE_PATH,
			remembered: false,
		}).join("\n");

		expect(text).toContain("none yet");
		expect(text).toContain("skipped (--no-restart)");
		expect(text).toContain("(absent)");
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

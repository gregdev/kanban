import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
	KANBAN_WORKTREE_INSTALL_ENV,
	KANBAN_WORKTREE_SETUP_BASE_REF_ENV,
	KANBAN_WORKTREE_SETUP_REPO_PATH_ENV,
	KANBAN_WORKTREE_SETUP_TASK_ID_ENV,
	KANBAN_WORKTREE_SETUP_WORKTREE_PATH_ENV,
} from "../../../src/core/worktree-setup";
import {
	clearWorktreeSetupStamp,
	describeWorktreeSetupFailure,
	describeWorktreeSetupFallback,
	executeWorktreeSetupCommand,
	isPnpmWorkspaceRepository,
	readWorktreeSetupStamp,
	resolveWorktreeSetupPlan,
	resolveWorktreeSetupShell,
	runWorktreeSetupCommand,
	shouldRunWorktreeSetup,
	writeWorktreeSetupStamp,
	type WorktreeSetupCommandOutcome,
	type WorktreeSetupCommandRequest,
	type WorktreeSetupPlan,
} from "../../../src/workspace/task-worktree-setup";
import { createTempDir } from "../../utilities/temp-dir";

const isWindows = process.platform === "win32";

function createPlan(overrides: Partial<WorktreeSetupPlan> = {}): WorktreeSetupPlan {
	return {
		command: "pnpm install",
		timeoutMs: 60_000,
		continueOnError: false,
		skipMirrorPaths: ["node_modules", "web-ui/node_modules"],
		source: "configured",
		env: {},
		fallbackToDependencyMirror: false,
		...overrides,
	};
}

function createOutcome(overrides: Partial<WorktreeSetupCommandOutcome> = {}): WorktreeSetupCommandOutcome {
	return {
		exitCode: 0,
		timedOut: false,
		outputLines: [],
		...overrides,
	};
}

describe("resolveWorktreeSetupPlan", () => {
	it("uses the configured command and keeps the built-in dependency skip list", async () => {
		const { path: repoPath, cleanup } = createTempDir("kanban-worktree-setup-plan-");
		try {
			const plan = await resolveWorktreeSetupPlan({
				repoPath,
				worktreeSetup: {
					command: "  cargo fetch  ",
					timeoutMs: 2_000,
					continueOnError: true,
					skipMirrorPaths: ["target"],
				},
			});
			expect(plan).toMatchObject({
				command: "cargo fetch",
				timeoutMs: 2_000,
				continueOnError: true,
				source: "configured",
				env: {},
			});
			expect(plan?.skipMirrorPaths).toContain("node_modules");
			expect(plan?.skipMirrorPaths).toContain("target");
		} finally {
			cleanup();
		}
	});

	it("returns null when nothing is configured and the repo is not a pnpm workspace", async () => {
		const { path: repoPath, cleanup } = createTempDir("kanban-worktree-setup-plan-none-");
		try {
			writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "app" }), "utf8");
			await expect(resolveWorktreeSetupPlan({ repoPath, worktreeSetup: null })).resolves.toBeNull();
		} finally {
			cleanup();
		}
	});

	it("does not treat a lockfile without a packageManager field as a pnpm workspace", async () => {
		const { path: repoPath, cleanup } = createTempDir("kanban-worktree-setup-plan-lockfile-");
		try {
			writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
			writeFileSync(join(repoPath, "package.json"), JSON.stringify({ name: "app" }), "utf8");
			await expect(isPnpmWorkspaceRepository(repoPath)).resolves.toBe(false);
			await expect(resolveWorktreeSetupPlan({ repoPath, worktreeSetup: null })).resolves.toBeNull();
		} finally {
			cleanup();
		}
	});

	it("defaults to the pnpm install command for a pnpm workspace with no configuration", async () => {
		const { path: repoPath, cleanup } = createTempDir("kanban-worktree-setup-plan-pnpm-");
		try {
			writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
			writeFileSync(
				join(repoPath, "package.json"),
				JSON.stringify({ name: "app", packageManager: "pnpm@12.21.0" }),
				"utf8",
			);
			await expect(isPnpmWorkspaceRepository(repoPath)).resolves.toBe(true);
			const plan = await resolveWorktreeSetupPlan({ repoPath, worktreeSetup: null });
			expect(plan).toMatchObject({
				command: "pnpm install --frozen-lockfile --offline",
				source: "pnpm-default",
				continueOnError: false,
				env: { [KANBAN_WORKTREE_INSTALL_ENV]: "1" },
			});
			expect(plan?.skipMirrorPaths).toContain("node_modules");
			// Kanban owns this invocation, so a failed offline install degrades to
			// the shared dependency folders instead of failing the task start.
			expect(plan?.fallbackToDependencyMirror).toBe(true);
		} finally {
			cleanup();
		}
	});

	it("lets a configured command replace the pnpm default without inheriting the install escape hatch", async () => {
		const { path: repoPath, cleanup } = createTempDir("kanban-worktree-setup-plan-override-");
		try {
			writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
			writeFileSync(
				join(repoPath, "package.json"),
				JSON.stringify({ name: "app", packageManager: "pnpm@12.21.0" }),
				"utf8",
			);
			const plan = await resolveWorktreeSetupPlan({
				repoPath,
				worktreeSetup: { command: "pnpm install --frozen-lockfile" },
			});
			expect(plan).toMatchObject({ source: "configured", env: {}, fallbackToDependencyMirror: false });
			expect(plan?.env[KANBAN_WORKTREE_INSTALL_ENV]).toBeUndefined();
		} finally {
			cleanup();
		}
	});
});

describe("runWorktreeSetupCommand", () => {
	function createRunOptions(
		overrides: {
			plan?: Partial<WorktreeSetupPlan>;
			execute?: (request: WorktreeSetupCommandRequest) => Promise<WorktreeSetupCommandOutcome>;
			log?: (message: string) => void;
		} = {},
	) {
		return {
			plan: createPlan(overrides.plan),
			taskId: "task-1",
			repoPath: "/repo",
			worktreePath: "/worktrees/task-1",
			baseRef: "main",
			log: overrides.log ?? (() => {}),
			execute: overrides.execute ?? (async () => createOutcome()),
		};
	}

	it("runs in the worktree with the documented environment contract", async () => {
		const requests: WorktreeSetupCommandRequest[] = [];
		const result = await runWorktreeSetupCommand(
			createRunOptions({
				plan: { command: "make setup", timeoutMs: 45_000, env: { EXTRA: "1" } },
				execute: async (request) => {
					requests.push(request);
					return createOutcome();
				},
			}),
		);

		expect(result.ok).toBe(true);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			commandLine: "make setup",
			cwd: "/worktrees/task-1",
			timeoutMs: 45_000,
		});
		expect(requests[0]?.env).toMatchObject({
			[KANBAN_WORKTREE_SETUP_TASK_ID_ENV]: "task-1",
			[KANBAN_WORKTREE_SETUP_WORKTREE_PATH_ENV]: "/worktrees/task-1",
			[KANBAN_WORKTREE_SETUP_REPO_PATH_ENV]: "/repo",
			[KANBAN_WORKTREE_SETUP_BASE_REF_ENV]: "main",
			EXTRA: "1",
		});
	});

	it("logs the command and its duration exactly once per setup", async () => {
		const log = vi.fn();
		await runWorktreeSetupCommand(createRunOptions({ log }));
		expect(log).toHaveBeenCalledTimes(1);
		const message = log.mock.calls[0]?.[0] as string;
		expect(message).toContain("pnpm install");
		expect(message).toContain('"task-1"');
		expect(message).toMatch(/in \d/);
	});

	it("fails with the command, the exit code and the last 20 lines of output", async () => {
		const outputLines = Array.from({ length: 25 }, (_, index) => `line-${index + 1}`);
		const result = await runWorktreeSetupCommand(
			createRunOptions({
				plan: { continueOnError: false },
				execute: async () => createOutcome({ exitCode: 3, outputLines }),
			}),
		);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("exit code 3");
		expect(result.error).toContain("pnpm install");
		expect(result.error).toContain("line-25");
		expect(result.error).toContain("line-6");
		// Only the tail is quoted; the oldest lines stay out of the message.
		expect(result.error).not.toContain("line-5");
		expect(result.outputTail).toHaveLength(20);
	});

	it("continues with a warning when continueOnError is enabled", async () => {
		const result = await runWorktreeSetupCommand(
			createRunOptions({
				plan: { continueOnError: true },
				execute: async () => createOutcome({ exitCode: 9 }),
			}),
		);

		expect(result.ok).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.warning).toContain("code 9");
		expect(result.warning).toContain("continue on error");
	});

	it("reports a timeout instead of starting the agent", async () => {
		const result = await runWorktreeSetupCommand(
			createRunOptions({
				plan: { timeoutMs: 2_000 },
				execute: async () => createOutcome({ exitCode: null, timedOut: true, outputLines: ["stuck"] }),
			}),
		);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("timed out");
		expect(result.error).toContain("2.0s");
		expect(result.error).toContain("pnpm install");
		expect(result.error).toContain("stuck");
	});

	it("reports a shell that could not start", async () => {
		const result = await runWorktreeSetupCommand(
			createRunOptions({
				execute: async () => createOutcome({ exitCode: null, spawnError: "bash: ENOENT" }),
			}),
		);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("could not start the shell");
		expect(result.error).toContain("bash: ENOENT");
	});
});

describe("worktree setup stamps", () => {
	it("round-trips a completed stamp and clears it", async () => {
		const { path: repoPath, cleanup } = createTempDir("kanban-worktree-setup-stamp-");
		try {
			mkdirSync(join(repoPath, ".git"), { recursive: true });
			await expect(readWorktreeSetupStamp({ repoPath, taskId: "task-1" })).resolves.toBeNull();

			await writeWorktreeSetupStamp({
				repoPath,
				taskId: "task-1",
				stamp: { status: "pending", command: "pnpm install", startedAt: "2026-01-01T00:00:00.000Z" },
			});
			await expect(readWorktreeSetupStamp({ repoPath, taskId: "task-1" })).resolves.toMatchObject({
				status: "pending",
				command: "pnpm install",
			});

			await writeWorktreeSetupStamp({
				repoPath,
				taskId: "task-1",
				stamp: {
					status: "completed",
					command: "pnpm install",
					completedAt: "2026-01-01T00:00:30.000Z",
					durationMs: 30_000,
				},
			});
			expect(existsSync(join(repoPath, ".git", "kanban-worktree-setup", "task-1.json"))).toBe(true);
			// The stamp lives in git metadata, never in the worktree.
			expect(readFileSync(join(repoPath, ".git", "kanban-worktree-setup", "task-1.json"), "utf8")).toContain(
				"completed",
			);
			await expect(readWorktreeSetupStamp({ repoPath, taskId: "task-1" })).resolves.toMatchObject({
				status: "completed",
				command: "pnpm install",
				durationMs: 30_000,
			});
			// A plain completed stamp is not a fallback.
			await expect(readWorktreeSetupStamp({ repoPath, taskId: "task-1" })).resolves.not.toHaveProperty(
				"fellBackToMirror",
			);

			await clearWorktreeSetupStamp({ repoPath, taskId: "task-1" });
			await expect(readWorktreeSetupStamp({ repoPath, taskId: "task-1" })).resolves.toBeNull();
		} finally {
			cleanup();
		}
	});

	it("only re-runs a setup that did not complete", () => {
		const plan = createPlan();

		// A completed stamp for the same command is honoured on resume/restart.
		expect(
			shouldRunWorktreeSetup({
				plan,
				stamp: { status: "completed", command: plan.command, completedAt: "", durationMs: 1 },
				worktreeCreatedNow: false,
			}),
		).toBe(false);

		// An interrupted creation is retried.
		expect(
			shouldRunWorktreeSetup({
				plan,
				stamp: { status: "pending", command: plan.command, startedAt: "" },
				worktreeCreatedNow: false,
			}),
		).toBe(true);

		// Worktrees that predate the feature have no stamp: never run there,
		// because their node_modules is still a symlink into the main checkout.
		expect(shouldRunWorktreeSetup({ plan, stamp: null, worktreeCreatedNow: false })).toBe(false);

		// A fresh worktree always runs the configured command, even when an old
		// stamp for a different command survived.
		expect(
			shouldRunWorktreeSetup({
				plan,
				stamp: { status: "completed", command: "old command", completedAt: "", durationMs: 1 },
				worktreeCreatedNow: true,
			}),
		).toBe(true);

		// No plan means exactly the previous behaviour.
		expect(shouldRunWorktreeSetup({ plan: null, stamp: null, worktreeCreatedNow: true })).toBe(false);
	});
});

describe("describeWorktreeSetupFallback", () => {
	it("names the command, the reason and what is now shared", () => {
		const plan = createPlan({
			command: "pnpm install --frozen-lockfile --offline",
			source: "pnpm-default",
			fallbackToDependencyMirror: true,
		});
		const described = describeWorktreeSetupFallback({
			plan,
			error: "Worktree setup failed with exit code 1: pnpm install\nLast 2 lines of output:\nstill failing",
			// The last captured output line is the real reason, not the header.
			outputTail: ["Progress: resolving", "ERR_PNPM_NO_OFFLINE_TARBALL in the store"],
			mirroredPaths: ["node_modules"],
		});

		// The warning is what the card/toast shows, so it has to be actionable on
		// its own: which command failed, why, and what it fell back to.
		expect(described.warning).toContain("pnpm install --frozen-lockfile --offline");
		expect(described.warning).toContain("ERR_PNPM_NO_OFFLINE_TARBALL in the store");
		expect(described.warning).toContain("shared dependency folders");
		expect(described.warning).toContain("node_modules");
		expect(described.warning).toContain("by hand");
		// The header line is not the reason.
		expect(described.warning).not.toContain("Last 2 lines of output");

		// One journal line, matching the warning, so a failing start is explained
		// without the user having to see the toast.
		expect(described.log).toContain("fell back to symlinked dependency folders");
		expect(described.log).toContain("ERR_PNPM_NO_OFFLINE_TARBALL in the store");
		expect(described.log).not.toContain("\n");
	});

	it("falls back to the formatted failure when the command printed nothing", () => {
		const described = describeWorktreeSetupFallback({
			plan: createPlan({ source: "pnpm-default", fallbackToDependencyMirror: true }),
			error: "Worktree setup timed out after 10m (exit code: none, process killed): pnpm install",
			outputTail: [],
			mirroredPaths: [],
		});
		expect(described.warning).toContain("timed out after 10m");
		expect(described.warning).toContain("has no installed dependencies to share");
		expect(described.log).not.toContain("\n");
	});
});

describe("resolveWorktreeSetupShell", () => {
	it("uses a non-interactive POSIX shell", () => {
		const shell = resolveWorktreeSetupShell("pnpm install", {
			platform: "linux",
			fileExists: (path) => path === "/bin/bash",
		});
		expect(shell).toEqual({ binary: "bash", args: ["-c", "pnpm install"] });
		expect(shell.args).not.toContain("-i");
	});

	it("falls back to sh when bash is missing", () => {
		expect(resolveWorktreeSetupShell("pnpm install", { platform: "linux", fileExists: () => false })).toEqual({
			binary: "sh",
			args: ["-c", "pnpm install"],
		});
	});

	it("uses cmd.exe on Windows", () => {
		const shell = resolveWorktreeSetupShell("pnpm install", { platform: "win32" });
		expect(shell.args.at(-1)).toBe("pnpm install");
		expect(shell.args).not.toContain("-i");
	});
});

describe("executeWorktreeSetupCommand", () => {
	it.skipIf(isWindows)("captures output and exit code from a real non-interactive shell", async () => {
		const outcome = await executeWorktreeSetupCommand({
			commandLine: 'printf "first\\nsecond\\n"; exit 4',
			cwd: process.cwd(),
			env: process.env,
			timeoutMs: 10_000,
		});
		expect(outcome.exitCode).toBe(4);
		expect(outcome.timedOut).toBe(false);
		expect(outcome.outputLines).toEqual(["first", "second"]);
	});

	it.skipIf(isWindows)("kills a command that exceeds its timeout", async () => {
		const outcome = await executeWorktreeSetupCommand({
			commandLine: "sleep 30",
			cwd: process.cwd(),
			env: process.env,
			timeoutMs: 200,
		});
		expect(outcome.timedOut).toBe(true);
	});
});

describe("describeWorktreeSetupFailure", () => {
	it("names a command that never started", () => {
		const message = describeWorktreeSetupFailure({
			plan: createPlan({ command: "poetry install" }),
			outcome: createOutcome({ exitCode: null, spawnError: "sh: not found" }),
		});
		expect(message).toContain("poetry install");
		expect(message).toContain("sh: not found");
		expect(message).toContain("The card stayed where it was");
	});
});

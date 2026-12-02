// Runs the per-project worktree setup command and remembers that it ran.
//
// Split out of `task-worktree.ts` because this file owns three separable
// concerns: turning project config into a concrete command plan (including the
// zero-config pnpm default), executing it non-interactively, and the
// per-task completion stamp that keeps a 30s install from repeating on every
// runtime restart.
//
// Non-interactive is deliberate: `zsh -i`/`bash -i` inherit heavy shell init
// (conda, nvm) which can freeze task starts and even unrelated Terminal.app
// windows. See AGENTS.md.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
	DEFAULT_PNPM_WORKTREE_SETUP_COMMAND,
	DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS,
	DEFAULT_WORKTREE_SETUP_TIMEOUT_MS,
	formatWorktreeSetupDurationMs,
	KANBAN_WORKTREE_INSTALL_ENV,
	KANBAN_WORKTREE_SETUP_BASE_REF_ENV,
	KANBAN_WORKTREE_SETUP_REPO_PATH_ENV,
	KANBAN_WORKTREE_SETUP_TASK_ID_ENV,
	KANBAN_WORKTREE_SETUP_WORKTREE_PATH_ENV,
	normalizeRuntimeWorktreeSetup,
	type RuntimeWorktreeSetup,
	resolveWorktreeSetupTimeoutMs,
} from "../core/worktree-setup";
import { terminateProcessForTimeout } from "../server/process-termination";

const KANBAN_WORKTREE_SETUP_STAMP_DIR_NAME = "kanban-worktree-setup";
const STAMP_FILENAME_SUFFIX = ".json";
const PNPM_LOCKFILE_NAME = "pnpm-lock.yaml";
const PACKAGE_JSON_NAME = "package.json";
/** Failure messages quote the tail of the output, not the whole install log. */
const FAILURE_OUTPUT_TAIL_LINE_COUNT = 20;
/** Hard cap on retained output so a chatty install cannot grow unbounded. */
const MAX_CAPTURED_OUTPUT_LINES = 500;
/** Grace period after SIGTERM before a timed-out command is abandoned. */
const TIMEOUT_KILL_GRACE_MS = 5_000;

export interface WorktreeSetupPlan {
	command: string;
	timeoutMs: number;
	continueOnError: boolean;
	/** Repo-relative paths the command is expected to create itself. */
	skipMirrorPaths: readonly string[];
	/** Where the plan came from, for logs and UI copy. */
	source: "configured" | "pnpm-default";
	/** Extra environment variables for this command only. */
	env: Readonly<Record<string, string>>;
	/**
	 * Only the built-in pnpm default sets this: a failed install falls back to
	 * mirroring the checkout's dependency directories as symlinks (the behaviour
	 * from before per-worktree installs) and reports a warning, instead of
	 * failing the task start.
	 *
	 * A configured command never falls back. It may install dependencies, run
	 * codegen, or do something else entirely, so symlinking dependency folders
	 * over a partial result could be actively wrong.
	 */
	fallbackToDependencyMirror: boolean;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * The pnpm default is intentionally narrow: `pnpm-lock.yaml` plus a
 * `packageManager` field. A lockfile alone does not tell us which package
 * manager binary to call, and silently running `pnpm` in a repo that uses a
 * different tool would be worse than doing nothing.
 */
export async function isPnpmWorkspaceRepository(repoPath: string): Promise<boolean> {
	if (!(await pathExists(join(repoPath, PNPM_LOCKFILE_NAME)))) {
		return false;
	}
	try {
		const raw = await readFile(join(repoPath, PACKAGE_JSON_NAME), "utf8");
		const parsed = JSON.parse(raw) as { packageManager?: unknown };
		return typeof parsed.packageManager === "string" && parsed.packageManager.trim().length > 0;
	} catch {
		return false;
	}
}

/**
 * `null` means "do exactly what Kanban did before this feature": mirror ignored
 * paths and start the agent.
 */
export async function resolveWorktreeSetupPlan(options: {
	repoPath: string;
	worktreeSetup: RuntimeWorktreeSetup | null | undefined;
}): Promise<WorktreeSetupPlan | null> {
	// Normalizing here (not only when the config file is read) keeps direct
	// callers - CLI paths and tests - from running an untrimmed/blank command.
	const configuredSetup = normalizeRuntimeWorktreeSetup(options.worktreeSetup);
	if (configuredSetup) {
		return {
			command: configuredSetup.command,
			timeoutMs: resolveWorktreeSetupTimeoutMs(configuredSetup.timeoutMs),
			continueOnError: configuredSetup.continueOnError === true,
			skipMirrorPaths: configuredSetup.skipMirrorPaths ?? DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS,
			source: "configured",
			// A hand-written command must not inherit Kanban's install escape
			// hatch (that flag exists for exactly one invocation), and it must not
			// fall back to symlinked dependencies either: it may be codegen, a
			// different package manager, or an install Kanban knows nothing about.
			env: {},
			fallbackToDependencyMirror: false,
		};
	}
	if (!(await isPnpmWorkspaceRepository(options.repoPath))) {
		return null;
	}
	return {
		command: DEFAULT_PNPM_WORKTREE_SETUP_COMMAND,
		timeoutMs: DEFAULT_WORKTREE_SETUP_TIMEOUT_MS,
		continueOnError: false,
		skipMirrorPaths: DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS,
		source: "pnpm-default",
		// Kanban is the caller here, so it sets its own install guard's escape
		// hatch. The guard must never be what makes this call legal: Kanban is
		// deliberately installing into a private tree, and the guard exists to
		// stop hand-run installs from writing into the checkout this worktree
		// used to share.
		env: { [KANBAN_WORKTREE_INSTALL_ENV]: "1" },
		fallbackToDependencyMirror: true,
	};
}

/**
 * Stamps live in git metadata, never in the worktree, so they cannot show up in
 * `git status` and die with the worktree/repository they describe.
 *
 * Two states matter:
 * - `pending` is written before the worktree is prepared. If the runtime dies
 *   mid-setup, the next start sees it and retries instead of starting an agent
 *   in a half-installed tree.
 * - `completed` is what stops a 30s install from repeating on every restart.
 *
 * A worktree with *no* stamp predates this feature and is never set up: it
 * still has a mirrored `node_modules` symlink, so running an install there is
 * exactly the corruption this feature prevents.
 *
 * `fellBackToMirror` records that the built-in install failed and the worktree
 * is running on symlinked dependency folders instead. It is a `completed`
 * stamp on purpose: retrying a failing install on every restart would add its
 * latency to every task start, and the worktree is fully usable as it is.
 */
export type WorktreeSetupStamp =
	| { status: "pending"; command: string; startedAt: string }
	| {
			status: "completed";
			command: string;
			completedAt: string;
			durationMs: number;
			fellBackToMirror?: boolean;
	  };

/**
 * `<repo>/.git` normally, or the `gitdir:` target when the project itself is a
 * linked worktree (then `.git` is a file). No git subprocess: this runs on the
 * task-start path.
 */
async function resolveStampBaseDir(repoPath: string): Promise<string> {
	const dotGitPath = join(repoPath, ".git");
	const stats = await lstat(dotGitPath).catch(() => null);
	if (stats?.isDirectory()) {
		return dotGitPath;
	}
	if (stats?.isFile()) {
		const content = await readFile(dotGitPath, "utf8").catch(() => "");
		const gitDir = /^gitdir:\s*(.+)$/m.exec(content)?.[1]?.trim();
		if (gitDir) {
			return isAbsolute(gitDir) ? gitDir : resolve(repoPath, gitDir);
		}
	}
	return dotGitPath;
}

async function resolveStampPath(options: { repoPath: string; taskId: string }): Promise<string> {
	const baseDir = await resolveStampBaseDir(options.repoPath);
	return join(baseDir, KANBAN_WORKTREE_SETUP_STAMP_DIR_NAME, `${options.taskId}${STAMP_FILENAME_SUFFIX}`);
}

export async function readWorktreeSetupStamp(options: {
	repoPath: string;
	taskId: string;
}): Promise<WorktreeSetupStamp | null> {
	try {
		const raw = await readFile(await resolveStampPath(options), "utf8");
		const parsed = JSON.parse(raw) as { status?: unknown; command?: unknown };
		if (parsed.status === "pending" && typeof parsed.command === "string") {
			return { status: "pending", command: parsed.command, startedAt: "" };
		}
		if (parsed.status === "completed" && typeof parsed.command === "string") {
			const record = parsed as { completedAt?: unknown; durationMs?: unknown; fellBackToMirror?: unknown };
			return {
				status: "completed",
				command: parsed.command,
				completedAt: typeof record.completedAt === "string" ? record.completedAt : "",
				durationMs: typeof record.durationMs === "number" ? record.durationMs : 0,
				...(record.fellBackToMirror === true ? { fellBackToMirror: true } : {}),
			};
		}
		return null;
	} catch {
		return null;
	}
}

export async function writeWorktreeSetupStamp(options: {
	repoPath: string;
	taskId: string;
	stamp: WorktreeSetupStamp;
}): Promise<void> {
	const stampPath = await resolveStampPath(options);
	await mkdir(dirname(stampPath), { recursive: true });
	await writeFile(stampPath, `${JSON.stringify(options.stamp, null, "\t")}\n`, "utf8");
}

export async function clearWorktreeSetupStamp(options: { repoPath: string; taskId: string }): Promise<void> {
	await rm(await resolveStampPath(options), { force: true });
}

/**
 * The single place that decides whether the command runs.
 *
 * `worktreeCreatedNow` is true only for a worktree this call just added, which
 * is the normal case. An existing worktree runs the command only when a
 * `pending` stamp proves its creation was interrupted; a `completed` stamp for
 * the same command always wins over a resume, restart or reconciliation.
 */
export function shouldRunWorktreeSetup(input: {
	plan: WorktreeSetupPlan | null;
	stamp: WorktreeSetupStamp | null;
	worktreeCreatedNow: boolean;
}): boolean {
	if (!input.plan) {
		return false;
	}
	if (input.stamp?.status === "completed" && input.stamp.command === input.plan.command) {
		return false;
	}
	if (input.worktreeCreatedNow) {
		return true;
	}
	return input.stamp?.status === "pending";
}

export interface WorktreeSetupShellInvocation {
	binary: string;
	args: string[];
}

/**
 * `bash -c`, or `sh -c` when bash is absent (minimal Linux images). Never an
 * interactive shell: `-i` sources the user's rc files, which is what makes task
 * starts hang on machines with heavy conda/nvm init.
 */
export function resolveWorktreeSetupShell(
	commandLine: string,
	options: { platform?: NodeJS.Platform; fileExists?: (path: string) => boolean } = {},
): WorktreeSetupShellInvocation {
	const platform = options.platform ?? process.platform;
	if (platform === "win32") {
		return {
			binary: process.env.COMSPEC?.trim() || "cmd.exe",
			args: ["/d", "/s", "/c", commandLine],
		};
	}
	const fileExists = options.fileExists ?? existsSync;
	const shellBinary = fileExists("/bin/bash") || fileExists("/usr/bin/bash") ? "bash" : "sh";
	return { binary: shellBinary, args: ["-c", commandLine] };
}

export interface WorktreeSetupCommandRequest {
	commandLine: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
}

export interface WorktreeSetupCommandOutcome {
	exitCode: number | null;
	timedOut: boolean;
	/** Captured stdout+stderr lines, newest last, already capped. */
	outputLines: string[];
	spawnError?: string;
}

export type ExecuteWorktreeSetupCommand = (
	request: WorktreeSetupCommandRequest,
) => Promise<WorktreeSetupCommandOutcome>;

function pushOutputLines(target: string[], text: string, remainder: { value: string }): void {
	const combined = `${remainder.value}${text}`;
	const lines = combined.split(/\r?\n/);
	remainder.value = lines.pop() ?? "";
	for (const line of lines) {
		target.push(line);
	}
	if (target.length > MAX_CAPTURED_OUTPUT_LINES) {
		target.splice(0, target.length - MAX_CAPTURED_OUTPUT_LINES);
	}
}

/**
 * Default executor: spawns the command through a non-interactive shell, keeps a
 * bounded tail of its output, and kills the whole process tree on timeout.
 */
export const executeWorktreeSetupCommand: ExecuteWorktreeSetupCommand = async (request) => {
	const shell = resolveWorktreeSetupShell(request.commandLine);
	return await new Promise<WorktreeSetupCommandOutcome>((resolveOutcome) => {
		const outputLines: string[] = [];
		const remainder = { value: "" };
		let settled = false;
		let timedOut = false;
		let spawnError: string | undefined;
		let timeoutTimer: NodeJS.Timeout | null = null;
		let killGraceTimer: NodeJS.Timeout | null = null;

		const finish = (exitCode: number | null) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
			}
			if (killGraceTimer) {
				clearTimeout(killGraceTimer);
			}
			if (remainder.value.length > 0) {
				outputLines.push(remainder.value);
			}
			remainder.value = "";
			resolveOutcome({ exitCode, timedOut, outputLines, ...(spawnError ? { spawnError } : {}) });
		};

		const child = spawn(shell.binary, shell.args, {
			cwd: request.cwd,
			env: request.env,
			stdio: ["ignore", "pipe", "pipe"],
			shell: false,
		});
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => pushOutputLines(outputLines, chunk, remainder));
		child.stderr?.on("data", (chunk: string) => pushOutputLines(outputLines, chunk, remainder));
		child.on("error", (error: Error) => {
			spawnError = `${shell.binary}: ${error.message}`;
			finish(null);
		});
		child.on("close", (code: number | null) => finish(code));
		timeoutTimer = setTimeout(() => {
			timedOut = true;
			terminateProcessForTimeout(child);
			// SIGTERM is not guaranteed to unwind a stuck install; do not leave
			// the task start waiting on it forever.
			killGraceTimer = setTimeout(() => finish(null), TIMEOUT_KILL_GRACE_MS);
		}, request.timeoutMs);
	});
};

function tailLines(outputLines: readonly string[]): string[] {
	return outputLines.slice(-FAILURE_OUTPUT_TAIL_LINE_COUNT);
}

/**
 * The failure text a user sees on the card. It must name the command, the exit
 * code and enough output to act on, because the task start has already failed
 * and the journal line alone is not visible in the UI.
 */
export function describeWorktreeSetupFailure(input: {
	plan: WorktreeSetupPlan;
	outcome: WorktreeSetupCommandOutcome;
}): string {
	const { plan, outcome } = input;
	const lines: string[] = [];
	if (outcome.timedOut) {
		lines.push(
			`Worktree setup timed out after ${formatWorktreeSetupDurationMs(plan.timeoutMs)} (exit code: none, process killed): ${plan.command}`,
		);
	} else if (outcome.spawnError) {
		lines.push(`Worktree setup could not start the shell for: ${plan.command}`);
		lines.push(outcome.spawnError);
	} else {
		lines.push(`Worktree setup failed with exit code ${outcome.exitCode ?? "unknown"}: ${plan.command}`);
	}
	const tail = tailLines(outcome.outputLines).join("\n").trim();
	if (tail.length > 0) {
		lines.push(`Last ${Math.min(outcome.outputLines.length, FAILURE_OUTPUT_TAIL_LINE_COUNT)} lines of output:`);
		lines.push(tail);
	}
	lines.push("The card stayed where it was. Fix the command in Project settings, then start the task again.");
	return lines.join("\n");
}

/**
 * The fallback is not a failure the user has to act on, so it is a warning: the
 * task starts and the worktree works, it just shares the checkout's dependency
 * folders instead of owning its own. Both strings name the command and the
 * reason, because "the install failed but we carried on" is useless without the
 * one line of pnpm output that explains it (usually a cold store or a lockfile
 * that is not satisfied offline).
 *
 * Returned together so the journal line and the card/toast warning cannot
 * drift apart.
 */
export function describeWorktreeSetupFallback(input: {
	plan: WorktreeSetupPlan;
	/** Formatted failure detail (`error`), used when the command printed nothing. */
	error: string;
	/** Captured stdout+stderr tail; its last line is the actual reason. */
	outputTail: readonly string[];
	mirroredPaths: readonly string[];
}): { log: string; warning: string } {
	const reasonLine =
		[...input.outputTail]
			.reverse()
			.map((line) => line.trim())
			.find((line) => line.length > 0) ??
		input.error
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ??
		"no output";
	const sharedDescription =
		input.mirroredPaths.length > 0
			? `Now shared with the main checkout by symlink: ${input.mirroredPaths.join(", ")}.`
			: "The main checkout has no installed dependencies to share, so the worktree has none.";
	return {
		log: `Worktree install (${input.plan.source === "pnpm-default" ? "built-in pnpm default" : "project setup command"}) could not finish (${reasonLine}); fell back to symlinked dependency folders.`,
		warning: [
			`Worktree install did not finish (${input.plan.command}), so this task is running on the main checkout's shared dependency folders.`,
			reasonLine,
			sharedDescription,
			"Run the install in the worktree by hand once the pnpm store has what it needs to give this task a private tree.",
		].join("\n"),
	};
}

/**
 * One line per setup, so a slow task start is explained by the journal instead
 * of looking like a hung runtime.
 */
export function describeWorktreeSetupForLog(input: {
	taskId: string;
	plan: WorktreeSetupPlan;
	durationMs: number;
	status: "completed" | "failed" | "continued";
}): string {
	const origin = input.plan.source === "pnpm-default" ? "built-in pnpm default" : "project setup command";
	const outcome = input.status === "failed" ? "failed" : "finished";
	return `Worktree setup (${origin}) for task "${input.taskId}" ${outcome} in ${formatWorktreeSetupDurationMs(input.durationMs)}: ${input.plan.command}`;
}

export interface WorktreeSetupRunResult {
	ok: boolean;
	durationMs: number;
	outputTail: readonly string[];
	/** Formatted failure detail, present only when `ok` is false. */
	error?: string;
	/** Downgraded failure detail for `continueOnError`, present only when `ok` is true. */
	warning?: string;
}

/**
 * Default logger: stderr, so the CLI's stdout JSON stays parseable while the
 * line still lands in the journal (that is what explains a slow task start).
 *
 * Exported so the failed-install fallback in `task-worktree.ts` reports through
 * the same sink when the caller passed no logger of its own.
 */
export function writeWorktreeSetupLog(message: string): void {
	// oxlint-disable-next-line eslint/no-console -- journal fallback when the caller supplies none
	console.warn(message);
}

export async function runWorktreeSetupCommand(options: {
	plan: WorktreeSetupPlan;
	taskId: string;
	repoPath: string;
	worktreePath: string;
	baseRef: string;
	log?: (message: string) => void;
	execute?: ExecuteWorktreeSetupCommand;
}): Promise<WorktreeSetupRunResult> {
	const log = options.log ?? writeWorktreeSetupLog;
	const execute = options.execute ?? executeWorktreeSetupCommand;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...options.plan.env,
		[KANBAN_WORKTREE_SETUP_TASK_ID_ENV]: options.taskId,
		[KANBAN_WORKTREE_SETUP_WORKTREE_PATH_ENV]: options.worktreePath,
		[KANBAN_WORKTREE_SETUP_REPO_PATH_ENV]: options.repoPath,
		[KANBAN_WORKTREE_SETUP_BASE_REF_ENV]: options.baseRef,
	};

	const startedAt = Date.now();
	const outcome = await execute({
		commandLine: options.plan.command,
		cwd: options.worktreePath,
		env,
		timeoutMs: options.plan.timeoutMs,
	});
	const durationMs = Date.now() - startedAt;
	const outputTail = tailLines(outcome.outputLines);

	if (!outcome.timedOut && !outcome.spawnError && outcome.exitCode === 0) {
		log(
			describeWorktreeSetupForLog({
				taskId: options.taskId,
				plan: options.plan,
				durationMs,
				status: "completed",
			}),
		);
		return { ok: true, durationMs, outputTail };
	}

	const error = describeWorktreeSetupFailure({ plan: options.plan, outcome });
	if (options.plan.continueOnError) {
		log(
			describeWorktreeSetupForLog({
				taskId: options.taskId,
				plan: options.plan,
				durationMs,
				status: "continued",
			}),
		);
		const exitDescription = outcome.timedOut
			? `timed out after ${formatWorktreeSetupDurationMs(options.plan.timeoutMs)}`
			: `exited with code ${outcome.exitCode ?? "unknown"}`;
		return {
			ok: true,
			durationMs,
			outputTail,
			warning: `Worktree setup ${exitDescription} (${options.plan.command}) and continued because "continue on error" is enabled.`,
		};
	}

	log(
		describeWorktreeSetupForLog({
			taskId: options.taskId,
			plan: options.plan,
			durationMs,
			status: "failed",
		}),
	);
	return { ok: false, durationMs, outputTail, error };
}

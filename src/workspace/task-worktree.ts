import { lstat, mkdir, readdir, readFile, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import type {
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeWorktreeDeleteResponse,
	RuntimeWorktreeEnsureResponse,
} from "../core/api-contract";
import { isWorktreeSetupDependencyMirrorPath, type RuntimeWorktreeSetup } from "../core/worktree-setup";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { pathExists } from "../fs/path-exists";
import { getRuntimeHomePath, getTaskWorktreesHomePath, loadWorkspaceContext } from "../state/workspace-state";
import { getGitCommandErrorMessage, getGitStdout, readGitHeadInfo, runGit } from "./git-utils";
import { probeGitCommitEvidence } from "./git-commit-evidence";
import {
	clearWorktreeSetupStamp,
	describeWorktreeSetupFallback,
	readWorktreeSetupStamp,
	resolveWorktreeSetupPlan,
	runWorktreeSetupCommand,
	shouldRunWorktreeSetup,
	type WorktreeSetupPlan,
	type WorktreeSetupRunResult,
	writeWorktreeSetupLog,
	writeWorktreeSetupStamp,
} from "./task-worktree-setup";
import { getWorkspaceFolderLabelForWorktreePath, normalizeTaskIdForWorktreePath } from "./task-worktree-path";
import { listTurbopackNodeModulesSymlinkSkipPaths } from "./task-worktree-turbopack";

const KANBAN_MANAGED_EXCLUDE_BLOCK_START = "# kanban-managed-symlinked-ignored-paths:start";
const KANBAN_MANAGED_EXCLUDE_BLOCK_END = "# kanban-managed-symlinked-ignored-paths:end";
const KANBAN_TRASHED_TASK_PATCHES_DIR_NAME = "trashed-task-patches";
const KANBAN_TASK_WORKTREE_SETUP_LOCKFILE_NAME = "kanban-task-worktree-setup.lock";
const TASK_PATCH_FILE_SUFFIX = ".patch";

const SYMLINK_PATH_SEGMENT_BLACKLIST = new Set([
	".git",
	".DS_Store",
	"Thumbs.db",
	"Desktop.ini",
	"Icon\r",
	".Spotlight-V100",
	".Trashes",
]);

type CreateSymlink = (target: string, path: string, type: "dir" | "file") => Promise<void>;

export async function mirrorIgnoredPath(options: {
	sourcePath: string;
	targetPath: string;
	isDirectory: boolean;
	createSymlink?: CreateSymlink;
}): Promise<"mirrored" | "skipped"> {
	const createSymlink = options.createSymlink ?? symlink;
	try {
		await createSymlink(options.sourcePath, options.targetPath, options.isDirectory ? "dir" : "file");
		return "mirrored";
	} catch {
		return "skipped";
	}
}

function toPlatformRelativePath(path: string): string {
	return path
		.trim()
		.replaceAll("\\", "/")
		.replace(/\/+$/g, "")
		.split("/")
		.filter((segment) => segment.length > 0)
		.join("/");
}

function isMissingInitialCommitError(message: string): boolean {
	const normalizedMessage = message.trim().toLowerCase();
	if (!normalizedMessage) {
		return false;
	}

	return (
		normalizedMessage.includes("needed a single revision") ||
		normalizedMessage.includes("ambiguous argument") ||
		normalizedMessage.includes("unknown revision or path not in the working tree") ||
		normalizedMessage.includes("bad revision")
	);
}

function getWorktreeBaseRefResolutionErrorMessage(baseRef: string, errorMessage: string): string {
	if (!isMissingInitialCommitError(errorMessage)) {
		return errorMessage;
	}

	return `This repository does not have an initial commit yet, so Kanban cannot create a task worktree from base ref "${baseRef}". Create an initial commit, then try moving the task to in progress again.`;
}

async function tryRunGit(cwd: string, args: string[]): Promise<string | null> {
	const result = await runGit(cwd, args);
	return result.ok ? result.stdout : null;
}

async function getGitCommonDir(repoPath: string): Promise<string> {
	const gitCommonDir = await getGitStdout(["rev-parse", "--git-common-dir"], repoPath);
	return isAbsolute(gitCommonDir) ? gitCommonDir : join(repoPath, gitCommonDir);
}

async function getTaskWorktreeSetupLock(repoPath: string): Promise<LockRequest> {
	return {
		path: await getGitCommonDir(repoPath),
		type: "directory",
		lockfileName: KANBAN_TASK_WORKTREE_SETUP_LOCKFILE_NAME,
	};
}

export async function removeTaskWorktreeSetupLock(repoPath: string): Promise<boolean> {
	const lockPath = join(repoPath, ".git", KANBAN_TASK_WORKTREE_SETUP_LOCKFILE_NAME);
	const existed = await pathExists(lockPath);
	await rm(lockPath, { force: true, recursive: true });
	return existed;
}

async function withTaskWorktreeSetupLock<T>(repoPath: string, operation: () => Promise<T>): Promise<T> {
	return await lockedFileSystem.withLock(await getTaskWorktreeSetupLock(repoPath), operation);
}

function getWorktreesRootPath(taskId: string): string {
	const normalizedTaskId = normalizeTaskIdForWorktreePath(taskId);
	return join(getTaskWorktreesHomePath(), normalizedTaskId);
}

function getWorktreesBaseRootPath(): string {
	return getTaskWorktreesHomePath();
}

function getTrashedTaskPatchesRootPath(): string {
	return join(getRuntimeHomePath(), KANBAN_TRASHED_TASK_PATCHES_DIR_NAME);
}

function getTaskWorktreePath(repoPath: string, taskId: string): string {
	const workspaceLabel = getWorkspaceFolderLabelForWorktreePath(repoPath);
	return join(getWorktreesRootPath(taskId), workspaceLabel);
}

function getTaskPatchFilePrefix(taskId: string): string {
	return `${normalizeTaskIdForWorktreePath(taskId)}.`;
}

function parseTaskPatchCommit(taskId: string, filename: string): string | null {
	const prefix = getTaskPatchFilePrefix(taskId);
	if (!filename.startsWith(prefix) || !filename.endsWith(TASK_PATCH_FILE_SUFFIX)) {
		return null;
	}
	const commit = filename.slice(prefix.length, -TASK_PATCH_FILE_SUFFIX.length).trim();
	return commit.length > 0 ? commit : null;
}

async function listTaskPatchFiles(taskId: string): Promise<string[]> {
	const patchesRootPath = getTrashedTaskPatchesRootPath();
	try {
		const entries = await readdir(patchesRootPath);
		return entries.filter((entry) => parseTaskPatchCommit(taskId, entry) !== null);
	} catch {
		return [];
	}
}

async function deleteTaskPatchFiles(taskId: string): Promise<void> {
	const patchesRootPath = getTrashedTaskPatchesRootPath();
	const filenames = await listTaskPatchFiles(taskId);
	await Promise.all(filenames.map((filename) => rm(join(patchesRootPath, filename), { force: true })));
}

async function findTaskPatch(taskId: string): Promise<{ path: string; commit: string } | null> {
	const patchesRootPath = getTrashedTaskPatchesRootPath();
	const filenames = await listTaskPatchFiles(taskId);
	const filename = filenames.sort().at(-1);
	if (!filename) {
		return null;
	}
	const commit = parseTaskPatchCommit(taskId, filename);
	if (!commit) {
		return null;
	}
	return {
		path: join(patchesRootPath, filename),
		commit,
	};
}

function ensureTrailingNewline(value: string): string {
	return value.endsWith("\n") ? value : `${value}\n`;
}

async function listUntrackedPaths(worktreePath: string): Promise<string[]> {
	// Original used runGitRaw (throws on failure).
	const output = await getGitStdout(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath, {
		trimStdout: false,
	});
	return output
		.split("\0")
		.map((path) => path.trim())
		.filter((path) => path.length > 0);
}

async function captureTaskPatch(options: { repoPath: string; taskId: string; worktreePath: string }): Promise<void> {
	const headCommit = await getGitStdout(["rev-parse", "--verify", "HEAD"], options.worktreePath);

	const trackedResult = await runGit(options.worktreePath, ["diff", "--binary", "HEAD", "--"], { trimStdout: false });
	if (!trackedResult.ok && trackedResult.exitCode !== 1) {
		throw new Error(trackedResult.error ?? "Failed to capture tracked diff.");
	}
	const trackedPatch = trackedResult.stdout;
	const patchChunks = trackedPatch.trim().length > 0 ? [ensureTrailingNewline(trackedPatch)] : [];

	for (const relativePath of await listUntrackedPaths(options.worktreePath)) {
		const untrackedResult = await runGit(
			options.worktreePath,
			["diff", "--binary", "--no-index", "--", "/dev/null", relativePath],
			{ trimStdout: false },
		);
		if (!untrackedResult.ok && untrackedResult.exitCode !== 1) {
			throw new Error(untrackedResult.error ?? "Failed to capture untracked diff.");
		}
		const untrackedPatch = untrackedResult.stdout;
		if (untrackedPatch.trim().length > 0) {
			patchChunks.push(ensureTrailingNewline(untrackedPatch));
		}
	}

	await deleteTaskPatchFiles(options.taskId);
	if (patchChunks.length === 0) {
		return;
	}

	const patchesRootPath = getTrashedTaskPatchesRootPath();
	await mkdir(patchesRootPath, { recursive: true });
	const patchPath = join(
		patchesRootPath,
		`${normalizeTaskIdForWorktreePath(options.taskId)}.${headCommit}${TASK_PATCH_FILE_SUFFIX}`,
	);
	await lockedFileSystem.writeTextFileAtomic(patchPath, patchChunks.join(""));
}

async function applyTaskPatch(patchPath: string, worktreePath: string): Promise<void> {
	await getGitStdout(["apply", "--binary", "--whitespace=nowarn", patchPath], worktreePath);
}

function shouldSkipSymlink(relativePath: string): boolean {
	const segments = relativePath.split("/").filter((segment) => segment.length > 0);
	if (segments.length === 0) {
		return true;
	}
	return segments.some((segment) => SYMLINK_PATH_SEGMENT_BLACKLIST.has(segment));
}

function isPathWithinRoot(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

function getUniquePaths(relativePaths: string[]): string[] {
	const uniquePaths = Array.from(new Set(relativePaths.map((path) => toPlatformRelativePath(path)).filter(Boolean)));
	uniquePaths.sort((left, right) => {
		const leftDepth = left.split("/").length;
		const rightDepth = right.split("/").length;
		if (leftDepth !== rightDepth) {
			return leftDepth - rightDepth;
		}
		return left.localeCompare(right);
	});

	const roots: string[] = [];
	for (const path of uniquePaths) {
		if (roots.some((root) => isPathWithinRoot(path, root))) {
			continue;
		}
		roots.push(path);
	}

	return roots;
}

async function listIgnoredPaths(repoPath: string): Promise<string[]> {
	const output = await getGitStdout(
		["ls-files", "--others", "--ignored", "--exclude-per-directory=.gitignore", "--directory"],
		repoPath,
	);
	return output
		.split("\n")
		.map((line) => toPlatformRelativePath(line))
		.filter((line) => line.length > 0);
}

async function worktreeHasConfiguredSubmodules(worktreePath: string): Promise<boolean> {
	const gitmodulesPath = join(worktreePath, ".gitmodules");
	if (!(await pathExists(gitmodulesPath))) {
		return false;
	}

	const result = await runGit(worktreePath, [
		"config",
		"--file",
		gitmodulesPath,
		"--get-regexp",
		"^submodule\\..*\\.path$",
	]);
	return result.ok && result.stdout.length > 0;
}

function escapeGitIgnoreLiteral(path: string): string {
	const normalized = toPlatformRelativePath(path);
	return normalized
		.replace(/\\/g, "\\\\")
		.replace(/^([#!])/u, "\\$1")
		.replace(/([*?[])/g, "\\$1");
}

function stripManagedExcludeBlock(content: string): string {
	const lines = content.split("\n");
	const nextLines: string[] = [];
	let insideManagedBlock = false;
	for (const line of lines) {
		if (line === KANBAN_MANAGED_EXCLUDE_BLOCK_START) {
			insideManagedBlock = true;
			continue;
		}
		if (line === KANBAN_MANAGED_EXCLUDE_BLOCK_END) {
			insideManagedBlock = false;
			continue;
		}
		if (!insideManagedBlock) {
			nextLines.push(line);
		}
	}
	return nextLines.join("\n").replace(/\n+$/g, "");
}

async function syncManagedIgnoredPathExcludes(repoPath: string, relativePaths: string[]): Promise<void> {
	const excludePathOutput = await getGitStdout(["rev-parse", "--git-path", "info/exclude"], repoPath);
	if (!excludePathOutput) {
		return;
	}
	const excludePath = isAbsolute(excludePathOutput) ? excludePathOutput : join(repoPath, excludePathOutput);

	const existingContent = await readFile(excludePath, "utf8").catch(() => "");
	const preservedContent = stripManagedExcludeBlock(existingContent);
	const managedPaths = getUniquePaths(relativePaths);
	const managedBlock =
		managedPaths.length === 0
			? ""
			: [
					KANBAN_MANAGED_EXCLUDE_BLOCK_START,
					"# Keep symlinked ignored paths ignored inside Kanban task worktrees.",
					...managedPaths.map((relativePath) => `/${escapeGitIgnoreLiteral(relativePath)}`),
					KANBAN_MANAGED_EXCLUDE_BLOCK_END,
				].join("\n");

	const nextContent = [preservedContent, managedBlock].filter(Boolean).join("\n\n").replace(/\n+$/g, "");
	const normalizedNextContent = nextContent ? `${nextContent}\n` : "";
	if (normalizedNextContent === existingContent) {
		return;
	}

	await lockedFileSystem.writeTextFileAtomic(excludePath, normalizedNextContent);
}

/**
 * Which git-ignored paths one preparation pass symlinks into the worktree.
 *
 * Three distinct outcomes, kept in a single predicate so the mirroring step and
 * the failed-install fallback cannot disagree:
 * - `all` is the historical behaviour, used when nothing else prepares the tree.
 * - `except-dependencies` is the setup-command case: the command creates its
 *   dependency directories for real, and pre-symlinking them is the corruption
 *   this whole dance exists to prevent.
 * - `only-dependencies` is the fallback after a failed install: it restores the
 *   shared dependency folders without re-pointing source trees that are already
 *   checked out in the worktree.
 */
export type IgnoredPathMirrorMode = "all" | "except-dependencies" | "only-dependencies";

export function selectIgnoredPathsToMirror(input: {
	ignoredPaths: readonly string[];
	turbopackNodeModulesSkipPaths: ReadonlySet<string>;
	dependencySkipPaths: readonly string[];
	mode: IgnoredPathMirrorMode;
}): string[] {
	if (input.mode === "only-dependencies") {
		// The dependency directories the plan named, never a collapsed parent:
		// `git ls-files --directory` reports a fully untracked `web-ui/` as one
		// entry, and symlinking that over the worktree would replace files it
		// checked out with the checkout's copies.
		return getUniquePaths([...input.dependencySkipPaths]).filter(
			(relativePath) => !input.turbopackNodeModulesSkipPaths.has(relativePath),
		);
	}
	const mirrorableIgnoredPaths = getUniquePaths([...input.ignoredPaths])
		.filter((relativePath) => !shouldSkipSymlink(relativePath))
		.filter((relativePath) => !input.turbopackNodeModulesSkipPaths.has(relativePath));
	if (input.mode === "all") {
		return mirrorableIgnoredPaths;
	}
	return mirrorableIgnoredPaths.filter(
		(relativePath) => !isWorktreeSetupDependencyMirrorPath(relativePath, input.dependencySkipPaths),
	);
}

async function mirrorIgnoredPathsIntoWorktree(options: {
	repoPath: string;
	worktreePath: string;
	relativePaths: readonly string[];
}): Promise<{ mirrored: string[]; skipped: string[] }> {
	const mirrored: string[] = [];
	const skipped: string[] = [];
	for (const relativePath of options.relativePaths) {
		const sourcePath = join(options.repoPath, relativePath);
		const targetPath = join(options.worktreePath, relativePath);
		if (!(await pathExists(sourcePath)) || (await pathExists(targetPath))) {
			skipped.push(relativePath);
			continue;
		}

		const sourceStat = await lstat(sourcePath);
		await mkdir(dirname(targetPath), { recursive: true });
		const outcome = await mirrorIgnoredPath({
			sourcePath,
			targetPath,
			isDirectory: sourceStat.isDirectory(),
		});
		if (outcome === "mirrored") {
			mirrored.push(relativePath);
		} else {
			skipped.push(relativePath);
		}
	}
	return { mirrored, skipped };
}

async function syncIgnoredPathsIntoWorktree(
	repoPath: string,
	worktreePath: string,
	options: {
		/**
		 * Repo-relative dependency paths the setup command creates itself.
		 *
		 * Empty means "no setup command": mirror every ignored path, which is the
		 * pre-existing behaviour. When a command is configured these paths must
		 * stay unsymlinked, because an install that writes through the
		 * `node_modules` symlink is exactly the corruption this prevents.
		 */
		dependencySkipPaths?: readonly string[];
		mode?: IgnoredPathMirrorMode;
	} = {},
): Promise<{ mirrored: string[]; skipped: string[] }> {
	const dependencySkipPaths = options.dependencySkipPaths ?? [];
	const mode = options.mode ?? (dependencySkipPaths.length === 0 ? "all" : "except-dependencies");
	const selection = {
		ignoredPaths: await listIgnoredPaths(repoPath),
		turbopackNodeModulesSkipPaths: new Set(await listTurbopackNodeModulesSymlinkSkipPaths(repoPath)),
		dependencySkipPaths,
	};
	const mirroredIgnoredPaths = selectIgnoredPathsToMirror({ ...selection, mode });
	// The managed block lives in `info/exclude`, which the whole repository
	// shares, so it has to describe everything this worktree ends up with rather
	// than only what this pass touched. The fallback pass adds the dependency
	// directories the setup pass deliberately skipped, so the block has to grow
	// with them instead of shrinking to just this pass's paths.
	const excludedIgnoredPaths =
		mode === "only-dependencies"
			? getUniquePaths([
					...selectIgnoredPathsToMirror({ ...selection, mode: "except-dependencies" }),
					...mirroredIgnoredPaths,
				])
			: mirroredIgnoredPaths;

	await syncManagedIgnoredPathExcludes(repoPath, excludedIgnoredPaths);
	return await mirrorIgnoredPathsIntoWorktree({ repoPath, worktreePath, relativePaths: mirroredIgnoredPaths });
}

/**
 * Reverts a worktree to the pre-install preparation when the built-in install
 * fails: drop whatever the failed command left behind in the dependency
 * directories, then mirror them from the main checkout as directory symlinks.
 *
 * Removing first is the important half. `pnpm install` can bail after creating a
 * partial `node_modules`, and mirroring skips targets that already exist, so
 * without the cleanup the agent would inherit a half-populated dependency tree
 * with no sign that anything went wrong.
 */
async function restoreMirroredDependencies(options: {
	repoPath: string;
	worktreePath: string;
	dependencySkipPaths: readonly string[];
}): Promise<{ mirrored: string[]; skipped: string[] }> {
	// Only paths that really are dependency folders are removable: a configured
	// skip path may name a source directory, and deleting that would take tracked
	// files with it.
	const removablePaths = getUniquePaths([...options.dependencySkipPaths]).filter((relativePath) =>
		relativePath.split("/").includes("node_modules"),
	);
	for (const relativePath of removablePaths) {
		await rm(join(options.worktreePath, relativePath), { recursive: true, force: true });
	}
	return await syncIgnoredPathsIntoWorktree(options.repoPath, options.worktreePath, {
		dependencySkipPaths: options.dependencySkipPaths,
		mode: "only-dependencies",
	});
}

async function initializeSubmodulesIfNeeded(worktreePath: string): Promise<void> {
	if (!(await worktreeHasConfiguredSubmodules(worktreePath))) {
		return;
	}

	await getGitStdout(["submodule", "update", "--init", "--recursive"], worktreePath);
}

interface WorktreeSetupRunContext {
	taskId: string;
	baseRef: string;
	plan: WorktreeSetupPlan;
	log?: (message: string) => void;
}

/**
 * A failed built-in install is not a failed task start.
 *
 * The install is an optimisation over the old behaviour, not a requirement: a
 * cold pnpm store or a lockfile that `--frozen-lockfile --offline` cannot
 * satisfy must not stop a task, which is exactly how a worktree that shares the
 * checkout's dependency folders used to behave. So a failure degrades to that
 * behaviour, warns, and still starts the task.
 *
 * The stamp is written as `completed` (with `fellBackToMirror`) because the
 * worktree is genuinely usable; leaving it `pending` would re-run the failing
 * install on every restart and add its latency to every task start. Deleting
 * the worktree clears the stamp, which is the retry path once the store is
 * warm.
 */
async function fallBackToMirroredDependencies(options: {
	repoPath: string;
	worktreePath: string;
	context: WorktreeSetupRunContext;
	result: WorktreeSetupRunResult;
}): Promise<WorktreeSetupRunResult> {
	const mirrored = await restoreMirroredDependencies({
		repoPath: options.repoPath,
		worktreePath: options.worktreePath,
		dependencySkipPaths: options.context.plan.skipMirrorPaths,
	});
	const description = describeWorktreeSetupFallback({
		plan: options.context.plan,
		error: options.result.error ?? "",
		outputTail: options.result.outputTail,
		mirroredPaths: mirrored.mirrored,
	});
	(options.context.log ?? writeWorktreeSetupLog)(description.log);
	await writeWorktreeSetupStamp({
		repoPath: options.repoPath,
		taskId: options.context.taskId,
		stamp: {
			status: "completed",
			command: options.context.plan.command,
			completedAt: new Date().toISOString(),
			durationMs: options.result.durationMs,
			fellBackToMirror: true,
		},
	});
	return {
		ok: true,
		durationMs: options.result.durationMs,
		outputTail: options.result.outputTail,
		warning: description.warning,
	};
}

async function runPlannedWorktreeSetup(options: {
	repoPath: string;
	worktreePath: string;
	context: WorktreeSetupRunContext;
}): ReturnType<typeof runWorktreeSetupCommand> {
	const result = await runWorktreeSetupCommand({
		plan: options.context.plan,
		taskId: options.context.taskId,
		repoPath: options.repoPath,
		worktreePath: options.worktreePath,
		baseRef: options.context.baseRef,
		...(options.context.log ? { log: options.context.log } : {}),
	});
	if (!result.ok && options.context.plan.fallbackToDependencyMirror) {
		return await fallBackToMirroredDependencies({ ...options, result });
	}
	if (result.ok) {
		// Only a completed run is stamped, so an interrupted or failed setup is
		// retried on the next start instead of silently shipping a half-installed
		// worktree.
		await writeWorktreeSetupStamp({
			repoPath: options.repoPath,
			taskId: options.context.taskId,
			stamp: {
				status: "completed",
				command: options.context.plan.command,
				completedAt: new Date().toISOString(),
				durationMs: result.durationMs,
			},
		});
	}
	return result;
}

/**
 * The creation path: submodules, then ignored-path mirroring, then the setup
 * command, all inside the caller's setup lock.
 *
 * Mirroring deliberately runs first and deliberately skips dependency
 * directories, because the command creates those itself.
 */
async function prepareNewTaskWorktree(options: {
	repoPath: string;
	worktreePath: string;
	setup: WorktreeSetupRunContext | null;
}): Promise<{ warning?: string }> {
	const dependencySkipPaths = options.setup?.plan.skipMirrorPaths ?? [];
	try {
		await initializeSubmodulesIfNeeded(options.worktreePath);
		await syncIgnoredPathsIntoWorktree(options.repoPath, options.worktreePath, { dependencySkipPaths });
		if (!options.setup) {
			return {};
		}
		const result = await runPlannedWorktreeSetup({
			repoPath: options.repoPath,
			worktreePath: options.worktreePath,
			context: options.setup,
		});
		if (!result.ok) {
			throw new Error(result.error ?? "Worktree setup command failed.");
		}
		return result.warning ? { warning: result.warning } : {};
	} catch (error) {
		// A failed preparation removes the (brand new, work-free) worktree so the
		// next start retries from scratch instead of resuming a half-prepared tree.
		await removeTaskWorktreeInternal(options.repoPath, options.worktreePath).catch(() => {});
		if (options.setup) {
			await clearWorktreeSetupStamp({ repoPath: options.repoPath, taskId: options.setup.taskId }).catch(() => {});
		}
		throw error;
	}
}

/**
 * Existing-worktree path: resumable setup only.
 *
 * A `completed` stamp means "do not repeat the install on resume/restart". A
 * `pending` stamp means creation was interrupted before the command finished,
 * so it is retried here (inside the same lock, re-checked after acquisition).
 * No stamp at all means the worktree predates this feature: it still has a
 * mirrored `node_modules` symlink, and installing through it is the corruption
 * this feature exists to prevent, so nothing runs.
 */
async function runExistingWorktreeSetup(options: {
	repoPath: string;
	worktreePath: string;
	context: WorktreeSetupRunContext | null;
}): Promise<{ ok: boolean; warning?: string; error?: string }> {
	const context = options.context;
	if (!context) {
		return { ok: true };
	}
	const shouldRun = shouldRunWorktreeSetup({
		plan: context.plan,
		stamp: await readWorktreeSetupStamp({ repoPath: options.repoPath, taskId: context.taskId }),
		worktreeCreatedNow: false,
	});
	if (!shouldRun) {
		return { ok: true };
	}
	const result = await runPlannedWorktreeSetup({
		repoPath: options.repoPath,
		worktreePath: options.worktreePath,
		context,
	});
	if (result.ok) {
		return result.warning ? { ok: true, warning: result.warning } : { ok: true };
	}
	return { ok: false, error: result.error };
}

/**
 * Acquires the setup lock only when a retry is actually needed, and re-checks
 * the stamp after acquiring it so two parallel task starts cannot both run it.
 *
 * Callers that already hold the lock must use `runExistingWorktreeSetup`: the
 * lock is not reentrant.
 */
async function ensureExistingWorktreeSetup(options: {
	repoPath: string;
	worktreePath: string;
	context: WorktreeSetupRunContext | null;
}): Promise<{ ok: boolean; warning?: string; error?: string }> {
	const context = options.context;
	if (!context) {
		return { ok: true };
	}
	const isSetupPending = async () =>
		shouldRunWorktreeSetup({
			plan: context.plan,
			stamp: await readWorktreeSetupStamp({ repoPath: options.repoPath, taskId: context.taskId }),
			worktreeCreatedNow: false,
		});
	if (!(await isSetupPending())) {
		return { ok: true };
	}

	return await withTaskWorktreeSetupLock(options.repoPath, async () => {
		// Re-check under the lock: a parallel task start may have finished the
		// same setup while this call waited for its turn.
		if (!(await isSetupPending())) {
			return { ok: true };
		}
		return await runExistingWorktreeSetup(options);
	});
}

/**
 * Tracked, uncommitted changes in a worktree.
 *
 * Untracked files are deliberately excluded: `git worktree remove --force` and
 * the patch capture already handle them, and an ignored `node_modules` symlink
 * must never make a worktree look "dirty". This is the check the explicit
 * retained-worktree cleanup uses to refuse a worktree that holds real work
 * before the user has confirmed losing it.
 */
async function worktreeHasUncommittedTrackedChanges(worktreePath: string): Promise<boolean> {
	const result = await runGit(worktreePath, ["status", "--porcelain", "--untracked-files=no"]);
	if (!result.ok) {
		// An unreadable worktree is already handled by the removal path, which
		// prunes and falls back to `rm`. Do not block on a probe failure.
		return false;
	}
	return result.stdout.trim().length > 0;
}

async function removeTaskWorktreeInternal(repoPath: string, worktreePath: string): Promise<boolean> {
	const existed = await pathExists(worktreePath);
	const removeResult = await runGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
	if (!removeResult.ok) {
		// If remove failed (e.g. worktree in bad state), prune stale registrations
		// so git doesn't think the path is still registered after we rm it.
		await runGit(repoPath, ["worktree", "prune"]);
	}
	await rm(worktreePath, { recursive: true, force: true });
	return existed;
}

async function pruneEmptyParents(rootPath: string, fromPath: string): Promise<void> {
	let current = fromPath;
	while (current.startsWith(rootPath) && current !== rootPath) {
		try {
			const entries = await readdir(current);
			if (entries.length > 0) {
				return;
			}
			await rm(current, { recursive: true, force: true });
			current = dirname(current);
		} catch {
			return;
		}
	}
}

export async function ensureTaskWorktreeIfDoesntExist(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	/**
	 * Project-level worktree setup command. `null`/absent keeps the historical
	 * behaviour, except for the built-in pnpm default, which needs no config.
	 */
	worktreeSetup?: RuntimeWorktreeSetup | null;
	/** Journal sink for the one setup line; defaults to the runtime log. */
	log?: (message: string) => void;
}): Promise<RuntimeWorktreeEnsureResponse> {
	try {
		const context = await loadWorkspaceContext(options.cwd);
		const taskId = normalizeTaskIdForWorktreePath(options.taskId);
		const worktreePath = getTaskWorktreePath(context.repoPath, taskId);
		const plan = await resolveWorktreeSetupPlan({
			repoPath: context.repoPath,
			worktreeSetup: options.worktreeSetup ?? null,
		});
		const setupContext: WorktreeSetupRunContext | null = plan
			? {
					taskId,
					baseRef: options.baseRef.trim(),
					plan,
					...(options.log ? { log: options.log } : {}),
				}
			: null;
		// Dependencies are only left un-mirrored when a command will create them.
		const dependencySkipPaths = plan?.skipMirrorPaths ?? [];
		// Investigation note: ensure is called on every task start. The previous implementation
		// compared the worktree HEAD to the latest baseRef commit and recreated the worktree
		// when the base branch advanced, which could destroy valid task progress. Existing
		// worktrees are now treated as authoritative and only missing worktrees are created.
		const existingResult = await runGit(worktreePath, ["rev-parse", "HEAD"]);
		if (existingResult.ok && existingResult.stdout) {
			await syncIgnoredPathsIntoWorktree(context.repoPath, worktreePath, { dependencySkipPaths });
			const resumedSetup = await ensureExistingWorktreeSetup({
				repoPath: context.repoPath,
				worktreePath,
				context: setupContext,
			});
			if (!resumedSetup.ok) {
				return {
					ok: false,
					path: null,
					baseRef: options.baseRef.trim(),
					baseCommit: null,
					error: resumedSetup.error,
				};
			}
			return {
				ok: true,
				path: worktreePath,
				baseRef: options.baseRef.trim(),
				baseCommit: existingResult.stdout,
				...(resumedSetup.warning ? { warning: resumedSetup.warning } : {}),
			};
		}

		return await withTaskWorktreeSetupLock(context.repoPath, async () => {
			const lockedExistingCommit = await tryRunGit(worktreePath, ["rev-parse", "HEAD"]);
			if (lockedExistingCommit) {
				await syncIgnoredPathsIntoWorktree(context.repoPath, worktreePath, { dependencySkipPaths });
				// Already inside the lock, so this must not re-acquire it.
				const resumedSetup = await runExistingWorktreeSetup({
					repoPath: context.repoPath,
					worktreePath,
					context: setupContext,
				});
				if (!resumedSetup.ok) {
					return {
						ok: false,
						path: null,
						baseRef: options.baseRef.trim(),
						baseCommit: null,
						error: resumedSetup.error,
					};
				}
				return {
					ok: true,
					path: worktreePath,
					baseRef: options.baseRef.trim(),
					baseCommit: lockedExistingCommit,
					...(resumedSetup.warning ? { warning: resumedSetup.warning } : {}),
				};
			}

			const requestedBaseRef = options.baseRef.trim();
			if (!requestedBaseRef) {
				return {
					ok: false,
					path: null,
					baseRef: requestedBaseRef,
					baseCommit: null,
					error: "Task base branch is required for worktree creation.",
				};
			}

			const baseRefResult = await runGit(context.repoPath, [
				"rev-parse",
				"--verify",
				`${requestedBaseRef}^{commit}`,
			]);
			if (!baseRefResult.ok) {
				return {
					ok: false,
					path: null,
					baseRef: requestedBaseRef,
					baseCommit: null,
					error: getWorktreeBaseRefResolutionErrorMessage(
						requestedBaseRef,
						baseRefResult.stderr || baseRefResult.output,
					),
				};
			}
			const requestedBaseCommit = baseRefResult.stdout;

			const storedPatch = await findTaskPatch(taskId);
			let baseCommit = storedPatch?.commit ?? requestedBaseCommit;
			let warning: string | undefined;

			if (await pathExists(worktreePath)) {
				await removeTaskWorktreeInternal(context.repoPath, worktreePath);
			}

			// Clean up stale worktree registrations that can linger when git
			// worktree remove fails or the process is interrupted. Without this,
			// git worktree add refuses with "missing but already registered".
			await runGit(context.repoPath, ["worktree", "prune"]);

			await mkdir(dirname(worktreePath), { recursive: true });
			const addResult = await runGit(context.repoPath, ["worktree", "add", "--detach", worktreePath, baseCommit]);
			if (!addResult.ok) {
				if (!storedPatch) {
					return {
						ok: false,
						path: null,
						baseRef: requestedBaseRef,
						baseCommit: null,
						error: addResult.stderr || addResult.output,
					};
				}

				baseCommit = requestedBaseCommit;
				warning =
					"Could not restore the saved task patch onto its original commit. Started from the task base ref instead.";
				await getGitStdout(["worktree", "add", "--detach", worktreePath, baseCommit], context.repoPath);
			}
			if (setupContext) {
				// Written before preparation so a runtime crash mid-setup is retried
				// on the next start instead of starting an agent in a half-prepared
				// worktree.
				await writeWorktreeSetupStamp({
					repoPath: context.repoPath,
					taskId,
					stamp: {
						status: "pending",
						command: setupContext.plan.command,
						startedAt: new Date().toISOString(),
					},
				});
			}
			const prepared = await prepareNewTaskWorktree({
				repoPath: context.repoPath,
				worktreePath,
				setup: setupContext,
			});
			warning = prepared.warning ?? warning;

			if (storedPatch && baseCommit === storedPatch.commit) {
				try {
					await applyTaskPatch(storedPatch.path, worktreePath);
					await rm(storedPatch.path, { force: true });
				} catch (error) {
					warning = `Saved task changes could not be reapplied automatically. ${getGitCommandErrorMessage(error)}`;
				}
			}

			return {
				ok: true,
				path: worktreePath,
				baseRef: requestedBaseRef,
				baseCommit,
				warning,
			};
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			path: null,
			baseRef: options.baseRef.trim(),
			baseCommit: null,
			error: message,
		};
	}
}

export async function deleteTaskWorktree(options: {
	repoPath: string;
	taskId: string;
	/**
	 * Explicit cleanup only: refuse when the worktree has uncommitted tracked
	 * changes instead of silently discarding them. The normal Done cleanup keeps
	 * its historical behaviour (capture a patch, then remove).
	 */
	requireCleanWorktree?: boolean;
	/**
	 * Base ref the task's commits must have reached before a Done cleanup may
	 * delete the worktree. When set (and `guardUnlandedCommits` is not false),
	 * removal is refused while any worktree commit is still missing from it.
	 */
	baseRef?: string | null;
	/** Set false for an explicit user cleanup that may discard unlanded commits. */
	guardUnlandedCommits?: boolean;
}): Promise<RuntimeWorktreeDeleteResponse> {
	try {
		const taskId = normalizeTaskIdForWorktreePath(options.taskId);
		const rootPath = getWorktreesBaseRootPath();
		const worktreePath = getTaskWorktreePath(options.repoPath, taskId);
		if (!(await pathExists(worktreePath))) {
			await deleteTaskPatchFiles(taskId);
			// A worktree that cannot come back must not inherit an old "setup
			// already ran" stamp, or a later re-creation would skip the install.
			await clearWorktreeSetupStamp({ repoPath: options.repoPath, taskId }).catch(() => {});
			await pruneEmptyParents(rootPath, dirname(worktreePath));
			return {
				ok: true,
				removed: false,
			};
		}

		const baseRef = options.baseRef?.trim() ?? "";
		if (baseRef.length > 0 && options.guardUnlandedCommits !== false) {
			const evidence = await probeGitCommitEvidence({
				repoPath: options.repoPath,
				worktreePath,
				baseRef,
			});
			if (evidence.commitsMissingFromBaseRef === null) {
				return {
					ok: false,
					removed: false,
					error: `Could not verify that the task worktree's commits are in baseRef "${baseRef}". Keeping the worktree.`,
				};
			}
			if (evidence.commitsMissingFromBaseRef > 0) {
				return {
					ok: false,
					removed: false,
					unlandedCommits: true,
					error: `Task worktree has ${evidence.commitsMissingFromBaseRef} commit(s) not in baseRef "${baseRef}". Keeping the worktree.`,
				};
			}
		}

		if (options.requireCleanWorktree === true && (await worktreeHasUncommittedTrackedChanges(worktreePath))) {
			return {
				ok: false,
				removed: false,
				dirty: true,
				error: "Task worktree has uncommitted changes. Commit or discard them before cleaning it up.",
			};
		}

		try {
			await captureTaskPatch({
				repoPath: options.repoPath,
				taskId,
				worktreePath,
			});
		} catch {
			// Patch capture is best-effort. A corrupted or partially-created
			// worktree (e.g. plain directory, no git init) should still be removed.
		}
		const removed = await removeTaskWorktreeInternal(options.repoPath, worktreePath);
		await clearWorktreeSetupStamp({ repoPath: options.repoPath, taskId }).catch(() => {});
		await pruneEmptyParents(rootPath, dirname(worktreePath));

		return {
			ok: true,
			removed,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			removed: false,
			error: message,
		};
	}
}

export async function resolveTaskCwd(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	ensure?: boolean;
	/** Only consulted when `ensure` creates a worktree. */
	worktreeSetup?: RuntimeWorktreeSetup | null;
	log?: (message: string) => void;
}): Promise<string> {
	const context = await loadWorkspaceContext(options.cwd);

	const normalizedBaseRef = options.baseRef.trim();
	if (!normalizedBaseRef) {
		throw new Error("Task base branch is required for task workspace resolution.");
	}

	if (options.ensure) {
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: normalizedBaseRef,
			worktreeSetup: options.worktreeSetup ?? null,
			...(options.log ? { log: options.log } : {}),
		});
		if (!ensured.ok) {
			throw new Error(ensured.error ?? "Worktree setup failed.");
		}
		return ensured.path;
	}

	const worktreePath = getTaskWorktreePath(context.repoPath, options.taskId);
	if (await pathExists(worktreePath)) {
		return worktreePath;
	}
	throw new Error(`Task worktree not found for task "${options.taskId}".`);
}

/**
 * Presence of a task worktree without touching git.
 *
 * Startup reconciliation only needs to know whether the interrupted task's
 * worktree survived, so this stays a single path resolution plus a stat: no
 * `loadWorkspaceContext`, no `git rev-parse`, no lock. Reconciliation runs on
 * the runtime's startup path.
 */
export async function getTaskWorktreePresence(options: {
	repoPath: string;
	taskId: string;
}): Promise<{ path: string; exists: boolean }> {
	const worktreePath = getTaskWorktreePath(options.repoPath, normalizeTaskIdForWorktreePath(options.taskId));
	return {
		path: worktreePath,
		exists: await pathExists(worktreePath),
	};
}

export async function getTaskWorkspacePathInfo(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
}): Promise<Pick<RuntimeTaskWorkspaceInfoResponse, "taskId" | "path" | "exists" | "baseRef">> {
	const taskId = normalizeTaskIdForWorktreePath(options.taskId);
	const normalizedBaseRef = options.baseRef.trim();
	const repoPath = options.cwd.trim();

	if (!repoPath) {
		throw new Error("Task workspace root is required for task workspace info.");
	}

	if (!normalizedBaseRef) {
		throw new Error("Task base branch is required for task workspace info.");
	}

	const worktreePath = getTaskWorktreePath(repoPath, taskId);
	return {
		taskId,
		path: worktreePath,
		exists: await pathExists(worktreePath),
		baseRef: normalizedBaseRef,
	};
}

export async function getTaskWorkspaceInfo(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
}): Promise<RuntimeTaskWorkspaceInfoResponse> {
	const workspacePathInfo = await getTaskWorkspacePathInfo(options);
	if (!workspacePathInfo.exists) {
		return {
			taskId: workspacePathInfo.taskId,
			path: workspacePathInfo.path,
			exists: false,
			baseRef: workspacePathInfo.baseRef,
			branch: null,
			isDetached: false,
			headCommit: null,
		};
	}

	const headInfo = await readGitHeadInfo(workspacePathInfo.path);
	return {
		taskId: workspacePathInfo.taskId,
		path: workspacePathInfo.path,
		exists: true,
		baseRef: workspacePathInfo.baseRef,
		branch: headInfo.branch,
		isDetached: headInfo.isDetached,
		headCommit: headInfo.headCommit,
	};
}

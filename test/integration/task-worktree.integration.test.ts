import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardData } from "../../src/core/api-contract";
import { cleanupRetainedTaskWorktrees, listRetainedTaskWorktrees } from "../../src/workspace/retained-task-worktrees";
import { deleteTaskWorktree, ensureTaskWorktreeIfDoesntExist } from "../../src/workspace/task-worktree";
import { readWorktreeSetupStamp } from "../../src/workspace/task-worktree-setup";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

function expectMirroredPathBehavior(path: string): void {
	const exists = existsSync(path);
	if (process.platform === "win32") {
		if (exists) {
			expect(lstatSync(path).isSymbolicLink()).toBe(true);
		}
		return;
	}
	expect(exists).toBe(true);
	expect(lstatSync(path).isSymbolicLink()).toBe(true);
}

function runGit(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: createGitTestEnv(),
	});
	if (result.status !== 0) {
		throw new Error(
			[`git ${args.join(" ")} failed in ${cwd}`, result.stdout.trim(), result.stderr.trim()]
				.filter((part) => part.length > 0)
				.join("\n"),
		);
	}
	return result.stdout.trim();
}

async function withTemporaryHome<T>(run: () => Promise<T>): Promise<T> {
	const { path: tempHome, cleanup } = createTempDir("kanban-home-");
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	try {
		return await run();
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanup();
	}
}

const isWindows = process.platform === "win32";

/** Repository with a committed README, an ignored `node_modules` and an ignored `.env`. */
function initSetupFixtureRepository(repoPath: string): void {
	mkdirSync(repoPath, { recursive: true });
	runGit(repoPath, ["init"]);
	runGit(repoPath, ["config", "user.name", "Kanban Test"]);
	runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);
	writeFileSync(join(repoPath, ".gitignore"), "node_modules/\nweb-ui/node_modules/\n.env\n", "utf8");
	writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
	runGit(repoPath, ["add", ".gitignore", "README.md"]);
	runGit(repoPath, ["commit", "-m", "init"]);

	// What the main checkout would have locally: an install and a secret file.
	mkdirSync(join(repoPath, "node_modules"), { recursive: true });
	writeFileSync(join(repoPath, "node_modules", "marker.txt"), "shared\n", "utf8");
	mkdirSync(join(repoPath, "web-ui", "node_modules"), { recursive: true });
	writeFileSync(join(repoPath, "web-ui", "node_modules", "marker.txt"), "nested\n", "utf8");
	writeFileSync(join(repoPath, ".env"), "SECRET=1\n", "utf8");
}

function countSetupRuns(worktreePath: string): number {
	const runsPath = join(worktreePath, "setup-runs.txt");
	if (!existsSync(runsPath)) {
		return 0;
	}
	return readFileSync(runsPath, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0).length;
}

/**
 * A pnpm workspace with a committed lockfile and `packageManager` field, which
 * is what makes the built-in `pnpm install --frozen-lockfile --offline` default
 * apply. The lockfile content is irrelevant: every test below replaces the pnpm
 * binary on PATH, so nothing is ever resolved.
 */
function initPnpmSetupFixtureRepository(repoPath: string): void {
	initSetupFixtureRepository(repoPath);
	writeFileSync(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
	writeFileSync(
		join(repoPath, "package.json"),
		JSON.stringify({ name: "fixture", packageManager: "pnpm@12.21.0" }, null, 2),
		"utf8",
	);
	runGit(repoPath, ["add", "pnpm-lock.yaml", "package.json"]);
	runGit(repoPath, ["commit", "-m", "pnpm workspace"]);
}

/**
 * Runs `run` with a stub `pnpm` first on PATH, so the built-in install command
 * is exercised end to end (spawn, cwd, env, exit code) without touching a real
 * store. The stub runs in the worktree, so it can leave evidence there.
 */
async function withStubbedPnpm<T>(body: readonly string[], run: () => Promise<T>): Promise<T> {
	const { path: binDir, cleanup } = createTempDir("kanban-pnpm-stub-");
	const previousPath = process.env.PATH;
	const stubPath = join(binDir, "pnpm");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		stubPath,
		[
			"#!/bin/sh",
			'printf "%s" "$*" > install-arguments.txt',
			// Empty when unset: the test asserts the value is exactly "1".
			'printf "%s" "$KANBAN_ALLOW_WORKTREE_INSTALL" > install-escape-hatch.txt',
			"echo run >> install-runs.txt",
			...body,
			"",
		].join("\n"),
		"utf8",
	);
	chmodSync(stubPath, 0o755);
	process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;
	try {
		return await run();
	} finally {
		if (previousPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = previousPath;
		}
		cleanup();
	}
}

interface SymlinkIntoWorktrees {
	link: string;
	target: string;
}

/**
 * What `pnpm run check:links` and the `.bin` shim scan look for, in miniature:
 * any link inside the checkout that points into `.cline/worktrees`. A worktree
 * that owns its `node_modules` can never create one.
 */
function findLinksIntoWorktrees(rootPath: string): SymlinkIntoWorktrees[] {
	const found: SymlinkIntoWorktrees[] = [];
	const pending = [rootPath];
	while (pending.length > 0) {
		const current = pending.pop() as string;
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			if (entry.name === ".git") {
				continue;
			}
			const entryPath = join(current, entry.name);
			if (entry.isSymbolicLink()) {
				const target = readlinkSync(entryPath);
				if (target.replaceAll("\\", "/").includes(".cline/worktrees")) {
					found.push({ link: entryPath, target });
				}
				continue;
			}
			if (entry.isDirectory()) {
				pending.push(entryPath);
			}
		}
	}
	return found;
}

function countInstallRuns(worktreePath: string): number {
	const runsPath = join(worktreePath, "install-runs.txt");
	if (!existsSync(runsPath)) {
		return 0;
	}
	return readFileSync(runsPath, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0).length;
}

const GUARD_SCRIPT_PATH = fileURLToPath(new URL("../../scripts/guard-worktree-install.mjs", import.meta.url));
const CHECK_SYMLINKS_PATH = fileURLToPath(new URL("../../scripts/check-symlinks.mjs", import.meta.url));

describe("task-worktree integration", { concurrent: false }, () => {
	it("returns a friendly error when the repository has no initial commit", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-unborn-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				const currentBranch = runGit(repoPath, ["symbolic-ref", "--short", "HEAD"]);
				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-no-initial-commit",
					baseRef: currentBranch,
				});

				expect(ensured.ok).toBe(false);
				expect(ensured.error).toContain("does not have an initial commit yet");
				expect(ensured.error).toContain(`base ref "${currentBranch}"`);
			} finally {
				cleanup();
			}
		});
	});

	it("keeps symlinked ignored paths ignored in task worktrees", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				mkdirSync(join(repoPath, ".husky", "_"), { recursive: true });
				writeFileSync(join(repoPath, ".husky", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");
				writeFileSync(join(repoPath, ".husky", "_", ".gitignore"), "*\n", "utf8");
				writeFileSync(join(repoPath, ".husky", "_", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");

				runGit(repoPath, ["add", "README.md", ".husky/pre-commit"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const ignoredPaths = runGit(repoPath, [
					"ls-files",
					"--others",
					"--ignored",
					"--exclude-per-directory=.gitignore",
					"--directory",
				]);
				expect(ignoredPaths).toContain(".husky/_/");

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-1",
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const huskyIgnoredPath = join(ensured.path, ".husky", "_");
				expectMirroredPathBehavior(huskyIgnoredPath);
				expect(runGit(ensured.path, ["status", "--porcelain", "--", ".husky/_"])).toBe("");
				if (existsSync(huskyIgnoredPath)) {
					expect(runGit(ensured.path, ["check-ignore", "-v", ".husky/_"])).toContain("info/exclude");
				}

				const ensuredAgain = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-1",
					baseRef: "HEAD",
				});
				expect(ensuredAgain.ok).toBe(true);
				expect(runGit(ensured.path, ["status", "--porcelain", "--", ".husky/_"])).toBe("");
				expectMirroredPathBehavior(huskyIgnoredPath);
			} finally {
				cleanup();
			}
		});
	});

	it("keeps symlinked directory-only ignored paths ignored in task worktrees", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-root-ignore-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				writeFileSync(join(repoPath, ".gitignore"), "/.next/\n/node_modules/\n", "utf8");
				mkdirSync(join(repoPath, ".next"), { recursive: true });
				mkdirSync(join(repoPath, "node_modules"), { recursive: true });
				writeFileSync(join(repoPath, ".next", "BUILD_ID"), "build\n", "utf8");
				writeFileSync(join(repoPath, "node_modules", "package.json"), '{\n  "name": "fixture"\n}\n', "utf8");

				runGit(repoPath, ["add", "README.md", ".gitignore"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-2",
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const nextPath = join(ensured.path, ".next");
				const nodeModulesPath = join(ensured.path, "node_modules");
				expectMirroredPathBehavior(nextPath);
				expectMirroredPathBehavior(nodeModulesPath);
				expect(runGit(ensured.path, ["status", "--porcelain", "--", ".next"])).toBe("");
				expect(runGit(ensured.path, ["status", "--porcelain", "--", "node_modules"])).toBe("");
				if (existsSync(nextPath)) {
					expect(runGit(ensured.path, ["check-ignore", "-v", ".next"])).toContain("info/exclude");
				}
				if (existsSync(nodeModulesPath)) {
					expect(runGit(ensured.path, ["check-ignore", "-v", "node_modules"])).toContain("info/exclude");
				}
			} finally {
				cleanup();
			}
		});
	});

	it("skips symlinking root node_modules for root Next apps without a next config file", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-root-turbopack-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				writeFileSync(
					join(repoPath, "package.json"),
					'{\n  "dependencies": {\n    "next": "15.0.0"\n  },\n  "scripts": {\n    "dev": "next dev"\n  }\n}\n',
					"utf8",
				);
				writeFileSync(join(repoPath, ".gitignore"), "/.next/\n/node_modules/\n", "utf8");
				mkdirSync(join(repoPath, ".next"), { recursive: true });
				mkdirSync(join(repoPath, "node_modules"), { recursive: true });
				writeFileSync(join(repoPath, ".next", "BUILD_ID"), "build\n", "utf8");
				writeFileSync(join(repoPath, "node_modules", "package.json"), '{\n  "name": "fixture"\n}\n', "utf8");

				runGit(repoPath, ["add", "README.md", "package.json", ".gitignore"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-root-turbopack",
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const nextPath = join(ensured.path, ".next");
				const nodeModulesPath = join(ensured.path, "node_modules");
				expectMirroredPathBehavior(nextPath);
				expect(existsSync(nodeModulesPath)).toBe(false);
				expect(runGit(ensured.path, ["status", "--porcelain", "--", ".next"])).toBe("");
				expect(runGit(ensured.path, ["status", "--porcelain", "--", "node_modules"])).toBe("");
			} finally {
				cleanup();
			}
		});
	});

	it("skips only nested Turbopack app node_modules while keeping root node_modules symlinked", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-nested-turbopack-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				const appPath = join(repoPath, "apps", "web");
				mkdirSync(appPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				writeFileSync(join(repoPath, "package.json"), '{\n  "private": true\n}\n', "utf8");
				writeFileSync(
					join(appPath, "package.json"),
					'{\n  "dependencies": {\n    "next": "15.0.0"\n  },\n  "scripts": {\n    "dev": "next dev --turbopack"\n  }\n}\n',
					"utf8",
				);
				writeFileSync(join(repoPath, ".gitignore"), "/node_modules/\n/apps/web/node_modules/\n", "utf8");
				mkdirSync(join(repoPath, "node_modules"), { recursive: true });
				mkdirSync(join(appPath, "node_modules"), { recursive: true });
				writeFileSync(join(repoPath, "node_modules", "package.json"), '{\n  "name": "root-fixture"\n}\n', "utf8");
				writeFileSync(join(appPath, "node_modules", "package.json"), '{\n  "name": "app-fixture"\n}\n', "utf8");

				runGit(repoPath, ["add", "README.md", "package.json", "apps/web/package.json", ".gitignore"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-nested-turbopack",
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const rootNodeModulesPath = join(ensured.path, "node_modules");
				const appNodeModulesPath = join(ensured.path, "apps", "web", "node_modules");
				expectMirroredPathBehavior(rootNodeModulesPath);
				expect(existsSync(appNodeModulesPath)).toBe(false);
				expect(runGit(ensured.path, ["status", "--porcelain", "--", "node_modules"])).toBe("");
				expect(runGit(ensured.path, ["status", "--porcelain", "--", "apps/web/node_modules"])).toBe("");
				if (existsSync(rootNodeModulesPath)) {
					expect(runGit(ensured.path, ["check-ignore", "-v", "node_modules"])).toContain("info/exclude");
				}
			} finally {
				cleanup();
			}
		});
	});

	it("restores a trashed task patch onto the saved commit", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-restore-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				writeFileSync(join(repoPath, "tracked.txt"), "base\n", "utf8");
				runGit(repoPath, ["add", "README.md", "tracked.txt"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const taskId = `task-restore-${Date.now()}`;
				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const createdCommit = runGit(ensured.path, ["rev-parse", "HEAD"]);
				writeFileSync(join(ensured.path, "tracked.txt"), "base\nlocal change\n", "utf8");
				writeFileSync(join(ensured.path, "notes.txt"), "untracked\n", "utf8");

				const deleted = await deleteTaskWorktree({
					repoPath,
					taskId,
				});
				expect(deleted.ok).toBe(true);
				expect(deleted.removed).toBe(true);

				const patchPath = join(
					process.env.HOME ?? sandboxRoot,
					".cline",
					"kanban",
					"trashed-task-patches",
					`${taskId}.${createdCommit}.patch`,
				);
				expect(existsSync(patchPath)).toBe(true);
				expect(readFileSync(patchPath, "utf8")).toContain("tracked.txt");
				expect(readFileSync(patchPath, "utf8")).toContain("notes.txt");

				writeFileSync(join(repoPath, "README.md"), "hello again\n", "utf8");
				runGit(repoPath, ["add", "README.md"]);
				runGit(repoPath, ["commit", "-m", "advance"]);
				const advancedCommit = runGit(repoPath, ["rev-parse", "HEAD"]);
				expect(advancedCommit).not.toBe(createdCommit);

				const restored = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "HEAD",
				});
				expect(restored.ok).toBe(true);
				if (!restored.ok || !restored.path) {
					throw new Error("Task worktree was not restored");
				}

				expect(restored.baseCommit).toBe(createdCommit);
				expect(runGit(restored.path, ["rev-parse", "HEAD"])).toBe(createdCommit);
				expect(readFileSync(join(restored.path, "tracked.txt"), "utf8")).toBe("base\nlocal change\n");
				expect(readFileSync(join(restored.path, "notes.txt"), "utf8")).toBe("untracked\n");
				expect(existsSync(patchPath)).toBe(false);
			} finally {
				cleanup();
			}
		});
	});

	it("resumes a trashed task even when the saved patch is invalid", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-invalid-patch-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });

				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);

				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				runGit(repoPath, ["add", "README.md"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const taskId = `task-invalid-patch-${Date.now()}`;
				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const createdCommit = runGit(ensured.path, ["rev-parse", "HEAD"]);
				const deleted = await deleteTaskWorktree({
					repoPath,
					taskId,
				});
				expect(deleted.ok).toBe(true);

				const patchesDir = join(process.env.HOME ?? sandboxRoot, ".cline", "kanban", "trashed-task-patches");
				mkdirSync(patchesDir, { recursive: true });
				const patchPath = join(patchesDir, `${taskId}.${createdCommit}.patch`);
				writeFileSync(
					patchPath,
					[
						"diff --git a/README.md b/README.md",
						"new file mode 100644",
						"index 0000000..1111111",
						"--- /dev/null",
						"+++ b/README.md",
						"@@ -0,0 +1 @@",
						"+hello",
						"GIT binary patch",
						"this-is-not-valid-binary-patch-data",
						"",
					].join("\n"),
					"utf8",
				);

				const restored = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "HEAD",
				});
				expect(restored.ok).toBe(true);
				if (!restored.ok || !restored.path) {
					throw new Error("Task worktree was not restored");
				}

				expect(restored.warning).toContain("Saved task changes could not be reapplied automatically.");
				expect(runGit(restored.path, ["rev-parse", "HEAD"])).toBe(createdCommit);
			} finally {
				cleanup();
			}
		});
	});

	it("mirrors dependency directories when no setup command applies", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-no-setup-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				initSetupFixtureRepository(repoPath);

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-no-setup",
					baseRef: "HEAD",
				});
				expect(ensured.ok, JSON.stringify(ensured)).toBe(true);
				if (!ensured.ok) {
					throw new Error("Task worktree was not created");
				}

				// Unchanged behaviour: with no command (and no pnpm signals) the
				// dependency directories are still mirrored as symlinks.
				expectMirroredPathBehavior(join(ensured.path, "node_modules"));
				expectMirroredPathBehavior(join(ensured.path, ".env"));
			} finally {
				cleanup();
			}
		});
	});

	it.skipIf(isWindows)("runs the configured setup command once and leaves dependency dirs unsymlinked", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-setup-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				initSetupFixtureRepository(repoPath);
				const command = [
					"mkdir -p node_modules",
					`printf '%s|%s|%s|%s' "$KANBAN_TASK_ID" "$KANBAN_WORKTREE_PATH" "$KANBAN_REPO_PATH" "$KANBAN_BASE_REF" > setup-env.txt`,
					"echo run >> setup-runs.txt",
				].join(" && ");

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-setup",
					baseRef: "HEAD",
					worktreeSetup: { command },
				});
				expect(ensured.ok, JSON.stringify(ensured)).toBe(true);
				if (!ensured.ok) {
					throw new Error("Task worktree was not created");
				}

				// The command created these itself: no symlink into the checkout.
				expect(existsSync(join(ensured.path, "node_modules"))).toBe(true);
				expect(lstatSync(join(ensured.path, "node_modules")).isSymbolicLink()).toBe(false);
				// Nested dependency directories stay unmapped too.
				expect(existsSync(join(ensured.path, "web-ui", "node_modules"))).toBe(false);
				// Everything else is still mirrored.
				expectMirroredPathBehavior(join(ensured.path, ".env"));

				const [taskIdEnv, worktreeEnv, repoEnv, baseRefEnv] = readFileSync(
					join(ensured.path, "setup-env.txt"),
					"utf8",
				).split("|");
				expect(taskIdEnv).toBe("task-setup");
				expect(realpathSync(worktreeEnv ?? "")).toBe(realpathSync(ensured.path));
				expect(realpathSync(repoEnv ?? "")).toBe(realpathSync(repoPath));
				expect(baseRefEnv).toBe("HEAD");

				expect(countSetupRuns(ensured.path)).toBe(1);
				expect(existsSync(join(repoPath, ".git", "kanban-worktree-setup", "task-setup.json"))).toBe(true);

				// Resume/restart/reconciliation must not repeat the install.
				const resumed = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-setup",
					baseRef: "HEAD",
					worktreeSetup: { command },
				});
				expect(resumed.ok).toBe(true);
				expect(countSetupRuns(ensured.path)).toBe(1);
			} finally {
				cleanup();
			}
		});
	});

	it.skipIf(isWindows)("fails the start with the command, exit code and output tail", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-setup-fail-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				initSetupFixtureRepository(repoPath);

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-setup-fail",
					baseRef: "HEAD",
					worktreeSetup: { command: "echo 'missing secret file' >&2; exit 7" },
				});

				expect(ensured.ok).toBe(false);
				expect(ensured.error).toContain("failed with exit code 7");
				expect(ensured.error).toContain("missing secret file");
				expect(ensured.error).toContain("echo");
				// The half-prepared worktree and its stamp are gone, so a retry
				// starts from scratch instead of resuming a broken tree.
				expect(existsSync(join(repoPath, ".git", "kanban-worktree-setup", "task-setup-fail.json"))).toBe(false);
			} finally {
				cleanup();
			}
		});
	});

	it.skipIf(isWindows)("installs a private dependency tree instead of symlinking the checkout's", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-install-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				initPnpmSetupFixtureRepository(repoPath);

				await withStubbedPnpm(
					["mkdir -p node_modules", 'printf "installed\\n" > node_modules/marker.txt', "exit 0"],
					async () => {
						const ensured = await ensureTaskWorktreeIfDoesntExist({
							cwd: repoPath,
							taskId: "task-install",
							baseRef: "HEAD",
						});
						expect(ensured.ok, JSON.stringify(ensured)).toBe(true);
						if (!ensured.ok || !ensured.path) {
							throw new Error("Task worktree was not created");
						}

						// The built-in default ran, and it ran as Kanban: with its own
						// install-guard escape hatch rather than relying on the guard.
						expect(readFileSync(join(ensured.path, "install-arguments.txt"), "utf8")).toBe(
							"install --frozen-lockfile --offline",
						);
						expect(readFileSync(join(ensured.path, "install-escape-hatch.txt"), "utf8")).toBe("1");

						// The worktree owns its tree: a real directory, not a link.
						expect(lstatSync(join(ensured.path, "node_modules")).isSymbolicLink()).toBe(false);
						expect(readFileSync(join(ensured.path, "node_modules", "marker.txt"), "utf8")).toBe("installed\n");
						// Everything that is not a dependency directory is still mirrored.
						expectMirroredPathBehavior(join(ensured.path, ".env"));

						// The checkout's own install was never repointed at the worktree.
						expect(readFileSync(join(repoPath, "node_modules", "marker.txt"), "utf8")).toBe("shared\n");
						expect(findLinksIntoWorktrees(repoPath)).toEqual([]);

						// A hand-run install inside that worktree is still refused: the
						// escape hatch is per-invocation, not a state the worktree carries.
						const guardEnv: NodeJS.ProcessEnv = {
							...process.env,
							INIT_CWD: ensured.path,
							PWD: ensured.path,
						};
						delete guardEnv.KANBAN_ALLOW_WORKTREE_INSTALL;
						const guardResult = spawnSync(process.execPath, [GUARD_SCRIPT_PATH], {
							cwd: ensured.path,
							env: guardEnv,
							encoding: "utf8",
						});
						expect(guardResult.status).toBe(1);
						expect(guardResult.stderr).toContain("refusing to install from inside a Kanban task worktree");

						// Deleting the worktree leaves the checkout untouched (the
						// `check:links` invariant: nothing points into .cline/worktrees).
						const deleted = await deleteTaskWorktree({ repoPath, taskId: "task-install" });
						expect(deleted.ok).toBe(true);
						expect(deleted.removed).toBe(true);
						expect(readFileSync(join(repoPath, "node_modules", "marker.txt"), "utf8")).toBe("shared\n");
						expect(findLinksIntoWorktrees(repoPath)).toEqual([]);

						// The real guard agrees, run against the fixture checkout.
						const checkLinks = spawnSync(process.execPath, [CHECK_SYMLINKS_PATH, "--root", repoPath], {
							encoding: "utf8",
						});
						expect(checkLinks.status, checkLinks.stdout + checkLinks.stderr).toBe(0);
						expect(checkLinks.stdout).toContain("no dead symlinks");
					},
				);
			} finally {
				cleanup();
			}
		});
	});

	it.skipIf(isWindows)("falls back to the checkout's dependency folders when the install fails", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-install-fallback-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				initPnpmSetupFixtureRepository(repoPath);

				await withStubbedPnpm(
					[
						// A failing install can leave a half-populated tree behind; the
						// fallback has to discard it instead of handing it to the agent.
						"mkdir -p node_modules",
						'printf "partial\\n" > node_modules/partial.txt',
						'echo "ERR_PNPM_NO_OFFLINE_TARBALL no tarball for fixture@1.0.0 in the store" >&2',
						"exit 1",
					],
					async () => {
						const ensured = await ensureTaskWorktreeIfDoesntExist({
							cwd: repoPath,
							taskId: "task-install-fallback",
							baseRef: "HEAD",
						});

						// The task starts; the failure is a warning, not a dead card.
						expect(ensured.ok, JSON.stringify(ensured)).toBe(true);
						if (!ensured.ok || !ensured.path) {
							throw new Error("Task worktree was not created");
						}
						expect(ensured.warning).toContain("pnpm install --frozen-lockfile --offline");
						expect(ensured.warning).toContain("ERR_PNPM_NO_OFFLINE_TARBALL");
						expect(ensured.warning).toContain("shared dependency folders");
						expect(ensured.warning).toContain("node_modules");

						// The old behaviour, restored: dependency directories are symlinks
						// into the checkout and the partial install is gone.
						expectMirroredPathBehavior(join(ensured.path, "node_modules"));
						expect(existsSync(join(ensured.path, "node_modules", "partial.txt"))).toBe(false);
						expect(readFileSync(join(ensured.path, "node_modules", "marker.txt"), "utf8")).toBe("shared\n");
						expectMirroredPathBehavior(join(ensured.path, ".env"));

						// The fallback is final for this worktree, so a restart does not
						// pay for the same failing install again.
						await expect(
							readWorktreeSetupStamp({ repoPath, taskId: "task-install-fallback" }),
						).resolves.toMatchObject({ status: "completed", fellBackToMirror: true });

						const resumed = await ensureTaskWorktreeIfDoesntExist({
							cwd: repoPath,
							taskId: "task-install-fallback",
							baseRef: "HEAD",
						});
						expect(resumed.ok).toBe(true);
						expect(countInstallRuns(ensured.path)).toBe(1);
						expectMirroredPathBehavior(join(ensured.path, "node_modules"));
					},
				);
			} finally {
				cleanup();
			}
		});
	});

	it.skipIf(isWindows)("downgrades a failing command to a warning when continueOnError is set", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-setup-continue-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				initSetupFixtureRepository(repoPath);

				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId: "task-setup-continue",
					baseRef: "HEAD",
					worktreeSetup: { command: "exit 5", continueOnError: true },
				});
				expect(ensured.ok, JSON.stringify(ensured)).toBe(true);
				if (!ensured.ok) {
					throw new Error("Task worktree was not created");
				}
				expect(ensured.warning).toContain("exited with code 5");
				expect(ensured.warning).toContain("continue on error");
			} finally {
				cleanup();
			}
		});
	});

	it("keeps a Done worktree whose commits never reached baseRef", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-task-worktree-unlanded-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });
				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);
				writeFileSync(join(repoPath, "README.md"), "hello\n", "utf8");
				runGit(repoPath, ["add", "README.md"]);
				runGit(repoPath, ["commit", "-m", "init"]);
				runGit(repoPath, ["checkout", "-B", "main"]);

				const taskId = `task-unlanded-${Date.now()}`;
				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "main",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				writeFileSync(join(ensured.path, "task.txt"), "work\n", "utf8");
				runGit(ensured.path, ["add", "task.txt"]);
				runGit(ensured.path, ["commit", "-m", "task work"]);
				const taskCommit = runGit(ensured.path, ["rev-parse", "HEAD"]);

				// The Done transition must keep committed work that is not in baseRef.
				const guarded = await deleteTaskWorktree({
					repoPath,
					taskId,
					baseRef: "main",
					guardUnlandedCommits: true,
				});
				expect(guarded.ok).toBe(false);
				expect(guarded.removed).toBe(false);
				expect(guarded.unlandedCommits).toBe(true);
				expect(existsSync(ensured.path)).toBe(true);

				// Once an equivalent patch reaches baseRef (cherry-pick rewrites the
				// sha), patch equivalence lets the cleanup proceed.
				runGit(repoPath, ["cherry-pick", taskCommit]);
				const deleted = await deleteTaskWorktree({
					repoPath,
					taskId,
					baseRef: "main",
					guardUnlandedCommits: true,
				});
				expect(deleted.ok, JSON.stringify(deleted)).toBe(true);
				expect(deleted.removed).toBe(true);
				expect(existsSync(ensured.path)).toBe(false);
			} finally {
				cleanup();
			}
		});
	});
});

describe("retained task worktrees", () => {
	it("removes a retained worktree only when the cleanup action is invoked, and refuses a dirty one", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-retained-worktree-");
			try {
				const repoPath = join(sandboxRoot, "repo");
				mkdirSync(repoPath, { recursive: true });
				runGit(repoPath, ["init"]);
				runGit(repoPath, ["config", "user.name", "Kanban Test"]);
				runGit(repoPath, ["config", "user.email", "kanban-test@example.com"]);
				writeFileSync(join(repoPath, "tracked.txt"), "base\n", "utf8");
				runGit(repoPath, ["add", "tracked.txt"]);
				runGit(repoPath, ["commit", "-m", "init"]);

				const taskId = `task-retained-${Date.now()}`;
				const ensured = await ensureTaskWorktreeIfDoesntExist({
					cwd: repoPath,
					taskId,
					baseRef: "HEAD",
				});
				expect(ensured.ok).toBe(true);
				if (!ensured.ok || !ensured.path) {
					throw new Error("Task worktree was not created");
				}

				const board: RuntimeBoardData = {
					columns: [
						{ id: "backlog", title: "Backlog", cards: [] },
						{ id: "in_progress", title: "In Progress", cards: [] },
						{ id: "review", title: "Review", cards: [] },
						{
							id: "trash",
							title: "Done",
							cards: [
								{
									id: taskId,
									title: "Retained task",
									prompt: "Retained task",
									startInPlanMode: false,
									baseRef: "HEAD",
									createdAt: Date.now(),
									updatedAt: Date.now(),
								},
							],
						},
					],
					dependencies: [],
				};

				// Listing must never delete: this is what makes the worktree discoverable.
				const listed = await listRetainedTaskWorktrees({ repoPath, board });
				expect(listed.map((entry) => entry.taskId)).toEqual([taskId]);
				expect(existsSync(ensured.path)).toBe(true);

				// A tracked change is real work, so the cleanup refuses it first.
				writeFileSync(join(ensured.path, "tracked.txt"), "base\nlocal change\n", "utf8");
				const refused = await cleanupRetainedTaskWorktrees({ repoPath, board });
				expect(refused.dirty.map((entry) => entry.taskId)).toEqual([taskId]);
				expect(refused.removed).toEqual([]);
				expect(existsSync(ensured.path)).toBe(true);

				// Only the explicit confirmation removes it.
				const confirmed = await cleanupRetainedTaskWorktrees({ repoPath, board, confirmDirty: true });
				expect(confirmed.removed.map((entry) => entry.taskId)).toEqual([taskId]);
				expect(confirmed.dirty).toEqual([]);
				expect(existsSync(ensured.path)).toBe(false);
			} finally {
				cleanup();
			}
		});
	});
});

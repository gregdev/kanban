import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { mutateWorkspaceState } from "../../src/state/workspace-state";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

const requireFromHere = createRequire(import.meta.url);

function resolveShutdownIpcHookPath(): string {
	return resolve(process.cwd(), "test/integration/shutdown-ipc-hook.cjs");
}

function resolveTsxLoaderImportSpecifier(): string {
	return pathToFileURL(requireFromHere.resolve("tsx")).href;
}

function initGitRepository(path: string): void {
	const init = spawnSync("git", ["init"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
	const checkout = spawnSync("git", ["checkout", "-B", "main"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (checkout.status !== 0) {
		throw new Error(`Failed to create main branch at ${path}`);
	}
}

function runGit(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: createGitTestEnv(),
	});
	if (result.status !== 0) {
		throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
	}
	return result.stdout.trim();
}

function commitAll(cwd: string, message: string): string {
	runGit(cwd, ["add", "."]);
	runGit(cwd, ["commit", "-qm", message]);
	return runGit(cwd, ["rev-parse", "HEAD"]);
}

async function getAvailablePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			resolveListen();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : null;
	await new Promise<void>((resolveClose, rejectClose) => {
		server.close((error) => {
			if (error) {
				rejectClose(error);
				return;
			}
			resolveClose();
		});
	});
	if (!port) {
		throw new Error("Could not allocate a test port.");
	}
	return port;
}

// Booting the source CLI (tsx + full runtime graph) normally takes ~1-2s, but
// when the whole unit suite is running in parallel the machine can be CPU
// saturated. A tight timeout there produces false failures rather than real
// bugs, so allow a generous budget before declaring startup broken.
async function waitForServerStart(process: ChildProcess, timeoutMs = 30_000): Promise<void> {
	await new Promise<void>((resolveStart, rejectStart) => {
		if (!process.stdout || !process.stderr) {
			rejectStart(new Error("Expected child process stdout/stderr pipes to be available."));
			return;
		}
		let settled = false;
		let stdout = "";
		let stderr = "";
		const timeoutId = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			rejectStart(new Error(`Timed out waiting for server start.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, timeoutMs);
		const handleOutput = (chunk: Buffer, source: "stdout" | "stderr") => {
			const text = chunk.toString();
			if (source === "stdout") {
				stdout += text;
			} else {
				stderr += text;
			}
			if (!stdout.includes("Cline Kanban running at ") || settled) {
				return;
			}
			settled = true;
			clearTimeout(timeoutId);
			resolveStart();
		};
		process.stdout.on("data", (chunk: Buffer) => {
			handleOutput(chunk, "stdout");
		});
		process.stderr.on("data", (chunk: Buffer) => {
			handleOutput(chunk, "stderr");
		});
		process.once("exit", (code, signal) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeoutId);
			rejectStart(
				new Error(
					`Server process exited before startup (code=${String(code)} signal=${String(signal)}).\nstdout:\n${stdout}\nstderr:\n${stderr}`,
				),
			);
		});
	});
}

function installBrowserOpenStub(binDir: string, logPath: string): void {
	mkdirSync(binDir, { recursive: true });
	const script = `#!/usr/bin/env sh
printf '%s\n' "$*" >> ${JSON.stringify(logPath)}
`;
	const commandNames = process.platform === "darwin" ? ["open"] : ["xdg-open"];
	for (const commandName of commandNames) {
		const scriptPath = join(binDir, commandName);
		writeFileSync(scriptPath, script, "utf8");
		chmodSync(scriptPath, 0o755);
	}
}

function readBrowserOpenLog(logPath: string): string[] {
	if (!existsSync(logPath)) {
		return [];
	}
	return readFileSync(logPath, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

async function waitForExit(process: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (process.exitCode !== null) {
		return true;
	}

	return await new Promise<boolean>((resolveExit) => {
		const handleExit = () => {
			clearTimeout(timeoutId);
			resolveExit(true);
		};
		const timeoutId = setTimeout(() => {
			process.removeListener("exit", handleExit);
			resolveExit(false);
		}, timeoutMs);
		process.once("exit", handleExit);
	});
}

async function requestGracefulShutdown(process: ChildProcess): Promise<void> {
	if (typeof process.send !== "function" || !process.connected) {
		process.kill("SIGINT");
		return;
	}

	await new Promise<void>((resolveSend) => {
		process.send?.({ type: "kanban.shutdown" }, () => {
			resolveSend();
		});
	});
}

function spawnSourceCli(
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; stdio?: ChildProcess["stdio"] },
) {
	const cliEntrypoint = resolve(process.cwd(), "src/cli.ts");
	return spawn(process.execPath, ["--import", resolveTsxLoaderImportSpecifier(), cliEntrypoint, ...args], {
		cwd: options.cwd,
		env: options.env,
		stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
	});
}

async function runCliCommandAndCollectOutput(options: {
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; didExit: boolean }> {
	const process = spawnSourceCli(options.args, {
		cwd: options.cwd,
		env: options.env,
	});

	let stdout = "";
	let stderr = "";
	process.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	process.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});

	const didExit = await waitForExit(process, options.timeoutMs ?? 20_000);
	if (!didExit) {
		process.kill("SIGKILL");
	}

	return {
		stdout,
		stderr,
		exitCode: process.exitCode,
		didExit,
	};
}

function writeProjectConfig(projectPath: string, config: Record<string, unknown>): void {
	const configDir = join(projectPath, ".cline", "kanban");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
}

/** Global (`~/.cline/kanban/config.json`) config, e.g. the session cap. */
function writeGlobalConfig(homeDir: string, config: Record<string, unknown>): void {
	const configDir = join(homeDir, ".cline", "kanban");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
}

function readCreatedBaseRef(stdout: string): string | null {
	const payload = JSON.parse(stdout) as { ok?: boolean; task?: { baseRef?: string } };
	return payload.task?.baseRef ?? null;
}

/**
 * A fake `claude` on PATH keeps `task move --to in_progress` honest without
 * needing a real agent: the start path resolves the binary, spawns a PTY, and
 * records a real session summary.
 */
function installFakeAgentBinary(binDir: string, scriptBody: string): string {
	mkdirSync(binDir, { recursive: true });
	const scriptPath = join(binDir, "claude");
	writeFileSync(scriptPath, `#!/bin/sh\n${scriptBody}\n`, "utf8");
	chmodSync(scriptPath, 0o755);
	return binDir;
}

function withPathPrefix(binDir: string): string {
	return process.env.PATH ? `${binDir}${delimiter}${process.env.PATH}` : binDir;
}

interface TaskCommandPayload {
	ok?: boolean;
	error?: string;
	moved?: boolean;
	message?: string;
	reason?: string;
	taskId?: string;
	fromColumn?: string | null;
	toColumn?: string | null;
	sessionState?: string | null;
	forced?: boolean;
	sessionStopped?: boolean;
	task?: { id?: string; column?: string };
	count?: number;
	tasks?: Array<{ id?: string; column?: string; session?: { state?: string } | null }>;
	readyTaskIds?: string[];
	autoStartedTasks?: Array<{ task?: { id?: string } }>;
	worktreeDeleted?: boolean;
	worktreeCleanupSkipped?: boolean;
	/** `session_capacity_exceeded` when the global session cap refused a start. */
	running?: string[];
	limit?: number;
}

async function runTaskCommandPayload(options: {
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}): Promise<{ payload: TaskCommandPayload; stdout: string; stderr: string; exitCode: number | null }> {
	const result = await runCliCommandAndCollectOutput(options);
	expect(
		result.didExit,
		`task command did not exit in time.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
	).toBe(true);
	let payload: TaskCommandPayload;
	try {
		payload = JSON.parse(result.stdout) as TaskCommandPayload;
	} catch {
		throw new Error(`Expected JSON output.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
	}
	return {
		payload,
		stdout: result.stdout,
		stderr: result.stderr,
		exitCode: result.exitCode,
	};
}

async function createTaskViaCli(input: {
	cwd: string;
	env: NodeJS.ProcessEnv;
	projectPath: string;
	prompt: string;
	agentId?: string;
}): Promise<string> {
	const args = ["task", "create", "--prompt", input.prompt, "--project-path", input.projectPath];
	if (input.agentId) {
		args.push("--agent-id", input.agentId);
	}
	const created = await runTaskCommandPayload({
		args,
		cwd: input.cwd,
		env: input.env,
	});
	expect(created.exitCode).toBe(0);
	expect(created.payload.ok).toBe(true);
	const taskId = created.payload.task?.id;
	if (!taskId) {
		throw new Error(`task create returned no task id.\nstdout:\n${created.stdout}`);
	}
	return taskId;
}

function createAwaitingReviewSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: null,
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

/**
 * Seeds a persisted session summary through the same store the runtime reads, so
 * the CLI and the runtime agree without having to boot a real agent.
 */
async function seedTaskSessionSummary(input: {
	homeDir: string;
	projectPath: string;
	summary: RuntimeTaskSessionSummary;
}): Promise<void> {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = input.homeDir;
	process.env.USERPROFILE = input.homeDir;
	try {
		await mutateWorkspaceState(input.projectPath, (state) => ({
			board: state.board,
			sessions: {
				...state.sessions,
				[input.summary.taskId]: input.summary,
			},
			value: null,
		}));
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
	}
}

describe("source task commands", () => {
	it("exits after creating a task when the runtime server is already running", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-exit-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-exit-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Exit Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const commandProcess = spawnSourceCli(
					[
						"task",
						"create",
						"--prompt",
						"Add a demo banner component to the homepage that displays a welcome message and current weather summary",
						"--project-path",
						projectPath,
					],
					{
						cwd: projectPath,
						env,
					},
				);

				let stdout = "";
				let stderr = "";
				commandProcess.stdout?.on("data", (chunk: Buffer) => {
					stdout += chunk.toString();
				});
				commandProcess.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});

				const didExit = await waitForExit(commandProcess, 20_000);
				if (!didExit) {
					commandProcess.kill("SIGKILL");
				}

				expect(didExit, `task create did not exit in time.\nstdout:\n${stdout}\nstderr:\n${stderr}`).toBe(true);
				expect(commandProcess.exitCode).toBe(0);
				expect(stdout).toContain('"ok": true');
				// No project config exists here, so the base ref falls back to the
				// checked-out branch (covered explicitly in the default-base-ref test).
				expect(readCreatedBaseRef(stdout)).toBe("main");
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("honours the project's default base ref for task create", { timeout: 90_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-default-base-ref-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-default-base-ref-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Default Base Ref Test\n", "utf8");
			commitAll(projectPath, "init");
			runGit(projectPath, ["branch", "release"]);
			writeProjectConfig(projectPath, {
				taskDefaults: {
					autoReviewEnabled: false,
					autoReviewMode: "commit",
					startInPlanMode: false,
					primaryStartAction: "start",
					defaultBaseRef: "release",
				},
			});

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const createTask = async (extraArgs: string[]) => {
					const created = await runCliCommandAndCollectOutput({
						args: [
							"task",
							"create",
							"--prompt",
							"Task with a configured base ref",
							"--project-path",
							projectPath,
							...extraArgs,
						],
						cwd: projectPath,
						env,
					});
					expect(
						created.didExit,
						`task create did not exit in time.\nstdout:\n${created.stdout}\nstderr:\n${created.stderr}`,
					).toBe(true);
					expect(created.exitCode).toBe(0);
					return created.stdout;
				};

				// Configured default wins over the current branch.
				expect(readCreatedBaseRef(await createTask([]))).toBe("release");
				// An explicit --base-ref still wins over the configured default.
				expect(readCreatedBaseRef(await createTask(["--base-ref", "main"]))).toBe("main");

				// A deleted branch must not break task creation: fall back as before.
				writeProjectConfig(projectPath, {
					taskDefaults: {
						autoReviewEnabled: false,
						autoReviewMode: "commit",
						startInPlanMode: false,
						primaryStartAction: "start",
						defaultBaseRef: "deleted-branch",
					},
				});
				expect(readCreatedBaseRef(await createTask([]))).toBe("main");
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("reuses a running server without opening a browser tab", { timeout: 60_000 }, async () => {
		if (process.platform === "win32") {
			return;
		}

		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-reuse-server-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-reuse-server-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Reuse Running Server Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const browserStubBinDir = join(homeDir, "browser-bin");
			const browserOpenLogPath = join(homeDir, "browser-open.log");
			installBrowserOpenStub(browserStubBinDir, browserOpenLogPath);
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
				PATH: `${browserStubBinDir}:${process.env.PATH ?? ""}`,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				// Launch-shaped invocations against an already-running runtime must
				// report the project URL and exit. They must never open a browser:
				// `kanban` with no arguments is also the command Kanban hands to
				// agents as the "start Kanban here" prefix, so a stray spawn used to
				// commandeer the user's browser with a surprise tab.
				for (const args of [[], ["--agent", "codex"], ["--port", port]] as const) {
					const result = await runCliCommandAndCollectOutput({
						args: [...args],
						cwd: projectPath,
						env,
					});
					expect(result.didExit).toBe(true);
					expect(result.exitCode).toBe(0);
					expect(result.stdout).toContain("Kanban already running at ");
					expect(result.stdout).toContain("Project URL: ");
				}

				const taskListResult = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(taskListResult.didExit).toBe(true);
				expect(taskListResult.exitCode).toBe(0);

				// Give a (regressed) browser open time to land before asserting none did.
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 500);
				});
				expect(readBrowserOpenLog(browserOpenLogPath)).toEqual([]);
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("supports done and trash aliases when moving and deleting tasks", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-done-delete-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-done-delete-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Done Delete Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const taskIds: string[] = [];
				for (const prompt of [
					"Create a temporary task for done and delete",
					"Create another temporary task for done and delete",
					"Create a legacy trash command task for done and delete",
				]) {
					const created = await runCliCommandAndCollectOutput({
						args: ["task", "create", "--prompt", prompt, "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(
						created.didExit,
						`task create did not exit in time.\nstdout:\n${created.stdout}\nstderr:\n${created.stderr}`,
					).toBe(true);
					expect(created.exitCode).toBe(0);

					const createdPayload = JSON.parse(created.stdout) as {
						ok?: boolean;
						task?: { id?: string };
					};
					expect(createdPayload.ok).toBe(true);
					expect(typeof createdPayload.task?.id).toBe("string");
					if (createdPayload.task?.id) {
						taskIds.push(createdPayload.task.id);
					}
				}
				expect(taskIds).toHaveLength(3);

				const movedByDoneAlias = await runCliCommandAndCollectOutput({
					args: ["task", "done", "--task-id", taskIds[0] ?? "", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					movedByDoneAlias.didExit,
					`task done did not exit in time.\nstdout:\n${movedByDoneAlias.stdout}\nstderr:\n${movedByDoneAlias.stderr}`,
				).toBe(true);
				expect(movedByDoneAlias.exitCode).toBe(0);
				expect(movedByDoneAlias.stdout).toContain('"ok": true');

				const movedByTrashCommand = await runCliCommandAndCollectOutput({
					args: ["task", "trash", "--column", "backlog", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					movedByTrashCommand.didExit,
					`task trash did not exit in time.\nstdout:\n${movedByTrashCommand.stdout}\nstderr:\n${movedByTrashCommand.stderr}`,
				).toBe(true);
				expect(movedByTrashCommand.exitCode).toBe(0);
				expect(movedByTrashCommand.stdout).toContain('"ok": true');
				expect(movedByTrashCommand.stdout).toContain('"column": "backlog"');
				expect(movedByTrashCommand.stdout).toContain('"count": 2');

				const listedDoneBeforeDelete = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--column", "done", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					listedDoneBeforeDelete.didExit,
					`task list --column done did not exit in time.\nstdout:\n${listedDoneBeforeDelete.stdout}\nstderr:\n${listedDoneBeforeDelete.stderr}`,
				).toBe(true);
				expect(listedDoneBeforeDelete.exitCode).toBe(0);
				expect(listedDoneBeforeDelete.stdout).toContain('"count": 3');

				const listedTrashBeforeDelete = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--column", "trash", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					listedTrashBeforeDelete.didExit,
					`task list --column trash did not exit in time.\nstdout:\n${listedTrashBeforeDelete.stdout}\nstderr:\n${listedTrashBeforeDelete.stderr}`,
				).toBe(true);
				expect(listedTrashBeforeDelete.exitCode).toBe(0);
				expect(listedTrashBeforeDelete.stdout).toContain('"count": 3');

				const deletedDone = await runCliCommandAndCollectOutput({
					args: ["task", "delete", "--column", "done", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					deletedDone.didExit,
					`task delete --column done did not exit in time.\nstdout:\n${deletedDone.stdout}\nstderr:\n${deletedDone.stderr}`,
				).toBe(true);
				expect(deletedDone.exitCode).toBe(0);
				expect(deletedDone.stdout).toContain('"ok": true');
				expect(deletedDone.stdout).toContain('"column": "trash"');
				expect(deletedDone.stdout).toContain('"count": 3');

				const listedTrash = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--column", "trash", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					listedTrash.didExit,
					`task list --column trash did not exit in time.\nstdout:\n${listedTrash.stdout}\nstderr:\n${listedTrash.stderr}`,
				).toBe(true);
				expect(listedTrash.exitCode).toBe(0);
				expect(listedTrash.stdout).toContain('"count": 0');
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("reports autoStartedTasks when task done unblocks a linked backlog task", { timeout: 90_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-linked-done-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-linked-done-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Linked Done Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const taskIds: string[] = [];
				for (const prompt of ["Linked prerequisite task", "Linked dependent task"]) {
					const created = await runCliCommandAndCollectOutput({
						args: ["task", "create", "--prompt", prompt, "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(
						created.didExit,
						`task create did not exit in time.\nstdout:\n${created.stdout}\nstderr:\n${created.stderr}`,
					).toBe(true);
					expect(created.exitCode).toBe(0);
					const createdPayload = JSON.parse(created.stdout) as { task?: { id?: string } };
					expect(typeof createdPayload.task?.id).toBe("string");
					if (createdPayload.task?.id) {
						taskIds.push(createdPayload.task.id);
					}
				}
				const [dependentTaskId, prerequisiteTaskId] = taskIds;
				if (!dependentTaskId || !prerequisiteTaskId) {
					throw new Error("Expected both linked task ids to be created.");
				}

				const linked = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"link",
						"--task-id",
						dependentTaskId,
						"--linked-task-id",
						prerequisiteTaskId,
						"--project-path",
						projectPath,
					],
					cwd: projectPath,
					env,
				});
				expect(
					linked.didExit,
					`task link did not exit in time.\nstdout:\n${linked.stdout}\nstderr:\n${linked.stderr}`,
				).toBe(true);
				expect(linked.exitCode).toBe(0);

				const reviewMove = await runCliCommandAndCollectOutput({
					args: ["task", "move", "--task-id", prerequisiteTaskId, "--to", "review", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					reviewMove.didExit,
					`task move did not exit in time.\nstdout:\n${reviewMove.stdout}\nstderr:\n${reviewMove.stderr}`,
				).toBe(true);
				expect(reviewMove.exitCode).toBe(0);
				expect(reviewMove.stdout).toContain('"toColumn": "review"');

				const done = await runCliCommandAndCollectOutput({
					args: ["task", "done", "--task-id", prerequisiteTaskId, "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					done.didExit,
					`task done did not exit in time.\nstdout:\n${done.stdout}\nstderr:\n${done.stderr}`,
				).toBe(true);
				expect(done.exitCode).toBe(0);

				const payload = JSON.parse(done.stdout) as {
					readyTaskIds?: string[];
					autoStartedTasks?: Array<{ task?: { id?: string } }>;
				};
				expect(payload.readyTaskIds).toContain(dependentTaskId);
				expect(payload.autoStartedTasks).toHaveLength(1);
				expect(payload.autoStartedTasks?.[0]?.task?.id).toBe(dependentTaskId);
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("treats create-time reasoning inherit as no explicit override", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-cline-reasoning-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-cline-reasoning-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Cline Reasoning Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const inheritedCreate = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Create a task that inherits workspace reasoning",
						"--project-path",
						projectPath,
						"--cline-reasoning-effort",
						"inherit",
					],
					cwd: projectPath,
					env,
				});
				expect(inheritedCreate.didExit).toBe(true);
				expect(inheritedCreate.exitCode).toBe(0);

				const inheritedPayload = JSON.parse(inheritedCreate.stdout) as {
					ok?: boolean;
					task?: { clineSettings?: Record<string, unknown> };
				};
				expect(inheritedPayload.ok).toBe(true);
				expect(inheritedPayload.task?.clineSettings).toBeUndefined();

				const defaultCreate = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Create a task that uses model default reasoning",
						"--project-path",
						projectPath,
						"--cline-reasoning-effort",
						"default",
					],
					cwd: projectPath,
					env,
				});
				expect(defaultCreate.didExit).toBe(true);
				expect(defaultCreate.exitCode).toBe(0);

				const defaultPayload = JSON.parse(defaultCreate.stdout) as {
					ok?: boolean;
					task?: { clineSettings?: Record<string, unknown> };
				};
				expect(defaultPayload.ok).toBe(true);
				expect(defaultPayload.task?.clineSettings).toEqual({});
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});
});

describe("source task move command", () => {
	it("moves a backlog card with an awaiting_review session into review", { timeout: 90_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-move-review-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-move-review-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Move Review Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const taskId = await createTaskViaCli({
					cwd: projectPath,
					env,
					projectPath,
					prompt: "Card that ended up in backlog while its session waited in review",
				});
				// The reported board/session disagreement: the card is still in
				// backlog while its session already finished and parked in review.
				await seedTaskSessionSummary({
					homeDir,
					projectPath,
					summary: createAwaitingReviewSummary(taskId),
				});

				const reviewMove = await runTaskCommandPayload({
					args: ["task", "move", "--task-id", taskId, "--to", "review", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(reviewMove.exitCode).toBe(0);
				expect(reviewMove.payload.ok).toBe(true);
				expect(reviewMove.payload.moved).toBe(true);
				expect(reviewMove.payload.fromColumn).toBe("backlog");
				expect(reviewMove.payload.toColumn).toBe("review");
				expect(reviewMove.payload.sessionState).toBe("awaiting_review");
				expect(reviewMove.payload.sessionStopped).toBe(false);

				const listedReview = await runTaskCommandPayload({
					args: ["task", "list", "--column", "review", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				const reviewTask = listedReview.payload.tasks?.find((task) => task.id === taskId);
				expect(reviewTask?.column).toBe("review");
				// The session was left alone: the card caught up with it.
				expect(reviewTask?.session?.state).toBe("awaiting_review");

				const refusedBacklog = await runTaskCommandPayload({
					args: ["task", "move", "--task-id", taskId, "--to", "backlog", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(refusedBacklog.exitCode).toBe(1);
				expect(refusedBacklog.payload.ok).toBe(false);
				expect(refusedBacklog.payload.error).toContain("awaiting_review");
				expect(refusedBacklog.payload.error).toContain("--force");

				const forcedBacklog = await runTaskCommandPayload({
					args: ["task", "move", "--task-id", taskId, "--to", "backlog", "--force", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(forcedBacklog.exitCode).toBe(0);
				expect(forcedBacklog.payload.ok).toBe(true);
				expect(forcedBacklog.payload.moved).toBe(true);
				expect(forcedBacklog.payload.toColumn).toBe("backlog");
				expect(forcedBacklog.payload.forced).toBe(true);
				expect(forcedBacklog.payload.sessionStopped).toBe(true);
				expect(forcedBacklog.payload.message).toContain("Stopped the awaiting_review session");

				const listedBacklog = await runTaskCommandPayload({
					args: ["task", "list", "--column", "backlog", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(listedBacklog.payload.tasks?.some((task) => task.id === taskId)).toBe(true);

				const alreadyInBacklog = await runTaskCommandPayload({
					args: ["task", "move", "--task-id", taskId, "--to", "backlog", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(alreadyInBacklog.exitCode).toBe(0);
				expect(alreadyInBacklog.payload.ok).toBe(true);
				expect(alreadyInBacklog.payload.moved).toBe(false);
				expect(alreadyInBacklog.payload.reason).toBe("already_in_target");
				expect(alreadyInBacklog.payload.message).toContain("already in backlog");

				const unknownTarget = await runTaskCommandPayload({
					args: ["task", "move", "--task-id", taskId, "--to", "archived", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(unknownTarget.exitCode).toBe(1);
				expect(unknownTarget.payload.ok).toBe(false);
				expect(unknownTarget.payload.error).toContain("backlog, in_progress, review, done");
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it.skipIf(process.platform === "win32")(
		"delegates in_progress to the start path and done to the done path",
		{ timeout: 180_000 },
		async () => {
			const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-move-sessions-");
			const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-move-sessions-");

			try {
				initGitRepository(projectPath);
				writeFileSync(join(projectPath, "README.md"), "# Task Move Sessions Test\n", "utf8");
				commitAll(projectPath, "init");

				// A fake `claude` that stays alive keeps the session running for the whole
				// test, which is what makes the "session untouched" assertions meaningful.
				const binDir = installFakeAgentBinary(join(homeDir, "fake-agent-bin"), "echo fake agent ready\nsleep 300");
				const port = String(await getAvailablePort());
				const env = createGitTestEnv({
					HOME: homeDir,
					USERPROFILE: homeDir,
					KANBAN_RUNTIME_PORT: port,
					PATH: withPathPrefix(binDir),
				});

				const serverProcess = spawn(
					process.execPath,
					[
						"--require",
						resolveShutdownIpcHookPath(),
						"--import",
						resolveTsxLoaderImportSpecifier(),
						resolve(process.cwd(), "src/cli.ts"),
						"--no-open",
					],
					{
						cwd: projectPath,
						env,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					},
				);

				try {
					await waitForServerStart(serverProcess);

					const prerequisiteTaskId = await createTaskViaCli({
						cwd: projectPath,
						env,
						projectPath,
						prompt: "Prerequisite task that starts before it ships",
						agentId: "claude",
					});
					const dependentTaskId = await createTaskViaCli({
						cwd: projectPath,
						env,
						projectPath,
						prompt: "Dependent task that waits on the prerequisite",
					});
					const linked = await runTaskCommandPayload({
						args: [
							"task",
							"link",
							"--task-id",
							dependentTaskId,
							"--linked-task-id",
							prerequisiteTaskId,
							"--project-path",
							projectPath,
						],
						cwd: projectPath,
						env,
					});
					expect(linked.exitCode).toBe(0);

					const inProgressMove = await runTaskCommandPayload({
						args: [
							"task",
							"move",
							"--task-id",
							prerequisiteTaskId,
							"--to",
							"in_progress",
							"--project-path",
							projectPath,
						],
						cwd: projectPath,
						env,
					});
					expect(inProgressMove.exitCode).toBe(0);
					expect(inProgressMove.payload.ok).toBe(true);
					expect(inProgressMove.payload.moved).toBe(true);
					expect(inProgressMove.payload.fromColumn).toBe("backlog");
					expect(inProgressMove.payload.toColumn).toBe("in_progress");
					// The start path created the worktree and the session, so the card is
					// never an in_progress card without one.
					expect(inProgressMove.payload.task?.column).toBe("in_progress");
					expect(inProgressMove.payload.sessionState).toBe("running");

					const worktreePath = join(homeDir, ".cline", "worktrees", prerequisiteTaskId);
					expect(existsSync(worktreePath)).toBe(true);

					const reviewMove = await runTaskCommandPayload({
						args: [
							"task",
							"move",
							"--task-id",
							prerequisiteTaskId,
							"--to",
							"review",
							"--project-path",
							projectPath,
						],
						cwd: projectPath,
						env,
					});
					expect(reviewMove.exitCode).toBe(0);
					expect(reviewMove.payload.moved).toBe(true);
					expect(reviewMove.payload.fromColumn).toBe("in_progress");
					expect(reviewMove.payload.toColumn).toBe("review");
					// Review must not touch the running session.
					expect(reviewMove.payload.sessionState).toBe("running");
					expect(reviewMove.payload.sessionStopped).toBe(false);

					const doneMove = await runTaskCommandPayload({
						args: [
							"task",
							"move",
							"--task-id",
							prerequisiteTaskId,
							"--to",
							"done",
							"--project-path",
							projectPath,
						],
						cwd: projectPath,
						env,
					});
					expect(doneMove.exitCode).toBe(0);
					expect(doneMove.payload.ok).toBe(true);
					expect(doneMove.payload.moved).toBe(true);
					expect(doneMove.payload.fromColumn).toBe("review");
					expect(doneMove.payload.toColumn).toBe("trash");
					// Session stop, worktree cleanup, and linked-task auto-start all come
					// from the existing done path.
					expect(doneMove.payload.sessionStopped).toBe(true);
					expect(doneMove.payload.worktreeDeleted).toBe(true);
					expect(existsSync(worktreePath)).toBe(false);
					expect(doneMove.payload.readyTaskIds).toContain(dependentTaskId);
					expect(doneMove.payload.autoStartedTasks).toHaveLength(1);
					expect(doneMove.payload.autoStartedTasks?.[0]?.task?.id).toBe(dependentTaskId);

					const listedDone = await runTaskCommandPayload({
						args: ["task", "list", "--column", "done", "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(listedDone.payload.tasks?.some((task) => task.id === prerequisiteTaskId)).toBe(true);
				} finally {
					await requestGracefulShutdown(serverProcess);
					const stopped = await waitForExit(serverProcess, 5_000);
					if (!stopped) {
						serverProcess.kill("SIGKILL");
						await waitForExit(serverProcess, 5_000);
					}
				}
			} finally {
				cleanupProject();
				cleanupHome();
			}
		},
	);
});

describe("global session cap", () => {
	it.skipIf(process.platform === "win32")(
		"refuses a start over the cap with the structured payload and exit code 1",
		{ timeout: 180_000 },
		async () => {
			const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-session-cap-");
			const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-session-cap-");

			try {
				initGitRepository(projectPath);
				writeFileSync(join(projectPath, "README.md"), "# Session Cap Test\n", "utf8");
				commitAll(projectPath, "init");

				// A fake `claude` that stays alive keeps the first task's session
				// running for the whole test, which is what fills the only slot.
				const binDir = installFakeAgentBinary(join(homeDir, "fake-agent-bin"), "echo fake agent ready\nsleep 300");
				// Global (not project) config: the cap is a machine-wide setting.
				writeGlobalConfig(homeDir, {
					selectedAgentId: "claude",
					maxConcurrentTaskSessions: 1,
				});

				const port = String(await getAvailablePort());
				const env = createGitTestEnv({
					HOME: homeDir,
					USERPROFILE: homeDir,
					KANBAN_RUNTIME_PORT: port,
					PATH: withPathPrefix(binDir),
				});

				const serverProcess = spawn(
					process.execPath,
					[
						"--require",
						resolveShutdownIpcHookPath(),
						"--import",
						resolveTsxLoaderImportSpecifier(),
						resolve(process.cwd(), "src/cli.ts"),
						"--no-open",
					],
					{
						cwd: projectPath,
						env,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					},
				);

				try {
					await waitForServerStart(serverProcess);

					const runningTaskId = await createTaskViaCli({
						cwd: projectPath,
						env,
						projectPath,
						prompt: "Task that occupies the only session slot",
						agentId: "claude",
					});
					const firstStart = await runTaskCommandPayload({
						args: ["task", "start", "--task-id", runningTaskId, "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(firstStart.exitCode).toBe(0);
					expect(firstStart.payload.ok).toBe(true);

					const blockedTaskId = await createTaskViaCli({
						cwd: projectPath,
						env,
						projectPath,
						prompt: "Task that must not start while the cap is full",
						agentId: "claude",
					});
					const refused = await runTaskCommandPayload({
						args: ["task", "start", "--task-id", blockedTaskId, "--project-path", projectPath],
						cwd: projectPath,
						env,
					});

					// Loud, structured refusal: non-zero exit plus the occupancy, never a
					// silent no-op or a plain "failed" string.
					expect(refused.exitCode).toBe(1);
					expect(refused.payload.ok).toBe(false);
					expect(refused.payload.reason).toBe("session_capacity_exceeded");
					expect(refused.payload.limit).toBe(1);
					expect(refused.payload.running).toEqual([runningTaskId]);
					expect(refused.payload.error).toContain("limit of 1");
					expect(refused.payload.error).toContain(runningTaskId);

					// The refused task stayed in backlog and never got a session.
					const listedBacklog = await runTaskCommandPayload({
						args: ["task", "list", "--column", "backlog", "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					const blockedTask = listedBacklog.payload.tasks?.find((task) => task.id === blockedTaskId);
					expect(blockedTask?.column).toBe("backlog");
					expect(blockedTask?.session ?? null).toBeNull();
				} finally {
					await requestGracefulShutdown(serverProcess);
					const stopped = await waitForExit(serverProcess, 5_000);
					if (!stopped) {
						serverProcess.kill("SIGKILL");
						await waitForExit(serverProcess, 5_000);
					}
				}
			} finally {
				cleanupProject();
				cleanupHome();
			}
		},
	);
});

describe("keep task worktrees on done", () => {
	it.skipIf(process.platform === "win32")(
		"reports worktreeCleanupSkipped and keeps the worktree on disk",
		{ timeout: 180_000 },
		async () => {
			const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-keep-worktree-");
			const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-keep-worktree-");

			try {
				initGitRepository(projectPath);
				writeFileSync(join(projectPath, "README.md"), "# Keep Worktree Test\n", "utf8");
				commitAll(projectPath, "init");

				const binDir = installFakeAgentBinary(join(homeDir, "fake-agent-bin"), "echo fake agent ready");
				writeGlobalConfig(homeDir, {
					selectedAgentId: "claude",
					keepTaskWorktreesOnDone: true,
				});

				const port = String(await getAvailablePort());
				const env = createGitTestEnv({
					HOME: homeDir,
					USERPROFILE: homeDir,
					KANBAN_RUNTIME_PORT: port,
					PATH: withPathPrefix(binDir),
				});

				const serverProcess = spawn(
					process.execPath,
					[
						"--require",
						resolveShutdownIpcHookPath(),
						"--import",
						resolveTsxLoaderImportSpecifier(),
						resolve(process.cwd(), "src/cli.ts"),
						"--no-open",
					],
					{
						cwd: projectPath,
						env,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					},
				);

				try {
					await waitForServerStart(serverProcess);

					const taskId = await createTaskViaCli({
						cwd: projectPath,
						env,
						projectPath,
						prompt: "Task whose worktree is kept after Done",
						agentId: "claude",
					});
					const started = await runTaskCommandPayload({
						args: ["task", "move", "--task-id", taskId, "--to", "in_progress", "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(started.exitCode).toBe(0);

					const worktreePath = join(homeDir, ".cline", "worktrees", taskId);
					expect(existsSync(worktreePath)).toBe(true);

					const done = await runTaskCommandPayload({
						args: ["task", "done", "--task-id", taskId, "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(done.exitCode).toBe(0);
					expect(done.payload.ok).toBe(true);
					expect(done.payload.worktreeCleanupSkipped).toBe(true);
					expect(done.payload.worktreeDeleted).toBe(false);
					expect(existsSync(worktreePath)).toBe(true);
				} finally {
					await requestGracefulShutdown(serverProcess);
					const stopped = await waitForExit(serverProcess, 5_000);
					if (!stopped) {
						serverProcess.kill("SIGKILL");
						await waitForExit(serverProcess, 5_000);
					}
				}
			} finally {
				cleanupProject();
				cleanupHome();
			}
		},
	);
});

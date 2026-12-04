import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	loadGlobalRuntimeConfig,
	loadRuntimeConfig,
	pickBestInstalledAgentIdFromDetected,
	saveRuntimeConfig,
	toGlobalRuntimeConfigState,
	updateRuntimeConfig,
} from "../../../src/config/runtime-config";
import { createTempDir } from "../../utilities/temp-dir";

function withTemporaryEnv<T>(
	input: {
		home: string;
		pathPrefix?: string;
		replacePath?: boolean;
	},
	run: () => Promise<T>,
): Promise<T> {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const previousPath = process.env.PATH;
	process.env.HOME = input.home;
	process.env.USERPROFILE = input.home;
	if (input.pathPrefix) {
		process.env.PATH = input.replacePath
			? input.pathPrefix
			: previousPath
				? `${input.pathPrefix}${delimiter}${previousPath}`
				: input.pathPrefix;
	}
	return run().finally(() => {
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
		if (input.pathPrefix) {
			if (previousPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = previousPath;
			}
		}
	});
}

function writeFakeCommand(binDir: string, command: string): void {
	mkdirSync(binDir, { recursive: true });
	if (process.platform === "win32") {
		const scriptPath = join(binDir, `${command}.cmd`);
		writeFileSync(scriptPath, "@echo off\r\nexit /b 0\r\n", "utf8");
		return;
	}
	const scriptPath = join(binDir, command);
	writeFileSync(scriptPath, "#!/bin/sh\nexit 0\n", "utf8");
	chmodSync(scriptPath, 0o755);
}

describe("runtime-config auto agent selection", { concurrent: false }, () => {
	it("selects agents using the configured priority order", () => {
		expect(pickBestInstalledAgentIdFromDetected(["codex", "opencode", "gemini"])).toBe("codex");
		expect(pickBestInstalledAgentIdFromDetected(["opencode", "droid", "gemini"])).toBe("droid");
		expect(pickBestInstalledAgentIdFromDetected(["kiro-cli", "gemini"])).toBe("kiro");
		expect(pickBestInstalledAgentIdFromDetected(["droid", "gemini", "cline"])).toBe("droid");
		expect(pickBestInstalledAgentIdFromDetected(["gemini", "cline"])).toBeNull();
		expect(pickBestInstalledAgentIdFromDetected(["claude", "codex", "cline"])).toBe("claude");
		expect(pickBestInstalledAgentIdFromDetected(["claude", "droid"])).toBe("claude");
		expect(pickBestInstalledAgentIdFromDetected(["cline"])).toBeNull();
		expect(pickBestInstalledAgentIdFromDetected([])).toBeNull();
	});

	it("auto-selects and persists when unset", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-");

		try {
			writeFakeCommand(tempBin, "opencode");
			writeFakeCommand(tempBin, "codex");
			writeFakeCommand(tempBin, "gemini");

			const previousShell = process.env.SHELL;
			try {
				process.env.SHELL = "/definitely-not-a-shell";
				const isolatedPath = `${tempBin}${delimiter}/usr/bin${delimiter}/bin`;
				await withTemporaryEnv({ home: tempHome, pathPrefix: isolatedPath, replacePath: true }, async () => {
					const state = await loadRuntimeConfig(tempProject);
					expect(state.selectedAgentId).toBe("codex");
					const persisted = JSON.parse(
						readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
					) as {
						selectedAgentId?: string;
						agentAutonomousModeEnabled?: boolean;
						readyForReviewNotificationsEnabled?: boolean;
						commitPromptTemplate?: string;
						openPrPromptTemplate?: string;
					};
					expect(persisted.selectedAgentId).toBe("codex");
					expect(persisted.agentAutonomousModeEnabled).toBeUndefined();
					expect(persisted.readyForReviewNotificationsEnabled).toBeUndefined();
					expect(persisted.commitPromptTemplate).toBeUndefined();
					expect(persisted.openPrPromptTemplate).toBeUndefined();

					const reloadedState = await loadRuntimeConfig(tempProject);
					expect(reloadedState.selectedAgentId).toBe("codex");
				});
			} finally {
				if (previousShell === undefined) {
					delete process.env.SHELL;
				} else {
					process.env.SHELL = previousShell;
				}
			}
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("does not write config when no supported CLI is detected", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-default-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-default-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-default-");

		try {
			const previousShell = process.env.SHELL;
			try {
				process.env.SHELL = "/definitely-not-a-shell";
				await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
					const state = await loadRuntimeConfig(tempProject);
					expect(state.selectedAgentId).toBe("cline");
					expect(existsSync(join(tempHome, ".cline", "kanban", "config.json"))).toBe(false);
				});
			} finally {
				if (previousShell === undefined) {
					delete process.env.SHELL;
				} else {
					process.env.SHELL = previousShell;
				}
			}
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("treats the home directory as global-only config scope", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-home-scope-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const state = await loadRuntimeConfig(tempHome);
				expect(state.globalConfigPath).toBe(join(tempHome, ".cline", "kanban", "config.json"));
				expect(state.projectConfigPath).toBeNull();
				expect(state.shortcuts).toEqual([]);

				const updated = await updateRuntimeConfig(tempHome, {
					selectedAgentId: "codex",
				});
				expect(updated.selectedAgentId).toBe("codex");
				expect(updated.projectConfigPath).toBeNull();

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					selectedAgentId?: string;
					shortcuts?: unknown;
				};
				expect(globalPayload.selectedAgentId).toBe("codex");
				expect(globalPayload.shortcuts).toBeUndefined();
			});
		} finally {
			cleanupHome();
		}
	});

	it("loads global runtime config without a project scope", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-global-only-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const state = await loadGlobalRuntimeConfig();
				expect(state.globalConfigPath).toBe(join(tempHome, ".cline", "kanban", "config.json"));
				expect(state.projectConfigPath).toBeNull();
				expect(state.shortcuts).toEqual([]);
			});
		} finally {
			cleanupHome();
		}
	});

	it("normalizes unsupported configured agents to the default launch agent", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-set-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-set-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-set-");

		try {
			writeFakeCommand(tempBin, "claude");
			writeFakeCommand(tempBin, "codex");

			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify(
					{
						selectedAgentId: "gemini",
					},
					null,
					2,
				),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin }, async () => {
				const state = await loadRuntimeConfig(tempProject);
				expect(state.selectedAgentId).toBe("cline");
			});
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("does not auto-select when global config file already exists without selected agent", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-existing-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-existing-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-existing-");

		try {
			writeFakeCommand(tempBin, "codex");

			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify(
					{
						readyForReviewNotificationsEnabled: true,
					},
					null,
					2,
				),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin }, async () => {
				const state = await loadRuntimeConfig(tempProject);
				expect(state.selectedAgentId).toBe("cline");
			});
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("save omits default keys when they were not previously set", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-omit-defaults-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-omit-defaults-",
		);

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					readyForReviewNotificationsEnabled: true,
					autoResumeInterruptedTasks: false,
					shortcuts: [],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
				});

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					selectedAgentId?: string;
					agentAutonomousModeEnabled?: boolean;
					readyForReviewNotificationsEnabled?: boolean;
					commitPromptTemplate?: string;
					openPrPromptTemplate?: string;
				};
				expect(globalPayload.selectedAgentId).toBeUndefined();
				expect(globalPayload.agentAutonomousModeEnabled).toBeUndefined();
				expect(globalPayload.readyForReviewNotificationsEnabled).toBeUndefined();
				expect(globalPayload.commitPromptTemplate).toBeUndefined();
				expect(globalPayload.openPrPromptTemplate).toBeUndefined();
				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("removes an existing empty project config file when no shortcuts are saved", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-cleanup-empty-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-cleanup-empty-",
		);

		try {
			const runtimeProjectConfigDir = join(tempProject, ".cline", "kanban");
			mkdirSync(runtimeProjectConfigDir, { recursive: true });
			writeFileSync(join(runtimeProjectConfigDir, "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					readyForReviewNotificationsEnabled: true,
					autoResumeInterruptedTasks: false,
					shortcuts: [],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
				});

				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("removes the project config file when the last shortcut is deleted", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-remove-last-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-remove-last-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					readyForReviewNotificationsEnabled: true,
					autoResumeInterruptedTasks: false,
					shortcuts: [{ label: "Ship", command: "npm run ship", icon: "rocket" }],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
				});
				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(true);

				await updateRuntimeConfig(tempProject, {
					shortcuts: [],
				});

				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("updateRuntimeConfig supports partial updates", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-partial-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-partial-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const updated = await updateRuntimeConfig(tempProject, {
					selectedAgentId: "codex",
				});
				expect(updated.selectedAgentId).toBe("codex");

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					selectedAgentId?: string;
					selectedShortcutLabel?: string;
					agentAutonomousModeEnabled?: boolean;
					readyForReviewNotificationsEnabled?: boolean;
				};
				expect(globalPayload.selectedAgentId).toBe("codex");
				expect(globalPayload.selectedShortcutLabel).toBeUndefined();
				expect(globalPayload.agentAutonomousModeEnabled).toBeUndefined();
				expect(globalPayload.readyForReviewNotificationsEnabled).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists autonomous mode when disabled", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-autonomous-disabled-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-autonomous-disabled-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(tempProject, {
					agentAutonomousModeEnabled: false,
				});
				expect(updated.agentAutonomousModeEnabled).toBe(false);

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					agentAutonomousModeEnabled?: boolean;
				};
				expect(globalPayload.agentAutonomousModeEnabled).toBe(false);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.agentAutonomousModeEnabled).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("defaults and clamps the native agent command timeout", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-command-timeout-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-command-timeout-",
		);
		const runtimeConfigDir = join(tempHome, ".cline", "kanban");
		mkdirSync(runtimeConfigDir, { recursive: true });
		const writeGlobalConfig = (value: unknown) => {
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify({ selectedAgentId: "cline", agentCommandTimeoutSec: value }, null, 2),
				"utf8",
			);
		};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				writeGlobalConfig(undefined);
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(300);

				writeGlobalConfig(120.6);
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(121);

				writeGlobalConfig(5);
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(30);

				writeGlobalConfig(999_999);
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(3600);

				writeGlobalConfig("not-a-number");
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(300);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists only non-default native agent command timeouts", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir(
			"kanban-home-runtime-config-command-timeout-persist-",
		);
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-command-timeout-persist-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(tempProject, { agentCommandTimeoutSec: 900 });
				expect(updated.agentCommandTimeoutSec).toBe(900);
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(900);

				const persisted = JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
					agentCommandTimeoutSec?: number;
				};
				expect(persisted.agentCommandTimeoutSec).toBe(900);

				const reset = await updateRuntimeConfig(tempProject, { agentCommandTimeoutSec: 300 });
				expect(reset.agentCommandTimeoutSec).toBe(300);

				const resetPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as { agentCommandTimeoutSec?: number };
				expect(resetPayload.agentCommandTimeoutSec).toBeUndefined();
				expect((await loadRuntimeConfig(tempProject)).agentCommandTimeoutSec).toBe(300);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("clamps native agent command timeout updates", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir(
			"kanban-home-runtime-config-command-timeout-clamp-",
		);
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-command-timeout-clamp-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await updateRuntimeConfig(tempProject, { agentCommandTimeoutSec: 1 })).agentCommandTimeoutSec).toBe(
					30,
				);
				expect(
					(
						await updateRuntimeConfig(tempProject, {
							agentCommandTimeoutSec: Number.MAX_SAFE_INTEGER,
						})
					).agentCommandTimeoutSec,
				).toBe(3600);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("normalizes and clamps native Cline context compaction settings", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-compaction-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-compaction-");
		const runtimeConfigDir = join(tempHome, ".cline", "kanban");
		mkdirSync(runtimeConfigDir, { recursive: true });
		const writeGlobalConfig = (clineContextCompaction: unknown) => {
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify({ selectedAgentId: "cline", clineContextCompaction }, null, 2),
				"utf8",
			);
		};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				writeGlobalConfig(undefined);
				expect((await loadRuntimeConfig(tempProject)).clineContextCompaction).toEqual({
					enabled: true,
					strategy: "agentic",
					preserveRecentTokens: null,
				});

				writeGlobalConfig({
					enabled: "not-a-boolean",
					strategy: "unsupported",
					preserveRecentTokens: Number.MAX_SAFE_INTEGER,
				});
				expect((await loadRuntimeConfig(tempProject)).clineContextCompaction).toEqual({
					enabled: true,
					strategy: "agentic",
					preserveRecentTokens: 1_000_000,
				});

				writeGlobalConfig({ enabled: false, strategy: "basic" });
				expect((await loadRuntimeConfig(tempProject)).clineContextCompaction).toEqual({
					enabled: false,
					strategy: "basic",
					preserveRecentTokens: null,
				});
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists only non-default native Cline context compaction settings", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-compaction-persist-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-compaction-persist-",
		);
		const readPayload = () =>
			JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
				clineContextCompaction?: Record<string, unknown>;
			};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const updated = await updateRuntimeConfig(tempProject, {
					clineContextCompaction: { enabled: false, preserveRecentTokens: 60_000 },
				});
				expect(updated.clineContextCompaction).toEqual({
					enabled: false,
					strategy: "agentic",
					preserveRecentTokens: 60_000,
				});
				expect(readPayload().clineContextCompaction).toEqual({ enabled: false, preserveRecentTokens: 60_000 });

				// A partial patch keeps the settings it does not mention.
				const patched = await updateRuntimeConfig(tempProject, {
					clineContextCompaction: { strategy: "basic" },
				});
				expect(patched.clineContextCompaction).toEqual({
					enabled: false,
					strategy: "basic",
					preserveRecentTokens: 60_000,
				});
				expect(readPayload().clineContextCompaction).toEqual({
					enabled: false,
					strategy: "basic",
					preserveRecentTokens: 60_000,
				});

				const reset = await updateRuntimeConfig(tempProject, {
					clineContextCompaction: {
						enabled: true,
						strategy: "agentic",
						preserveRecentTokens: null,
					},
				});
				expect(reset.clineContextCompaction).toEqual({
					enabled: true,
					strategy: "agentic",
					preserveRecentTokens: null,
				});
				expect(readPayload().clineContextCompaction).toBeUndefined();
				expect((await loadRuntimeConfig(tempProject)).clineContextCompaction.strategy).toBe("agentic");
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("normalizes configured agent env and PATH additions", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-agent-env-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-agent-env-");

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify(
					{
						agentPathPrepend: ["~/pnpm/bin", "relative/tools", "/opt/agent-tools", "~/pnpm/bin", "   ", 42],
						agentEnv: {
							PNPM_HOME: "~/.local/share/pnpm",
							TOOL_HOME: "$HOME/tooling",
							// oxlint-disable-next-line eslint/no-template-curly-in-string -- config input, not a template
							BRACED_HOME: "${HOME}/braced",
							NUMERIC_VALUE: 7,
						},
					},
					null,
					2,
				),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome }, async () => {
				const state = await loadRuntimeConfig(tempProject);
				expect(state.agentPathPrepend).toEqual([join(tempHome, "pnpm", "bin"), "/opt/agent-tools"]);
				expect(state.agentEnv).toEqual({
					PNPM_HOME: join(tempHome, ".local", "share", "pnpm"),
					TOOL_HOME: join(tempHome, "tooling"),
					BRACED_HOME: join(tempHome, "braced"),
				});
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists normalized agent env without leaking the parent environment", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-agent-env-write-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-agent-env-write-",
		);

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify({
					agentPathPrepend: ["~/agent-bin", "relative/agent-bin"],
					agentEnv: { AGENT_FLAG: "1", AGENT_HOME: "~/agent-home" },
				}),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(tempProject, {
					agentAutonomousModeEnabled: false,
				});
				expect(updated.agentPathPrepend).toEqual([join(tempHome, "agent-bin")]);
				expect(updated.agentEnv).toEqual({
					AGENT_FLAG: "1",
					AGENT_HOME: join(tempHome, "agent-home"),
				});

				const persisted = JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
					agentPathPrepend?: string[];
					agentEnv?: Record<string, string>;
				};
				expect(persisted.agentPathPrepend).toEqual([join(tempHome, "agent-bin")]);
				expect(persisted.agentEnv).toEqual({
					AGENT_FLAG: "1",
					AGENT_HOME: join(tempHome, "agent-home"),
				});
				expect(Object.keys(persisted.agentEnv ?? {})).toEqual(["AGENT_FLAG", "AGENT_HOME"]);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.agentPathPrepend).toEqual([join(tempHome, "agent-bin")]);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("omits agent env keys when nothing is configured", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-agent-env-default-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-agent-env-default-",
		);

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), "{}", "utf8");

			const previousInheritedVar = process.env.KANBAN_UNRELATED_INHERITED_VAR;
			process.env.KANBAN_UNRELATED_INHERITED_VAR = "inherited";
			try {
				await withTemporaryEnv({ home: tempHome }, async () => {
					const current = await loadRuntimeConfig(tempProject);
					expect(current.agentEnv).toEqual({});
					expect(current.agentPathPrepend).toEqual([]);

					await saveRuntimeConfig(tempProject, {
						selectedAgentId: "cline",
						selectedShortcutLabel: null,
						agentAutonomousModeEnabled: true,
						readyForReviewNotificationsEnabled: true,
						autoResumeInterruptedTasks: false,
						shortcuts: [],
						commitPromptTemplate: current.commitPromptTemplateDefault,
						openPrPromptTemplate: current.openPrPromptTemplateDefault,
					});

					const persisted = JSON.parse(
						readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
					) as {
						agentEnv?: Record<string, string>;
						agentPathPrepend?: string[];
					};
					expect(persisted.agentEnv).toBeUndefined();
					expect(persisted.agentPathPrepend).toBeUndefined();
				});
			} finally {
				if (previousInheritedVar === undefined) {
					delete process.env.KANBAN_UNRELATED_INHERITED_VAR;
				} else {
					process.env.KANBAN_UNRELATED_INHERITED_VAR = previousInheritedVar;
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("round-trips per-project task defaults and keeps them project-scoped", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-task-defaults-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-task-defaults-",
		);
		const projectConfigPath = join(tempProject, ".cline", "kanban", "config.json");
		const readProjectPayload = () =>
			JSON.parse(readFileSync(projectConfigPath, "utf8")) as {
				shortcuts?: unknown;
				taskDefaults?: Record<string, unknown>;
			};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				// Absent until the project stores any: that is what the web UI's
				// one-time localStorage migration keys off.
				expect((await loadRuntimeConfig(tempProject)).taskDefaults).toBeNull();

				const updated = await updateRuntimeConfig(tempProject, {
					taskDefaults: {
						autoReviewEnabled: true,
						autoReviewMode: "pr",
						startInPlanMode: true,
						primaryStartAction: "start_and_open",
						defaultBaseRef: "  release  ",
					},
				});
				expect(updated.taskDefaults).toEqual({
					autoReviewEnabled: true,
					autoReviewMode: "pr",
					startInPlanMode: true,
					primaryStartAction: "start_and_open",
					defaultBaseRef: "release",
				});
				expect(readProjectPayload().taskDefaults).toEqual({
					autoReviewEnabled: true,
					autoReviewMode: "pr",
					startInPlanMode: true,
					primaryStartAction: "start_and_open",
					defaultBaseRef: "release",
				});
				// The defaults now carry the file, so no shortcuts key is invented.
				expect(readProjectPayload().shortcuts).toBeUndefined();

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.taskDefaults).toEqual(updated.taskDefaults);

				// A save that does not mention the defaults keeps them on disk.
				const otherUpdate = await updateRuntimeConfig(tempProject, { agentAutonomousModeEnabled: false });
				expect(otherUpdate.taskDefaults).toEqual(updated.taskDefaults);
				expect(readProjectPayload().taskDefaults).toEqual(updated.taskDefaults);

				// The global scope never sees project defaults.
				expect(toGlobalRuntimeConfigState(reloaded).taskDefaults).toBeNull();
				await expect(
					updateRuntimeConfig(tempHome, {
						taskDefaults: updated.taskDefaults,
					}),
				).rejects.toThrow(/without a selected project/);

				// Shortcuts and defaults coexist in the same file.
				await updateRuntimeConfig(tempProject, {
					shortcuts: [{ label: "Ship", command: "npm run ship", icon: "rocket" }],
				});
				expect(readProjectPayload().shortcuts).toEqual([
					{ label: "Ship", command: "npm run ship", icon: "rocket" },
				]);
				expect(readProjectPayload().taskDefaults).toEqual(updated.taskDefaults);

				// Removing the shortcuts keeps the defaults (and the file) alive.
				await updateRuntimeConfig(tempProject, { shortcuts: [] });
				expect(existsSync(projectConfigPath)).toBe(true);
				expect(readProjectPayload().taskDefaults).toEqual(updated.taskDefaults);

				// `null` clears them: the project falls back to the built-in defaults.
				const cleared = await updateRuntimeConfig(tempProject, { taskDefaults: null });
				expect(cleared.taskDefaults).toBeNull();
				expect(existsSync(projectConfigPath)).toBe(false);
				expect((await loadRuntimeConfig(tempProject)).taskDefaults).toBeNull();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("round-trips the per-project worktree setup command and defaults to null", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-worktree-setup-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-worktree-setup-",
		);
		const projectConfigPath = join(tempProject, ".cline", "kanban", "config.json");
		const readProjectPayload = () =>
			JSON.parse(readFileSync(projectConfigPath, "utf8")) as {
				shortcuts?: unknown;
				taskDefaults?: unknown;
				worktreeSetup?: Record<string, unknown>;
			};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				// Absent means "no configured command": today's behaviour plus the
				// built-in pnpm default, decided by the worktree module at start time.
				expect((await loadRuntimeConfig(tempProject)).worktreeSetup).toBeNull();

				const updated = await updateRuntimeConfig(tempProject, {
					worktreeSetup: {
						command: "  cargo fetch  ",
						continueOnError: true,
						skipMirrorPaths: ["target/debug", "node_modules"],
					},
				});
				expect(updated.worktreeSetup).toEqual({
					command: "cargo fetch",
					timeoutMs: 10 * 60 * 1000,
					continueOnError: true,
					skipMirrorPaths: ["node_modules", "web-ui/node_modules", "target/debug"],
				});
				expect(readProjectPayload().worktreeSetup).toEqual(updated.worktreeSetup);
				// The defaults are not invented as shortcuts.
				expect(readProjectPayload().shortcuts).toBeUndefined();

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.worktreeSetup).toEqual(updated.worktreeSetup);

				// A save that does not mention the command keeps it on disk.
				const otherUpdate = await updateRuntimeConfig(tempProject, { agentAutonomousModeEnabled: false });
				expect(otherUpdate.worktreeSetup).toEqual(updated.worktreeSetup);
				expect(readProjectPayload().worktreeSetup).toEqual(updated.worktreeSetup);

				// It is project-scoped, exactly like the task defaults.
				expect(toGlobalRuntimeConfigState(reloaded).worktreeSetup).toBeNull();
				await expect(
					updateRuntimeConfig(tempHome, {
						worktreeSetup: updated.worktreeSetup,
					}),
				).rejects.toThrow(/without a selected project/);

				// `null` clears it: the project falls back to the pnpm default.
				const cleared = await updateRuntimeConfig(tempProject, { worktreeSetup: null });
				expect(cleared.worktreeSetup).toBeNull();
				expect(existsSync(projectConfigPath)).toBe(false);
				expect((await loadRuntimeConfig(tempProject)).worktreeSetup).toBeNull();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("stores webhook endpoints in the global config and never in a project file", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-webhooks-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-webhooks-");
		const projectConfigPath = join(tempProject, ".cline", "kanban", "config.json");
		const globalConfigPath = join(tempHome, ".cline", "kanban", "config.json");
		const readGlobalPayload = () =>
			JSON.parse(readFileSync(globalConfigPath, "utf8")) as {
				webhooks?: Array<{ id: string; url: string; events: string[]; secret: string | null }>;
			};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadRuntimeConfig(tempProject)).webhooks).toEqual([]);

				// Invalid URLs are dropped instead of failing the whole save.
				const updated = await updateRuntimeConfig(tempProject, {
					webhooks: [
						{
							id: "slack",
							url: "https://hooks.example.test/services/abc",
							events: ["task.completed", "task.moved"],
							secret: "s3cret",
						},
						{ id: "socket", url: "unix:///tmp/hook.sock", events: [], secret: null },
					],
				});
				expect(updated.webhooks).toEqual([
					{
						id: "slack",
						url: "https://hooks.example.test/services/abc",
						events: ["task.moved", "task.completed"],
						secret: "s3cret",
					},
				]);
				// The endpoints (and the plaintext secret) live in the global
				// config; a repo file must never carry them.
				expect(readGlobalPayload().webhooks).toEqual(updated.webhooks);
				expect(existsSync(projectConfigPath)).toBe(false);

				// A save that does not mention webhooks keeps them on disk.
				const otherUpdate = await updateRuntimeConfig(tempProject, { agentAutonomousModeEnabled: false });
				expect(otherUpdate.webhooks).toEqual(updated.webhooks);
				expect((await loadRuntimeConfig(tempProject)).webhooks).toEqual(updated.webhooks);

				// They are instance-wide: the global scope reports the same list
				// and can replace them without a selected project.
				expect(toGlobalRuntimeConfigState(otherUpdate).webhooks).toEqual(updated.webhooks);
				const globalUpdate = await updateRuntimeConfig(tempHome, {
					webhooks: [
						...updated.webhooks,
						{ id: "ci", url: "https://ci.example.test/hook", events: [], secret: null },
					],
				});
				expect(globalUpdate.webhooks.map((endpoint) => endpoint.id)).toEqual(["slack", "ci"]);
				expect((await loadRuntimeConfig(tempProject)).webhooks.map((endpoint) => endpoint.id)).toEqual([
					"slack",
					"ci",
				]);

				// Clearing the list drops the key from the global file.
				const cleared = await updateRuntimeConfig(tempProject, { webhooks: [] });
				expect(cleared.webhooks).toEqual([]);
				expect(readGlobalPayload().webhooks).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("stores the Host allow-list in the global config and preserves it on unrelated saves", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-allowed-hosts-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-allowed-hosts-",
		);
		const globalConfigPath = join(tempHome, ".cline", "kanban", "config.json");
		const readGlobalPayload = () => JSON.parse(readFileSync(globalConfigPath, "utf8")) as { allowedHosts?: string[] };

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				expect((await loadRuntimeConfig(tempProject)).allowedHosts).toEqual([]);

				// Entries are normalised (lowercased, invalid dropped) on save.
				const updated = await updateRuntimeConfig(tempProject, {
					allowedHosts: ["  Kanban.Example.COM ", "https://Tunnel.Example.com", "*"],
				});
				expect(updated.allowedHosts).toEqual(["kanban.example.com", "https://tunnel.example.com"]);
				expect(readGlobalPayload().allowedHosts).toEqual(updated.allowedHosts);

				// An unrelated save that omits the key keeps the stored list.
				const otherUpdate = await updateRuntimeConfig(tempProject, { agentAutonomousModeEnabled: false });
				expect(otherUpdate.allowedHosts).toEqual(updated.allowedHosts);
				expect(readGlobalPayload().allowedHosts).toEqual(updated.allowedHosts);

				// Instance-wide, so the global scope reports the same list.
				expect(toGlobalRuntimeConfigState(otherUpdate).allowedHosts).toEqual(updated.allowedHosts);

				// Clearing the list drops the key from the global file.
				const cleared = await updateRuntimeConfig(tempProject, { allowedHosts: [] });
				expect(cleared.allowedHosts).toEqual([]);
				expect(readGlobalPayload().allowedHosts).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("preserves concurrent config updates across processes", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-concurrent-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-concurrent-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const [selectedAgentState, autonomousModeState] = await Promise.all([
					updateRuntimeConfig(tempProject, {
						selectedAgentId: "codex",
					}),
					updateRuntimeConfig(tempProject, {
						agentAutonomousModeEnabled: false,
					}),
				]);

				expect(selectedAgentState.selectedAgentId).toBe("codex");
				expect(autonomousModeState.agentAutonomousModeEnabled).toBe(false);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.selectedAgentId).toBe("codex");
				expect(reloaded.agentAutonomousModeEnabled).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});
	it("defaults autoResumeInterruptedTasks to disabled", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-auto-resume-default-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-auto-resume-default-",
		);

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				expect(current.autoResumeInterruptedTasks).toBe(false);

				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					readyForReviewNotificationsEnabled: true,
					shortcuts: [],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
					autoResumeInterruptedTasks: false,
				});

				const persisted = JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
					autoResumeInterruptedTasks?: boolean;
				};
				expect(persisted.autoResumeInterruptedTasks).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists the autoResumeInterruptedTasks opt-in", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-auto-resume-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-auto-resume-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);
				const enabled = await updateRuntimeConfig(tempProject, {
					autoResumeInterruptedTasks: true,
				});
				expect(enabled.autoResumeInterruptedTasks).toBe(true);

				const persisted = JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
					autoResumeInterruptedTasks?: boolean;
				};
				expect(persisted.autoResumeInterruptedTasks).toBe(true);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.autoResumeInterruptedTasks).toBe(true);

				const disabled = await updateRuntimeConfig(tempProject, {
					autoResumeInterruptedTasks: false,
				});
				expect(disabled.autoResumeInterruptedTasks).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("defaults dependencyHandoffContextEnabled to on and omits the default key", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-handoff-default-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-handoff-default-",
		);

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				expect(current.dependencyHandoffContextEnabled).toBe(true);

				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					readyForReviewNotificationsEnabled: true,
					shortcuts: [],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
					autoResumeInterruptedTasks: false,
				});

				const persisted = JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
					dependencyHandoffContextEnabled?: boolean;
				};
				expect(persisted.dependencyHandoffContextEnabled).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists a disabled dependencyHandoffContextEnabled with write-back semantics", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-handoff-off-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-handoff-off-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);
				const disabled = await updateRuntimeConfig(tempProject, {
					dependencyHandoffContextEnabled: false,
				});
				expect(disabled.dependencyHandoffContextEnabled).toBe(false);

				const persisted = JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
					dependencyHandoffContextEnabled?: boolean;
				};
				expect(persisted.dependencyHandoffContextEnabled).toBe(false);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.dependencyHandoffContextEnabled).toBe(false);

				// Re-enabling writes the explicit `true` back because the key is now
				// present on disk (same write-back rule as the other booleans).
				const enabled = await updateRuntimeConfig(tempProject, {
					dependencyHandoffContextEnabled: true,
				});
				expect(enabled.dependencyHandoffContextEnabled).toBe(true);
				const persistedAfterEnable = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					dependencyHandoffContextEnabled?: boolean;
				};
				expect(persistedAfterEnable.dependencyHandoffContextEnabled).toBe(true);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("round-trips every advanced setting through one update and validates its entries", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-advanced-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-advanced-");
		const readPayload = () =>
			JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
				agentPathPrepend?: string[];
				agentEnv?: Record<string, string>;
				dependencyHandoffContextEnabled?: boolean;
				clineContextCompaction?: Record<string, unknown>;
			};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const updated = await updateRuntimeConfig(tempProject, {
					// Relative, blank, and duplicate PATH entries are dropped; the rest
					// are home-expanded and deduped in the user's order.
					agentPathPrepend: ["~/agent-bin", "relative/agent-bin", "~/agent-bin", "   ", "/opt/tools"],
					// Blank env keys (including whitespace-only) are dropped.
					agentEnv: {
						AGENT_FLAG: "1",
						AGENT_HOME: "~/agent-home",
						"   ": "ignored",
					},
					dependencyHandoffContextEnabled: false,
					clineContextCompaction: { preserveRecentTokens: 8_000 },
				});

				expect(updated.agentPathPrepend).toEqual([join(tempHome, "agent-bin"), "/opt/tools"]);
				expect(updated.agentEnv).toEqual({ AGENT_FLAG: "1", AGENT_HOME: join(tempHome, "agent-home") });
				expect(updated.dependencyHandoffContextEnabled).toBe(false);
				expect(updated.clineContextCompaction).toEqual({
					enabled: true,
					strategy: "agentic",
					preserveRecentTokens: 8_000,
				});

				const persisted = readPayload();
				expect(persisted.agentPathPrepend).toEqual([join(tempHome, "agent-bin"), "/opt/tools"]);
				expect(persisted.agentEnv).toEqual({ AGENT_FLAG: "1", AGENT_HOME: join(tempHome, "agent-home") });
				expect(persisted.dependencyHandoffContextEnabled).toBe(false);
				expect(persisted.clineContextCompaction).toEqual({
					preserveRecentTokens: 8_000,
				});

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.agentPathPrepend).toEqual([join(tempHome, "agent-bin"), "/opt/tools"]);
				expect(reloaded.agentEnv).toEqual({ AGENT_FLAG: "1", AGENT_HOME: join(tempHome, "agent-home") });
				expect(reloaded.dependencyHandoffContextEnabled).toBe(false);
				expect(reloaded.clineContextCompaction.preserveRecentTokens).toBe(8_000);

				// Empty lists clear the keys entirely instead of persisting empty objects.
				await updateRuntimeConfig(tempProject, { agentPathPrepend: [], agentEnv: {} });
				const cleared = readPayload();
				expect(cleared.agentPathPrepend).toBeUndefined();
				expect(cleared.agentEnv).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("clamps and clears the context compaction token budgets on save", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-compaction-save-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-compaction-save-",
		);
		const readPayload = () =>
			JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
				clineContextCompaction?: Record<string, unknown>;
			};

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const clamped = await updateRuntimeConfig(tempProject, {
					clineContextCompaction: { preserveRecentTokens: 5_000_000 },
				});
				expect(clamped.clineContextCompaction).toEqual({
					enabled: true,
					strategy: "agentic",
					preserveRecentTokens: 1_000_000,
				});

				// Clearing a budget writes `null`, which is "no override" rather than 0.
				const cleared = await updateRuntimeConfig(tempProject, {
					clineContextCompaction: { preserveRecentTokens: null },
				});
				expect(cleared.clineContextCompaction).toEqual({
					enabled: true,
					strategy: "agentic",
					preserveRecentTokens: null,
				});
				expect(readPayload().clineContextCompaction).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("round-trips the session cap and the linked-task autostart switch", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-cap-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-cap-");
		const readPayload = () =>
			JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
				maxConcurrentTaskSessions?: number;
				linkedTaskAutostartEnabled?: boolean;
				queuedTaskStartMaxAgeHours?: number;
			};

		try {
			// Seed an empty config so the file exists even when no agent is
			// auto-selected on this machine (loadRuntimeConfig only writes one
			// when it auto-selects).
			mkdirSync(join(tempHome, ".cline", "kanban"), { recursive: true });
			writeFileSync(join(tempHome, ".cline", "kanban", "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				// Defaults: unlimited sessions, auto-start on, and neither key is
				// materialized on disk.
				const initial = await loadRuntimeConfig(tempProject);
				expect(initial.maxConcurrentTaskSessions).toBe(0);
				expect(initial.linkedTaskAutostartEnabled).toBe(true);
				expect(initial.queuedTaskStartMaxAgeHours).toBe(24);
				expect(readPayload().maxConcurrentTaskSessions).toBeUndefined();
				expect(readPayload().linkedTaskAutostartEnabled).toBeUndefined();

				const updated = await updateRuntimeConfig(tempProject, {
					maxConcurrentTaskSessions: 3,
					linkedTaskAutostartEnabled: false,
					queuedTaskStartMaxAgeHours: 6,
				});
				expect(updated.maxConcurrentTaskSessions).toBe(3);
				expect(updated.linkedTaskAutostartEnabled).toBe(false);
				expect(updated.queuedTaskStartMaxAgeHours).toBe(6);
				expect(readPayload().maxConcurrentTaskSessions).toBe(3);
				expect(readPayload().linkedTaskAutostartEnabled).toBe(false);
				expect(readPayload().queuedTaskStartMaxAgeHours).toBe(6);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.maxConcurrentTaskSessions).toBe(3);
				expect(reloaded.linkedTaskAutostartEnabled).toBe(false);
				expect(reloaded.queuedTaskStartMaxAgeHours).toBe(6);

				// The cap is clamped to the supported window; 0 is meaningful and
				// must survive rather than being treated as "missing".
				const clampedHigh = await updateRuntimeConfig(tempProject, { maxConcurrentTaskSessions: 10_000 });
				expect(clampedHigh.maxConcurrentTaskSessions).toBe(32);
				const clampedNegative = await updateRuntimeConfig(tempProject, { maxConcurrentTaskSessions: -4 });
				expect(clampedNegative.maxConcurrentTaskSessions).toBe(0);
				// The queue age clamps to its supported window too.
				const clampedAge = await updateRuntimeConfig(tempProject, { queuedTaskStartMaxAgeHours: 5_000 });
				expect(clampedAge.queuedTaskStartMaxAgeHours).toBe(168);
				const clampedAgeLow = await updateRuntimeConfig(tempProject, { queuedTaskStartMaxAgeHours: 0 });
				expect(clampedAgeLow.queuedTaskStartMaxAgeHours).toBe(1);
				// Returning to the defaults drops the overrides from the file.
				await updateRuntimeConfig(tempProject, { queuedTaskStartMaxAgeHours: 24 });
				expect(readPayload().maxConcurrentTaskSessions).toBeUndefined();
				expect(readPayload().queuedTaskStartMaxAgeHours).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("round-trips the terminal scrollback and the task-title cap", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-limits-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-limits-");
		const readPayload = () =>
			JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
				terminalScrollbackLines?: number;
				taskTitleMaxChars?: number;
			};

		try {
			// Seed an empty config so the file exists even when no agent is
			// auto-selected on this machine.
			mkdirSync(join(tempHome, ".cline", "kanban"), { recursive: true });
			writeFileSync(join(tempHome, ".cline", "kanban", "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				// The documented defaults, and neither key materialized on disk.
				const initial = await loadRuntimeConfig(tempProject);
				expect(initial.terminalScrollbackLines).toBe(10_000);
				expect(initial.taskTitleMaxChars).toBe(80);
				expect(readPayload().terminalScrollbackLines).toBeUndefined();
				expect(readPayload().taskTitleMaxChars).toBeUndefined();

				const updated = await updateRuntimeConfig(tempProject, {
					terminalScrollbackLines: 40_000,
					taskTitleMaxChars: 120,
				});
				expect(updated.terminalScrollbackLines).toBe(40_000);
				expect(updated.taskTitleMaxChars).toBe(120);
				expect(readPayload().terminalScrollbackLines).toBe(40_000);
				expect(readPayload().taskTitleMaxChars).toBe(120);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.terminalScrollbackLines).toBe(40_000);
				expect(reloaded.taskTitleMaxChars).toBe(120);

				// Both clamp to their supported window instead of taking any number.
				const clampedHigh = await updateRuntimeConfig(tempProject, {
					terminalScrollbackLines: 10_000_000,
					taskTitleMaxChars: 5_000,
				});
				expect(clampedHigh.terminalScrollbackLines).toBe(200_000);
				expect(clampedHigh.taskTitleMaxChars).toBe(200);
				const clampedLow = await updateRuntimeConfig(tempProject, {
					terminalScrollbackLines: 1,
					taskTitleMaxChars: 1,
				});
				expect(clampedLow.terminalScrollbackLines).toBe(1_000);
				expect(clampedLow.taskTitleMaxChars).toBe(40);

				// Back to the defaults drops both keys again.
				await updateRuntimeConfig(tempProject, {
					terminalScrollbackLines: 10_000,
					taskTitleMaxChars: 80,
				});
				expect(readPayload().terminalScrollbackLines).toBeUndefined();
				expect(readPayload().taskTitleMaxChars).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("round-trips and clamps the transcript retention window", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-retention-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-retention-");
		const readPayload = () =>
			JSON.parse(readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8")) as {
				transcriptRetentionDays?: number;
			};

		try {
			// Seed an empty config so the file exists even when no agent is
			// auto-selected on this machine.
			mkdirSync(join(tempHome, ".cline", "kanban"), { recursive: true });
			writeFileSync(join(tempHome, ".cline", "kanban", "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				// The default is "keep forever", and it is not materialized on disk.
				const initial = await loadRuntimeConfig(tempProject);
				expect(initial.transcriptRetentionDays).toBe(0);
				expect(readPayload().transcriptRetentionDays).toBeUndefined();

				const updated = await updateRuntimeConfig(tempProject, { transcriptRetentionDays: 30 });
				expect(updated.transcriptRetentionDays).toBe(30);
				expect(readPayload().transcriptRetentionDays).toBe(30);
				expect((await loadRuntimeConfig(tempProject)).transcriptRetentionDays).toBe(30);

				// Clamped to the supported window in both directions.
				expect(
					(await updateRuntimeConfig(tempProject, { transcriptRetentionDays: 99_999 })).transcriptRetentionDays,
				).toBe(3650);
				expect(
					(await updateRuntimeConfig(tempProject, { transcriptRetentionDays: -12 })).transcriptRetentionDays,
				).toBe(0);
				// A stale value on disk is clamped on read too, not just on save.
				writeFileSync(
					join(tempHome, ".cline", "kanban", "config.json"),
					JSON.stringify({ transcriptRetentionDays: 1_000_000 }),
					"utf8",
				);
				expect((await loadRuntimeConfig(tempProject)).transcriptRetentionDays).toBe(3650);
				// Returning to the default drops the key again.
				await updateRuntimeConfig(tempProject, { transcriptRetentionDays: 0 });
				expect(readPayload().transcriptRetentionDays).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});
});

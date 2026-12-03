// The project-scope config split: tracked policy vs local state vs global
// secrets.
//
// Three files are involved and each has exactly one writer:
//   - `kanban.project.json`  tracked, hand-authored policy; the runtime only reads it
//   - `.cline/kanban/config.json` gitignored local state; the runtime rewrites it
//   - `~/.cline/kanban/config.json` instance-wide settings and webhook secrets
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRuntimeConfig, updateRuntimeConfig } from "../../../src/config/runtime-config";
import { createTempDir } from "../../utilities/temp-dir";
import { withTemporaryHome } from "../../utilities/temporary-home";

interface WebhookPayload {
	id: string;
	url: string;
	events: string[];
	secret: string | null;
}

interface ProjectConfigPayload {
	shortcuts?: Array<{ label: string; command: string; icon?: string }>;
	taskDefaults?: Record<string, unknown> | null;
	worktreeSetup?: Record<string, unknown> | null;
	webhooks?: WebhookPayload[];
}

function writeJson(path: string, payload: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(payload, null, 2), "utf8");
}

interface ConfigSandbox {
	home: string;
	project: string;
	globalConfigPath: string;
	projectConfigPath: string;
	policyConfigPath: string;
	readGlobal: () => { webhooks?: WebhookPayload[]; selectedAgentId?: string };
	readProject: () => ProjectConfigPayload;
	readPolicy: () => string;
}

const cleanups: Array<() => void> = [];

function createConfigSandbox(name: string): ConfigSandbox {
	const { path: home, cleanup: cleanupHome } = createTempDir(`kanban-home-${name}-`);
	const { path: project, cleanup: cleanupProject } = createTempDir(`kanban-project-${name}-`);
	cleanups.push(cleanupProject, cleanupHome);
	const globalConfigPath = join(home, ".cline", "kanban", "config.json");
	const projectConfigPath = join(project, ".cline", "kanban", "config.json");
	const policyConfigPath = join(project, "kanban.project.json");
	return {
		home,
		project,
		globalConfigPath,
		projectConfigPath,
		policyConfigPath,
		readGlobal: () => JSON.parse(readFileSync(globalConfigPath, "utf8")) as { webhooks?: WebhookPayload[] },
		readProject: () => JSON.parse(readFileSync(projectConfigPath, "utf8")) as ProjectConfigPayload,
		readPolicy: () => readFileSync(policyConfigPath, "utf8"),
	};
}

/** An empty global config keeps `loadRuntimeConfig` from auto-selecting an agent. */
function seedGlobalConfig(sandbox: ConfigSandbox, payload: Record<string, unknown> = {}): void {
	writeJson(sandbox.globalConfigPath, { selectedAgentId: "cline", ...payload });
}

afterEach(() => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

describe("legacy project webhooks", { concurrent: false }, () => {
	it("moves them into the global config once and never logs a secret", async () => {
		const sandbox = createConfigSandbox("config-migrate-webhooks");
		seedGlobalConfig(sandbox);
		writeJson(sandbox.projectConfigPath, {
			shortcuts: [{ label: "Run", command: "pnpm run dev", icon: "play" }],
			webhooks: [
				{ id: "slack", url: "https://hooks.example.test/abc", events: ["task.completed"], secret: "s3cret" },
				{ id: "ci", url: "https://ci.example.test/hook", events: [], secret: null },
			],
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await withTemporaryHome(sandbox.home, async () => {
			const state = await loadRuntimeConfig(sandbox.project);
			expect(state.webhooks.map((endpoint) => endpoint.id)).toEqual(["slack", "ci"]);
			expect(state.webhooks.find((endpoint) => endpoint.id === "slack")?.secret).toBe("s3cret");

			// The endpoints (and the secret) now live in the global config.
			expect(sandbox.readGlobal().webhooks).toEqual(state.webhooks);
			// The repo file keeps its shortcuts but loses the endpoints entirely.
			expect(sandbox.readProject()).toEqual({
				shortcuts: [{ label: "Run", command: "pnpm run dev", icon: "play" }],
			});
			expect(readFileSync(sandbox.projectConfigPath, "utf8")).not.toContain("s3cret");

			// Only endpoint ids are logged: a URL can embed a token and a secret is
			// never loggable.
			expect(warn).toHaveBeenCalledTimes(1);
			const logged = String(warn.mock.calls[0]?.[0] ?? "");
			expect(logged).toContain("slack");
			expect(logged).not.toContain("s3cret");
			expect(logged).not.toContain("hooks.example.test");

			// Idempotent: the second read has nothing left to migrate, so it neither
			// logs again nor rewrites either file.
			const globalAfterFirstRead = readFileSync(sandbox.globalConfigPath, "utf8");
			const projectAfterFirstRead = readFileSync(sandbox.projectConfigPath, "utf8");
			const reloaded = await loadRuntimeConfig(sandbox.project);
			expect(reloaded.webhooks).toEqual(state.webhooks);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(readFileSync(sandbox.globalConfigPath, "utf8")).toBe(globalAfterFirstRead);
			expect(readFileSync(sandbox.projectConfigPath, "utf8")).toBe(projectAfterFirstRead);
		});
	});

	it("merges into existing global endpoints by id without losing any", async () => {
		const sandbox = createConfigSandbox("config-migrate-webhooks-merge");
		seedGlobalConfig(sandbox, {
			webhooks: [
				{ id: "slack", url: "https://old.example.test/hook", events: [], secret: "old-secret" },
				{ id: "ops", url: "https://ops.example.test/hook", events: [], secret: null },
			],
		});
		writeJson(sandbox.projectConfigPath, {
			webhooks: [
				{ id: "slack", url: "https://new.example.test/hook", events: ["task.moved"], secret: "new-secret" },
				{ id: "ci", url: "https://ci.example.test/hook", events: [], secret: null },
			],
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await withTemporaryHome(sandbox.home, async () => {
			const state = await loadRuntimeConfig(sandbox.project);
			// Global order is preserved, the project entry wins for a shared id, and
			// project-only endpoints are appended.
			expect(state.webhooks.map((endpoint) => endpoint.id)).toEqual(["slack", "ops", "ci"]);
			expect(state.webhooks.find((endpoint) => endpoint.id === "slack")).toEqual({
				id: "slack",
				url: "https://new.example.test/hook",
				events: ["task.moved"],
				secret: "new-secret",
			});
			expect(sandbox.readGlobal().webhooks?.map((endpoint) => endpoint.id)).toEqual(["slack", "ops", "ci"]);
			// Nothing is left behind in the repo file, so it is removed entirely.
			expect(existsSync(sandbox.projectConfigPath)).toBe(false);
		});
	});
});

const POLICY_TASK_DEFAULTS = {
	autoReviewEnabled: true,
	autoReviewMode: "pr" as const,
	startInPlanMode: true,
	primaryStartAction: "start_and_open" as const,
	defaultBaseRef: "release",
};

const LOCAL_TASK_DEFAULTS = {
	autoReviewEnabled: false,
	autoReviewMode: "commit" as const,
	startInPlanMode: false,
	primaryStartAction: "start" as const,
	defaultBaseRef: "local-branch",
};

const POLICY_WORKTREE_SETUP = { command: "cargo fetch", continueOnError: true };

describe("tracked project policy", { concurrent: false }, () => {
	it("uses the policy file when only the policy sets a value", async () => {
		const sandbox = createConfigSandbox("config-policy-only");
		seedGlobalConfig(sandbox);
		writeJson(sandbox.policyConfigPath, {
			taskDefaults: POLICY_TASK_DEFAULTS,
			worktreeSetup: POLICY_WORKTREE_SETUP,
		});

		await withTemporaryHome(sandbox.home, async () => {
			const state = await loadRuntimeConfig(sandbox.project);
			expect(state.projectPolicyConfigPath).toBe(sandbox.policyConfigPath);
			expect(state.taskDefaults).toEqual(POLICY_TASK_DEFAULTS);
			expect(state.taskDefaultsSource).toBe("policy");
			expect(state.worktreeSetup?.command).toBe("cargo fetch");
			expect(state.worktreeSetupSource).toBe("policy");
			// Reading a policy file never writes local state.
			expect(existsSync(sandbox.projectConfigPath)).toBe(false);
		});
	});

	it("uses the local file when only the local file sets a value", async () => {
		const sandbox = createConfigSandbox("config-policy-local-only");
		seedGlobalConfig(sandbox);
		writeJson(sandbox.projectConfigPath, { taskDefaults: LOCAL_TASK_DEFAULTS });

		await withTemporaryHome(sandbox.home, async () => {
			const state = await loadRuntimeConfig(sandbox.project);
			expect(state.taskDefaults).toEqual(LOCAL_TASK_DEFAULTS);
			expect(state.taskDefaultsSource).toBe("local");
			expect(state.worktreeSetup).toBeNull();
			expect(state.worktreeSetupSource).toBeNull();
		});
	});

	it("lets the local file win when both set a value", async () => {
		const sandbox = createConfigSandbox("config-policy-both");
		seedGlobalConfig(sandbox);
		writeJson(sandbox.policyConfigPath, {
			taskDefaults: POLICY_TASK_DEFAULTS,
			worktreeSetup: POLICY_WORKTREE_SETUP,
		});
		writeJson(sandbox.projectConfigPath, { taskDefaults: LOCAL_TASK_DEFAULTS });

		await withTemporaryHome(sandbox.home, async () => {
			const state = await loadRuntimeConfig(sandbox.project);
			expect(state.taskDefaults).toEqual(LOCAL_TASK_DEFAULTS);
			expect(state.taskDefaultsSource).toBe("local");
			// The untouched setting still comes from the policy.
			expect(state.worktreeSetup?.command).toBe("cargo fetch");
			expect(state.worktreeSetupSource).toBe("policy");
		});
	});

	it("behaves like today when neither file sets a value", async () => {
		const sandbox = createConfigSandbox("config-policy-none");
		seedGlobalConfig(sandbox);

		await withTemporaryHome(sandbox.home, async () => {
			const state = await loadRuntimeConfig(sandbox.project);
			// `null` is what keeps the web UI's one-time localStorage migration alive.
			expect(state.taskDefaults).toBeNull();
			expect(state.taskDefaultsSource).toBeNull();
			expect(state.worktreeSetup).toBeNull();
			expect(state.worktreeSetupSource).toBeNull();

			// An unreadable policy file must degrade the same way, not throw.
			writeFileSync(sandbox.policyConfigPath, "{ not json", "utf8");
			const afterBrokenPolicy = await loadRuntimeConfig(sandbox.project);
			expect(afterBrokenPolicy.taskDefaults).toBeNull();
			expect(afterBrokenPolicy.taskDefaultsSource).toBeNull();
		});
	});
});

describe("settings saves never write the policy file", { concurrent: false }, () => {
	it("saves shortcuts and local overrides without touching policy bytes", async () => {
		const sandbox = createConfigSandbox("config-policy-save");
		seedGlobalConfig(sandbox);
		writeJson(sandbox.policyConfigPath, {
			taskDefaults: POLICY_TASK_DEFAULTS,
			worktreeSetup: POLICY_WORKTREE_SETUP,
		});
		const policyBytesBefore = sandbox.readPolicy();

		await withTemporaryHome(sandbox.home, async () => {
			// A shortcuts-only save writes the local file and leaves the policy alone.
			const withShortcut = await updateRuntimeConfig(sandbox.project, {
				shortcuts: [{ label: "Run", command: "pnpm run dev", icon: "play" }],
			});
			expect(sandbox.readPolicy()).toBe(policyBytesBefore);
			expect(sandbox.readProject().shortcuts).toEqual([{ label: "Run", command: "pnpm run dev", icon: "play" }]);
			// The policy value is NOT copied into local state by that save.
			expect(sandbox.readProject().taskDefaults).toBeUndefined();
			expect(withShortcut.taskDefaults).toEqual(POLICY_TASK_DEFAULTS);
			expect(withShortcut.taskDefaultsSource).toBe("policy");

			// An explicit task-defaults save becomes a local override.
			const withDefaults = await updateRuntimeConfig(sandbox.project, {
				taskDefaults: LOCAL_TASK_DEFAULTS,
			});
			expect(sandbox.readPolicy()).toBe(policyBytesBefore);
			expect(sandbox.readProject().taskDefaults).toEqual(LOCAL_TASK_DEFAULTS);
			expect(withDefaults.taskDefaultsSource).toBe("local");

			// Clearing the override falls back to the policy value again.
			const cleared = await updateRuntimeConfig(sandbox.project, { taskDefaults: null });
			expect(sandbox.readPolicy()).toBe(policyBytesBefore);
			expect(sandbox.readProject().taskDefaults).toBeUndefined();
			expect(cleared.taskDefaults).toEqual(POLICY_TASK_DEFAULTS);
			expect(cleared.taskDefaultsSource).toBe("policy");
			// The shortcuts written earlier survive every one of those saves.
			expect(sandbox.readProject().shortcuts).toEqual([{ label: "Run", command: "pnpm run dev", icon: "play" }]);
		});
	});

	it("writes webhooks to the global config and leaves both project files alone", async () => {
		const sandbox = createConfigSandbox("config-policy-save-webhooks");
		seedGlobalConfig(sandbox);
		writeJson(sandbox.policyConfigPath, { taskDefaults: POLICY_TASK_DEFAULTS });
		const policyBytesBefore = sandbox.readPolicy();

		await withTemporaryHome(sandbox.home, async () => {
			await updateRuntimeConfig(sandbox.project, {
				webhooks: [{ id: "slack", url: "https://hooks.example.test/abc", events: [], secret: "s3cret" }],
			});
			expect(sandbox.readPolicy()).toBe(policyBytesBefore);
			expect(existsSync(sandbox.projectConfigPath)).toBe(false);
			expect(sandbox.readGlobal().webhooks?.map((endpoint) => endpoint.id)).toEqual(["slack"]);
			expect(readFileSync(sandbox.globalConfigPath, "utf8")).toContain("s3cret");
		});
	});
});

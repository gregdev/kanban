// Persists Kanban-owned runtime preferences on disk.
// This module should store Kanban settings such as selected agents,
// shortcuts, and prompt templates, not SDK-owned Cline secrets or OAuth data.
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { getRuntimeAgentCatalogEntry, isRuntimeAgentLaunchSupported } from "../core/agent-catalog";
import { areAllowedHostsEqual, normalizeAllowedHosts } from "../core/allowed-hosts";
import {
	DEFAULT_AGENT_COMMAND_TIMEOUT_SEC,
	DEFAULT_MAX_CONCURRENT_TASK_SESSIONS,
	DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS,
	DEFAULT_TERMINAL_SCROLLBACK_LINES,
	DEFAULT_TRANSCRIPT_RETENTION_DAYS,
	MAX_AGENT_COMMAND_TIMEOUT_SEC,
	MAX_MAX_CONCURRENT_TASK_SESSIONS,
	MAX_QUEUED_TASK_START_MAX_AGE_HOURS,
	MAX_TERMINAL_SCROLLBACK_LINES,
	MAX_TRANSCRIPT_RETENTION_DAYS,
	MIN_AGENT_COMMAND_TIMEOUT_SEC,
	MIN_MAX_CONCURRENT_TASK_SESSIONS,
	MIN_QUEUED_TASK_START_MAX_AGE_HOURS,
	MIN_TERMINAL_SCROLLBACK_LINES,
	MIN_TRANSCRIPT_RETENTION_DAYS,
	type RuntimeAgentId,
	type RuntimeProjectShortcut,
} from "../core/api-contract";
import {
	DEFAULT_TASK_TITLE_MAX_CHARS,
	normalizeTaskTitleMaxChars,
	setConfiguredTaskTitleMaxChars,
} from "../core/task-title";
import {
	areRuntimeClineContextCompactionConfigsEqual,
	normalizeRuntimeClineContextCompactionConfig,
	type RuntimeClineContextCompactionConfig,
	type RuntimeClineContextCompactionConfigPatch,
	toPersistedRuntimeClineContextCompactionConfig,
} from "../core/context-compaction-config";
import {
	areRuntimeTaskDefaultsEqual,
	type RuntimeTaskDefaults,
	normalizeRuntimeTaskDefaults,
} from "../core/task-defaults";
import {
	normalizeRuntimeProjectPolicy,
	resolveProjectSettingOverlay,
	type RuntimeConfigSettingSource,
	type RuntimeProjectPolicy,
} from "../core/project-policy";
import {
	areRuntimeWebhookEndpointsEqual,
	type RuntimeWebhookEndpoint,
	normalizeRuntimeWebhookEndpoints,
} from "../core/webhooks";
import {
	areRuntimeWorktreeSetupsEqual,
	type RuntimeWorktreeSetup,
	normalizeRuntimeWorktreeSetup,
} from "../core/worktree-setup";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { detectInstalledCommands } from "../terminal/agent-registry";
import {
	areAgentEnvValuesEqual,
	areAgentPathPrependValuesEqual,
	clearAgentRuntimeEnvConfigCache,
	normalizeAgentEnv,
	normalizeAgentPathPrepend,
} from "./agent-runtime-env";
import {
	getRuntimeGlobalConfigPath,
	getRuntimeProjectConfigPath,
	getRuntimeProjectPolicyConfigPath,
} from "./runtime-paths";
import { areRuntimeProjectShortcutsEqual } from "./shortcut-utils";

export type { RuntimeConfigSettingSource } from "../core/project-policy";

export {
	getRuntimeGlobalConfigPath,
	getRuntimeProjectConfigPath,
	getRuntimeProjectPolicyConfigPath,
} from "./runtime-paths";

interface RuntimeGlobalConfigFileShape {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string;
	agentAutonomousModeEnabled?: boolean;
	agentCommandTimeoutSec?: number;
	readyForReviewNotificationsEnabled?: boolean;
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	agentEnv?: Record<string, string>;
	agentPathPrepend?: string[];
	/**
	 * Extra `Host`/`Origin` values the runtime accepts, on top of its own bind
	 * endpoint. Same syntax as `KANBAN_ALLOWED_HOSTS` (`host`, `host:port`,
	 * `*.example.com`, `scheme://host`). Only meaningful when the process is
	 * reachable solely through a trusted reverse proxy or tunnel, because the
	 * `Host` header itself is client-controlled.
	 */
	allowedHosts?: string[];
	/**
	 * When true, Kanban resumes tasks that were running when the previous runtime
	 * process died. This consumes model tokens for every resumed turn, so it stays
	 * opt-in and is bounded per startup.
	 */
	autoResumeInterruptedTasks?: boolean;
	/**
	 * When true, an auto-started linked dependent gets a short harness note that
	 * points at the prerequisite task and its commit. Defaults to on; the note is
	 * only sent for this kickoff and never written back to the board card.
	 */
	dependencyHandoffContextEnabled?: boolean;
	/**
	 * Global off switch for linked-task auto-start. Defaults to on; when off, an
	 * unblocked backlog dependent stays in backlog instead of being started.
	 */
	linkedTaskAutostartEnabled?: boolean;
	/**
	 * Keep the task worktree (and the commit it points at) when its card moves to
	 * Done. Off by default, which is the historical delete-on-Done behaviour.
	 */
	keepTaskWorktreesOnDone?: boolean;
	/**
	 * Global cap on simultaneously running agent sessions, counted across every
	 * workspace. `0` (the default) means unlimited.
	 */
	maxConcurrentTaskSessions?: number;
	/**
	 * How long a queued "start when a slot frees" entry stays valid. The queue is
	 * user intent for *now*, so a stale entry must not spawn an agent later.
	 */
	queuedTaskStartMaxAgeHours?: number;
	/**
	 * Scrollback lines kept by the server-side terminal mirror. Read when a
	 * mirror is constructed, so a change applies to sessions started afterwards.
	 */
	terminalScrollbackLines?: number;
	/** Longest title (characters) task-title derivation may produce. */
	taskTitleMaxChars?: number;
	/**
	 * Days to keep a Done task's Cline transcript. `0` (the default) keeps them
	 * forever, which is what every install had before this knob existed.
	 */
	transcriptRetentionDays?: number;
	/**
	 * SDK-side context compaction for native Cline sessions. Only overrides are
	 * persisted; absence means the defaults (enabled, `agentic`).
	 */
	clineContextCompaction?: RuntimeClineContextCompactionConfigPatch;
	/**
	 * Outbound webhook endpoints for this Kanban instance. They live here, not
	 * in a repository file, because an endpoint (and its signing secret) is a
	 * per-instance integration rather than project policy. Secrets are stored in
	 * plaintext, which is why the settings UI masks them and warns about it.
	 */
	webhooks?: RuntimeWebhookEndpoint[];
}

/**
 * The local, runtime-written project config (`.cline/kanban/config.json`).
 * Gitignored: the app writes it whenever a setting changes.
 *
 * Shared policy (new-task defaults, worktree setup) may also live in the
 * hand-authored `kanban.project.json`; this file overlays it.
 */
interface RuntimeProjectConfigFileShape {
	shortcuts?: RuntimeProjectShortcut[];
	/**
	 * Per-project new-task defaults. Absent until this machine stores them (the
	 * web UI seeds them once from the legacy localStorage values).
	 */
	taskDefaults?: RuntimeTaskDefaults;
	/**
	 * Command that runs once per task worktree creation. Absent/`null` keeps the
	 * historical prepare-only behaviour (plus the built-in pnpm default).
	 */
	worktreeSetup?: RuntimeWorktreeSetup | null;
	/**
	 * LEGACY. Webhooks used to live in this file; they are now instance-wide and
	 * stored in the global config. A project config that still carries them is
	 * migrated on read (see `migrateLegacyProjectWebhooks`).
	 */
	webhooks?: RuntimeWebhookEndpoint[];
}

export interface RuntimeConfigState {
	globalConfigPath: string;
	/**
	 * Path of the local runtime project config, or `null` outside a project
	 * scope. Gitignored; the app writes it.
	 */
	projectConfigPath: string | null;
	/**
	 * Path of the tracked, hand-authored project policy file, or `null` outside
	 * a project scope. The app never writes it.
	 */
	projectPolicyConfigPath: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	/** Timeout in seconds for a single native Cline `run_commands` invocation. */
	agentCommandTimeoutSec: number;
	readyForReviewNotificationsEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	commitPromptTemplateDefault: string;
	openPrPromptTemplateDefault: string;
	agentEnv: Record<string, string>;
	agentPathPrepend: string[];
	/**
	 * Extra `Host`/`Origin` values accepted by the request gate, in their
	 * canonical (lowercased, scheme-preserving) text form. Empty means only the
	 * runtime's own bind endpoint is accepted.
	 */
	allowedHosts: string[];
	autoResumeInterruptedTasks: boolean;
	/** Gates the harness handoff note for auto-started linked dependents. */
	dependencyHandoffContextEnabled: boolean;
	/** Global off switch for starting linked backlog dependents automatically. */
	linkedTaskAutostartEnabled: boolean;
	/** Keep the task worktree (and its commit) when a card moves to Done. */
	keepTaskWorktreesOnDone: boolean;
	/**
	 * Global cap on simultaneously running agent sessions across every
	 * workspace; `0` means unlimited.
	 */
	maxConcurrentTaskSessions: number;
	/** Max age (hours) of a queued backlog start before it is dropped. */
	queuedTaskStartMaxAgeHours: number;
	/**
	 * Scrollback lines kept by the server-side terminal mirror. Read when a
	 * session's mirror is constructed, so a change applies from the next start.
	 */
	terminalScrollbackLines: number;
	/** Longest title (characters) task-title derivation may produce. */
	taskTitleMaxChars: number;

	/**
	 * Days to keep a Done task's transcript before the runtime prunes it; `0`
	 * keeps everything forever.
	 */
	transcriptRetentionDays: number;
	/** SDK-side context compaction for native Cline task sessions. */
	clineContextCompaction: RuntimeClineContextCompactionConfig;
	/**
	 * Effective per-project new-task defaults, or `null` when neither the local
	 * config nor the tracked policy file sets them. Only the project scope
	 * carries them.
	 */
	taskDefaults: RuntimeTaskDefaults | null;
	/** Which file supplied {@link taskDefaults}; `null` means neither did. */
	taskDefaultsSource: RuntimeConfigSettingSource | null;
	/**
	 * Effective per-project worktree setup command. `null` means "no configured
	 * command": the built-in pnpm default may still apply. Only the project scope
	 * carries it.
	 */
	worktreeSetup: RuntimeWorktreeSetup | null;
	/** Which file supplied {@link worktreeSetup}; `null` means neither did. */
	worktreeSetupSource: RuntimeConfigSettingSource | null;
	/**
	 * Instance-wide outbound webhook endpoints. They are stored in the global
	 * config, so every project scope reports the same list.
	 */
	webhooks: RuntimeWebhookEndpoint[];
}

export interface RuntimeConfigUpdateInput {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string | null;
	agentAutonomousModeEnabled?: boolean;
	agentCommandTimeoutSec?: number;
	readyForReviewNotificationsEnabled?: boolean;
	shortcuts?: RuntimeProjectShortcut[];
	/**
	 * Full replacement of the project's new-task defaults. `null` drops the local
	 * override so a tracked policy value applies again; omit the key to keep what
	 * this machine already stores.
	 */
	taskDefaults?: RuntimeTaskDefaults | null;
	/**
	 * Full replacement of the project's worktree setup command. `null` drops the
	 * local override; omit the key to keep whatever is stored.
	 */
	worktreeSetup?: RuntimeWorktreeSetup | null;
	/**
	 * Full replacement of the instance-wide webhook endpoints (global config).
	 * Omit the key to keep whatever is stored.
	 */
	webhooks?: RuntimeWebhookEndpoint[];
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	agentEnv?: Record<string, string>;
	agentPathPrepend?: string[];
	/**
	 * Full replacement of the accepted `Host`/`Origin` allow-list (global
	 * config). Omit the key to keep what is stored; an empty list clears it.
	 */
	allowedHosts?: string[];
	autoResumeInterruptedTasks?: boolean;
	dependencyHandoffContextEnabled?: boolean;
	/** Global off switch for starting linked backlog dependents automatically. */
	linkedTaskAutostartEnabled?: boolean;
	/** Keep the task worktree (and its commit) when a card moves to Done. */
	keepTaskWorktreesOnDone?: boolean;
	/**
	 * Global cap on simultaneously running agent sessions across every
	 * workspace; `0` means unlimited.
	 */
	maxConcurrentTaskSessions?: number;
	/** Max age (hours) of a queued backlog start before it is dropped. */
	queuedTaskStartMaxAgeHours?: number;
	/**
	 * Scrollback lines kept by the server-side terminal mirror. Applies to
	 * sessions started after the save; running sessions keep their buffer.
	 */
	terminalScrollbackLines?: number;
	/** Longest title (characters) task-title derivation may produce. */
	taskTitleMaxChars?: number;
	/** Days to keep a Done task's transcript; `0` keeps everything forever. */
	transcriptRetentionDays?: number;
	/** Partial patch merged onto the current compaction settings. */
	clineContextCompaction?: RuntimeClineContextCompactionConfigPatch;
}

const DEFAULT_AGENT_ID: RuntimeAgentId = "cline";
const AUTO_SELECT_AGENT_PRIORITY: readonly RuntimeAgentId[] = ["claude", "codex", "droid", "kiro"];
const DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED = true;
const DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED = true;
const DEFAULT_AUTO_RESUME_INTERRUPTED_TASKS = false;
const DEFAULT_DEPENDENCY_HANDOFF_CONTEXT_ENABLED = true;
const DEFAULT_LINKED_TASK_AUTOSTART_ENABLED = true;
const DEFAULT_KEEP_TASK_WORKTREES_ON_DONE = false;
const DEFAULT_COMMIT_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, commit the working changes onto {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not edit files outside git workflows unless required for conflict resolution.
- Preserve any pre-existing user uncommitted changes in the base worktree.

Steps:
1. In the current task worktree, stage and create a commit for the pending task changes.
2. Find where {{base_ref}} is checked out:
   - Run: git worktree list --porcelain
   - If branch {{base_ref}} is checked out in path P, use that P.
   - If not checked out anywhere, use current worktree as P by checking out {{base_ref}} there.
3. In P, verify current branch is {{base_ref}}.
4. If P has uncommitted changes, stash them: git -C P stash push -u -m "kanban-pre-cherry-pick"
5. Cherry-pick the task commit into P. If this fails because .git/index.lock exists, wait briefly for any active git process to finish. If the lock remains and no git process is active, treat the lock as stale, remove it, and retry.
6. If cherry-pick conflicts, resolve carefully, preserving both the intended task changes and existing user edits.
7. If step 4 created a new stash entry, restore that stash with: git -C P stash pop <stash-ref>
8. If stash pop conflicts, resolve them while preserving pre-existing user edits.
9. Report:
   - Final commit hash
   - Final commit message
   - Whether stash was used
   - Whether conflicts were resolved
   - Any remaining manual follow-up needed`;
const DEFAULT_OPEN_PR_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, open a pull request against {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not modify the base worktree.
- Keep all PR preparation in the current task worktree.

Steps:
1. Ensure all intended changes are committed in the current task worktree.
2. If currently on detached HEAD, create a branch at the current commit in this worktree.
3. Push the branch to origin and set upstream.
4. Create a pull request with base {{base_ref}} and head as the pushed branch (use gh CLI if available).
5. If a pull request already exists for the same head and base, return that existing PR URL instead of creating a duplicate.
6. If PR creation is blocked, explain exactly why and provide the exact commands to complete it manually.
7. Report:
   - PR title: PR URL
   - Base branch
   - Head branch
   - Any follow-up needed`;

export function pickBestInstalledAgentIdFromDetected(detectedCommands: readonly string[]): RuntimeAgentId | null {
	const detected = new Set(detectedCommands);
	for (const agentId of AUTO_SELECT_AGENT_PRIORITY) {
		const catalogEntry = getRuntimeAgentCatalogEntry(agentId);
		const binary = catalogEntry?.binary ?? agentId;
		if (detected.has(binary) || detected.has(agentId)) {
			return agentId;
		}
	}
	return null;
}

function normalizeAgentId(agentId: RuntimeAgentId | string | null | undefined): RuntimeAgentId {
	if (
		(agentId === "claude" ||
			agentId === "codex" ||
			agentId === "gemini" ||
			agentId === "opencode" ||
			agentId === "droid" ||
			agentId === "kiro" ||
			agentId === "cline") &&
		isRuntimeAgentLaunchSupported(agentId)
	) {
		return agentId;
	}
	return DEFAULT_AGENT_ID;
}

function pickBestInstalledAgentId(): RuntimeAgentId | null {
	return pickBestInstalledAgentIdFromDetected(detectInstalledCommands());
}

function normalizeShortcut(shortcut: RuntimeProjectShortcut): RuntimeProjectShortcut | null {
	if (!shortcut || typeof shortcut !== "object") {
		return null;
	}

	const label = typeof shortcut.label === "string" ? shortcut.label.trim() : "";
	const command = typeof shortcut.command === "string" ? shortcut.command.trim() : "";
	const icon = typeof shortcut.icon === "string" ? shortcut.icon.trim() : "";

	if (!label || !command) {
		return null;
	}

	return {
		label,
		command,
		icon: icon || undefined,
	};
}

function normalizeShortcuts(shortcuts: RuntimeProjectShortcut[] | null | undefined): RuntimeProjectShortcut[] {
	if (!Array.isArray(shortcuts)) {
		return [];
	}
	const normalized: RuntimeProjectShortcut[] = [];
	for (const shortcut of shortcuts) {
		const parsed = normalizeShortcut(shortcut);
		if (parsed) {
			normalized.push(parsed);
		}
	}
	return normalized;
}

function normalizePromptTemplate(value: unknown, fallback: string): string {
	if (typeof value !== "string") {
		return fallback;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? value : fallback;
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") {
		return value;
	}
	return fallback;
}

function normalizeAgentCommandTimeoutSec(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_AGENT_COMMAND_TIMEOUT_SEC;
	}
	const rounded = Math.round(value);
	return Math.min(MAX_AGENT_COMMAND_TIMEOUT_SEC, Math.max(MIN_AGENT_COMMAND_TIMEOUT_SEC, rounded));
}

/**
 * Clamps the global session cap to the supported range. `0` is meaningful
 * (unlimited), so only a value that is not a number at all falls back to it.
 */
function normalizeMaxConcurrentTaskSessions(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_MAX_CONCURRENT_TASK_SESSIONS;
	}
	const rounded = Math.round(value);
	return Math.min(MAX_MAX_CONCURRENT_TASK_SESSIONS, Math.max(MIN_MAX_CONCURRENT_TASK_SESSIONS, rounded));
}

function normalizeQueuedTaskStartMaxAgeHours(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS;
	}
	const rounded = Math.round(value);
	return Math.min(MAX_QUEUED_TASK_START_MAX_AGE_HOURS, Math.max(MIN_QUEUED_TASK_START_MAX_AGE_HOURS, rounded));
}

/**
 * Clamps the terminal mirror's scrollback to the supported range. The ceiling is
 * bounded because every running session holds this buffer on the runtime host.
 */
function normalizeTerminalScrollbackLines(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_TERMINAL_SCROLLBACK_LINES;
	}
	const rounded = Math.round(value);
	return Math.min(MAX_TERMINAL_SCROLLBACK_LINES, Math.max(MIN_TERMINAL_SCROLLBACK_LINES, rounded));
}

/**
 * Clamps the transcript retention window. `0` is meaningful ("keep forever"),
 * so only a value that is not a number at all falls back to the default.
 */
export function normalizeTranscriptRetentionDays(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_TRANSCRIPT_RETENTION_DAYS;
	}
	const rounded = Math.round(value);
	return Math.min(MAX_TRANSCRIPT_RETENTION_DAYS, Math.max(MIN_TRANSCRIPT_RETENTION_DAYS, rounded));
}

function normalizeShortcutLabel(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : null;
}

function hasOwnKey<T extends object>(value: T | null, key: keyof T): boolean {
	if (!value) {
		return false;
	}
	return Object.hasOwn(value, key);
}

interface RuntimeConfigPaths {
	globalConfigPath: string;
	projectConfigPath: string | null;
	projectPolicyConfigPath: string | null;
}

function normalizePathForComparison(path: string): string {
	const normalized = resolve(path).replaceAll("\\", "/");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveRuntimeConfigPaths(cwd: string | null): RuntimeConfigPaths {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	if (cwd === null) {
		return {
			globalConfigPath,
			projectConfigPath: null,
			projectPolicyConfigPath: null,
		};
	}

	const normalizedCwd = normalizePathForComparison(cwd);
	const normalizedHome = normalizePathForComparison(homedir());
	if (normalizedCwd === normalizedHome) {
		return {
			globalConfigPath,
			projectConfigPath: null,
			projectPolicyConfigPath: null,
		};
	}

	return {
		globalConfigPath,
		projectConfigPath: getRuntimeProjectConfigPath(cwd),
		projectPolicyConfigPath: getRuntimeProjectPolicyConfigPath(cwd),
	};
}

function getRuntimeConfigLockRequests(cwd: string | null): LockRequest[] {
	const paths = resolveRuntimeConfigPaths(cwd);
	const requests: LockRequest[] = [
		{
			path: paths.globalConfigPath,
			type: "file",
		},
	];
	if (paths.projectConfigPath) {
		requests.push({
			path: paths.projectConfigPath,
			type: "file",
		});
	}
	return requests;
}

function toRuntimeConfigState({
	globalConfigPath,
	projectConfigPath,
	projectPolicyConfigPath,
	globalConfig,
	projectConfig,
	projectPolicy,
}: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	projectPolicyConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
	projectPolicy: RuntimeProjectPolicy | null;
}): RuntimeConfigState {
	// Title derivation also runs in synchronous, browser-safe code (the board
	// schema transform), so the effective cap is published to `task-title` here.
	// Every config read therefore refreshes it, including the startup read that
	// happens before the first board parse.
	const taskTitleMaxChars = normalizeTaskTitleMaxChars(globalConfig?.taskTitleMaxChars);
	setConfiguredTaskTitleMaxChars(taskTitleMaxChars);
	// Shared policy provides the default; this machine's local file overlays it.
	const taskDefaultsSetting = resolveProjectSettingOverlay({
		local: projectConfig?.taskDefaults ?? null,
		policy: projectPolicy?.taskDefaults ?? null,
	});
	const worktreeSetupSetting = resolveProjectSettingOverlay({
		local: projectConfig?.worktreeSetup ?? null,
		policy: projectPolicy?.worktreeSetup ?? null,
	});
	return {
		globalConfigPath,
		projectConfigPath,
		projectPolicyConfigPath,
		selectedAgentId: normalizeAgentId(globalConfig?.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(globalConfig?.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			globalConfig?.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		agentCommandTimeoutSec: normalizeAgentCommandTimeoutSec(globalConfig?.agentCommandTimeoutSec),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			globalConfig?.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		shortcuts: normalizeShortcuts(projectConfig?.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(globalConfig?.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(
			globalConfig?.openPrPromptTemplate,
			DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		agentEnv: normalizeAgentEnv(globalConfig?.agentEnv),
		agentPathPrepend: normalizeAgentPathPrepend(globalConfig?.agentPathPrepend),
		allowedHosts: normalizeAllowedHosts(globalConfig?.allowedHosts),
		autoResumeInterruptedTasks: normalizeBoolean(
			globalConfig?.autoResumeInterruptedTasks,
			DEFAULT_AUTO_RESUME_INTERRUPTED_TASKS,
		),
		dependencyHandoffContextEnabled: normalizeBoolean(
			globalConfig?.dependencyHandoffContextEnabled,
			DEFAULT_DEPENDENCY_HANDOFF_CONTEXT_ENABLED,
		),
		linkedTaskAutostartEnabled: normalizeBoolean(
			globalConfig?.linkedTaskAutostartEnabled,
			DEFAULT_LINKED_TASK_AUTOSTART_ENABLED,
		),
		keepTaskWorktreesOnDone: normalizeBoolean(
			globalConfig?.keepTaskWorktreesOnDone,
			DEFAULT_KEEP_TASK_WORKTREES_ON_DONE,
		),
		maxConcurrentTaskSessions: normalizeMaxConcurrentTaskSessions(globalConfig?.maxConcurrentTaskSessions),
		queuedTaskStartMaxAgeHours: normalizeQueuedTaskStartMaxAgeHours(globalConfig?.queuedTaskStartMaxAgeHours),
		terminalScrollbackLines: normalizeTerminalScrollbackLines(globalConfig?.terminalScrollbackLines),
		taskTitleMaxChars: normalizeTaskTitleMaxChars(globalConfig?.taskTitleMaxChars),
		transcriptRetentionDays: normalizeTranscriptRetentionDays(globalConfig?.transcriptRetentionDays),
		clineContextCompaction: normalizeRuntimeClineContextCompactionConfig(globalConfig?.clineContextCompaction),
		// `null` keeps "nothing has configured task defaults yet" visible to the
		// client, which is what drives the one-time localStorage migration.
		taskDefaults: taskDefaultsSetting.value,
		taskDefaultsSource: taskDefaultsSetting.source,
		worktreeSetup: worktreeSetupSetting.value,
		worktreeSetupSource: worktreeSetupSetting.source,
		// Instance-wide integrations, so they come from the global config.
		webhooks: normalizeRuntimeWebhookEndpoints(globalConfig?.webhooks),
	};
}

async function readRuntimeConfigFile<T>(configPath: string): Promise<T | null> {
	try {
		const raw = await readFile(configPath, "utf8");
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

async function writeRuntimeGlobalConfigFile(
	configPath: string,
	config: {
		selectedAgentId?: RuntimeAgentId;
		selectedShortcutLabel?: string | null;
		agentAutonomousModeEnabled?: boolean;
		agentCommandTimeoutSec?: number;
		readyForReviewNotificationsEnabled?: boolean;
		commitPromptTemplate?: string;
		openPrPromptTemplate?: string;
		agentEnv?: Record<string, string>;
		agentPathPrepend?: string[];
		/**
		 * `undefined` preserves whatever the file already stores; an empty list
		 * removes the key.
		 */
		allowedHosts?: string[];
		autoResumeInterruptedTasks?: boolean;
		dependencyHandoffContextEnabled?: boolean;
		linkedTaskAutostartEnabled?: boolean;
		keepTaskWorktreesOnDone?: boolean;
		maxConcurrentTaskSessions?: number;
		queuedTaskStartMaxAgeHours?: number;
		terminalScrollbackLines?: number;
		taskTitleMaxChars?: number;
		transcriptRetentionDays?: number;
		clineContextCompaction?: RuntimeClineContextCompactionConfig;
		/**
		 * `undefined` preserves whatever the file already stores; an empty list
		 * removes the key. Endpoints are instance-wide, so this is their home.
		 */
		webhooks?: RuntimeWebhookEndpoint[];
	},
): Promise<void> {
	const existing = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(configPath);
	const selectedAgentId = config.selectedAgentId === undefined ? undefined : normalizeAgentId(config.selectedAgentId);
	const existingSelectedAgentId = hasOwnKey(existing, "selectedAgentId")
		? normalizeAgentId(existing?.selectedAgentId)
		: undefined;
	const selectedShortcutLabel =
		config.selectedShortcutLabel === undefined ? undefined : normalizeShortcutLabel(config.selectedShortcutLabel);
	const existingSelectedShortcutLabel = hasOwnKey(existing, "selectedShortcutLabel")
		? normalizeShortcutLabel(existing?.selectedShortcutLabel)
		: undefined;
	const agentAutonomousModeEnabled =
		config.agentAutonomousModeEnabled === undefined
			? DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
			: normalizeBoolean(config.agentAutonomousModeEnabled, DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED);
	const existingAgentCommandTimeoutSec = hasOwnKey(existing, "agentCommandTimeoutSec")
		? normalizeAgentCommandTimeoutSec(existing?.agentCommandTimeoutSec)
		: DEFAULT_AGENT_COMMAND_TIMEOUT_SEC;
	const agentCommandTimeoutSec =
		config.agentCommandTimeoutSec === undefined
			? existingAgentCommandTimeoutSec
			: normalizeAgentCommandTimeoutSec(config.agentCommandTimeoutSec);
	const readyForReviewNotificationsEnabled =
		config.readyForReviewNotificationsEnabled === undefined
			? DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
			: normalizeBoolean(config.readyForReviewNotificationsEnabled, DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED);
	const autoResumeInterruptedTasks =
		config.autoResumeInterruptedTasks === undefined
			? normalizeBoolean(existing?.autoResumeInterruptedTasks, DEFAULT_AUTO_RESUME_INTERRUPTED_TASKS)
			: normalizeBoolean(config.autoResumeInterruptedTasks, DEFAULT_AUTO_RESUME_INTERRUPTED_TASKS);
	const dependencyHandoffContextEnabled =
		config.dependencyHandoffContextEnabled === undefined
			? normalizeBoolean(existing?.dependencyHandoffContextEnabled, DEFAULT_DEPENDENCY_HANDOFF_CONTEXT_ENABLED)
			: normalizeBoolean(config.dependencyHandoffContextEnabled, DEFAULT_DEPENDENCY_HANDOFF_CONTEXT_ENABLED);
	const linkedTaskAutostartEnabled =
		config.linkedTaskAutostartEnabled === undefined
			? normalizeBoolean(existing?.linkedTaskAutostartEnabled, DEFAULT_LINKED_TASK_AUTOSTART_ENABLED)
			: normalizeBoolean(config.linkedTaskAutostartEnabled, DEFAULT_LINKED_TASK_AUTOSTART_ENABLED);
	const keepTaskWorktreesOnDone =
		config.keepTaskWorktreesOnDone === undefined
			? normalizeBoolean(existing?.keepTaskWorktreesOnDone, DEFAULT_KEEP_TASK_WORKTREES_ON_DONE)
			: normalizeBoolean(config.keepTaskWorktreesOnDone, DEFAULT_KEEP_TASK_WORKTREES_ON_DONE);
	const existingMaxConcurrentTaskSessions = hasOwnKey(existing, "maxConcurrentTaskSessions")
		? normalizeMaxConcurrentTaskSessions(existing?.maxConcurrentTaskSessions)
		: DEFAULT_MAX_CONCURRENT_TASK_SESSIONS;
	const maxConcurrentTaskSessions =
		config.maxConcurrentTaskSessions === undefined
			? existingMaxConcurrentTaskSessions
			: normalizeMaxConcurrentTaskSessions(config.maxConcurrentTaskSessions);
	const existingQueuedTaskStartMaxAgeHours = hasOwnKey(existing, "queuedTaskStartMaxAgeHours")
		? normalizeQueuedTaskStartMaxAgeHours(existing?.queuedTaskStartMaxAgeHours)
		: DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS;
	const queuedTaskStartMaxAgeHours =
		config.queuedTaskStartMaxAgeHours === undefined
			? existingQueuedTaskStartMaxAgeHours
			: normalizeQueuedTaskStartMaxAgeHours(config.queuedTaskStartMaxAgeHours);
	const existingTerminalScrollbackLines = hasOwnKey(existing, "terminalScrollbackLines")
		? normalizeTerminalScrollbackLines(existing?.terminalScrollbackLines)
		: DEFAULT_TERMINAL_SCROLLBACK_LINES;
	const terminalScrollbackLines =
		config.terminalScrollbackLines === undefined
			? existingTerminalScrollbackLines
			: normalizeTerminalScrollbackLines(config.terminalScrollbackLines);
	const existingTaskTitleMaxChars = hasOwnKey(existing, "taskTitleMaxChars")
		? normalizeTaskTitleMaxChars(existing?.taskTitleMaxChars)
		: DEFAULT_TASK_TITLE_MAX_CHARS;
	const taskTitleMaxChars =
		config.taskTitleMaxChars === undefined
			? existingTaskTitleMaxChars
			: normalizeTaskTitleMaxChars(config.taskTitleMaxChars);
	const existingTranscriptRetentionDays = hasOwnKey(existing, "transcriptRetentionDays")
		? normalizeTranscriptRetentionDays(existing?.transcriptRetentionDays)
		: DEFAULT_TRANSCRIPT_RETENTION_DAYS;
	const transcriptRetentionDays =
		config.transcriptRetentionDays === undefined
			? existingTranscriptRetentionDays
			: normalizeTranscriptRetentionDays(config.transcriptRetentionDays);
	const commitPromptTemplate =
		config.commitPromptTemplate === undefined
			? DEFAULT_COMMIT_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE);
	const openPrPromptTemplate =
		config.openPrPromptTemplate === undefined
			? DEFAULT_OPEN_PR_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE);
	// Compaction is a nested patch: an omitted config preserves whatever is on
	// disk, and normalization fills the fields the stored patch leaves out.
	const clineContextCompaction =
		config.clineContextCompaction === undefined
			? normalizeRuntimeClineContextCompactionConfig(existing?.clineContextCompaction)
			: normalizeRuntimeClineContextCompactionConfig(config.clineContextCompaction);

	const payload: RuntimeGlobalConfigFileShape = {};
	if (selectedAgentId !== undefined) {
		if (hasOwnKey(existing, "selectedAgentId") || selectedAgentId !== DEFAULT_AGENT_ID) {
			payload.selectedAgentId = selectedAgentId;
		}
	} else if (existingSelectedAgentId !== undefined) {
		payload.selectedAgentId = existingSelectedAgentId;
	}
	if (selectedShortcutLabel !== undefined) {
		if (selectedShortcutLabel) {
			payload.selectedShortcutLabel = selectedShortcutLabel;
		}
	} else if (existingSelectedShortcutLabel) {
		payload.selectedShortcutLabel = existingSelectedShortcutLabel;
	}
	if (
		hasOwnKey(existing, "agentAutonomousModeEnabled") ||
		agentAutonomousModeEnabled !== DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
	) {
		payload.agentAutonomousModeEnabled = agentAutonomousModeEnabled;
	}
	// Only persist non-default timeouts so the default never materializes in config.
	if (agentCommandTimeoutSec !== DEFAULT_AGENT_COMMAND_TIMEOUT_SEC) {
		payload.agentCommandTimeoutSec = agentCommandTimeoutSec;
	}
	if (
		hasOwnKey(existing, "readyForReviewNotificationsEnabled") ||
		readyForReviewNotificationsEnabled !== DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
	) {
		payload.readyForReviewNotificationsEnabled = readyForReviewNotificationsEnabled;
	}
	if (
		hasOwnKey(existing, "autoResumeInterruptedTasks") ||
		autoResumeInterruptedTasks !== DEFAULT_AUTO_RESUME_INTERRUPTED_TASKS
	) {
		payload.autoResumeInterruptedTasks = autoResumeInterruptedTasks;
	}
	if (
		hasOwnKey(existing, "dependencyHandoffContextEnabled") ||
		dependencyHandoffContextEnabled !== DEFAULT_DEPENDENCY_HANDOFF_CONTEXT_ENABLED
	) {
		payload.dependencyHandoffContextEnabled = dependencyHandoffContextEnabled;
	}
	if (
		hasOwnKey(existing, "linkedTaskAutostartEnabled") ||
		linkedTaskAutostartEnabled !== DEFAULT_LINKED_TASK_AUTOSTART_ENABLED
	) {
		payload.linkedTaskAutostartEnabled = linkedTaskAutostartEnabled;
	}
	if (
		hasOwnKey(existing, "keepTaskWorktreesOnDone") ||
		keepTaskWorktreesOnDone !== DEFAULT_KEEP_TASK_WORKTREES_ON_DONE
	) {
		payload.keepTaskWorktreesOnDone = keepTaskWorktreesOnDone;
	}
	// Only persist a non-default cap so "unlimited" stays represented by the
	// key's absence.
	if (maxConcurrentTaskSessions !== DEFAULT_MAX_CONCURRENT_TASK_SESSIONS) {
		payload.maxConcurrentTaskSessions = maxConcurrentTaskSessions;
	}
	if (queuedTaskStartMaxAgeHours !== DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS) {
		payload.queuedTaskStartMaxAgeHours = queuedTaskStartMaxAgeHours;
	}
	// Same rule for both tuning knobs: only a non-default value is written, so an
	// untouched config keeps meaning "use the documented default".
	if (terminalScrollbackLines !== DEFAULT_TERMINAL_SCROLLBACK_LINES) {
		payload.terminalScrollbackLines = terminalScrollbackLines;
	}
	if (taskTitleMaxChars !== DEFAULT_TASK_TITLE_MAX_CHARS) {
		payload.taskTitleMaxChars = taskTitleMaxChars;
	}
	// Same rule: `0` (keep forever) is represented by the key's absence.
	if (transcriptRetentionDays !== DEFAULT_TRANSCRIPT_RETENTION_DAYS) {
		payload.transcriptRetentionDays = transcriptRetentionDays;
	}
	if (hasOwnKey(existing, "commitPromptTemplate") || commitPromptTemplate !== DEFAULT_COMMIT_PROMPT_TEMPLATE) {
		payload.commitPromptTemplate = commitPromptTemplate;
	}
	if (hasOwnKey(existing, "openPrPromptTemplate") || openPrPromptTemplate !== DEFAULT_OPEN_PR_PROMPT_TEMPLATE) {
		payload.openPrPromptTemplate = openPrPromptTemplate;
	}
	// Only persist overrides; the defaults are represented by the key's absence.
	const persistedContextCompaction = toPersistedRuntimeClineContextCompactionConfig(clineContextCompaction);
	if (Object.keys(persistedContextCompaction).length > 0) {
		payload.clineContextCompaction = persistedContextCompaction;
	}

	// Agent env keys are opt-in: preserve and normalize whatever is on disk when the
	// caller did not provide them, and omit them entirely when empty so writing config
	// never introduces an agent env section on its own.
	const agentEnv =
		config.agentEnv === undefined ? normalizeAgentEnv(existing?.agentEnv) : normalizeAgentEnv(config.agentEnv);
	if (Object.keys(agentEnv).length > 0) {
		payload.agentEnv = agentEnv;
	}
	const agentPathPrepend =
		config.agentPathPrepend === undefined
			? normalizeAgentPathPrepend(existing?.agentPathPrepend)
			: normalizeAgentPathPrepend(config.agentPathPrepend);
	if (agentPathPrepend.length > 0) {
		payload.agentPathPrepend = agentPathPrepend;
	}
	// Same opt-in rule as `agentEnv`: omitting the key keeps the stored list, so a
	// hand-edited allow-list survives an unrelated settings save.
	const allowedHosts =
		config.allowedHosts === undefined
			? normalizeAllowedHosts(existing?.allowedHosts)
			: normalizeAllowedHosts(config.allowedHosts);
	if (allowedHosts.length > 0) {
		payload.allowedHosts = allowedHosts;
	}
	// Same opt-in rule: omitting the key keeps the stored endpoints (including
	// during the legacy project-config migration, which passes them explicitly).
	const webhooks =
		config.webhooks === undefined
			? normalizeRuntimeWebhookEndpoints(existing?.webhooks)
			: normalizeRuntimeWebhookEndpoints(config.webhooks);
	if (webhooks.length > 0) {
		payload.webhooks = webhooks;
	}

	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
	// Detection and spawn reads use a cached sync read of this file; drop it so the
	// next lookup reflects the values that were just persisted.
	clearAgentRuntimeEnvConfigCache();
}

/**
 * Writes the local, runtime-owned project config. It never contains webhooks
 * (they are instance-wide) and never touches the tracked policy file.
 */
async function writeRuntimeProjectConfigFile(
	configPath: string | null,
	config: {
		shortcuts: RuntimeProjectShortcut[];
		/**
		 * Local override of the shared new-task defaults. `undefined` and `null`
		 * both mean "no local override", which is what lets a value from
		 * `kanban.project.json` apply.
		 */
		taskDefaults?: RuntimeTaskDefaults | null;
		/** `undefined`/`null` keep "no local override" for the setup command. */
		worktreeSetup?: RuntimeWorktreeSetup | null;
	},
): Promise<void> {
	const normalizedShortcuts = normalizeShortcuts(config.shortcuts);
	const taskDefaults = config.taskDefaults ? normalizeRuntimeTaskDefaults(config.taskDefaults) : null;
	const worktreeSetup = normalizeRuntimeWorktreeSetup(config.worktreeSetup);
	if (!configPath) {
		if (normalizedShortcuts.length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		if (taskDefaults) {
			throw new Error("Cannot save project task defaults without a selected project.");
		}
		if (worktreeSetup) {
			throw new Error("Cannot save a project worktree setup command without a selected project.");
		}
		return;
	}
	if (normalizedShortcuts.length === 0 && !taskDefaults && !worktreeSetup) {
		await rm(configPath, { force: true });
		try {
			await rm(dirname(configPath));
		} catch {
			// Ignore missing or non-empty project config directories.
		}
		return;
	}
	const payload: RuntimeProjectConfigFileShape = {};
	if (normalizedShortcuts.length > 0) {
		payload.shortcuts = normalizedShortcuts;
	}
	if (taskDefaults) {
		payload.taskDefaults = taskDefaults;
	}
	if (worktreeSetup) {
		payload.worktreeSetup = worktreeSetup;
	}
	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
}

interface RuntimeConfigFiles {
	globalConfigPath: string;
	projectConfigPath: string | null;
	projectPolicyConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
	projectPolicy: RuntimeProjectPolicy | null;
}

async function readRuntimeConfigFiles(cwd: string | null): Promise<RuntimeConfigFiles> {
	const { globalConfigPath, projectConfigPath, projectPolicyConfigPath } = resolveRuntimeConfigPaths(cwd);
	return {
		globalConfigPath,
		projectConfigPath,
		projectPolicyConfigPath,
		globalConfig: await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath),
		projectConfig: projectConfigPath
			? await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath)
			: null,
		// Hand-authored, so a malformed file must degrade to "no policy" rather
		// than fail the read; `normalizeRuntimeProjectPolicy` is total.
		projectPolicy: projectPolicyConfigPath
			? normalizeRuntimeProjectPolicy(await readRuntimeConfigFile<Record<string, unknown>>(projectPolicyConfigPath))
			: null,
	};
}

/**
 * Merge legacy project-config endpoints into the global list by id: the project
 * entry wins for the same id (it is the one the user configured most recently),
 * global order is preserved, and project-only endpoints are appended.
 */
export function mergeLegacyProjectWebhooks(input: {
	existing: readonly RuntimeWebhookEndpoint[];
	legacy: readonly RuntimeWebhookEndpoint[];
}): RuntimeWebhookEndpoint[] {
	const normalizedExisting = normalizeRuntimeWebhookEndpoints([...input.existing]);
	const legacyById = new Map(
		normalizeRuntimeWebhookEndpoints([...input.legacy]).map((endpoint) => [endpoint.id, endpoint]),
	);
	const merged = normalizedExisting.map((endpoint) => legacyById.get(endpoint.id) ?? endpoint);
	const existingIds = new Set(normalizedExisting.map((endpoint) => endpoint.id));
	for (const endpoint of legacyById.values()) {
		if (!existingIds.has(endpoint.id)) {
			merged.push(endpoint);
		}
	}
	return merged;
}

/**
 * Move webhook endpoints out of a repository file and into the instance-wide
 * global config, once.
 *
 * Endpoints are per-instance integrations holding a plaintext signing secret,
 * so they must not live in - or ever be committed from - a project config. This
 * is idempotent: it only runs while the project config still carries the key,
 * and the rewrite drops it, so a second read is a no-op. Only endpoint ids are
 * logged, never a URL (which may embed a token) or a secret value.
 */
async function migrateLegacyProjectWebhooks(configFiles: RuntimeConfigFiles): Promise<RuntimeConfigFiles> {
	const legacyWebhooks = normalizeRuntimeWebhookEndpoints(configFiles.projectConfig?.webhooks);
	if (legacyWebhooks.length === 0 || !configFiles.projectConfigPath) {
		return configFiles;
	}

	const mergedWebhooks = mergeLegacyProjectWebhooks({
		existing: normalizeRuntimeWebhookEndpoints(configFiles.globalConfig?.webhooks),
		legacy: legacyWebhooks,
	});
	await writeRuntimeGlobalConfigFile(configFiles.globalConfigPath, { webhooks: mergedWebhooks });

	// Rewrite the project file without the `webhooks` key, keeping whatever else
	// it stores. This is the same writer the settings save uses, so migration
	// cannot leave behind a shape the app would never have produced.
	const { webhooks: _migratedWebhooks, ...remainingProjectConfig } = configFiles.projectConfig ?? {};
	await writeRuntimeProjectConfigFile(configFiles.projectConfigPath, {
		shortcuts: normalizeShortcuts(remainingProjectConfig.shortcuts),
		taskDefaults: remainingProjectConfig.taskDefaults
			? normalizeRuntimeTaskDefaults(remainingProjectConfig.taskDefaults)
			: null,
		worktreeSetup: normalizeRuntimeWorktreeSetup(remainingProjectConfig.worktreeSetup),
	});
	// oxlint-disable-next-line eslint/no-console -- one-off migration notice; the config layer has no logger
	console.warn(
		`[kanban] Moved ${legacyWebhooks.length} webhook endpoint(s) from ${configFiles.projectConfigPath} to the global config (${configFiles.globalConfigPath}): ${legacyWebhooks
			.map((endpoint) => endpoint.id)
			.join(", ")}`,
	);

	return {
		...configFiles,
		globalConfig: {
			...configFiles.globalConfig,
			webhooks: mergedWebhooks,
		},
		projectConfig: remainingProjectConfig,
	};
}

/**
 * The one post-read step every project-scope load runs while holding the config
 * locks: auto-select an agent into an absent global config, then migrate legacy
 * project webhooks. Both must run under the lock because both write.
 */
async function normalizeReadRuntimeConfigFiles(configFiles: RuntimeConfigFiles): Promise<RuntimeConfigFiles> {
	let next = configFiles;
	if (next.globalConfig === null) {
		const autoSelectedAgentId = pickBestInstalledAgentId();
		if (autoSelectedAgentId) {
			await writeRuntimeGlobalConfigFile(next.globalConfigPath, {
				selectedAgentId: autoSelectedAgentId,
			});
			next = {
				...next,
				globalConfig: {
					selectedAgentId: autoSelectedAgentId,
				},
			};
		}
	}
	return await migrateLegacyProjectWebhooks(next);
}

/** Caller must already hold the runtime config locks. */
async function loadRuntimeConfigFilesLocked(cwd: string | null): Promise<RuntimeConfigFiles> {
	return await normalizeReadRuntimeConfigFiles(await readRuntimeConfigFiles(cwd));
}

async function loadRuntimeConfigLocked(cwd: string | null): Promise<RuntimeConfigState> {
	return toRuntimeConfigState(await loadRuntimeConfigFilesLocked(cwd));
}

function createRuntimeConfigStateFromValues(input: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	projectPolicyConfigPath?: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	agentCommandTimeoutSec?: number;
	readyForReviewNotificationsEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	agentEnv?: Record<string, string>;
	agentPathPrepend?: string[];
	allowedHosts?: string[];
	autoResumeInterruptedTasks?: boolean;
	dependencyHandoffContextEnabled?: boolean;
	linkedTaskAutostartEnabled?: boolean;
	keepTaskWorktreesOnDone?: boolean;
	maxConcurrentTaskSessions?: number;
	queuedTaskStartMaxAgeHours?: number;
	terminalScrollbackLines?: number;
	taskTitleMaxChars?: number;
	transcriptRetentionDays?: number;
	clineContextCompaction?: RuntimeClineContextCompactionConfig;
	/** Effective value (already overlaid with the policy file by the caller). */
	taskDefaults?: RuntimeTaskDefaults | null;
	taskDefaultsSource?: RuntimeConfigSettingSource | null;
	worktreeSetup?: RuntimeWorktreeSetup | null;
	worktreeSetupSource?: RuntimeConfigSettingSource | null;
	webhooks?: RuntimeWebhookEndpoint[];
}): RuntimeConfigState {
	// Mirror `toRuntimeConfigState`: the save paths also produce the state the
	// runtime keeps in memory, so they have to publish the title cap too.
	const taskTitleMaxChars = normalizeTaskTitleMaxChars(input.taskTitleMaxChars);
	setConfiguredTaskTitleMaxChars(taskTitleMaxChars);
	return {
		globalConfigPath: input.globalConfigPath,
		projectConfigPath: input.projectConfigPath,
		projectPolicyConfigPath: input.projectPolicyConfigPath ?? null,
		selectedAgentId: normalizeAgentId(input.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(input.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			input.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		agentCommandTimeoutSec: normalizeAgentCommandTimeoutSec(input.agentCommandTimeoutSec),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			input.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		shortcuts: normalizeShortcuts(input.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(input.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(input.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		agentEnv: normalizeAgentEnv(input.agentEnv),
		agentPathPrepend: normalizeAgentPathPrepend(input.agentPathPrepend),
		allowedHosts: normalizeAllowedHosts(input.allowedHosts),
		autoResumeInterruptedTasks: normalizeBoolean(
			input.autoResumeInterruptedTasks,
			DEFAULT_AUTO_RESUME_INTERRUPTED_TASKS,
		),
		dependencyHandoffContextEnabled: normalizeBoolean(
			input.dependencyHandoffContextEnabled,
			DEFAULT_DEPENDENCY_HANDOFF_CONTEXT_ENABLED,
		),
		linkedTaskAutostartEnabled: normalizeBoolean(
			input.linkedTaskAutostartEnabled,
			DEFAULT_LINKED_TASK_AUTOSTART_ENABLED,
		),
		keepTaskWorktreesOnDone: normalizeBoolean(input.keepTaskWorktreesOnDone, DEFAULT_KEEP_TASK_WORKTREES_ON_DONE),
		maxConcurrentTaskSessions: normalizeMaxConcurrentTaskSessions(input.maxConcurrentTaskSessions),
		queuedTaskStartMaxAgeHours: normalizeQueuedTaskStartMaxAgeHours(input.queuedTaskStartMaxAgeHours),
		terminalScrollbackLines: normalizeTerminalScrollbackLines(input.terminalScrollbackLines),
		taskTitleMaxChars,
		transcriptRetentionDays: normalizeTranscriptRetentionDays(input.transcriptRetentionDays),
		clineContextCompaction: normalizeRuntimeClineContextCompactionConfig(input.clineContextCompaction),
		taskDefaults: input.taskDefaults ? normalizeRuntimeTaskDefaults(input.taskDefaults) : null,
		taskDefaultsSource: input.taskDefaultsSource ?? null,
		worktreeSetup: normalizeRuntimeWorktreeSetup(input.worktreeSetup),
		worktreeSetupSource: input.worktreeSetupSource ?? null,
		webhooks: normalizeRuntimeWebhookEndpoints(input.webhooks),
	};
}

/**
 * The global config scope has no project config or policy file, so per-project
 * task defaults and the worktree setup command never survive into it. Webhooks
 * are instance-wide, so they do.
 */
export function toGlobalRuntimeConfigState(current: RuntimeConfigState): RuntimeConfigState {
	return createRuntimeConfigStateFromValues({
		globalConfigPath: current.globalConfigPath,
		projectConfigPath: null,
		selectedAgentId: current.selectedAgentId,
		selectedShortcutLabel: current.selectedShortcutLabel,
		agentAutonomousModeEnabled: current.agentAutonomousModeEnabled,
		agentCommandTimeoutSec: current.agentCommandTimeoutSec,
		readyForReviewNotificationsEnabled: current.readyForReviewNotificationsEnabled,
		shortcuts: [],
		commitPromptTemplate: current.commitPromptTemplate,
		openPrPromptTemplate: current.openPrPromptTemplate,
		agentEnv: current.agentEnv,
		agentPathPrepend: current.agentPathPrepend,
		allowedHosts: current.allowedHosts,
		autoResumeInterruptedTasks: current.autoResumeInterruptedTasks,
		dependencyHandoffContextEnabled: current.dependencyHandoffContextEnabled,
		linkedTaskAutostartEnabled: current.linkedTaskAutostartEnabled,
		keepTaskWorktreesOnDone: current.keepTaskWorktreesOnDone,
		maxConcurrentTaskSessions: current.maxConcurrentTaskSessions,
		queuedTaskStartMaxAgeHours: current.queuedTaskStartMaxAgeHours,
		terminalScrollbackLines: current.terminalScrollbackLines,
		taskTitleMaxChars: current.taskTitleMaxChars,
		transcriptRetentionDays: current.transcriptRetentionDays,
		clineContextCompaction: current.clineContextCompaction,
		// Instance-wide, so the global scope owns them.
		webhooks: current.webhooks,
	});
}

/**
 * Whether a read still has work to do that writes: no global config (so an
 * agent may be auto-selected into one) or legacy project webhooks to migrate.
 * The lock-free fast path is only safe when neither applies.
 */
function needsConfigWriteAfterRead(configFiles: RuntimeConfigFiles): boolean {
	return (
		configFiles.globalConfig === null ||
		normalizeRuntimeWebhookEndpoints(configFiles.projectConfig?.webhooks).length > 0
	);
}

export async function loadRuntimeConfig(cwd: string): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	if (!needsConfigWriteAfterRead(configFiles)) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(cwd),
		async () => await loadRuntimeConfigLocked(cwd),
	);
}

export async function loadGlobalRuntimeConfig(): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(null);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(null),
		async () => await loadRuntimeConfigLocked(null),
	);
}

export async function saveRuntimeConfig(
	cwd: string,
	config: {
		selectedAgentId: RuntimeAgentId;
		selectedShortcutLabel: string | null;
		agentAutonomousModeEnabled: boolean;
		agentCommandTimeoutSec?: number;
		readyForReviewNotificationsEnabled: boolean;
		shortcuts: RuntimeProjectShortcut[];
		commitPromptTemplate: string;
		openPrPromptTemplate: string;
		agentEnv?: Record<string, string>;
		agentPathPrepend?: string[];
		/** Full replacement of the global config's accepted Host/Origin list. */
		allowedHosts?: string[];
		autoResumeInterruptedTasks: boolean;
		dependencyHandoffContextEnabled?: boolean;
		linkedTaskAutostartEnabled?: boolean;
		keepTaskWorktreesOnDone?: boolean;
		maxConcurrentTaskSessions?: number;
		queuedTaskStartMaxAgeHours?: number;
		terminalScrollbackLines?: number;
		taskTitleMaxChars?: number;
		transcriptRetentionDays?: number;
		clineContextCompaction?: RuntimeClineContextCompactionConfig;
		/** `undefined` leaves whatever the project config already stores. */
		taskDefaults?: RuntimeTaskDefaults | null;
		/** `undefined` leaves whatever the project config already stores. */
		worktreeSetup?: RuntimeWorktreeSetup | null;
		/** Outbound webhook endpoints; this full-save API replaces them. */
		webhooks?: RuntimeWebhookEndpoint[];
	},
): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath, projectPolicyConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedAgentId: config.selectedAgentId,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			agentCommandTimeoutSec: config.agentCommandTimeoutSec,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			agentEnv: config.agentEnv,
			agentPathPrepend: config.agentPathPrepend,
			allowedHosts: config.allowedHosts,
			autoResumeInterruptedTasks: config.autoResumeInterruptedTasks,
			dependencyHandoffContextEnabled: config.dependencyHandoffContextEnabled,
			linkedTaskAutostartEnabled: config.linkedTaskAutostartEnabled,
			keepTaskWorktreesOnDone: config.keepTaskWorktreesOnDone,
			maxConcurrentTaskSessions: config.maxConcurrentTaskSessions,
			queuedTaskStartMaxAgeHours: config.queuedTaskStartMaxAgeHours,
			terminalScrollbackLines: config.terminalScrollbackLines,
			taskTitleMaxChars: config.taskTitleMaxChars,
			transcriptRetentionDays: config.transcriptRetentionDays,
			clineContextCompaction: config.clineContextCompaction,
			// Webhooks are instance-wide, so they are persisted globally too.
			webhooks: config.webhooks,
		});
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: config.shortcuts,
			taskDefaults: config.taskDefaults ?? undefined,
			worktreeSetup: config.worktreeSetup ?? undefined,
		});
		// The policy file is read-only here: a save never writes it.
		const projectPolicy = projectPolicyConfigPath
			? normalizeRuntimeProjectPolicy(await readRuntimeConfigFile<Record<string, unknown>>(projectPolicyConfigPath))
			: null;
		const taskDefaultsSetting = resolveProjectSettingOverlay({
			local: config.taskDefaults ?? null,
			policy: projectPolicy?.taskDefaults ?? null,
		});
		const worktreeSetupSetting = resolveProjectSettingOverlay({
			local: config.worktreeSetup ?? null,
			policy: projectPolicy?.worktreeSetup ?? null,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			projectPolicyConfigPath,
			selectedAgentId: config.selectedAgentId,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			agentCommandTimeoutSec: config.agentCommandTimeoutSec,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			shortcuts: config.shortcuts,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			agentEnv: config.agentEnv,
			agentPathPrepend: config.agentPathPrepend,
			allowedHosts: config.allowedHosts,
			autoResumeInterruptedTasks: config.autoResumeInterruptedTasks,
			dependencyHandoffContextEnabled: config.dependencyHandoffContextEnabled,
			linkedTaskAutostartEnabled: config.linkedTaskAutostartEnabled,
			keepTaskWorktreesOnDone: config.keepTaskWorktreesOnDone,
			maxConcurrentTaskSessions: config.maxConcurrentTaskSessions,
			queuedTaskStartMaxAgeHours: config.queuedTaskStartMaxAgeHours,
			terminalScrollbackLines: config.terminalScrollbackLines,
			taskTitleMaxChars: config.taskTitleMaxChars,
			transcriptRetentionDays: config.transcriptRetentionDays,
			taskDefaults: taskDefaultsSetting.value,
			taskDefaultsSource: taskDefaultsSetting.source,
			worktreeSetup: worktreeSetupSetting.value,
			worktreeSetupSource: worktreeSetupSetting.source,
			webhooks: config.webhooks,
		});
	});
}

export async function updateRuntimeConfig(cwd: string, updates: RuntimeConfigUpdateInput): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath, projectPolicyConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		const current = await loadRuntimeConfigLocked(cwd);
		if (projectConfigPath === null && normalizeShortcuts(updates.shortcuts).length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		if (projectConfigPath === null && updates.taskDefaults !== undefined) {
			throw new Error("Cannot save project task defaults without a selected project.");
		}
		if (projectConfigPath === null && updates.worktreeSetup !== undefined) {
			throw new Error("Cannot save a project worktree setup command without a selected project.");
		}
		// The policy file is hand-authored and never written here; it is only
		// read so the resolved value can fall back to it.
		const projectPolicy = projectPolicyConfigPath
			? normalizeRuntimeProjectPolicy(await readRuntimeConfigFile<Record<string, unknown>>(projectPolicyConfigPath))
			: null;
		// What the local file stores, as opposed to the effective value: a
		// policy-provided default must not be copied into the local file by an
		// unrelated save.
		const currentLocalTaskDefaults = current.taskDefaultsSource === "local" ? current.taskDefaults : null;
		const currentLocalWorktreeSetup = current.worktreeSetupSource === "local" ? current.worktreeSetup : null;
		const nextLocalTaskDefaults =
			updates.taskDefaults === undefined
				? currentLocalTaskDefaults
				: updates.taskDefaults === null
					? null
					: normalizeRuntimeTaskDefaults(updates.taskDefaults);
		const nextLocalWorktreeSetup =
			updates.worktreeSetup === undefined
				? currentLocalWorktreeSetup
				: normalizeRuntimeWorktreeSetup(updates.worktreeSetup);
		// Effective values after the policy overlay; the local file only ever
		// receives `nextLocal*`, so saving never copies policy into local state.
		const nextTaskDefaultsSetting = resolveProjectSettingOverlay({
			local: nextLocalTaskDefaults,
			policy: projectPolicy?.taskDefaults ?? null,
		});
		const nextWorktreeSetupSetting = resolveProjectSettingOverlay({
			local: nextLocalWorktreeSetup,
			policy: projectPolicy?.worktreeSetup ?? null,
		});
		const nextConfig = {
			selectedAgentId: updates.selectedAgentId ?? current.selectedAgentId,
			selectedShortcutLabel:
				updates.selectedShortcutLabel === undefined ? current.selectedShortcutLabel : updates.selectedShortcutLabel,
			agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
			agentCommandTimeoutSec:
				updates.agentCommandTimeoutSec === undefined
					? current.agentCommandTimeoutSec
					: normalizeAgentCommandTimeoutSec(updates.agentCommandTimeoutSec),
			readyForReviewNotificationsEnabled:
				updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
			shortcuts: projectConfigPath ? (updates.shortcuts ?? current.shortcuts) : current.shortcuts,
			commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
			openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
			agentEnv: updates.agentEnv === undefined ? current.agentEnv : normalizeAgentEnv(updates.agentEnv),
			agentPathPrepend:
				updates.agentPathPrepend === undefined
					? current.agentPathPrepend
					: normalizeAgentPathPrepend(updates.agentPathPrepend),
			allowedHosts:
				updates.allowedHosts === undefined ? current.allowedHosts : normalizeAllowedHosts(updates.allowedHosts),
			autoResumeInterruptedTasks: updates.autoResumeInterruptedTasks ?? current.autoResumeInterruptedTasks,
			dependencyHandoffContextEnabled:
				updates.dependencyHandoffContextEnabled ?? current.dependencyHandoffContextEnabled,
			linkedTaskAutostartEnabled: updates.linkedTaskAutostartEnabled ?? current.linkedTaskAutostartEnabled,
			keepTaskWorktreesOnDone: updates.keepTaskWorktreesOnDone ?? current.keepTaskWorktreesOnDone,
			maxConcurrentTaskSessions:
				updates.maxConcurrentTaskSessions === undefined
					? current.maxConcurrentTaskSessions
					: normalizeMaxConcurrentTaskSessions(updates.maxConcurrentTaskSessions),
			queuedTaskStartMaxAgeHours:
				updates.queuedTaskStartMaxAgeHours === undefined
					? current.queuedTaskStartMaxAgeHours
					: normalizeQueuedTaskStartMaxAgeHours(updates.queuedTaskStartMaxAgeHours),
			terminalScrollbackLines:
				updates.terminalScrollbackLines === undefined
					? current.terminalScrollbackLines
					: normalizeTerminalScrollbackLines(updates.terminalScrollbackLines),
			taskTitleMaxChars:
				updates.taskTitleMaxChars === undefined
					? current.taskTitleMaxChars
					: normalizeTaskTitleMaxChars(updates.taskTitleMaxChars),
			transcriptRetentionDays:
				updates.transcriptRetentionDays === undefined
					? current.transcriptRetentionDays
					: normalizeTranscriptRetentionDays(updates.transcriptRetentionDays),
			clineContextCompaction:
				updates.clineContextCompaction === undefined
					? current.clineContextCompaction
					: normalizeRuntimeClineContextCompactionConfig(
							updates.clineContextCompaction,
							current.clineContextCompaction,
						),
			// Effective values: the local override wins, otherwise the tracked
			// policy applies, otherwise nothing.
			taskDefaults: nextTaskDefaultsSetting.value,
			taskDefaultsSource: nextTaskDefaultsSetting.source,
			worktreeSetup: nextWorktreeSetupSetting.value,
			worktreeSetupSource: nextWorktreeSetupSetting.source,
			// Instance-wide, so there is no project scope requirement and no
			// project file involvement.
			webhooks:
				updates.webhooks === undefined ? current.webhooks : normalizeRuntimeWebhookEndpoints(updates.webhooks),
		};

		const hasChanges =
			nextConfig.selectedAgentId !== current.selectedAgentId ||
			nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
			nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
			nextConfig.agentCommandTimeoutSec !== current.agentCommandTimeoutSec ||
			nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
			nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
			nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
			!areAgentEnvValuesEqual(nextConfig.agentEnv, current.agentEnv) ||
			!areAgentPathPrependValuesEqual(nextConfig.agentPathPrepend, current.agentPathPrepend) ||
			!areAllowedHostsEqual(nextConfig.allowedHosts, current.allowedHosts) ||
			nextConfig.autoResumeInterruptedTasks !== current.autoResumeInterruptedTasks ||
			nextConfig.dependencyHandoffContextEnabled !== current.dependencyHandoffContextEnabled ||
			nextConfig.linkedTaskAutostartEnabled !== current.linkedTaskAutostartEnabled ||
			nextConfig.keepTaskWorktreesOnDone !== current.keepTaskWorktreesOnDone ||
			nextConfig.maxConcurrentTaskSessions !== current.maxConcurrentTaskSessions ||
			nextConfig.queuedTaskStartMaxAgeHours !== current.queuedTaskStartMaxAgeHours ||
			nextConfig.terminalScrollbackLines !== current.terminalScrollbackLines ||
			nextConfig.taskTitleMaxChars !== current.taskTitleMaxChars ||
			nextConfig.transcriptRetentionDays !== current.transcriptRetentionDays ||
			!areRuntimeClineContextCompactionConfigsEqual(
				nextConfig.clineContextCompaction,
				current.clineContextCompaction,
			) ||
			!areRuntimeProjectShortcutsEqual(nextConfig.shortcuts, current.shortcuts) ||
			// Compare the local overrides, not only the effective values: clearing
			// an override that happened to equal the policy value is a real write.
			!areRuntimeTaskDefaultsEqual(nextLocalTaskDefaults, currentLocalTaskDefaults) ||
			!areRuntimeWorktreeSetupsEqual(nextLocalWorktreeSetup, currentLocalWorktreeSetup) ||
			nextConfig.taskDefaultsSource !== current.taskDefaultsSource ||
			nextConfig.worktreeSetupSource !== current.worktreeSetupSource ||
			!areRuntimeTaskDefaultsEqual(nextConfig.taskDefaults, current.taskDefaults) ||
			!areRuntimeWorktreeSetupsEqual(nextConfig.worktreeSetup, current.worktreeSetup) ||
			!areRuntimeWebhookEndpointsEqual(nextConfig.webhooks, current.webhooks);

		if (!hasChanges) {
			return current;
		}

		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedAgentId: nextConfig.selectedAgentId,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			agentCommandTimeoutSec: nextConfig.agentCommandTimeoutSec,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			agentEnv: nextConfig.agentEnv,
			agentPathPrepend: nextConfig.agentPathPrepend,
			allowedHosts: nextConfig.allowedHosts,
			autoResumeInterruptedTasks: nextConfig.autoResumeInterruptedTasks,
			dependencyHandoffContextEnabled: nextConfig.dependencyHandoffContextEnabled,
			linkedTaskAutostartEnabled: nextConfig.linkedTaskAutostartEnabled,
			keepTaskWorktreesOnDone: nextConfig.keepTaskWorktreesOnDone,
			maxConcurrentTaskSessions: nextConfig.maxConcurrentTaskSessions,
			queuedTaskStartMaxAgeHours: nextConfig.queuedTaskStartMaxAgeHours,
			terminalScrollbackLines: nextConfig.terminalScrollbackLines,
			taskTitleMaxChars: nextConfig.taskTitleMaxChars,
			transcriptRetentionDays: nextConfig.transcriptRetentionDays,
			clineContextCompaction: nextConfig.clineContextCompaction,
			// Endpoints are instance-wide, so they are persisted globally.
			webhooks: nextConfig.webhooks,
		});
		// Only the local overrides go to the project file; the tracked policy file
		// is never written here.
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: nextConfig.shortcuts,
			taskDefaults: nextLocalTaskDefaults,
			worktreeSetup: nextLocalWorktreeSetup,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			projectPolicyConfigPath,
			selectedAgentId: nextConfig.selectedAgentId,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			agentCommandTimeoutSec: nextConfig.agentCommandTimeoutSec,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			shortcuts: nextConfig.shortcuts,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			agentEnv: nextConfig.agentEnv,
			agentPathPrepend: nextConfig.agentPathPrepend,
			allowedHosts: nextConfig.allowedHosts,
			autoResumeInterruptedTasks: nextConfig.autoResumeInterruptedTasks,
			dependencyHandoffContextEnabled: nextConfig.dependencyHandoffContextEnabled,
			linkedTaskAutostartEnabled: nextConfig.linkedTaskAutostartEnabled,
			keepTaskWorktreesOnDone: nextConfig.keepTaskWorktreesOnDone,
			maxConcurrentTaskSessions: nextConfig.maxConcurrentTaskSessions,
			queuedTaskStartMaxAgeHours: nextConfig.queuedTaskStartMaxAgeHours,
			terminalScrollbackLines: nextConfig.terminalScrollbackLines,
			taskTitleMaxChars: nextConfig.taskTitleMaxChars,
			transcriptRetentionDays: nextConfig.transcriptRetentionDays,
			clineContextCompaction: nextConfig.clineContextCompaction,
			taskDefaults: nextConfig.taskDefaults,
			taskDefaultsSource: nextConfig.taskDefaultsSource,
			worktreeSetup: nextConfig.worktreeSetup,
			worktreeSetupSource: nextConfig.worktreeSetupSource,
			webhooks: nextConfig.webhooks,
		});
	});
}

export async function updateGlobalRuntimeConfig(
	current: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
): Promise<RuntimeConfigState> {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	return await lockedFileSystem.withLocks(
		[
			{
				path: globalConfigPath,
				type: "file",
			},
		],
		async () => {
			const nextConfig = {
				selectedAgentId: updates.selectedAgentId ?? current.selectedAgentId,
				selectedShortcutLabel:
					updates.selectedShortcutLabel === undefined
						? current.selectedShortcutLabel
						: updates.selectedShortcutLabel,
				agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
				agentCommandTimeoutSec:
					updates.agentCommandTimeoutSec === undefined
						? current.agentCommandTimeoutSec
						: normalizeAgentCommandTimeoutSec(updates.agentCommandTimeoutSec),
				readyForReviewNotificationsEnabled:
					updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
				shortcuts: current.shortcuts,
				commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
				openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
				agentEnv: updates.agentEnv === undefined ? current.agentEnv : normalizeAgentEnv(updates.agentEnv),
				agentPathPrepend:
					updates.agentPathPrepend === undefined
						? current.agentPathPrepend
						: normalizeAgentPathPrepend(updates.agentPathPrepend),
				allowedHosts:
					updates.allowedHosts === undefined ? current.allowedHosts : normalizeAllowedHosts(updates.allowedHosts),
				autoResumeInterruptedTasks: updates.autoResumeInterruptedTasks ?? current.autoResumeInterruptedTasks,
				dependencyHandoffContextEnabled:
					updates.dependencyHandoffContextEnabled ?? current.dependencyHandoffContextEnabled,
				linkedTaskAutostartEnabled: updates.linkedTaskAutostartEnabled ?? current.linkedTaskAutostartEnabled,
				keepTaskWorktreesOnDone: updates.keepTaskWorktreesOnDone ?? current.keepTaskWorktreesOnDone,
				maxConcurrentTaskSessions:
					updates.maxConcurrentTaskSessions === undefined
						? current.maxConcurrentTaskSessions
						: normalizeMaxConcurrentTaskSessions(updates.maxConcurrentTaskSessions),
				queuedTaskStartMaxAgeHours:
					updates.queuedTaskStartMaxAgeHours === undefined
						? current.queuedTaskStartMaxAgeHours
						: normalizeQueuedTaskStartMaxAgeHours(updates.queuedTaskStartMaxAgeHours),
				terminalScrollbackLines:
					updates.terminalScrollbackLines === undefined
						? current.terminalScrollbackLines
						: normalizeTerminalScrollbackLines(updates.terminalScrollbackLines),
				taskTitleMaxChars:
					updates.taskTitleMaxChars === undefined
						? current.taskTitleMaxChars
						: normalizeTaskTitleMaxChars(updates.taskTitleMaxChars),
				transcriptRetentionDays:
					updates.transcriptRetentionDays === undefined
						? current.transcriptRetentionDays
						: normalizeTranscriptRetentionDays(updates.transcriptRetentionDays),
				clineContextCompaction:
					updates.clineContextCompaction === undefined
						? current.clineContextCompaction
						: normalizeRuntimeClineContextCompactionConfig(
								updates.clineContextCompaction,
								current.clineContextCompaction,
							),
				// Instance-wide, so a global save can own them without a project.
				webhooks:
					updates.webhooks === undefined ? current.webhooks : normalizeRuntimeWebhookEndpoints(updates.webhooks),
			};

			const hasChanges =
				nextConfig.selectedAgentId !== current.selectedAgentId ||
				nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
				nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
				nextConfig.agentCommandTimeoutSec !== current.agentCommandTimeoutSec ||
				nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
				nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
				nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
				!areAgentEnvValuesEqual(nextConfig.agentEnv, current.agentEnv) ||
				!areAgentPathPrependValuesEqual(nextConfig.agentPathPrepend, current.agentPathPrepend) ||
				!areAllowedHostsEqual(nextConfig.allowedHosts, current.allowedHosts) ||
				nextConfig.autoResumeInterruptedTasks !== current.autoResumeInterruptedTasks ||
				nextConfig.dependencyHandoffContextEnabled !== current.dependencyHandoffContextEnabled ||
				nextConfig.linkedTaskAutostartEnabled !== current.linkedTaskAutostartEnabled ||
				nextConfig.keepTaskWorktreesOnDone !== current.keepTaskWorktreesOnDone ||
				nextConfig.maxConcurrentTaskSessions !== current.maxConcurrentTaskSessions ||
				nextConfig.queuedTaskStartMaxAgeHours !== current.queuedTaskStartMaxAgeHours ||
				nextConfig.terminalScrollbackLines !== current.terminalScrollbackLines ||
				nextConfig.taskTitleMaxChars !== current.taskTitleMaxChars ||
				nextConfig.transcriptRetentionDays !== current.transcriptRetentionDays ||
				!areRuntimeClineContextCompactionConfigsEqual(
					nextConfig.clineContextCompaction,
					current.clineContextCompaction,
				) ||
				!areRuntimeWebhookEndpointsEqual(nextConfig.webhooks, current.webhooks);

			if (!hasChanges) {
				return current;
			}

			await writeRuntimeGlobalConfigFile(globalConfigPath, {
				selectedAgentId: nextConfig.selectedAgentId,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				agentCommandTimeoutSec: nextConfig.agentCommandTimeoutSec,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				agentEnv: nextConfig.agentEnv,
				agentPathPrepend: nextConfig.agentPathPrepend,
				allowedHosts: nextConfig.allowedHosts,
				autoResumeInterruptedTasks: nextConfig.autoResumeInterruptedTasks,
				dependencyHandoffContextEnabled: nextConfig.dependencyHandoffContextEnabled,
				linkedTaskAutostartEnabled: nextConfig.linkedTaskAutostartEnabled,
				keepTaskWorktreesOnDone: nextConfig.keepTaskWorktreesOnDone,
				maxConcurrentTaskSessions: nextConfig.maxConcurrentTaskSessions,
				queuedTaskStartMaxAgeHours: nextConfig.queuedTaskStartMaxAgeHours,
				terminalScrollbackLines: nextConfig.terminalScrollbackLines,
				taskTitleMaxChars: nextConfig.taskTitleMaxChars,
				transcriptRetentionDays: nextConfig.transcriptRetentionDays,
				clineContextCompaction: nextConfig.clineContextCompaction,
				webhooks: nextConfig.webhooks,
			});

			return createRuntimeConfigStateFromValues({
				globalConfigPath,
				projectConfigPath: current.projectConfigPath,
				projectPolicyConfigPath: current.projectPolicyConfigPath,
				selectedAgentId: nextConfig.selectedAgentId,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				agentCommandTimeoutSec: nextConfig.agentCommandTimeoutSec,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				shortcuts: nextConfig.shortcuts,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				agentEnv: nextConfig.agentEnv,
				agentPathPrepend: nextConfig.agentPathPrepend,
				allowedHosts: nextConfig.allowedHosts,
				autoResumeInterruptedTasks: nextConfig.autoResumeInterruptedTasks,
				dependencyHandoffContextEnabled: nextConfig.dependencyHandoffContextEnabled,
				linkedTaskAutostartEnabled: nextConfig.linkedTaskAutostartEnabled,
				keepTaskWorktreesOnDone: nextConfig.keepTaskWorktreesOnDone,
				maxConcurrentTaskSessions: nextConfig.maxConcurrentTaskSessions,
				queuedTaskStartMaxAgeHours: nextConfig.queuedTaskStartMaxAgeHours,
				terminalScrollbackLines: nextConfig.terminalScrollbackLines,
				taskTitleMaxChars: nextConfig.taskTitleMaxChars,
				transcriptRetentionDays: nextConfig.transcriptRetentionDays,
				clineContextCompaction: nextConfig.clineContextCompaction,
				// Global saves never carry project-scoped settings; keep whatever the
				// caller's state already had (normally null / empty).
				taskDefaults: current.taskDefaults,
				taskDefaultsSource: current.taskDefaultsSource,
				worktreeSetup: current.worktreeSetup,
				worktreeSetupSource: current.worktreeSetupSource,
				webhooks: nextConfig.webhooks,
			});
		},
	);
}

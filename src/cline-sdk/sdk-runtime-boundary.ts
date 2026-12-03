// Centralize direct SDK runtime imports here.
// All native Cline session-host creation and persisted artifact reads should
// flow through this boundary so the rest of Kanban stays decoupled from the
// SDK package layout.

import {
	type AgentEvent,
	type BasicLogger,
	buildWorkspaceMetadata,
	ClineCore,
	type ClineCoreStartInput,
	type CoreSessionEvent,
	createDefaultExecutors,
	createDefaultTools,
	createUserInstructionConfigService,
	formatRulesForSystemPrompt,
	getClineDefaultSystemPrompt,
	isRuleEnabled,
	type MessageWithMetadata,
	type RuleConfig,
	resolveClineDataDir,
	type SessionHistoryRecord,
	type ToolApprovalRequest,
	type ToolApprovalResult,
	type ToolExecutors,
	type UserInstructionConfigService,
} from "@clinebot/core";
import { CLINE_BUILTIN_SLASH_COMMANDS } from "./cline-slash-commands";
import { getCliTelemetryService } from "./cline-telemetry-service";
import { diagnoseMissingWorktreeFailure } from "./cline-worktree-diagnosis";
import type { WorktreeFailureLog } from "./cline-worktree-failure-log";

export { TelemetryLoggerSink, TelemetryService } from "@clinebot/core";
export type {
	AgentAfterToolResult,
	AgentHooks,
	AgentMessage,
	AgentMessagePart,
	AgentToolCallPart,
	AgentToolResultPart,
	ContentBlock,
	MessageWithMetadata,
	ToolResultContent,
	ToolUseContent,
} from "@clinebot/shared";

export type ClineSdkSessionHost = ClineCore;
export type ClineSdkBasicLogger = BasicLogger;
export type ClineSdkAgentEvent = AgentEvent;

export type ClineSdkSessionEvent = CoreSessionEvent;

export type ClineSdkStartSessionInput = ClineCoreStartInput;
export type ClineSdkSessionRecord = SessionHistoryRecord;
export type ClineSdkPersistedMessage = MessageWithMetadata;
export type ClineSdkUserInstructionService = UserInstructionConfigService;
export interface ClineSdkSlashCommand {
	name: string;
	instructions: string;
	description?: string;
}
export type ClineSdkToolApprovalRequest = ToolApprovalRequest;
export type ClineSdkToolApprovalResult = ToolApprovalResult;
export type ClineSdkExtraTool = NonNullable<ClineSdkStartSessionInput["config"]["extraTools"]>[number];
export type ClineSdkCompactionConfig = NonNullable<ClineSdkStartSessionInput["config"]["compaction"]>;

export interface CreateClineSdkToolOverridesOptions {
	/** Working directory for command execution and file reads (the task worktree). */
	cwd: string;
	/** Per-command timeout in milliseconds; omitted keeps the SDK's 30s builtin. */
	commandTimeoutMs?: number;
	/** Journal sink for "the worktree is gone" failures. */
	failureLog?: WorktreeFailureLog;
}

type ClineSdkBashExecutor = NonNullable<ToolExecutors["bash"]>;
type ClineSdkFileReadExecutor = NonNullable<ToolExecutors["readFile"]>;

/**
 * Replaces a failure that is really "this session's cwd is gone" with the
 * shared worktree explanation, and leaves every other error untouched.
 */
function toDiagnosedFailure(input: {
	error: unknown;
	cwd: string;
	detail: string;
	failureLog?: WorktreeFailureLog;
}): unknown {
	const diagnosis = diagnoseMissingWorktreeFailure({
		error: input.error,
		cwd: input.cwd,
		detail: input.detail,
	});
	if (!diagnosis) {
		return input.error;
	}
	input.failureLog?.record(diagnosis);
	return new Error(diagnosis.message);
}

function createDiagnosingBashExecutor(
	bashExecutor: ClineSdkBashExecutor,
	failureLog?: WorktreeFailureLog,
): ClineSdkBashExecutor {
	return async (command, cwd, context) => {
		try {
			return await bashExecutor(command, cwd, context);
		} catch (error) {
			throw toDiagnosedFailure({ error, cwd, detail: "Command execution", failureLog });
		}
	};
}

function createDiagnosingFileReadExecutor(input: {
	readFileExecutor: ClineSdkFileReadExecutor;
	cwd: string;
	failureLog?: WorktreeFailureLog;
}): ClineSdkFileReadExecutor {
	return async (request, context) => {
		try {
			return await input.readFileExecutor(request, context);
		} catch (error) {
			throw toDiagnosedFailure({
				error,
				cwd: input.cwd,
				detail: `Reading ${request.path}`,
				failureLog: input.failureLog,
			});
		}
	};
}

/**
 * Build the SDK `read_files` tool with worktree-aware read failures.
 *
 * A read of `AGENTS.md` or `package.json` inside a deleted worktree fails with
 * ENOENT, and the bare path error reads like a missing file rather than a
 * missing working directory. The executor is the SDK's own, wrapped only to
 * diagnose that case.
 */
function createClineSdkReadFilesTool(options: CreateClineSdkToolOverridesOptions): ClineSdkExtraTool | null {
	const readFileExecutor = createDefaultExecutors().readFile;
	if (!readFileExecutor) {
		return null;
	}
	const tools = createDefaultTools({
		cwd: options.cwd,
		executors: {
			readFile: createDiagnosingFileReadExecutor({
				readFileExecutor,
				cwd: options.cwd,
				failureLog: options.failureLog,
			}),
		},
	});
	return tools.find((tool) => tool.name === "read_files") ?? null;
}

/**
 * Build the SDK `run_commands` tool with an explicit command timeout and
 * worktree-aware spawn failures.
 *
 * Why the timeout override exists: @clinebot/core 0.0.38 hard-codes a 30s
 * timeout in both the tool wrapper (`bashTimeoutMs`) and the process executor
 * (`timeoutMs`), and exposes no session-level setting for either. The SDK tool
 * factory already accepts the knob, so this reuses the SDK factories instead of
 * reimplementing the tool.
 *
 * Why the executor is wrapped: a deleted cwd makes every command fail with
 * `spawn /bin/bash ENOENT`, which reads as a dead shell executor. See
 * cline-worktree-diagnosis.
 *
 * TODO: drop the timeout override once @clinebot/core threads `bashTimeoutMs`
 * through `CoreSessionConfig` / `LocalRuntimeStartOptions`.
 */
function createClineSdkRunCommandsTool(options: CreateClineSdkToolOverridesOptions): ClineSdkExtraTool | null {
	const timeoutMs = options.commandTimeoutMs;
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return null;
	}
	const bashExecutor = createDefaultExecutors({ bash: { timeoutMs } }).bash;
	if (!bashExecutor) {
		return null;
	}
	const tools = createDefaultTools({
		cwd: options.cwd,
		bashTimeoutMs: timeoutMs,
		executors: { bash: createDiagnosingBashExecutor(bashExecutor, options.failureLog) },
	});
	return tools.find((tool) => tool.name === "run_commands") ?? null;
}

/**
 * Build the default-tool overrides Kanban registers through
 * `localRuntime.extraTools`.
 *
 * The SDK composes tools as `[...builtinTools, ...extraTools]` and the agent
 * runtime stores them in a name-keyed map, so a later entry replaces the
 * builtin of the same name for both the model-facing schema and execution.
 */
export function createClineSdkToolOverrides(options: CreateClineSdkToolOverridesOptions): ClineSdkExtraTool[] {
	const overrides: ClineSdkExtraTool[] = [];
	const readFilesTool = createClineSdkReadFilesTool(options);
	if (readFilesTool) {
		overrides.push(readFilesTool);
	}
	const runCommandsTool = createClineSdkRunCommandsTool(options);
	if (runCommandsTool) {
		overrides.push(runCommandsTool);
	}
	return overrides;
}

export async function createClineSdkSessionHost(): Promise<ClineSdkSessionHost> {
	return await ClineCore.create({
		backendMode: "auto",
		telemetry: getCliTelemetryService(),
	});
}

export function resolveClineSdkDataDir(): string {
	return resolveClineDataDir();
}
export async function buildClineSdkWorkspaceMetadata(cwd: string): Promise<string> {
	return await buildWorkspaceMetadata(cwd);
}

export function createClineSdkUserInstructionService(workspacePath: string): ClineSdkUserInstructionService {
	return createUserInstructionConfigService({
		skills: { workspacePath },
		rules: { workspacePath },
		workflows: { workspacePath },
	});
}

export function listClineSdkWorkflowSlashCommands(service?: ClineSdkUserInstructionService): ClineSdkSlashCommand[] {
	const builtIns: ClineSdkSlashCommand[] = CLINE_BUILTIN_SLASH_COMMANDS.map((command) => ({
		name: command.name,
		instructions: "",
		description: command.description,
	}));
	if (!service) {
		return builtIns;
	}
	const byName = new Map<string, ClineSdkSlashCommand>();
	for (const command of builtIns) {
		byName.set(command.name, command);
	}
	for (const command of service.listRuntimeCommands()) {
		if (byName.has(command.name)) {
			continue;
		}
		byName.set(command.name, {
			name: command.name,
			instructions: command.instructions,
			description: command.kind === "workflow" ? "Workflow command" : "Skill command",
		});
	}
	return [...byName.values()];
}

export function resolveClineSdkWorkflowSlashCommand(prompt: string, service: ClineSdkUserInstructionService): string {
	return service.resolveRuntimeSlashCommand(prompt);
}

export function loadClineSdkRulesForSystemPrompt(service: ClineSdkUserInstructionService): string {
	const rules = service
		.listRecords<RuleConfig>("rule")
		.map((record) => record.item)
		.filter(isRuleEnabled)
		.sort((left, right) => left.name.localeCompare(right.name));
	return formatRulesForSystemPrompt(rules);
}

export async function resolveClineSdkSystemPrompt(input: {
	cwd: string;
	providerId: string;
	rules?: string;
}): Promise<string> {
	// The Cline SDK can run against non-Cline providers too, but only the
	// "cline" provider expects the extra workspace metadata block that powers
	// its repo-aware behavior in the same way the official CLI does.
	const shouldAppendWorkspaceMetadata = input.providerId === "cline";
	const workspaceMetadata = shouldAppendWorkspaceMetadata ? await buildWorkspaceMetadata(input.cwd) : "";
	return getClineDefaultSystemPrompt({
		ide: "Kanban",
		rootPath: input.cwd,
		providerId: input.providerId,
		metadata: workspaceMetadata,
		rules: input.rules ?? "",
	});
}

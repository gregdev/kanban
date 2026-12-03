// Shared task-session start orchestration.
//
// Both the browser-facing runtime API and optional startup auto-resume need the
// same agent resolution, worktree, Cline provider, and checkpoint behavior. Keep
// it here so the two call sites cannot drift apart.
//
// This module is also the ONE place the global session cap is enforced: the UI
// start action, CLI `task start`, linked-task auto-start, and startup
// auto-resume all funnel through `startWorkspaceTaskSession`, so a new start
// path that skips this function would silently bypass the limit.
import { createClineProviderService } from "../cline-sdk/cline-provider-service";
import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type { RuntimeConfigState } from "../config/runtime-config";
import type {
	RuntimeTaskSessionCapacity,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { isHomeAgentSessionId } from "../core/home-agent-session";
import { resolveTaskTitle } from "../core/task-title.js";
import { pathExists } from "../fs/path-exists";
import { resolveAgentCommand } from "../terminal/agent-registry";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import { resolveTaskCwd } from "../workspace/task-worktree";
import { captureTaskTurnCheckpoint } from "../workspace/turn-checkpoints";
import { describeTaskSessionCapacityLimit, evaluateTaskSessionCapacity } from "./task-session-capacity";

/**
 * Starts this runtime process has already committed to. Registered
 * synchronously, in the same tick as the capacity evaluation, so two
 * simultaneous starts cannot both claim the last free slot.
 *
 * This is deliberately separate from the linked-task auto-start in-flight set:
 * that one dedupes "the same dependent twice" per workspace, while this one
 * counts every workspace's in-progress start toward the global cap.
 */
const startingTaskSessionKeys = new Set<string>();

function createStartingTaskSessionKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}\u0000${taskId}`;
}

function listStartingTaskSessionIds(): string[] {
	const taskIds: string[] = [];
	for (const key of startingTaskSessionKeys) {
		const separatorIndex = key.indexOf("\u0000");
		if (separatorIndex >= 0) {
			taskIds.push(key.slice(separatorIndex + 1));
		}
	}
	return taskIds;
}

/**
 * A `running` summary with no pid is the corpse of a session the runtime never
 * got to close (crash, hard kill, host restart). Startup reconciliation turns
 * those into `interrupted`, but a restore can still meet one that was written
 * after reconciliation ran.
 */
function isPhantomRunningSummary(summary: RuntimeTaskSessionSummary): boolean {
	return summary.state === "running" && summary.pid === null;
}

export interface StartWorkspaceTaskSessionDependencies {
	getScopedTerminalManager: (scope: RuntimeTrpcWorkspaceScope) => Promise<TerminalSessionManager>;
	getScopedClineTaskSessionService: (scope: RuntimeTrpcWorkspaceScope) => Promise<ClineTaskSessionService>;
	loadScopedRuntimeConfig: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeConfigState>;
	/**
	 * Task ids that already own a running agent session in *any* workspace.
	 * The cap protects one shared machine, so the count must never be
	 * workspace-local. Read synchronously so the capacity decision and the
	 * in-flight reservation below happen in a single atomic tick.
	 */
	listRunningTaskSessionIds?: () => readonly string[];
	broadcastTaskChatCleared?: (workspaceId: string, taskId: string) => void;
	clineProviderService?: ReturnType<typeof createClineProviderService>;
	/**
	 * Journalled one-line diagnostics: a start refused because the worktree is
	 * gone, or a client path that disagreed with the task worktree. Every runtime
	 * caller passes its logger; a caller without one stays silent.
	 */
	warn?: (message: string) => void;
}

async function resolveExistingTaskCwdOrEnsure(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
	/**
	 * Only used when a worktree has to be created here. An existing worktree is
	 * never re-prepared from this path beyond a pending setup retry.
	 */
	worktreeSetup: RuntimeConfigState["worktreeSetup"];
}): Promise<string> {
	try {
		return await resolveTaskCwd({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: options.baseRef,
			ensure: false,
		});
	} catch {
		return await resolveTaskCwd({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: options.baseRef,
			ensure: true,
			// Only carry the key when a command is actually configured, so the
			// worktree module's default (built-in pnpm detection) still applies.
			...(options.worktreeSetup ? { worktreeSetup: options.worktreeSetup } : {}),
		});
	}
}

export async function startWorkspaceTaskSession(
	deps: StartWorkspaceTaskSessionDependencies,
	workspaceScope: RuntimeTrpcWorkspaceScope,
	body: RuntimeTaskSessionStartRequest,
): Promise<RuntimeTaskSessionStartResponse> {
	try {
		const requestedClineTaskMode = body.mode ?? "act";
		const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);

		// Global session cap. The requested task is excluded from the count, so
		// restarting a task that already occupies a slot (resume, retry after
		// abort, a stale "Start" on a running card) replaces its own slot instead
		// of competing for a new one.
		const capacity = evaluateTaskSessionCapacity({
			runningSessionIds: deps.listRunningTaskSessionIds?.() ?? [],
			startingSessionIds: listStartingTaskSessionIds(),
			requestedTaskId: body.taskId,
			limit: scopedRuntimeConfig.maxConcurrentTaskSessions,
		});
		if (!capacity.allowed) {
			const details: RuntimeTaskSessionCapacity = {
				running: capacity.runningTaskIds,
				limit: capacity.limit,
			};
			return {
				ok: false,
				summary: null,
				error: describeTaskSessionCapacityLimit(details),
				capacity: details,
			};
		}

		// Reserve before the first await so a concurrent start sees this slot.
		const startingKey = createStartingTaskSessionKey(workspaceScope.workspaceId, body.taskId);
		startingTaskSessionKeys.add(startingKey);
		try {
			return await startReservedTaskSession(deps, workspaceScope, body, {
				scopedRuntimeConfig,
				requestedClineTaskMode,
			});
		} finally {
			startingTaskSessionKeys.delete(startingKey);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			summary: null,
			error: message,
		};
	}
}

async function startReservedTaskSession(
	deps: StartWorkspaceTaskSessionDependencies,
	workspaceScope: RuntimeTrpcWorkspaceScope,
	body: RuntimeTaskSessionStartRequest,
	context: {
		scopedRuntimeConfig: RuntimeConfigState;
		requestedClineTaskMode: "act" | "plan";
	},
): Promise<RuntimeTaskSessionStartResponse> {
	// Every real caller (the browser API, queued starts, linked auto-start,
	// startup auto-resume) threads the runtime journal in here.
	const warn = deps.warn ?? (() => {});
	if (body.resumeFromTrash) {
		deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
	}
	const { scopedRuntimeConfig, requestedClineTaskMode } = context;
	const taskCwd = isHomeAgentSessionId(body.taskId)
		? workspaceScope.workspacePath
		: await resolveExistingTaskCwdOrEnsure({
				cwd: workspaceScope.workspacePath,
				taskId: body.taskId,
				baseRef: body.baseRef,
				worktreeSetup: scopedRuntimeConfig.worktreeSetup,
			});
	const shouldCaptureTurnCheckpoint = !body.resumeFromTrash && !isHomeAgentSessionId(body.taskId);

	// A caller may pin the worktree it just verified (a restore ensures one and
	// then asks for the session there). The canonical task worktree always wins:
	// a stale client path must never become the agent's cwd, because a session
	// in a deleted directory fails every command with a misleading
	// `spawn /bin/bash ENOENT`. Log the disagreement instead of obeying it.
	const requestedWorkspacePath = body.workspacePath?.trim() ?? "";
	if (requestedWorkspacePath && requestedWorkspacePath !== taskCwd) {
		warn(
			`Task ${body.taskId}: ignoring requested workspace ${requestedWorkspacePath}; the task worktree is ${taskCwd}.`,
		);
	}
	// The path above is normally re-created on demand, so a miss here means the
	// worktree vanished between resolution and start. Refuse loudly: starting an
	// agent in a missing directory is what surfaces as an unrelated-looking
	// shell error later.
	if (!isHomeAgentSessionId(body.taskId) && !(await pathExists(taskCwd))) {
		const reason = `The task worktree is missing at ${taskCwd}.`;
		warn(`Task ${body.taskId}: task session not started. ${reason}`);
		return {
			ok: false,
			summary: null,
			error: `${reason} Restore the task to create a fresh worktree, then start it again.`,
		};
	}

	// Per-task config source-of-truth precedence:
	//
	// agentId resolution (which agent runtime to use):
	//   1. previousTerminalAgentId — persisted in the terminal session summary from
	//      the last run; ensures trash-restore resumes with the same agent runtime.
	//   2. body.agentId — the card's current per-task agent override.
	//   3. scopedRuntimeConfig.selectedAgentId — the workspace-level default.
	//
	// clineSettings (which LLM model and reasoning profile the Cline agent uses):
	//   Always taken from the card's current override object. There is no
	//   session-level persistence for these;
	//   if the user changes the model on the card, the next session launch
	//   (including trash-restore) uses the updated values.
	const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
	const previousTerminalSummary = body.resumeFromTrash ? terminalManager.getSummary(body.taskId) : null;
	// A restore starts from the summary left by the session that died on the
	// card's old worktree. When that summary still claims `running` with no pid
	// there is no process behind it - it is the phantom a crash or hard kill
	// leaves - so its agent id must not decide how the restored task runs.
	// Anything else (idle, awaiting_review, interrupted) is a real record of the
	// last run and keeps deciding, which is what makes a restore resume with the
	// same agent runtime.
	const previousTerminalAgentId =
		previousTerminalSummary && !isPhantomRunningSummary(previousTerminalSummary)
			? (previousTerminalSummary.agentId ?? null)
			: null;
	const effectiveAgentId = previousTerminalAgentId ?? body.agentId ?? scopedRuntimeConfig.selectedAgentId;
	let useClinePath = effectiveAgentId === "cline";
	const shouldProbePersistedClineSession = body.resumeFromTrash && !useClinePath && previousTerminalAgentId === null;
	if (shouldProbePersistedClineSession) {
		// If the terminal summary already has a concrete non-Cline agentId,
		// skip Cline persisted-session probing. That probe can cold-start the
		// Cline session host and adds multi-second latency to Codex restores.
		const clineSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
		const persistedSession = await clineSessionService.rebindPersistedTaskSession(body.taskId).catch(() => null);
		if (persistedSession) {
			useClinePath = true;
		}
	}

	if (useClinePath) {
		return await startClineTaskSession(deps, workspaceScope, body, {
			taskCwd,
			requestedClineTaskMode,
			shouldCaptureTurnCheckpoint,
			agentCommandTimeoutSec: scopedRuntimeConfig.agentCommandTimeoutSec,
			clineContextCompaction: scopedRuntimeConfig.clineContextCompaction,
		});
	}

	return await startTerminalTaskSession(workspaceScope, body, scopedRuntimeConfig, terminalManager, {
		taskCwd,
		effectiveAgentId,
		shouldCaptureTurnCheckpoint,
	});
}

async function startClineTaskSession(
	deps: StartWorkspaceTaskSessionDependencies,
	workspaceScope: RuntimeTrpcWorkspaceScope,
	body: RuntimeTaskSessionStartRequest,
	context: {
		taskCwd: string;
		requestedClineTaskMode: "act" | "plan";
		shouldCaptureTurnCheckpoint: boolean;
		agentCommandTimeoutSec: number;
		clineContextCompaction: RuntimeConfigState["clineContextCompaction"];
	},
): Promise<RuntimeTaskSessionStartResponse> {
	const clineProviderService = deps.clineProviderService ?? createClineProviderService();
	const hasTaskLevelClineSettingsOverride = body.clineSettings !== undefined;
	const clineLaunchConfig = await clineProviderService.resolveLaunchConfig({
		providerIdOverride: body.clineSettings?.providerId ?? undefined,
		modelIdOverride: body.clineSettings?.modelId ?? undefined,
		...(hasTaskLevelClineSettingsOverride
			? {
					reasoningEffortOverride: body.clineSettings?.reasoningEffort ?? null,
				}
			: {}),
	});
	const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
	const resolvedClineTitle = resolveTaskTitle(body.taskTitle?.trim(), body.prompt);
	const summary = await clineTaskSessionService.startTaskSession({
		taskId: body.taskId,
		cwd: context.taskCwd,
		prompt: body.prompt,
		taskTitle: resolvedClineTitle.length > 0 ? resolvedClineTitle : undefined,
		images: body.images,
		resumeFromTrash: body.resumeFromTrash,
		providerId: clineLaunchConfig.providerId,
		modelId: clineLaunchConfig.modelId,
		mode: context.requestedClineTaskMode,
		startInPlanMode: body.startInPlanMode,
		apiKey: clineLaunchConfig.apiKey,
		baseUrl: clineLaunchConfig.baseUrl,
		reasoningEffort: clineLaunchConfig.reasoningEffort,
		agentCommandTimeoutSec: context.agentCommandTimeoutSec,
		clineContextCompaction: context.clineContextCompaction,
	});

	let nextSummary = summary;
	if (context.shouldCaptureTurnCheckpoint) {
		try {
			const nextTurn = (summary.latestTurnCheckpoint?.turn ?? 0) + 1;
			const checkpoint = await captureTaskTurnCheckpoint({
				cwd: context.taskCwd,
				taskId: body.taskId,
				turn: nextTurn,
			});
			nextSummary = clineTaskSessionService.applyTurnCheckpoint(body.taskId, checkpoint) ?? summary;
		} catch {
			// Best effort checkpointing only.
		}
	}

	return {
		ok: true,
		summary: nextSummary,
	};
}

async function startTerminalTaskSession(
	workspaceScope: RuntimeTrpcWorkspaceScope,
	body: RuntimeTaskSessionStartRequest,
	scopedRuntimeConfig: RuntimeConfigState,
	terminalManager: TerminalSessionManager,
	context: {
		taskCwd: string;
		effectiveAgentId: NonNullable<RuntimeTaskSessionStartRequest["agentId"]>;
		shouldCaptureTurnCheckpoint: boolean;
	},
): Promise<RuntimeTaskSessionStartResponse> {
	const resolvedConfig =
		context.effectiveAgentId !== scopedRuntimeConfig.selectedAgentId
			? { ...scopedRuntimeConfig, selectedAgentId: context.effectiveAgentId }
			: scopedRuntimeConfig;
	const resolved = resolveAgentCommand(resolvedConfig);
	if (!resolved) {
		return {
			ok: false,
			summary: null,
			error: "No runnable agent command is configured. Open Settings, install a supported CLI, and select it.",
		};
	}
	const summary = await terminalManager.startTaskSession({
		taskId: body.taskId,
		agentId: resolved.agentId,
		binary: resolved.binary,
		args: resolved.args,
		autonomousModeEnabled: scopedRuntimeConfig.agentAutonomousModeEnabled,
		cwd: context.taskCwd,
		prompt: body.prompt,
		images: body.images,
		startInPlanMode: body.startInPlanMode,
		resumeFromTrash: body.resumeFromTrash,
		cols: body.cols,
		rows: body.rows,
		workspaceId: workspaceScope.workspaceId,
	});

	let nextSummary = summary;
	if (context.shouldCaptureTurnCheckpoint) {
		try {
			const nextTurn = (summary.latestTurnCheckpoint?.turn ?? 0) + 1;
			const checkpoint = await captureTaskTurnCheckpoint({
				cwd: context.taskCwd,
				taskId: body.taskId,
				turn: nextTurn,
			});
			nextSummary = terminalManager.applyTurnCheckpoint(body.taskId, checkpoint) ?? summary;
		} catch {
			// Best effort checkpointing only.
		}
	}
	return {
		ok: true,
		summary: nextSummary,
	};
}

import { z } from "zod";
import {
	runtimeClineContextCompactionConfigPatchSchema,
	runtimeClineContextCompactionConfigSchema,
} from "./context-compaction-config.js";
import { runtimeTaskDefaultsSchema } from "./task-defaults.js";
export type { RuntimeTaskDefaults } from "./task-defaults.js";
import { runtimeWorktreeSetupSchema } from "./worktree-setup.js";
export type { RuntimeWorktreeSetup } from "./worktree-setup.js";
import { MAX_TASK_TITLE_MAX_CHARS, MIN_TASK_TITLE_MAX_CHARS, resolveTaskTitle } from "./task-title.js";
import { runtimeWebhookEndpointSchema } from "./webhooks.js";
export type { RuntimeWebhookEndpoint } from "./webhooks.js";

export const runtimeWorkspaceFileStatusSchema = z.enum([
	"modified",
	"added",
	"deleted",
	"renamed",
	"copied",
	"untracked",
	"unknown",
]);
export type RuntimeWorkspaceFileStatus = z.infer<typeof runtimeWorkspaceFileStatusSchema>;

export const runtimeWorkspaceFileChangeSchema = z.object({
	path: z.string(),
	previousPath: z.string().optional(),
	status: runtimeWorkspaceFileStatusSchema,
	additions: z.number(),
	deletions: z.number(),
	oldText: z.string().nullable(),
	newText: z.string().nullable(),
});
export type RuntimeWorkspaceFileChange = z.infer<typeof runtimeWorkspaceFileChangeSchema>;

export const runtimeWorkspaceChangesRequestSchema = z.object({
	taskId: z.string(),
	baseRef: z.string(),
	mode: z.enum(["working_copy", "last_turn"]).optional(),
});
export type RuntimeWorkspaceChangesRequest = z.infer<typeof runtimeWorkspaceChangesRequestSchema>;

export const runtimeWorkspaceChangesModeSchema = z.enum(["working_copy", "last_turn"]);
export type RuntimeWorkspaceChangesMode = z.infer<typeof runtimeWorkspaceChangesModeSchema>;

export const runtimeWorkspaceChangesResponseSchema = z.object({
	repoRoot: z.string(),
	generatedAt: z.number(),
	files: z.array(runtimeWorkspaceFileChangeSchema),
});
export type RuntimeWorkspaceChangesResponse = z.infer<typeof runtimeWorkspaceChangesResponseSchema>;

export const runtimeWorkspaceFileSearchRequestSchema = z.object({
	query: z.string(),
	limit: z.number().int().positive().optional(),
});
export type RuntimeWorkspaceFileSearchRequest = z.infer<typeof runtimeWorkspaceFileSearchRequestSchema>;

export const runtimeWorkspaceFileSearchMatchSchema = z.object({
	path: z.string(),
	name: z.string(),
	changed: z.boolean(),
});
export type RuntimeWorkspaceFileSearchMatch = z.infer<typeof runtimeWorkspaceFileSearchMatchSchema>;

export const runtimeWorkspaceFileSearchResponseSchema = z.object({
	query: z.string(),
	files: z.array(runtimeWorkspaceFileSearchMatchSchema),
});
export type RuntimeWorkspaceFileSearchResponse = z.infer<typeof runtimeWorkspaceFileSearchResponseSchema>;

export const runtimeSlashCommandSchema = z.object({
	name: z.string(),
	instructions: z.string(),
	description: z.string().optional(),
});
export type RuntimeSlashCommand = z.infer<typeof runtimeSlashCommandSchema>;

export const runtimeSlashCommandsResponseSchema = z.object({
	commands: z.array(runtimeSlashCommandSchema),
});
export type RuntimeSlashCommandsResponse = z.infer<typeof runtimeSlashCommandsResponseSchema>;

export const runtimeAgentIdSchema = z.enum(["claude", "codex", "gemini", "opencode", "droid", "kiro", "cline"]);
export type RuntimeAgentId = z.infer<typeof runtimeAgentIdSchema>;

const runtimeBoardColumnIdEnum = z.enum(["backlog", "in_progress", "review", "trash"]);
export const runtimeBoardColumnIdSchema = z.preprocess(
	(val) => (val === "done" ? "trash" : val),
	runtimeBoardColumnIdEnum,
);
export type RuntimeBoardColumnId = z.infer<typeof runtimeBoardColumnIdEnum>;

const runtimeTaskAutoReviewModeEnum = z.enum(["commit", "pr"]);
export const runtimeTaskAutoReviewModeSchema = z.preprocess(
	(val) => (val === "move_to_trash" || val === "move_to_done" ? "commit" : val),
	runtimeTaskAutoReviewModeEnum,
);
export type RuntimeTaskAutoReviewMode = z.infer<typeof runtimeTaskAutoReviewModeEnum>;

// Mirrors the SDK's `ReasoningSettings["effort"]` (`@cline/core`) minus `none`,
// which Kanban represents as "no override" instead. Keep the two in sync: the
// value round-trips from provider settings into the model picker and back, so a
// value the SDK accepts must be representable here or a save silently narrows it.
export const runtimeClineReasoningEffortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]);
export type RuntimeClineReasoningEffort = z.infer<typeof runtimeClineReasoningEffortSchema>;
export const runtimeTaskClineSettingsSchema = z.object({
	providerId: z.string().optional(),
	modelId: z.string().optional(),
	reasoningEffort: runtimeClineReasoningEffortSchema.optional(),
});
export type RuntimeTaskClineSettings = z.infer<typeof runtimeTaskClineSettingsSchema>;
export const runtimeTaskImageSchema = z.object({
	id: z.string(),
	data: z.string(),
	mimeType: z.string(),
	name: z.string().optional(),
});
export type RuntimeTaskImage = z.infer<typeof runtimeTaskImageSchema>;

const runtimeLegacyTaskClineReasoningEffortSchema = z.enum([
	"default",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

function normalizeRuntimeTaskClineSettings(input: {
	clineSettings?: RuntimeTaskClineSettings;
	clineProviderId?: string;
	clineModelId?: string;
	clineReasoningEffort?: z.infer<typeof runtimeLegacyTaskClineReasoningEffortSchema>;
}): RuntimeTaskClineSettings | undefined {
	if (input.clineSettings !== undefined) {
		return input.clineSettings;
	}
	const providerId = input.clineProviderId?.trim();
	const modelId = input.clineModelId?.trim();
	if (!providerId && !modelId && input.clineReasoningEffort === undefined) {
		return undefined;
	}
	return {
		...(providerId ? { providerId } : {}),
		...(modelId ? { modelId } : {}),
		...(input.clineReasoningEffort && input.clineReasoningEffort !== "default"
			? { reasoningEffort: input.clineReasoningEffort }
			: {}),
	};
}

export const runtimeTaskPendingGitActionSchema = z.object({
	action: runtimeTaskAutoReviewModeSchema,
	requestedAt: z.number(),
	headCommitAtRequest: z.string().nullable(),
	baseHeadCommitAtRequest: z.string().nullable().default(null),
	attempt: z.number().int().nonnegative().default(0),
});
export type RuntimeTaskPendingGitAction = z.infer<typeof runtimeTaskPendingGitActionSchema>;

export const runtimeTaskAutoReviewNoticeSchema = z.object({
	kind: z.literal("commit_not_landed"),
	baseRef: z.string(),
	detectedAt: z.number(),
});
export type RuntimeTaskAutoReviewNotice = z.infer<typeof runtimeTaskAutoReviewNoticeSchema>;

export const runtimeBoardCardSchema = z
	.object({
		id: z.string(),
		title: z.string().optional(),
		prompt: z.string(),
		startInPlanMode: z.boolean(),
		autoReviewEnabled: z.boolean().optional(),
		autoReviewMode: runtimeTaskAutoReviewModeSchema.optional(),
		images: z.array(runtimeTaskImageSchema).optional(),
		agentId: runtimeAgentIdSchema.optional(),
		clineSettings: runtimeTaskClineSettingsSchema.optional(),
		clineProviderId: z.string().optional(),
		clineModelId: z.string().optional(),
		clineReasoningEffort: runtimeLegacyTaskClineReasoningEffortSchema.optional(),
		baseRef: z.string(),
		createdAt: z.number(),
		updatedAt: z.number(),
		pendingGitAction: runtimeTaskPendingGitActionSchema.nullable().optional(),
		autoReviewNotice: runtimeTaskAutoReviewNoticeSchema.nullable().optional(),
	})
	.transform(
		({
			clineProviderId: _legacyProviderId,
			clineModelId: _legacyModelId,
			clineReasoningEffort: _legacyReasoningEffort,
			...card
		}) => {
			const clineSettings = normalizeRuntimeTaskClineSettings({
				clineSettings: card.clineSettings,
				clineProviderId: _legacyProviderId,
				clineModelId: _legacyModelId,
				clineReasoningEffort: _legacyReasoningEffort,
			});
			return {
				...card,
				...(clineSettings !== undefined ? { clineSettings } : {}),
				title: resolveTaskTitle(card.title, card.prompt),
			};
		},
	);
export type RuntimeBoardCard = z.infer<typeof runtimeBoardCardSchema>;

export const runtimeBoardColumnSchema = z.object({
	id: runtimeBoardColumnIdSchema,
	title: z.string(),
	cards: z.array(runtimeBoardCardSchema),
});
export type RuntimeBoardColumn = z.infer<typeof runtimeBoardColumnSchema>;

export const runtimeBoardDependencySchema = z.object({
	id: z.string(),
	fromTaskId: z.string(),
	toTaskId: z.string(),
	createdAt: z.number(),
});
export type RuntimeBoardDependency = z.infer<typeof runtimeBoardDependencySchema>;

export const runtimeBoardDataSchema = z.object({
	columns: z.array(runtimeBoardColumnSchema),
	dependencies: z.array(runtimeBoardDependencySchema).default([]),
});
export type RuntimeBoardData = z.infer<typeof runtimeBoardDataSchema>;

export const runtimeGitRepositoryInfoSchema = z.object({
	currentBranch: z.string().nullable(),
	defaultBranch: z.string().nullable(),
	branches: z.array(z.string()),
});
export type RuntimeGitRepositoryInfo = z.infer<typeof runtimeGitRepositoryInfoSchema>;

export const runtimeGitSyncActionSchema = z.enum(["fetch", "pull", "push"]);
export type RuntimeGitSyncAction = z.infer<typeof runtimeGitSyncActionSchema>;

export const runtimeGitSyncSummarySchema = z.object({
	currentBranch: z.string().nullable(),
	upstreamBranch: z.string().nullable(),
	changedFiles: z.number(),
	additions: z.number(),
	deletions: z.number(),
	aheadCount: z.number(),
	behindCount: z.number(),
});
export type RuntimeGitSyncSummary = z.infer<typeof runtimeGitSyncSummarySchema>;

export const runtimeGitSummaryResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeGitSyncSummarySchema,
	error: z.string().optional(),
});
export type RuntimeGitSummaryResponse = z.infer<typeof runtimeGitSummaryResponseSchema>;

export const runtimeGitSyncResponseSchema = z.object({
	ok: z.boolean(),
	action: runtimeGitSyncActionSchema,
	summary: runtimeGitSyncSummarySchema,
	output: z.string(),
	error: z.string().optional(),
});
export type RuntimeGitSyncResponse = z.infer<typeof runtimeGitSyncResponseSchema>;

export const runtimeGitCheckoutRequestSchema = z.object({
	branch: z.string(),
});
export type RuntimeGitCheckoutRequest = z.infer<typeof runtimeGitCheckoutRequestSchema>;

export const runtimeGitCheckoutResponseSchema = z.object({
	ok: z.boolean(),
	branch: z.string(),
	summary: runtimeGitSyncSummarySchema,
	output: z.string(),
	error: z.string().optional(),
});
export type RuntimeGitCheckoutResponse = z.infer<typeof runtimeGitCheckoutResponseSchema>;

export const runtimeGitDiscardResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeGitSyncSummarySchema,
	output: z.string(),
	error: z.string().optional(),
});
export type RuntimeGitDiscardResponse = z.infer<typeof runtimeGitDiscardResponseSchema>;

export const runtimeTaskSessionStateSchema = z.enum(["idle", "running", "awaiting_review", "failed", "interrupted"]);
export type RuntimeTaskSessionState = z.infer<typeof runtimeTaskSessionStateSchema>;

export const runtimeTaskSessionModeSchema = z.enum(["act", "plan"]);
export type RuntimeTaskSessionMode = z.infer<typeof runtimeTaskSessionModeSchema>;

export const runtimeTaskSessionReviewReasonSchema = z
	.enum(["attention", "exit", "error", "interrupted", "hook"])
	.nullable();
export type RuntimeTaskSessionReviewReason = z.infer<typeof runtimeTaskSessionReviewReasonSchema>;

/**
 * Who ended the session that was active when the runtime stopped owning it.
 *
 * `runtime_restart` is startup reconciliation: the previous runtime process is
 * gone (crash, hard kill, power loss, WSL/VM restart). `runtime_shutdown` is the
 * graceful shutdown path, which can also fire while an agent turn is mid-flight.
 */
export const runtimeTaskSessionInterruptionCauseSchema = z.enum(["runtime_restart", "runtime_shutdown"]);
export type RuntimeTaskSessionInterruptionCause = z.infer<typeof runtimeTaskSessionInterruptionCauseSchema>;

/**
 * Provenance for a session that was interrupted by the runtime going away.
 *
 * Interruption is not completion: the card stays in the column it was in, and
 * the worktree is deliberately kept because in-flight work may be its only
 * copy. This record is what the UI badges and the startup log line reads.
 */
export const runtimeTaskSessionInterruptionSchema = z.object({
	/** Epoch ms when the runtime noticed the session had no live owner. */
	interruptedAt: z.number(),
	cause: runtimeTaskSessionInterruptionCauseSchema,
	/** State the session was persisted in before reconciliation. */
	previousState: runtimeTaskSessionStateSchema,
	/** True when the task worktree was left on disk for the user to recover. */
	worktreeRetained: z.boolean(),
});
export type RuntimeTaskSessionInterruption = z.infer<typeof runtimeTaskSessionInterruptionSchema>;

export const runtimeTaskHookActivitySchema = z.object({
	activityText: z.string().nullable().default(null),
	toolName: z.string().nullable().default(null),
	toolInputSummary: z.string().nullable().default(null),
	finalMessage: z.string().nullable().default(null),
	hookEventName: z.string().nullable().default(null),
	notificationType: z.string().nullable().default(null),
	source: z.string().nullable().default(null),
});
export type RuntimeTaskHookActivity = z.infer<typeof runtimeTaskHookActivitySchema>;

export const runtimeTaskTurnCheckpointSchema = z.object({
	turn: z.number().int().positive(),
	ref: z.string(),
	commit: z.string(),
	createdAt: z.number(),
});
export type RuntimeTaskTurnCheckpoint = z.infer<typeof runtimeTaskTurnCheckpointSchema>;

/**
 * Accumulated token and cost usage for one task session.
 *
 * Owned by the runtime, not the board: it lives on the session summary (the
 * `sessions.json` record the Cline session service already persists next to
 * state and mode) and is projected into the board snapshot for display. Token
 * totals come from the SDK's `usage` agent events through the SDK's own
 * `accumulateUsageTotals`; `totalCost` is the SDK-normalized USD cost and stays
 * `0` for providers where the SDK cannot resolve one.
 */
export const runtimeTaskSessionUsageSchema = z.object({
	inputTokens: z.number().int().nonnegative().default(0),
	outputTokens: z.number().int().nonnegative().default(0),
	cacheReadTokens: z.number().int().nonnegative().default(0),
	cacheWriteTokens: z.number().int().nonnegative().default(0),
	/** USD cost accumulated from the SDK. `0` means "not resolved", so never render it as $0.00. */
	totalCost: z.number().nonnegative().default(0),
	/**
	 * Prompt size of the most recent model request. `null` until a request has
	 * reported usage.
	 */
	contextTokens: z.number().int().nonnegative().nullable().default(null),
	/**
	 * Model context window resolved from the installed SDK model catalog.
	 * `null` when the catalog has no entry for the model: the UI then shows
	 * tokens instead of a percentage rather than guessing a window.
	 */
	contextWindowTokens: z.number().int().positive().nullable().default(null),
});
export type RuntimeTaskSessionUsage = z.infer<typeof runtimeTaskSessionUsageSchema>;

export const runtimeTaskSessionSummarySchema = z.object({
	taskId: z.string(),
	state: runtimeTaskSessionStateSchema,
	mode: runtimeTaskSessionModeSchema.nullable().optional(),
	agentId: runtimeAgentIdSchema.nullable(),
	workspacePath: z.string().nullable(),
	pid: z.number().nullable(),
	startedAt: z.number().nullable(),
	updatedAt: z.number(),
	lastOutputAt: z.number().nullable(),
	reviewReason: runtimeTaskSessionReviewReasonSchema,
	exitCode: z.number().nullable(),
	lastHookAt: z.number().nullable().default(null),
	latestHookActivity: runtimeTaskHookActivitySchema.nullable().default(null),
	warningMessage: z.string().nullable().optional(),
	latestTurnCheckpoint: runtimeTaskTurnCheckpointSchema.nullable().optional(),
	previousTurnCheckpoint: runtimeTaskTurnCheckpointSchema.nullable().optional(),
	/**
	 * Present only when the runtime went away while this session was active.
	 * Older persisted summaries do not carry it, so it stays optional.
	 */
	interruption: runtimeTaskSessionInterruptionSchema.nullable().optional(),
	/**
	 * Accumulated tokens/cost for this task session. Runtime-owned: written with
	 * `sessions.json`, never from board state, so a UI or CLI save cannot race
	 * or overwrite it with a stale card value. Older summaries omit it.
	 */
	usage: runtimeTaskSessionUsageSchema.nullable().optional(),
});
export type RuntimeTaskSessionSummary = z.infer<typeof runtimeTaskSessionSummarySchema>;

/**
 * A task worktree kept on purpose because its card is Done. Server-owned: the
 * board save never writes it, it travels with the state snapshot so a Done card
 * can offer "Clean up worktree" and the settings dialog can show the count.
 */
export const runtimeRetainedTaskWorktreeSchema = z.object({
	taskId: z.string(),
	title: z.string(),
	path: z.string(),
});
export type RuntimeRetainedTaskWorktree = z.infer<typeof runtimeRetainedTaskWorktreeSchema>;

export const runtimeWorkspaceStateResponseSchema = z.object({
	repoPath: z.string(),
	statePath: z.string(),
	git: runtimeGitRepositoryInfoSchema,
	board: runtimeBoardDataSchema,
	sessions: z.record(z.string(), runtimeTaskSessionSummarySchema),
	revision: z.number(),
	/**
	 * Task ids waiting for a free agent-session slot, oldest first. Server-owned:
	 * the board save never writes it, it only travels with the snapshot so the
	 * board can render a "queued" badge.
	 */
	queuedTaskStarts: z.array(z.string()).optional(),
	/**
	 * Done cards whose worktree was kept by `keepTaskWorktreesOnDone`.
	 * Server-owned for the same reason as `queuedTaskStarts`: it drives the
	 * "Clean up worktree" card action and is deliberately not persisted.
	 */
	retainedTaskWorktrees: z.array(runtimeRetainedTaskWorktreeSchema).optional(),
});
export type RuntimeWorkspaceStateResponse = z.infer<typeof runtimeWorkspaceStateResponseSchema>;

export const runtimeWorkspaceStateSaveRequestSchema = z.object({
	board: runtimeBoardDataSchema,
	sessions: z.record(z.string(), runtimeTaskSessionSummarySchema),
	expectedRevision: z.number().int().nonnegative().optional(),
});
export type RuntimeWorkspaceStateSaveRequest = z.infer<typeof runtimeWorkspaceStateSaveRequestSchema>;

export const runtimeWorkspaceStateConflictResponseSchema = z.object({
	error: z.string(),
	currentRevision: z.number(),
});
export type RuntimeWorkspaceStateConflictResponse = z.infer<typeof runtimeWorkspaceStateConflictResponseSchema>;

export const runtimeWorkspaceStateNotifyResponseSchema = z.object({
	ok: z.boolean(),
});
export type RuntimeWorkspaceStateNotifyResponse = z.infer<typeof runtimeWorkspaceStateNotifyResponseSchema>;

export const runtimeProjectTaskCountsSchema = z.object({
	backlog: z.number(),
	in_progress: z.number(),
	review: z.number(),
	trash: z.number(),
});
export type RuntimeProjectTaskCounts = z.infer<typeof runtimeProjectTaskCountsSchema>;

export const runtimeProjectSummarySchema = z.object({
	id: z.string(),
	path: z.string(),
	name: z.string(),
	taskCounts: runtimeProjectTaskCountsSchema,
});
export type RuntimeProjectSummary = z.infer<typeof runtimeProjectSummarySchema>;

export const runtimeTaskWorkspaceMetadataSchema = z.object({
	taskId: z.string(),
	path: z.string(),
	exists: z.boolean(),
	baseRef: z.string(),
	branch: z.string().nullable(),
	isDetached: z.boolean(),
	headCommit: z.string().nullable(),
	changedFiles: z.number().nullable(),
	additions: z.number().nullable(),
	deletions: z.number().nullable(),
	stateVersion: z.number().int().nonnegative(),
});
export type RuntimeTaskWorkspaceMetadata = z.infer<typeof runtimeTaskWorkspaceMetadataSchema>;

export const runtimeWorkspaceMetadataSchema = z.object({
	homeGitSummary: runtimeGitSyncSummarySchema.nullable(),
	homeGitStateVersion: z.number().int().nonnegative(),
	taskWorkspaces: z.array(runtimeTaskWorkspaceMetadataSchema),
});
export type RuntimeWorkspaceMetadata = z.infer<typeof runtimeWorkspaceMetadataSchema>;

export const runtimeClineMcpServerAuthStatusSchema = z.object({
	serverName: z.string(),
	oauthSupported: z.boolean(),
	oauthConfigured: z.boolean(),
	lastError: z.string().nullable(),
	lastAuthenticatedAt: z.number().nullable(),
});
export type RuntimeClineMcpServerAuthStatus = z.infer<typeof runtimeClineMcpServerAuthStatusSchema>;

export const runtimeStateStreamSnapshotMessageSchema = z.object({
	type: z.literal("snapshot"),
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
	workspaceState: runtimeWorkspaceStateResponseSchema.nullable(),
	workspaceMetadata: runtimeWorkspaceMetadataSchema.nullable(),
	clineSessionContextVersion: z.number().int().nonnegative(),
});
export type RuntimeStateStreamSnapshotMessage = z.infer<typeof runtimeStateStreamSnapshotMessageSchema>;

export const runtimeStateStreamWorkspaceStateMessageSchema = z.object({
	type: z.literal("workspace_state_updated"),
	workspaceId: z.string(),
	workspaceState: runtimeWorkspaceStateResponseSchema,
});
export type RuntimeStateStreamWorkspaceStateMessage = z.infer<typeof runtimeStateStreamWorkspaceStateMessageSchema>;

export const runtimeStateStreamTaskSessionsMessageSchema = z.object({
	type: z.literal("task_sessions_updated"),
	workspaceId: z.string(),
	summaries: z.array(runtimeTaskSessionSummarySchema),
});
export type RuntimeStateStreamTaskSessionsMessage = z.infer<typeof runtimeStateStreamTaskSessionsMessageSchema>;

export const runtimeStateStreamProjectsMessageSchema = z.object({
	type: z.literal("projects_updated"),
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
});
export type RuntimeStateStreamProjectsMessage = z.infer<typeof runtimeStateStreamProjectsMessageSchema>;

export const runtimeStateStreamWorkspaceMetadataMessageSchema = z.object({
	type: z.literal("workspace_metadata_updated"),
	workspaceId: z.string(),
	workspaceMetadata: runtimeWorkspaceMetadataSchema,
});
export type RuntimeStateStreamWorkspaceMetadataMessage = z.infer<
	typeof runtimeStateStreamWorkspaceMetadataMessageSchema
>;

export const runtimeStateStreamTaskReadyForReviewMessageSchema = z.object({
	type: z.literal("task_ready_for_review"),
	workspaceId: z.string(),
	taskId: z.string(),
	triggeredAt: z.number(),
	/**
	 * Why the card needs attention. `review` is the historical "agent finished a
	 * turn" notification; `interrupted` reuses the same channel for a session the
	 * runtime left behind so the user is not left guessing. Defaults to `review`
	 * so older senders keep their meaning.
	 */
	reason: z.enum(["review", "interrupted"]).default("review"),
});
export type RuntimeStateStreamTaskReadyForReviewMessage = z.infer<
	typeof runtimeStateStreamTaskReadyForReviewMessageSchema
>;

export const runtimeStateStreamTaskChatMessageSchema = z.object({
	type: z.literal("task_chat_message"),
	workspaceId: z.string(),
	taskId: z.string(),
	message: z.lazy(() => runtimeTaskChatMessageSchema),
});
export type RuntimeStateStreamTaskChatMessage = z.infer<typeof runtimeStateStreamTaskChatMessageSchema>;

export const runtimeStateStreamTaskChatClearedMessageSchema = z.object({
	type: z.literal("task_chat_cleared"),
	workspaceId: z.string(),
	taskId: z.string(),
});
export type RuntimeStateStreamTaskChatClearedMessage = z.infer<typeof runtimeStateStreamTaskChatClearedMessageSchema>;

export const runtimeStateStreamMcpAuthUpdatedMessageSchema = z.object({
	type: z.literal("mcp_auth_updated"),
	statuses: z.array(runtimeClineMcpServerAuthStatusSchema),
});
export type RuntimeStateStreamMcpAuthUpdatedMessage = z.infer<typeof runtimeStateStreamMcpAuthUpdatedMessageSchema>;

export const runtimeStateStreamClineSessionContextUpdatedMessageSchema = z.object({
	type: z.literal("cline_session_context_updated"),
	version: z.number().int().nonnegative(),
});
export type RuntimeStateStreamClineSessionContextUpdatedMessage = z.infer<
	typeof runtimeStateStreamClineSessionContextUpdatedMessageSchema
>;

export const runtimeStateStreamErrorMessageSchema = z.object({
	type: z.literal("error"),
	message: z.string(),
});
export type RuntimeStateStreamErrorMessage = z.infer<typeof runtimeStateStreamErrorMessageSchema>;

export const runtimeStateStreamMessageSchema = z.discriminatedUnion("type", [
	runtimeStateStreamSnapshotMessageSchema,
	runtimeStateStreamWorkspaceStateMessageSchema,
	runtimeStateStreamTaskSessionsMessageSchema,
	runtimeStateStreamProjectsMessageSchema,
	runtimeStateStreamWorkspaceMetadataMessageSchema,
	runtimeStateStreamTaskReadyForReviewMessageSchema,
	runtimeStateStreamTaskChatMessageSchema,
	runtimeStateStreamTaskChatClearedMessageSchema,
	runtimeStateStreamMcpAuthUpdatedMessageSchema,
	runtimeStateStreamClineSessionContextUpdatedMessageSchema,
	runtimeStateStreamErrorMessageSchema,
]);
export type RuntimeStateStreamMessage = z.infer<typeof runtimeStateStreamMessageSchema>;

export const runtimeProjectsResponseSchema = z.object({
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
});
export type RuntimeProjectsResponse = z.infer<typeof runtimeProjectsResponseSchema>;

export const runtimeProjectAddRequestSchema = z
	.object({
		path: z.string().optional(),
		gitUrl: z.string().optional(),
		initializeGit: z.boolean().optional(),
	})
	.refine((data) => data.path || data.gitUrl, { message: "Either path or gitUrl is required" });
export type RuntimeProjectAddRequest = z.infer<typeof runtimeProjectAddRequestSchema>;

export const runtimeProjectAddResponseSchema = z.object({
	ok: z.boolean(),
	project: runtimeProjectSummarySchema.nullable(),
	requiresGitInitialization: z.boolean().optional(),
	error: z.string().optional(),
});
export type RuntimeProjectAddResponse = z.infer<typeof runtimeProjectAddResponseSchema>;

export const runtimeProjectDirectoryPickerResponseSchema = z.object({
	ok: z.boolean(),
	path: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimeProjectDirectoryPickerResponse = z.infer<typeof runtimeProjectDirectoryPickerResponseSchema>;

export const runtimeDirectoryListEntrySchema = z.object({
	name: z.string(),
	path: z.string(),
	isGitRepository: z.boolean(),
});
export type RuntimeDirectoryListEntry = z.infer<typeof runtimeDirectoryListEntrySchema>;

export const runtimeDirectoryListRequestSchema = z.object({
	path: z.string().optional(),
});
export type RuntimeDirectoryListRequest = z.infer<typeof runtimeDirectoryListRequestSchema>;

export const runtimeDirectoryListResponseSchema = z.object({
	ok: z.boolean(),
	currentPath: z.string(),
	parentPath: z.string().nullable(),
	rootPath: z.string(),
	entries: z.array(runtimeDirectoryListEntrySchema),
	error: z.string().optional(),
});
export type RuntimeDirectoryListResponse = z.infer<typeof runtimeDirectoryListResponseSchema>;

export const runtimeProjectRemoveRequestSchema = z.object({
	projectId: z.string(),
});
export type RuntimeProjectRemoveRequest = z.infer<typeof runtimeProjectRemoveRequestSchema>;

export const runtimeProjectRemoveResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeProjectRemoveResponse = z.infer<typeof runtimeProjectRemoveResponseSchema>;

export const runtimeWorktreeEnsureRequestSchema = z.object({
	taskId: z.string(),
	baseRef: z.string(),
});
export type RuntimeWorktreeEnsureRequest = z.infer<typeof runtimeWorktreeEnsureRequestSchema>;

export const runtimeWorktreeEnsureResponseSchema = z.union([
	z.object({
		ok: z.literal(true),
		path: z.string(),
		baseRef: z.string(),
		baseCommit: z.string(),
		warning: z.string().optional(),
		error: z.string().optional(),
	}),
	z.object({
		ok: z.literal(false),
		path: z.null(),
		baseRef: z.string(),
		baseCommit: z.null(),
		error: z.string().optional(),
	}),
]);
export type RuntimeWorktreeEnsureResponse = z.infer<typeof runtimeWorktreeEnsureResponseSchema>;

export const runtimeWorktreeDeleteRequestSchema = z.object({
	taskId: z.string(),
	/**
	 * Explicit cleanup: the user asked for this worktree, so
	 * `keepTaskWorktreesOnDone` does not apply.
	 */
	force: z.boolean().optional(),
	/**
	 * Explicit confirmation to remove a worktree with uncommitted tracked
	 * changes. Without it, an explicit cleanup refuses and reports `dirty`.
	 */
	confirmDirty: z.boolean().optional(),
});
export type RuntimeWorktreeDeleteRequest = z.infer<typeof runtimeWorktreeDeleteRequestSchema>;

export const runtimeWorktreeDeleteResponseSchema = z.object({
	ok: z.boolean(),
	removed: z.boolean(),
	/** True when the keep policy retained the worktree instead of removing it. */
	retained: z.boolean().optional(),
	/** True when removal was refused because tracked files have uncommitted changes. */
	dirty: z.boolean().optional(),
	/** True when removal was refused because the worktree has commits missing from its base ref. */
	unlandedCommits: z.boolean().optional(),
	error: z.string().optional(),
});
export type RuntimeWorktreeDeleteResponse = z.infer<typeof runtimeWorktreeDeleteResponseSchema>;

export const runtimeRetainedTaskWorktreesResponseSchema = z.object({
	worktrees: z.array(runtimeRetainedTaskWorktreeSchema),
});
export type RuntimeRetainedTaskWorktreesResponse = z.infer<typeof runtimeRetainedTaskWorktreesResponseSchema>;

export const runtimeRetainedTaskWorktreesCleanupRequestSchema = z.object({
	/**
	 * Explicit confirmation to also remove worktrees with uncommitted tracked
	 * changes. Without it those entries are reported back as `dirty`.
	 */
	confirmDirty: z.boolean().optional(),
});
export type RuntimeRetainedTaskWorktreesCleanupRequest = z.infer<
	typeof runtimeRetainedTaskWorktreesCleanupRequestSchema
>;

export const runtimeRetainedTaskWorktreeCleanupEntrySchema = z.object({
	taskId: z.string(),
	path: z.string(),
});
export type RuntimeRetainedTaskWorktreeCleanupEntry = z.infer<typeof runtimeRetainedTaskWorktreeCleanupEntrySchema>;

export const runtimeRetainedTaskWorktreesCleanupResponseSchema = z.object({
	ok: z.boolean(),
	removed: z.array(runtimeRetainedTaskWorktreeCleanupEntrySchema),
	dirty: z.array(runtimeRetainedTaskWorktreeCleanupEntrySchema),
	failed: z.array(
		z.object({
			taskId: z.string(),
			path: z.string(),
			error: z.string(),
		}),
	),
});
export type RuntimeRetainedTaskWorktreesCleanupResponse = z.infer<
	typeof runtimeRetainedTaskWorktreesCleanupResponseSchema
>;

export const runtimeTaskWorkspaceInfoRequestSchema = z.object({
	taskId: z.string(),
	baseRef: z.string(),
});
export type RuntimeTaskWorkspaceInfoRequest = z.infer<typeof runtimeTaskWorkspaceInfoRequestSchema>;

export const runtimeTaskWorkspaceInfoResponseSchema = z.object({
	taskId: z.string(),
	path: z.string(),
	exists: z.boolean(),
	baseRef: z.string(),
	branch: z.string().nullable(),
	isDetached: z.boolean(),
	headCommit: z.string().nullable(),
});
export type RuntimeTaskWorkspaceInfoResponse = z.infer<typeof runtimeTaskWorkspaceInfoResponseSchema>;

export const runtimeProjectShortcutSchema = z.object({
	label: z.string(),
	command: z.string(),
	icon: z.string().optional(),
});
export type RuntimeProjectShortcut = z.infer<typeof runtimeProjectShortcutSchema>;

export const runtimeClineOauthProviderSchema = z.enum(["cline", "oca", "openai-codex"]);
export type RuntimeClineOauthProvider = z.infer<typeof runtimeClineOauthProviderSchema>;

export const runtimeClineProviderSettingsSchema = z.object({
	providerId: z.string().nullable(),
	modelId: z.string().nullable(),
	baseUrl: z.string().nullable(),
	reasoningEffort: runtimeClineReasoningEffortSchema.nullable().optional(),
	apiKeyConfigured: z.boolean(),
	oauthProvider: runtimeClineOauthProviderSchema.nullable(),
	oauthAccessTokenConfigured: z.boolean(),
	oauthRefreshTokenConfigured: z.boolean(),
	oauthAccountId: z.string().nullable(),
	oauthExpiresAt: z.number().int().positive().nullable(),
});
export type RuntimeClineProviderSettings = z.infer<typeof runtimeClineProviderSettingsSchema>;

export const runtimeClineAccountProfileSchema = z.object({
	accountId: z.string().nullable(),
	email: z.string().nullable(),
	displayName: z.string().nullable(),
});
export type RuntimeClineAccountProfile = z.infer<typeof runtimeClineAccountProfileSchema>;

export const runtimeClineAccountProfileResponseSchema = z.object({
	profile: runtimeClineAccountProfileSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeClineAccountProfileResponse = z.infer<typeof runtimeClineAccountProfileResponseSchema>;

export const runtimeClineKanbanAccessResponseSchema = z.object({
	enabled: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeClineKanbanAccessResponse = z.infer<typeof runtimeClineKanbanAccessResponseSchema>;

export const runtimeClineAccountOrganizationSchema = z.object({
	organizationId: z.string(),
	name: z.string(),
	active: z.boolean(),
	roles: z.array(z.string()),
});
export type RuntimeClineAccountOrganization = z.infer<typeof runtimeClineAccountOrganizationSchema>;

export const runtimeClineAccountOrganizationsResponseSchema = z.object({
	organizations: z.array(runtimeClineAccountOrganizationSchema),
	error: z.string().optional(),
});
export type RuntimeClineAccountOrganizationsResponse = z.infer<typeof runtimeClineAccountOrganizationsResponseSchema>;

export const runtimeClineAccountBalanceResponseSchema = z.object({
	balance: z.number().nullable(),
	activeAccountLabel: z.string().nullable(),
	activeOrganizationId: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimeClineAccountBalanceResponse = z.infer<typeof runtimeClineAccountBalanceResponseSchema>;

export const runtimeClineAccountSwitchRequestSchema = z.object({
	organizationId: z.string().nullable(),
});
export type RuntimeClineAccountSwitchRequest = z.infer<typeof runtimeClineAccountSwitchRequestSchema>;

export const runtimeClineAccountSwitchResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeClineAccountSwitchResponse = z.infer<typeof runtimeClineAccountSwitchResponseSchema>;

export const runtimeFeaturebaseTokenResponseSchema = z.object({
	featurebaseJwt: z.string(),
});
export type RuntimeFeaturebaseTokenResponse = z.infer<typeof runtimeFeaturebaseTokenResponseSchema>;

export const runtimeClineProviderCatalogItemSchema = z.object({
	id: z.string(),
	name: z.string(),
	oauthSupported: z.boolean(),
	enabled: z.boolean(),
	defaultModelId: z.string().nullable(),
	baseUrl: z.string().nullable(),
	supportsBaseUrl: z.boolean(),
	env: z.array(z.string()).optional(),
});
export type RuntimeClineProviderCatalogItem = z.infer<typeof runtimeClineProviderCatalogItemSchema>;

export const runtimeClineProviderCatalogResponseSchema = z.object({
	providers: z.array(runtimeClineProviderCatalogItemSchema),
});
export type RuntimeClineProviderCatalogResponse = z.infer<typeof runtimeClineProviderCatalogResponseSchema>;

export const runtimeClineProviderModelsRequestSchema = z.object({
	providerId: z.string(),
});
export type RuntimeClineProviderModelsRequest = z.infer<typeof runtimeClineProviderModelsRequestSchema>;

export const runtimeClineProviderModelSchema = z.object({
	id: z.string(),
	name: z.string(),
	supportsVision: z.boolean().optional(),
	supportsAttachments: z.boolean().optional(),
	supportsReasoningEffort: z.boolean().optional(),
});
export type RuntimeClineProviderModel = z.infer<typeof runtimeClineProviderModelSchema>;

export const runtimeClineProviderModelsResponseSchema = z.object({
	providerId: z.string(),
	models: z.array(runtimeClineProviderModelSchema),
});
export type RuntimeClineProviderModelsResponse = z.infer<typeof runtimeClineProviderModelsResponseSchema>;

export const runtimeClineProviderCapabilitySchema = z.enum([
	"streaming",
	"tools",
	"reasoning",
	"vision",
	"prompt-cache",
]);
export type RuntimeClineProviderCapability = z.infer<typeof runtimeClineProviderCapabilitySchema>;

export const runtimeClineAddProviderRequestSchema = z.object({
	providerId: z.string(),
	name: z.string(),
	baseUrl: z.string(),
	apiKey: z.string().nullable().optional(),
	headers: z.record(z.string(), z.string()).optional(),
	timeoutMs: z.number().int().positive().optional(),
	models: z.array(z.string()),
	defaultModelId: z.string().nullable().optional(),
	modelsSourceUrl: z.string().nullable().optional(),
	capabilities: z.array(runtimeClineProviderCapabilitySchema).optional(),
});
export type RuntimeClineAddProviderRequest = z.infer<typeof runtimeClineAddProviderRequestSchema>;

export const runtimeClineAddProviderResponseSchema = runtimeClineProviderSettingsSchema;
export type RuntimeClineAddProviderResponse = z.infer<typeof runtimeClineAddProviderResponseSchema>;

export const runtimeClineUpdateProviderRequestSchema = z.object({
	providerId: z.string(),
	name: z.string().optional(),
	baseUrl: z.string().optional(),
	apiKey: z.string().nullable().optional(),
	headers: z.record(z.string(), z.string()).nullable().optional(),
	timeoutMs: z.number().int().positive().nullable().optional(),
	models: z.array(z.string()).optional(),
	defaultModelId: z.string().nullable().optional(),
	modelsSourceUrl: z.string().nullable().optional(),
	capabilities: z.array(runtimeClineProviderCapabilitySchema).optional(),
});
export type RuntimeClineUpdateProviderRequest = z.infer<typeof runtimeClineUpdateProviderRequestSchema>;

export const runtimeClineUpdateProviderResponseSchema = runtimeClineProviderSettingsSchema;
export type RuntimeClineUpdateProviderResponse = z.infer<typeof runtimeClineUpdateProviderResponseSchema>;

export const runtimeClineOauthLoginRequestSchema = z.object({
	provider: runtimeClineOauthProviderSchema,
	baseUrl: z.string().nullable().optional(),
});
export type RuntimeClineOauthLoginRequest = z.infer<typeof runtimeClineOauthLoginRequestSchema>;

export const runtimeClineOauthLoginResponseSchema = z.object({
	ok: z.boolean(),
	provider: runtimeClineOauthProviderSchema,
	settings: runtimeClineProviderSettingsSchema.optional(),
	error: z.string().optional(),
});
export type RuntimeClineOauthLoginResponse = z.infer<typeof runtimeClineOauthLoginResponseSchema>;

export const runtimeClineDeviceAuthStartResponseSchema = z.object({
	deviceCode: z.string(),
	userCode: z.string(),
	verificationUrl: z.string(),
	expiresInSeconds: z.number(),
	pollIntervalSeconds: z.number(),
});
export type RuntimeClineDeviceAuthStartResponse = z.infer<typeof runtimeClineDeviceAuthStartResponseSchema>;

export const runtimeClineDeviceAuthCompleteRequestSchema = z.object({
	deviceCode: z.string(),
	expiresInSeconds: z.number(),
	pollIntervalSeconds: z.number(),
	baseUrl: z.string().nullable().optional(),
});
export type RuntimeClineDeviceAuthCompleteRequest = z.infer<typeof runtimeClineDeviceAuthCompleteRequestSchema>;

export const runtimeClineDeviceAuthCompleteResponseSchema = runtimeClineOauthLoginResponseSchema;
export type RuntimeClineDeviceAuthCompleteResponse = z.infer<typeof runtimeClineDeviceAuthCompleteResponseSchema>;

export const runtimeClineProviderSettingsSaveRequestSchema = z.object({
	providerId: z.string(),
	modelId: z.string().nullable().optional(),
	apiKey: z.string().nullable().optional(),
	baseUrl: z.string().nullable().optional(),
	reasoningEffort: runtimeClineReasoningEffortSchema.nullable().optional(),
	region: z.string().nullable().optional(),
	aws: z
		.object({
			accessKey: z.string().nullable().optional(),
			secretKey: z.string().nullable().optional(),
			sessionToken: z.string().nullable().optional(),
			region: z.string().nullable().optional(),
			profile: z.string().nullable().optional(),
			authentication: z.enum(["iam", "api-key", "profile"]).nullable().optional(),
			endpoint: z.string().nullable().optional(),
		})
		.optional(),
	gcp: z
		.object({
			projectId: z.string().nullable().optional(),
			region: z.string().nullable().optional(),
		})
		.optional(),
});
export type RuntimeClineProviderSettingsSaveRequest = z.infer<typeof runtimeClineProviderSettingsSaveRequestSchema>;

export const runtimeClineProviderSettingsSaveResponseSchema = runtimeClineProviderSettingsSchema;
export type RuntimeClineProviderSettingsSaveResponse = z.infer<typeof runtimeClineProviderSettingsSaveResponseSchema>;

const runtimeClineMcpServerBaseSchema = z.object({
	name: z.string(),
	disabled: z.boolean(),
});

export const runtimeClineMcpServerSchema = z.discriminatedUnion("type", [
	runtimeClineMcpServerBaseSchema.extend({
		type: z.literal("stdio"),
		command: z.string(),
		args: z.array(z.string()).optional(),
		cwd: z.string().optional(),
		env: z.record(z.string(), z.string()).optional(),
	}),
	runtimeClineMcpServerBaseSchema.extend({
		type: z.literal("sse"),
		url: z.string().url(),
		headers: z.record(z.string(), z.string()).optional(),
	}),
	runtimeClineMcpServerBaseSchema.extend({
		type: z.literal("streamableHttp"),
		url: z.string().url(),
		headers: z.record(z.string(), z.string()).optional(),
	}),
]);
export type RuntimeClineMcpServer = z.infer<typeof runtimeClineMcpServerSchema>;

export const runtimeClineMcpSettingsResponseSchema = z.object({
	path: z.string(),
	servers: z.array(runtimeClineMcpServerSchema),
});
export type RuntimeClineMcpSettingsResponse = z.infer<typeof runtimeClineMcpSettingsResponseSchema>;

export const runtimeClineMcpSettingsSaveRequestSchema = z.object({
	servers: z.array(runtimeClineMcpServerSchema),
});
export type RuntimeClineMcpSettingsSaveRequest = z.infer<typeof runtimeClineMcpSettingsSaveRequestSchema>;

export const runtimeClineMcpSettingsSaveResponseSchema = runtimeClineMcpSettingsResponseSchema;
export type RuntimeClineMcpSettingsSaveResponse = z.infer<typeof runtimeClineMcpSettingsSaveResponseSchema>;

export const runtimeClineMcpAuthStatusResponseSchema = z.object({
	statuses: z.array(runtimeClineMcpServerAuthStatusSchema),
});
export type RuntimeClineMcpAuthStatusResponse = z.infer<typeof runtimeClineMcpAuthStatusResponseSchema>;

export const runtimeClineMcpOAuthRequestSchema = z.object({
	serverName: z.string(),
});
export type RuntimeClineMcpOAuthRequest = z.infer<typeof runtimeClineMcpOAuthRequestSchema>;

export const runtimeClineMcpOAuthResponseSchema = z.object({
	serverName: z.string(),
	authorized: z.literal(true),
	message: z.string(),
});
export type RuntimeClineMcpOAuthResponse = z.infer<typeof runtimeClineMcpOAuthResponseSchema>;

export const runtimeCommandRunRequestSchema = z.object({
	command: z.string(),
});
export type RuntimeCommandRunRequest = z.infer<typeof runtimeCommandRunRequestSchema>;

export const runtimeCommandRunResponseSchema = z.object({
	exitCode: z.number(),
	stdout: z.string(),
	stderr: z.string(),
	combinedOutput: z.string(),
	durationMs: z.number(),
});
export type RuntimeCommandRunResponse = z.infer<typeof runtimeCommandRunResponseSchema>;

export const runtimeOpenFileRequestSchema = z.object({
	filePath: z.string(),
});
export type RuntimeOpenFileRequest = z.infer<typeof runtimeOpenFileRequestSchema>;

export const runtimeOpenFileResponseSchema = z.object({
	ok: z.boolean(),
});
export type RuntimeOpenFileResponse = z.infer<typeof runtimeOpenFileResponseSchema>;

export const runtimeDebugResetAllStateResponseSchema = z.object({
	ok: z.boolean(),
	clearedPaths: z.array(z.string()),
});
export type RuntimeDebugResetAllStateResponse = z.infer<typeof runtimeDebugResetAllStateResponseSchema>;

export const runtimeUpdateStatusResponseSchema = z.object({
	currentVersion: z.string(),
	latestVersion: z.string().nullable(),
	updateAvailable: z.boolean(),
	updateTiming: z.enum(["startup", "shutdown"]).nullable(),
	installCommand: z.string().nullable(),
});
export type RuntimeUpdateStatusResponse = z.infer<typeof runtimeUpdateStatusResponseSchema>;

export const runtimeRunUpdateResponseSchema = z.object({
	status: z.enum([
		"updated",
		"already_up_to_date",
		"cache_refreshed",
		"unsupported_installation",
		"check_failed",
		"update_failed",
	]),
	currentVersion: z.string(),
	latestVersion: z.string().nullable(),
	message: z.string(),
});
export type RuntimeRunUpdateResponse = z.infer<typeof runtimeRunUpdateResponseSchema>;

export const runtimeAgentDefinitionSchema = z.object({
	id: runtimeAgentIdSchema,
	label: z.string(),
	binary: z.string(),
	command: z.string(),
	defaultArgs: z.array(z.string()),
	installed: z.boolean(),
	configured: z.boolean(),
});
export type RuntimeAgentDefinition = z.infer<typeof runtimeAgentDefinitionSchema>;

/**
 * Timeout for a single native Cline `run_commands` invocation.
 *
 * The SDK default is 30s, which is too short for real test suites. Long-running
 * work should instead be started detached (`setsid ... &`) and polled; see the
 * append system prompt guidance.
 */
export const DEFAULT_AGENT_COMMAND_TIMEOUT_SEC = 300;
export const MIN_AGENT_COMMAND_TIMEOUT_SEC = 30;
export const MAX_AGENT_COMMAND_TIMEOUT_SEC = 3600;

/**
 * Global cap on simultaneously running agent task sessions, counted across
 * every workspace because the limit exists to protect one shared machine.
 *
 * `0` means unlimited and is the default, so existing setups keep their
 * behaviour. The ceiling is deliberately modest: each session is an agent that
 * competes for CPU, memory, and model tokens.
 */
export const DEFAULT_MAX_CONCURRENT_TASK_SESSIONS = 0;
export const MIN_MAX_CONCURRENT_TASK_SESSIONS = 0;
export const MAX_MAX_CONCURRENT_TASK_SESSIONS = 32;

/**
 * How long a queued "start this when a slot frees" entry stays valid.
 *
 * The queue exists because the user asked for those tasks to run; the age limit
 * exists because the user asked for them *now*, so an entry that could not run
 * for a day is stale intent and must not spawn an agent unattended later.
 */
export const DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS = 24;
export const MIN_QUEUED_TASK_START_MAX_AGE_HOURS = 1;
export const MAX_QUEUED_TASK_START_MAX_AGE_HOURS = 168;

/**
 * Lines of scrollback the server-side terminal mirror keeps per session.
 *
 * The mirror is what a viewer is restored from, so this is also the hard limit
 * on lines a reattached terminal can get back. The default matches the buffer
 * size the terminal has always used; the ceiling is bounded because every
 * running session pays this memory on the runtime host.
 */
export const DEFAULT_TERMINAL_SCROLLBACK_LINES = 10_000;
export const MIN_TERMINAL_SCROLLBACK_LINES = 1_000;
export const MAX_TERMINAL_SCROLLBACK_LINES = 200_000;

/**
 * How long a finished task's Cline transcript is kept on disk.
 *
 * The SDK writes one directory per session under `~/.cline/data/sessions`, and
 * the per-workspace `sessions.json` keeps a summary entry for each of them, so
 * neither ever reclaimed space without a retention rule. `0` (the default) means
 * "keep forever", which is what every existing install already has, so nothing
 * disappears on upgrade. The ceiling is deliberately generous (10 years): the
 * setting exists to bound unbounded growth, not to police long archives.
 */
export const DEFAULT_TRANSCRIPT_RETENTION_DAYS = 0;
export const MIN_TRANSCRIPT_RETENTION_DAYS = 0;
export const MAX_TRANSCRIPT_RETENTION_DAYS = 3650;

export const runtimeConfigResponseSchema = z.object({
	selectedAgentId: runtimeAgentIdSchema,
	selectedShortcutLabel: z.string().nullable(),
	agentAutonomousModeEnabled: z.boolean(),
	agentCommandTimeoutSec: z.number().int().min(MIN_AGENT_COMMAND_TIMEOUT_SEC).max(MAX_AGENT_COMMAND_TIMEOUT_SEC),
	/** Native Cline SDK context compaction settings, absent on older runtimes. */
	clineContextCompaction: runtimeClineContextCompactionConfigSchema.optional(),
	/**
	 * Extra environment variables applied to agent detection and task-agent
	 * spawns. Values may be credentials, so the UI renders them masked.
	 */
	agentEnv: z.record(z.string(), z.string()).optional(),
	/** Absolute directories prepended to PATH for detection and spawns. */
	agentPathPrepend: z.array(z.string()).optional(),
	/**
	 * Extra `Host`/`Origin` values the request gate accepts, on top of the
	 * runtime's own bind endpoint. Empty/absent means today's localhost-only
	 * behaviour. Absent on older runtimes.
	 */
	allowedHosts: z.array(z.string()).optional(),
	debugModeEnabled: z.boolean().optional(),
	effectiveCommand: z.string().nullable(),
	globalConfigPath: z.string(),
	/**
	 * Local, runtime-written project config (`<project>/.cline/kanban/config.json`).
	 * Gitignored: the app rewrites it on every settings change.
	 */
	projectConfigPath: z.string().nullable(),
	/**
	 * Tracked, hand-authored project policy (`<project>/kanban.project.json`).
	 * The app never writes it. Absent on older runtimes.
	 */
	projectPolicyConfigPath: z.string().nullable().optional(),
	readyForReviewNotificationsEnabled: z.boolean(),
	/** Opt-in: resume tasks that were running when the previous runtime died. */
	autoResumeInterruptedTasks: z.boolean().optional(),
	/** Whether auto-started linked dependents get the harness handoff note. */
	dependencyHandoffContextEnabled: z.boolean().optional(),
	/** Global off switch for starting linked backlog dependents automatically. */
	linkedTaskAutostartEnabled: z.boolean().optional(),
	/**
	 * Keep a task worktree (and the ref it points at) when its card moves to
	 * Done. Defaults to off, which is the historical delete-on-Done behaviour.
	 */
	keepTaskWorktreesOnDone: z.boolean().optional(),
	/**
	 * Global cap on simultaneously running agent sessions across all
	 * workspaces; `0` means unlimited.
	 */
	maxConcurrentTaskSessions: z
		.number()
		.int()
		.min(MIN_MAX_CONCURRENT_TASK_SESSIONS)
		.max(MAX_MAX_CONCURRENT_TASK_SESSIONS)
		.optional(),
	/** How long a queued backlog start stays valid before it is dropped. */
	queuedTaskStartMaxAgeHours: z
		.number()
		.int()
		.min(MIN_QUEUED_TASK_START_MAX_AGE_HOURS)
		.max(MAX_QUEUED_TASK_START_MAX_AGE_HOURS)
		.optional(),
	/**
	 * Scrollback lines kept by the server-side terminal mirror. A change only
	 * affects sessions started afterwards.
	 */
	terminalScrollbackLines: z
		.number()
		.int()
		.min(MIN_TERMINAL_SCROLLBACK_LINES)
		.max(MAX_TERMINAL_SCROLLBACK_LINES)
		.optional(),
	/** Longest title (characters) the task-title derivation may produce. */
	taskTitleMaxChars: z.number().int().min(MIN_TASK_TITLE_MAX_CHARS).max(MAX_TASK_TITLE_MAX_CHARS).optional(),
	/**
	 * Days to keep a finished task's transcript before the runtime prunes it.
	 * `0` means keep forever, which is the default.
	 */
	transcriptRetentionDays: z
		.number()
		.int()
		.min(MIN_TRANSCRIPT_RETENTION_DAYS)
		.max(MAX_TRANSCRIPT_RETENTION_DAYS)
		.optional(),
	detectedCommands: z.array(z.string()),
	agents: z.array(runtimeAgentDefinitionSchema),
	shortcuts: z.array(runtimeProjectShortcutSchema),
	/**
	 * Per-project new-task defaults. `null` (or absent, on older runtimes) means
	 * the project has no stored defaults yet, which is what triggers the one-time
	 * localStorage migration in the web UI.
	 */
	taskDefaults: runtimeTaskDefaultsSchema.nullable().optional(),
	/**
	 * Which file supplied `taskDefaults`: the local runtime config or the
	 * tracked policy file. `null` means neither configured it.
	 */
	taskDefaultsSource: z.enum(["local", "policy"]).nullable().optional(),
	/**
	 * Per-project worktree setup command. `null`/absent means no configured
	 * command, in which case the built-in pnpm default may still apply.
	 */
	worktreeSetup: runtimeWorktreeSetupSchema.nullable().optional(),
	/** Which file supplied `worktreeSetup`; see `taskDefaultsSource`. */
	worktreeSetupSource: z.enum(["local", "policy"]).nullable().optional(),
	/**
	 * Instance-wide outbound webhook endpoints from the global config file.
	 * Secrets are included so the settings UI can edit them; it masks the value
	 * and never logs it.
	 */
	webhooks: z.array(runtimeWebhookEndpointSchema).optional(),
	clineProviderSettings: runtimeClineProviderSettingsSchema,
	commitPromptTemplate: z.string(),
	openPrPromptTemplate: z.string(),
	commitPromptTemplateDefault: z.string(),
	openPrPromptTemplateDefault: z.string(),
});
export type RuntimeConfigResponse = z.infer<typeof runtimeConfigResponseSchema>;

export const runtimeConfigSaveRequestSchema = z.object({
	selectedAgentId: runtimeAgentIdSchema.optional(),
	selectedShortcutLabel: z.string().nullable().optional(),
	agentAutonomousModeEnabled: z.boolean().optional(),
	agentCommandTimeoutSec: z
		.number()
		.int()
		.min(MIN_AGENT_COMMAND_TIMEOUT_SEC)
		.max(MAX_AGENT_COMMAND_TIMEOUT_SEC)
		.optional(),
	/** Partial patch; omitted fields keep their current value. */
	clineContextCompaction: runtimeClineContextCompactionConfigPatchSchema.optional(),
	/** Full replacement: entries are normalized (home expansion, dedupe) on save. */
	agentEnv: z.record(z.string(), z.string()).optional(),
	/** Full replacement: entries are normalized (home expansion, dedupe) on save. */
	agentPathPrepend: z.array(z.string()).optional(),
	/**
	 * Full replacement of the accepted `Host`/`Origin` allow-list (global
	 * config). Omit the key to keep whatever is stored; `[]` clears it.
	 */
	allowedHosts: z.array(z.string()).optional(),
	shortcuts: z.array(runtimeProjectShortcutSchema).optional(),
	/**
	 * Full replacement of the per-project new-task defaults. Omit the key to
	 * keep whatever the project config already stores.
	 */
	taskDefaults: runtimeTaskDefaultsSchema.optional(),
	/**
	 * Full replacement of the per-project worktree setup command. Omit the key
	 * to keep what the project config already stores; `null` clears it.
	 */
	worktreeSetup: runtimeWorktreeSetupSchema.nullable().optional(),
	/**
	 * Full replacement of the instance-wide webhook endpoints (stored in the
	 * global config). Omit the key to keep whatever is stored. Endpoints are
	 * configured here because there is deliberately no separate registration API.
	 */
	webhooks: z.array(runtimeWebhookEndpointSchema).optional(),
	readyForReviewNotificationsEnabled: z.boolean().optional(),
	autoResumeInterruptedTasks: z.boolean().optional(),
	dependencyHandoffContextEnabled: z.boolean().optional(),
	/** Global off switch for starting linked backlog dependents automatically. */
	linkedTaskAutostartEnabled: z.boolean().optional(),
	/**
	 * Keep a task worktree (and the ref it points at) when its card moves to
	 * Done. Defaults to off, which is the historical delete-on-Done behaviour.
	 */
	keepTaskWorktreesOnDone: z.boolean().optional(),
	/**
	 * Global cap on simultaneously running agent sessions across all
	 * workspaces; `0` means unlimited.
	 */
	maxConcurrentTaskSessions: z
		.number()
		.int()
		.min(MIN_MAX_CONCURRENT_TASK_SESSIONS)
		.max(MAX_MAX_CONCURRENT_TASK_SESSIONS)
		.optional(),
	/** How long a queued backlog start stays valid before it is dropped. */
	queuedTaskStartMaxAgeHours: z
		.number()
		.int()
		.min(MIN_QUEUED_TASK_START_MAX_AGE_HOURS)
		.max(MAX_QUEUED_TASK_START_MAX_AGE_HOURS)
		.optional(),
	/** Applies to terminals started after the save; running sessions keep theirs. */
	terminalScrollbackLines: z
		.number()
		.int()
		.min(MIN_TERMINAL_SCROLLBACK_LINES)
		.max(MAX_TERMINAL_SCROLLBACK_LINES)
		.optional(),
	/** Longest title (characters) the task-title derivation may produce. */
	taskTitleMaxChars: z.number().int().min(MIN_TASK_TITLE_MAX_CHARS).max(MAX_TASK_TITLE_MAX_CHARS).optional(),
	/** Days to keep a finished task's transcript; `0` (the default) keeps forever. */
	transcriptRetentionDays: z
		.number()
		.int()
		.min(MIN_TRANSCRIPT_RETENTION_DAYS)
		.max(MAX_TRANSCRIPT_RETENTION_DAYS)
		.optional(),
	commitPromptTemplate: z.string().optional(),
	openPrPromptTemplate: z.string().optional(),
});
export type RuntimeConfigSaveRequest = z.infer<typeof runtimeConfigSaveRequestSchema>;

/**
 * What "Clear finished task history" would delete right now.
 *
 * Previewed before the confirmation so the user sees the real counts: this
 * action only ever touches Done-task transcripts and their `sessions.json`
 * entries, never board cards or any other column's sessions.
 */
export const runtimeFinishedTranscriptPreviewSchema = z.object({
	taskCount: z.number().int().nonnegative(),
	sessionCount: z.number().int().nonnegative(),
	totalBytes: z.number().int().nonnegative(),
});
export type RuntimeFinishedTranscriptPreview = z.infer<typeof runtimeFinishedTranscriptPreviewSchema>;

export const runtimeClearFinishedTranscriptsResponseSchema = z.object({
	ok: z.boolean(),
	/** Deleted session directories. */
	removedSessionCount: z.number().int().nonnegative(),
	/** Done tasks whose `sessions.json` entry was dropped. */
	removedTaskCount: z.number().int().nonnegative(),
	reclaimedBytes: z.number().int().nonnegative(),
	error: z.string().optional(),
});
export type RuntimeClearFinishedTranscriptsResponse = z.infer<typeof runtimeClearFinishedTranscriptsResponseSchema>;

/**
 * In-memory delivery state for one configured endpoint. Not persisted: it only
 * describes this runtime process, and settings surface it as last-status plus
 * the auto-disable reason.
 */
export const runtimeWebhookStatusSchema = z.object({
	id: z.string(),
	url: z.string(),
	consecutiveFailures: z.number().int().nonnegative(),
	disabledReason: z.string().nullable(),
	lastStatusCode: z.number().int().nullable(),
	lastError: z.string().nullable(),
	lastAttemptAt: z.number().nullable(),
});
export type RuntimeWebhookStatus = z.infer<typeof runtimeWebhookStatusSchema>;

export const runtimeWebhookStatusesResponseSchema = z.object({
	statuses: z.array(runtimeWebhookStatusSchema),
});
export type RuntimeWebhookStatusesResponse = z.infer<typeof runtimeWebhookStatusesResponseSchema>;

/** Delivers one `ping` to an endpoint from the settings test button. */
export const runtimeWebhookTestRequestSchema = z.object({
	id: z.string(),
	url: z.string(),
	secret: z.string().nullable().optional(),
});
export type RuntimeWebhookTestRequest = z.infer<typeof runtimeWebhookTestRequestSchema>;

export const runtimeWebhookTestResponseSchema = z.object({
	ok: z.boolean(),
	statusCode: z.number().int().nullable(),
	error: z.string().nullable(),
});
export type RuntimeWebhookTestResponse = z.infer<typeof runtimeWebhookTestResponseSchema>;

export const runtimeTaskSessionStartRequestSchema = z.object({
	taskId: z.string(),
	prompt: z.string(),
	/** Display title from the Kanban task card. Propagated to SDK session metadata as a convenience copy. */
	taskTitle: z.string().optional(),
	images: z.array(runtimeTaskImageSchema).optional(),
	startInPlanMode: z.boolean().optional(),
	mode: runtimeTaskSessionModeSchema.optional(),
	resumeFromTrash: z.boolean().optional(),
	baseRef: z.string(),
	/**
	 * Worktree the caller verified just before starting (a restore ensures one
	 * first). Advisory only: the runtime always starts in the canonical task
	 * worktree and logs a line when the two disagree, so a stale client path can
	 * never become the agent's cwd.
	 */
	workspacePath: z.string().optional(),
	cols: z.number().int().positive().optional(),
	rows: z.number().int().positive().optional(),
	agentId: runtimeAgentIdSchema.optional(),
	clineSettings: runtimeTaskClineSettingsSchema.optional(),
	/**
	 * When the global session cap refuses this start, queue the task instead of
	 * failing. Opt-in because only an explicit user start carries the intent to
	 * run later; automatic starts (auto-resume, linked dependents) must not.
	 */
	queueWhenAtCapacity: z.boolean().optional(),
});
export type RuntimeTaskSessionStartRequest = z.infer<typeof runtimeTaskSessionStartRequestSchema>;

/**
 * Occupancy of the global task-session limit at the moment a start was refused.
 * `running` is the task ids that already occupy a slot (running or just
 * starting), so a caller can explain exactly what is holding the cap.
 */
export const runtimeTaskSessionCapacitySchema = z.object({
	running: z.array(z.string()),
	limit: z.number().int().positive(),
});
export type RuntimeTaskSessionCapacity = z.infer<typeof runtimeTaskSessionCapacitySchema>;

export const runtimeTaskSessionStartResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
	/**
	 * Present only when the start was refused because
	 * `maxConcurrentTaskSessions` is already fully occupied. Always paired with
	 * `ok: false`, never a partial start.
	 */
	capacity: runtimeTaskSessionCapacitySchema.nullable().optional(),
	/** True when the task was queued instead of started (see `queueWhenAtCapacity`). */
	queued: z.boolean().optional(),
});
export type RuntimeTaskSessionStartResponse = z.infer<typeof runtimeTaskSessionStartResponseSchema>;

/**
 * "Start all": the server starts what fits under the global session cap and
 * queues the rest, so the decision (and the queue write) stays in one place.
 */
export const runtimeTaskSessionStartManyRequestSchema = z.object({
	taskIds: z.array(z.string()),
});
export type RuntimeTaskSessionStartManyRequest = z.infer<typeof runtimeTaskSessionStartManyRequestSchema>;

export const runtimeTaskSessionStartManyResponseSchema = z.object({
	started: z.array(
		z.object({
			taskId: z.string(),
			/** Worktree preparation warning, e.g. a dependency-mirror fallback. */
			warning: z.string().optional(),
		}),
	),
	/** Task ids queued because the cap was full; they start when a slot frees. */
	queued: z.array(z.string()),
	/** Cards that could not be started or queued (bad worktree, missing agent). */
	failed: z.array(z.object({ taskId: z.string(), error: z.string() })),
	capacity: runtimeTaskSessionCapacitySchema.nullable().optional(),
});
export type RuntimeTaskSessionStartManyResponse = z.infer<typeof runtimeTaskSessionStartManyResponseSchema>;

/** Explicitly drop a task from the "start when a slot frees" queue. */
export const runtimeQueuedTaskStartCancelRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeQueuedTaskStartCancelRequest = z.infer<typeof runtimeQueuedTaskStartCancelRequestSchema>;

export const runtimeQueuedTaskStartCancelResponseSchema = z.object({
	ok: z.boolean(),
	/** Remaining queue, oldest first, so the caller can update its badges. */
	queuedTaskStarts: z.array(z.string()),
});
export type RuntimeQueuedTaskStartCancelResponse = z.infer<typeof runtimeQueuedTaskStartCancelResponseSchema>;

export const runtimeTaskSessionStopRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskSessionStopRequest = z.infer<typeof runtimeTaskSessionStopRequestSchema>;

export const runtimeTaskSessionStopResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskSessionStopResponse = z.infer<typeof runtimeTaskSessionStopResponseSchema>;

export const runtimeTaskSessionInputRequestSchema = z.object({
	taskId: z.string(),
	text: z.string(),
	appendNewline: z.boolean().optional(),
});
export type RuntimeTaskSessionInputRequest = z.infer<typeof runtimeTaskSessionInputRequestSchema>;

export const runtimeTaskSessionInputResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskSessionInputResponse = z.infer<typeof runtimeTaskSessionInputResponseSchema>;

export const runtimeTaskChatMessageSchema = z.object({
	id: z.string(),
	role: z.enum(["user", "assistant", "system", "tool", "reasoning", "status"]),
	content: z.string(),
	images: z.array(runtimeTaskImageSchema).optional(),
	createdAt: z.number(),
	meta: z
		.object({
			toolName: z.string().nullable().optional(),
			hookEventName: z.string().nullable().optional(),
			toolCallId: z.string().nullable().optional(),
			streamType: z.string().nullable().optional(),
			messageKind: z.string().nullable().optional(),
			displayRole: z.string().nullable().optional(),
			reason: z.string().nullable().optional(),
			// `pending` = queued behind the running turn, `canceled` = the turn was
			// stopped before the agent read it. Absent once delivered.
			deliveryState: z.enum(["pending", "canceled"]).nullable().optional(),
		})
		.nullable()
		.optional(),
});
export type RuntimeTaskChatMessage = z.infer<typeof runtimeTaskChatMessageSchema>;

export const runtimeTaskChatMessagesRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatMessagesRequest = z.infer<typeof runtimeTaskChatMessagesRequestSchema>;

export const runtimeTaskChatMessagesResponseSchema = z.object({
	ok: z.boolean(),
	messages: z.array(runtimeTaskChatMessageSchema),
	error: z.string().optional(),
	/**
	 * True when the runtime holds neither a session summary nor a persisted
	 * transcript for the task. After transcript retention removes a finished
	 * task's history this is the normal answer, and the panel says the
	 * transcript is no longer available instead of pretending nothing was
	 * ever recorded.
	 */
	transcriptUnavailable: z.boolean().optional(),
});
export type RuntimeTaskChatMessagesResponse = z.infer<typeof runtimeTaskChatMessagesResponseSchema>;

export const runtimeTaskChatSendRequestSchema = z.object({
	taskId: z.string(),
	text: z.string(),
	images: z.array(runtimeTaskImageSchema).optional(),
	mode: runtimeTaskSessionModeSchema.optional(),
});
export type RuntimeTaskChatSendRequest = z.infer<typeof runtimeTaskChatSendRequestSchema>;

export const runtimeTaskChatSendResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	message: runtimeTaskChatMessageSchema.nullable().optional(),
	error: z.string().optional(),
});
export type RuntimeTaskChatSendResponse = z.infer<typeof runtimeTaskChatSendResponseSchema>;

export const runtimeTaskChatReloadRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatReloadRequest = z.infer<typeof runtimeTaskChatReloadRequestSchema>;

export const runtimeTaskChatReloadResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatReloadResponse = z.infer<typeof runtimeTaskChatReloadResponseSchema>;

export const runtimeTaskChatAbortRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatAbortRequest = z.infer<typeof runtimeTaskChatAbortRequestSchema>;

export const runtimeTaskChatAbortResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatAbortResponse = z.infer<typeof runtimeTaskChatAbortResponseSchema>;

export const runtimeTaskChatCancelRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatCancelRequest = z.infer<typeof runtimeTaskChatCancelRequestSchema>;

export const runtimeTaskChatCancelResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatCancelResponse = z.infer<typeof runtimeTaskChatCancelResponseSchema>;

export const runtimeTaskChatResumeRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatResumeRequest = z.infer<typeof runtimeTaskChatResumeRequestSchema>;

export const runtimeTaskChatResumeResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatResumeResponse = z.infer<typeof runtimeTaskChatResumeResponseSchema>;

export const runtimeShellSessionStartRequestSchema = z.object({
	taskId: z.string(),
	cols: z.number().int().positive().optional(),
	rows: z.number().int().positive().optional(),
	workspaceTaskId: z.string().optional(),
	baseRef: z.string(),
});
export type RuntimeShellSessionStartRequest = z.infer<typeof runtimeShellSessionStartRequestSchema>;

export const runtimeShellSessionStartResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	shellBinary: z.string().nullable().optional(),
	error: z.string().optional(),
});
export type RuntimeShellSessionStartResponse = z.infer<typeof runtimeShellSessionStartResponseSchema>;

export const runtimeTerminalWsResizeMessageSchema = z.object({
	type: z.literal("resize"),
	cols: z.number().int().positive(),
	rows: z.number().int().positive(),
	pixelWidth: z.number().int().positive().optional(),
	pixelHeight: z.number().int().positive().optional(),
});
export type RuntimeTerminalWsResizeMessage = z.infer<typeof runtimeTerminalWsResizeMessageSchema>;

export const runtimeTerminalWsStopMessageSchema = z.object({
	type: z.literal("stop"),
});
export type RuntimeTerminalWsStopMessage = z.infer<typeof runtimeTerminalWsStopMessageSchema>;

export const runtimeTerminalWsOutputAckMessageSchema = z.object({
	type: z.literal("output_ack"),
	bytes: z.number().int().nonnegative(),
});
export type RuntimeTerminalWsOutputAckMessage = z.infer<typeof runtimeTerminalWsOutputAckMessageSchema>;

export const runtimeTerminalWsRestoreCompleteMessageSchema = z.object({
	type: z.literal("restore_complete"),
	// Echoed from the `restore` message the client just applied so the server can
	// tell a stale completion (superseded re-restore) from the current one.
	restoreGeneration: z.number().int().nonnegative().optional(),
});
export type RuntimeTerminalWsRestoreCompleteMessage = z.infer<typeof runtimeTerminalWsRestoreCompleteMessageSchema>;

export const runtimeTerminalWsClientMessageSchema = z.discriminatedUnion("type", [
	runtimeTerminalWsResizeMessageSchema,
	runtimeTerminalWsStopMessageSchema,
	runtimeTerminalWsOutputAckMessageSchema,
	runtimeTerminalWsRestoreCompleteMessageSchema,
]);
export type RuntimeTerminalWsClientMessage = z.infer<typeof runtimeTerminalWsClientMessageSchema>;

export const runtimeTerminalWsStateMessageSchema = z.object({
	type: z.literal("state"),
	summary: runtimeTaskSessionSummarySchema,
});
export type RuntimeTerminalWsStateMessage = z.infer<typeof runtimeTerminalWsStateMessageSchema>;

export const runtimeTerminalWsErrorMessageSchema = z.object({
	type: z.literal("error"),
	message: z.string(),
});
export type RuntimeTerminalWsErrorMessage = z.infer<typeof runtimeTerminalWsErrorMessageSchema>;

export const runtimeTerminalWsExitMessageSchema = z.object({
	type: z.literal("exit"),
	code: z.number().nullable(),
});
export type RuntimeTerminalWsExitMessage = z.infer<typeof runtimeTerminalWsExitMessageSchema>;

export const runtimeTerminalWsRestoreMessageSchema = z.object({
	type: z.literal("restore"),
	snapshot: z.string(),
	cols: z.number().int().positive().nullable().optional(),
	rows: z.number().int().positive().nullable().optional(),
	/**
	 * Scrollback lines the server mirror keeps for this session. The viewer
	 * adopts it so its own buffer can hold everything a restore can contain.
	 */
	scrollback: z.number().int().positive().nullable().optional(),
	// Monotonic per viewer. A viewer may be re-restored mid-stream, so the client
	// echoes this back on `restore_complete` and the server drops stale snapshots.
	restoreGeneration: z.number().int().nonnegative().optional(),
});
export type RuntimeTerminalWsRestoreMessage = z.infer<typeof runtimeTerminalWsRestoreMessageSchema>;

export const runtimeTerminalWsServerMessageSchema = z.discriminatedUnion("type", [
	runtimeTerminalWsStateMessageSchema,
	runtimeTerminalWsErrorMessageSchema,
	runtimeTerminalWsExitMessageSchema,
	runtimeTerminalWsRestoreMessageSchema,
]);
export type RuntimeTerminalWsServerMessage = z.infer<typeof runtimeTerminalWsServerMessageSchema>;

export const runtimeGitCommitSchema = z.object({
	hash: z.string(),
	shortHash: z.string(),
	authorName: z.string(),
	authorEmail: z.string(),
	date: z.string(),
	message: z.string(),
	parentHashes: z.array(z.string()),
	relation: z.enum(["selected", "upstream", "shared"]).optional(),
});
export type RuntimeGitCommit = z.infer<typeof runtimeGitCommitSchema>;

export const runtimeGitRefSchema = z.object({
	name: z.string(),
	type: z.enum(["branch", "remote", "detached"]),
	hash: z.string(),
	isHead: z.boolean(),
	upstreamName: z.string().optional(),
	ahead: z.number().optional(),
	behind: z.number().optional(),
});
export type RuntimeGitRef = z.infer<typeof runtimeGitRefSchema>;

export const runtimeGitLogRequestSchema = z.object({
	ref: z.string().nullable().optional(),
	refs: z.array(z.string()).optional(),
	maxCount: z.number().int().positive().optional(),
	skip: z.number().int().nonnegative().optional(),
	taskScope: runtimeTaskWorkspaceInfoRequestSchema.nullable().optional(),
});
export type RuntimeGitLogRequest = z.infer<typeof runtimeGitLogRequestSchema>;

export const runtimeGitLogResponseSchema = z.object({
	ok: z.boolean(),
	commits: z.array(runtimeGitCommitSchema),
	totalCount: z.number(),
	error: z.string().optional(),
});
export type RuntimeGitLogResponse = z.infer<typeof runtimeGitLogResponseSchema>;

export const runtimeGitCommitDiffFileSchema = z.object({
	path: z.string(),
	previousPath: z.string().optional(),
	status: z.enum(["modified", "added", "deleted", "renamed"]),
	additions: z.number(),
	deletions: z.number(),
	patch: z.string(),
});
export type RuntimeGitCommitDiffFile = z.infer<typeof runtimeGitCommitDiffFileSchema>;

export const runtimeGitCommitDiffRequestSchema = z.object({
	commitHash: z.string(),
	taskScope: runtimeTaskWorkspaceInfoRequestSchema.nullable().optional(),
});
export type RuntimeGitCommitDiffRequest = z.infer<typeof runtimeGitCommitDiffRequestSchema>;

export const runtimeGitCommitDiffResponseSchema = z.object({
	ok: z.boolean(),
	commitHash: z.string(),
	files: z.array(runtimeGitCommitDiffFileSchema),
	error: z.string().optional(),
});
export type RuntimeGitCommitDiffResponse = z.infer<typeof runtimeGitCommitDiffResponseSchema>;

export const runtimeGitRefsResponseSchema = z.object({
	ok: z.boolean(),
	refs: z.array(runtimeGitRefSchema),
	error: z.string().optional(),
});
export type RuntimeGitRefsResponse = z.infer<typeof runtimeGitRefsResponseSchema>;

export const runtimeHookEventSchema = z.enum(["to_review", "to_in_progress", "activity"]);
export type RuntimeHookEvent = z.infer<typeof runtimeHookEventSchema>;

export const runtimeHookIngestRequestSchema = z.object({
	taskId: z.string(),
	workspaceId: z.string(),
	event: runtimeHookEventSchema,
	metadata: runtimeTaskHookActivitySchema.partial().optional(),
});
export type RuntimeHookIngestRequest = z.infer<typeof runtimeHookIngestRequestSchema>;

export const runtimeHookIngestResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeHookIngestResponse = z.infer<typeof runtimeHookIngestResponseSchema>;

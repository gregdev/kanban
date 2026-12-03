// Browser-side query helpers for runtime settings and Cline actions.
// Keep TRPC request details here so components and controller hooks can focus
// on state orchestration instead of transport plumbing.
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeAgentId,
	RuntimeClineAccountBalanceResponse,
	RuntimeClineAccountOrganizationsResponse,
	RuntimeClineAccountProfileResponse,
	RuntimeClineAccountSwitchResponse,
	RuntimeClineAddProviderResponse,
	RuntimeClineDeviceAuthCompleteRequest,
	RuntimeClineDeviceAuthCompleteResponse,
	RuntimeClineDeviceAuthStartResponse,
	RuntimeClineKanbanAccessResponse,
	RuntimeClineMcpAuthStatusResponse,
	RuntimeClineMcpOAuthResponse,
	RuntimeClineMcpServer,
	RuntimeClineMcpSettingsResponse,
	RuntimeClineOauthLoginResponse,
	RuntimeClineOauthProvider,
	RuntimeClineProviderCapability,
	RuntimeClineProviderCatalogItem,
	RuntimeClineProviderModel,
	RuntimeClineProviderSettings,
	RuntimeClineReasoningEffort,
	RuntimeClineUpdateProviderResponse,
	RuntimeConfigResponse,
	RuntimeConfigSaveRequest,
	RuntimeClearFinishedTranscriptsResponse,
	RuntimeDebugResetAllStateResponse,
	RuntimeFinishedTranscriptPreview,
	RuntimeProjectShortcut,
	RuntimeRunUpdateResponse,
	RuntimeUpdateStatusResponse,
	RuntimeWebhookEndpoint,
	RuntimeWebhookStatus,
	RuntimeWebhookTestRequest,
	RuntimeWebhookTestResponse,
} from "@/runtime/types";

export async function fetchRuntimeConfig(workspaceId: string | null): Promise<RuntimeConfigResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getConfig.query();
}

/** Partial runtime-config patch; omitted keys keep their persisted value. */
export interface RuntimeConfigSaveInput {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string | null;
	agentAutonomousModeEnabled?: boolean;
	agentCommandTimeoutSec?: number;
	/** Patch, not a full object: omitted fields keep their persisted value. */
	clineContextCompaction?: RuntimeConfigSaveRequest["clineContextCompaction"];
	/** Full replacement; the runtime normalizes entries before persisting. */
	agentEnv?: Record<string, string>;
	/** Full replacement; the runtime normalizes entries before persisting. */
	agentPathPrepend?: string[];
	shortcuts?: RuntimeProjectShortcut[];
	/** Full replacement of the project's new-task defaults. */
	taskDefaults?: RuntimeConfigSaveRequest["taskDefaults"];
	/** Full replacement of the project's outbound webhook endpoints. */
	webhooks?: RuntimeWebhookEndpoint[];
	readyForReviewNotificationsEnabled?: boolean;
	autoResumeInterruptedTasks?: boolean;
	dependencyHandoffContextEnabled?: boolean;
	/** Global off switch for starting linked backlog dependents automatically. */
	linkedTaskAutostartEnabled?: boolean;
	/** Keep a task worktree when its card moves to Done. */
	keepTaskWorktreesOnDone?: boolean;
	/** Global cap on running agent sessions across every project; `0` = unlimited. */
	maxConcurrentTaskSessions?: number;
	/** Max age (hours) of a queued backlog start before it is dropped. */
	queuedTaskStartMaxAgeHours?: number;
	/** Scrollback lines for terminals started after this save. */
	terminalScrollbackLines?: number;
	/** Longest title (characters) task-title derivation may produce. */
	taskTitleMaxChars?: number;
	/** Days to keep a Done task's transcript; `0` keeps everything forever. */
	transcriptRetentionDays?: number;
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
}

export async function saveRuntimeConfig(
	workspaceId: string | null,
	nextConfig: RuntimeConfigSaveInput,
): Promise<RuntimeConfigResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.saveConfig.mutate(nextConfig);
}

/** In-memory delivery state for the workspace's configured webhook endpoints. */
/** What "Clear finished task history" would delete right now. Read-only. */
export async function fetchFinishedTranscriptPreview(
	workspaceId: string | null,
): Promise<RuntimeFinishedTranscriptPreview> {
	return await getRuntimeTrpcClient(workspaceId).runtime.getFinishedTranscriptPreview.query();
}

/** Deletes finished (Done) task transcripts and their summary entries. */
export async function clearFinishedTaskHistory(
	workspaceId: string | null,
): Promise<RuntimeClearFinishedTranscriptsResponse> {
	return await getRuntimeTrpcClient(workspaceId).runtime.clearFinishedTaskHistory.mutate();
}

export async function fetchWebhookStatuses(workspaceId: string | null): Promise<RuntimeWebhookStatus[]> {
	if (!workspaceId) {
		return [];
	}
	const response = await getRuntimeTrpcClient(workspaceId).runtime.getWebhookStatuses.query();
	return response.statuses;
}

/** Settings test button: deliver one `ping` to an unsaved endpoint draft. */
export async function sendWebhookTest(
	workspaceId: string | null,
	input: RuntimeWebhookTestRequest,
): Promise<RuntimeWebhookTestResponse> {
	if (!workspaceId) {
		throw new Error("Select a project before testing a webhook.");
	}
	return await getRuntimeTrpcClient(workspaceId).runtime.testWebhook.mutate(input);
}

export async function saveClineProviderSettings(
	workspaceId: string | null,
	input: {
		providerId: string;
		modelId?: string | null;
		apiKey?: string | null;
		baseUrl?: string | null;
		reasoningEffort?: RuntimeClineReasoningEffort | null;
		region?: string | null;
		aws?: {
			accessKey?: string | null;
			secretKey?: string | null;
			sessionToken?: string | null;
			region?: string | null;
			profile?: string | null;
			authentication?: "iam" | "api-key" | "profile" | null;
			endpoint?: string | null;
		};
		gcp?: {
			projectId?: string | null;
			region?: string | null;
		};
	},
): Promise<RuntimeClineProviderSettings> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.saveClineProviderSettings.mutate(input);
}

export async function addClineProvider(
	workspaceId: string | null,
	input: {
		providerId: string;
		name: string;
		baseUrl: string;
		apiKey?: string | null;
		headers?: Record<string, string>;
		timeoutMs?: number;
		models: string[];
		defaultModelId?: string | null;
		modelsSourceUrl?: string | null;
		capabilities?: RuntimeClineProviderCapability[];
	},
): Promise<RuntimeClineAddProviderResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.addClineProvider.mutate(input);
}

export async function updateClineProvider(
	workspaceId: string | null,
	input: {
		providerId: string;
		name?: string;
		baseUrl?: string;
		apiKey?: string | null;
		headers?: Record<string, string> | null;
		timeoutMs?: number | null;
		models?: string[];
		defaultModelId?: string | null;
		modelsSourceUrl?: string | null;
		capabilities?: RuntimeClineProviderCapability[];
	},
): Promise<RuntimeClineUpdateProviderResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.updateClineProvider.mutate(input);
}

export async function fetchClineProviderCatalog(
	workspaceId: string | null,
): Promise<RuntimeClineProviderCatalogItem[]> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	const response = await trpcClient.runtime.getClineProviderCatalog.query();
	return response.providers;
}

export async function fetchClineAccountProfile(
	workspaceId: string | null,
): Promise<RuntimeClineAccountProfileResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getClineAccountProfile.query();
}

export async function fetchClineKanbanAccess(workspaceId: string | null): Promise<RuntimeClineKanbanAccessResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getClineKanbanAccess.query();
}

export async function fetchClineProviderModels(
	workspaceId: string | null,
	providerId: string,
): Promise<RuntimeClineProviderModel[]> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	const response = await trpcClient.runtime.getClineProviderModels.query({ providerId });
	return response.models;
}

export async function runClineProviderOauthLogin(
	workspaceId: string | null,
	input: {
		provider: RuntimeClineOauthProvider;
		baseUrl?: string | null;
	},
): Promise<RuntimeClineOauthLoginResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.runClineProviderOAuthLogin.mutate(input);
}

export async function startClineDeviceAuth(workspaceId: string | null): Promise<RuntimeClineDeviceAuthStartResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.startClineDeviceAuth.mutate();
}

export async function completeClineDeviceAuth(
	workspaceId: string | null,
	input: RuntimeClineDeviceAuthCompleteRequest,
): Promise<RuntimeClineDeviceAuthCompleteResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.completeClineDeviceAuth.mutate(input);
}

export async function fetchClineMcpSettings(workspaceId: string | null): Promise<RuntimeClineMcpSettingsResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getClineMcpSettings.query();
}

export async function fetchClineMcpAuthStatuses(
	workspaceId: string | null,
): Promise<RuntimeClineMcpAuthStatusResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getClineMcpAuthStatuses.query();
}

export async function saveClineMcpSettings(
	workspaceId: string | null,
	input: {
		servers: RuntimeClineMcpServer[];
	},
): Promise<RuntimeClineMcpSettingsResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.saveClineMcpSettings.mutate(input);
}

export async function runClineMcpServerOAuth(
	workspaceId: string | null,
	input: {
		serverName: string;
	},
): Promise<RuntimeClineMcpOAuthResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.runClineMcpServerOAuth.mutate(input);
}

export async function resetRuntimeDebugState(workspaceId: string | null): Promise<RuntimeDebugResetAllStateResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.resetAllState.mutate();
}

export async function openFileOnHost(workspaceId: string | null, filePath: string): Promise<void> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	await trpcClient.runtime.openFile.mutate({ filePath });
}

export async function fetchClineAccountBalance(
	workspaceId: string | null,
): Promise<RuntimeClineAccountBalanceResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getClineAccountBalance.query();
}

export async function fetchClineAccountOrganizations(
	workspaceId: string | null,
): Promise<RuntimeClineAccountOrganizationsResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getClineAccountOrganizations.query();
}

export async function switchClineAccount(
	workspaceId: string | null,
	organizationId: string | null,
): Promise<RuntimeClineAccountSwitchResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.switchClineAccount.mutate({ organizationId });
}

export async function fetchRuntimeUpdateStatus(workspaceId: string | null): Promise<RuntimeUpdateStatusResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.getUpdateStatus.query();
}

export async function runRuntimeUpdateNow(workspaceId: string | null): Promise<RuntimeRunUpdateResponse> {
	const trpcClient = getRuntimeTrpcClient(workspaceId);
	return await trpcClient.runtime.runUpdateNow.mutate();
}

// Streams live runtime state to browser clients over websocket.
// It listens to terminal and native Cline updates, normalizes them into the
// shared API contract, and fans out workspace-scoped snapshots and deltas.
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { ClineTaskMessage, ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type {
	RuntimeBoardData,
	RuntimeClineMcpServerAuthStatus,
	RuntimeStateStreamClineSessionContextUpdatedMessage,
	RuntimeStateStreamErrorMessage,
	RuntimeStateStreamMcpAuthUpdatedMessage,
	RuntimeStateStreamMessage,
	RuntimeStateStreamProjectsMessage,
	RuntimeStateStreamSnapshotMessage,
	RuntimeStateStreamTaskChatClearedMessage,
	RuntimeStateStreamTaskChatMessage,
	RuntimeStateStreamTaskReadyForReviewMessage,
	RuntimeStateStreamTaskSessionsMessage,
	RuntimeStateStreamWorkspaceMetadataMessage,
	RuntimeStateStreamWorkspaceStateMessage,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { collectBoardWebhookEvents, collectSessionWebhookEvents } from "../core/webhook-events";
import { buildTaskReadyForReviewWebhookPayload, type RuntimeWebhookPayload } from "../core/webhooks";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { WebhookDispatcher } from "./webhook-dispatcher";
import { createWorkspaceMetadataMonitor } from "./workspace-metadata-monitor";
import type { ResolvedWorkspaceStreamTarget, WorkspaceRegistry } from "./workspace-registry";

const TASK_SESSION_STREAM_BATCH_MS = 150;
const TASK_CHAT_STREAM_BATCH_MS = 50;

export interface DisposeRuntimeStateWorkspaceOptions {
	disconnectClients?: boolean;
	closeClientErrorMessage?: string;
}

export interface CreateRuntimeStateHubDependencies {
	workspaceRegistry: Pick<
		WorkspaceRegistry,
		"resolveWorkspaceForStream" | "buildProjectsPayload" | "buildWorkspaceStateSnapshot"
	>;
	/**
	 * Outbound webhooks. Optional so unit tests (and any embedder without
	 * webhooks configured) can create the hub with board/session relays only.
	 */
	webhookDispatcher?: Pick<WebhookDispatcher, "enqueue">;
	/**
	 * Board-only reader used when the hub emits webhook events and has no
	 * browser client to build a full snapshot for. It must stay cheap (one file
	 * read, no git probes): `saveState` is a hot path.
	 */
	loadWorkspaceBoard?: (workspaceId: string) => Promise<RuntimeBoardData | null>;
}

export interface TaskReadyForReviewOptions {
	/** Repo path for the webhook payload; omitted when the caller has none. */
	workspacePath?: string;
	/** Detail for the webhook `data.reason` (`hook`, `attention`, `error`, ...). */
	reason?: string | null;
	/** Reason on the attention stream; defaults to `review`. */
	attentionReason?: RuntimeStateStreamTaskReadyForReviewMessage["reason"];
}

export interface RuntimeStateHub {
	trackTerminalManager: (workspaceId: string, manager: TerminalSessionManager, workspacePath?: string) => void;
	trackClineTaskSessionService: (workspaceId: string, workspacePath: string, service: ClineTaskSessionService) => void;
	broadcastTaskChatMessage: (workspaceId: string, taskId: string, message: ClineTaskMessage) => void;
	broadcastTaskChatCleared: (workspaceId: string, taskId: string) => void;
	handleUpgrade: (
		request: IncomingMessage,
		socket: Parameters<WebSocketServer["handleUpgrade"]>[1],
		head: Buffer,
		context: {
			requestedWorkspaceId: string | null;
		},
	) => void;
	disposeWorkspace: (workspaceId: string, options?: DisposeRuntimeStateWorkspaceOptions) => void;
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => Promise<void>;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => Promise<void>;
	broadcastClineMcpAuthStatusesUpdated: (statuses: RuntimeClineMcpServerAuthStatus[]) => void;
	bumpClineSessionContextVersion: () => void;
	broadcastTaskReadyForReview: (workspaceId: string, taskId: string, options?: TaskReadyForReviewOptions) => void;
	/**
	 * Observes every task-session summary transition from any workspace. The
	 * queued-start sweeper uses it as its "a slot may have freed" edge; it must
	 * stay a plain fan-out (no awaits, no throwing into the emitters).
	 */
	subscribeTaskSessionSummary: (
		listener: (workspaceId: string, summary: RuntimeTaskSessionSummary) => void,
	) => () => void;
	close: () => Promise<void>;
}

export function createRuntimeStateHub(deps: CreateRuntimeStateHubDependencies): RuntimeStateHub {
	const terminalSummaryUnsubscribeByWorkspaceId = new Map<string, () => void>();
	const clineSummaryUnsubscribeByWorkspaceId = new Map<string, () => void>();
	const clineMessageUnsubscribeByWorkspaceId = new Map<string, () => void>();
	const clinePreviousSummaryByWorkspaceId = new Map<string, Map<string, RuntimeTaskSessionSummary>>();
	const pendingTaskSessionSummariesByWorkspaceId = new Map<string, Map<string, RuntimeTaskSessionSummary>>();
	const taskSessionBroadcastTimersByWorkspaceId = new Map<string, NodeJS.Timeout>();
	const pendingTaskChatMessagesByWorkspaceId = new Map<string, Array<{ taskId: string; message: ClineTaskMessage }>>();
	const taskChatBroadcastTimersByWorkspaceId = new Map<string, NodeJS.Timeout>();
	const runtimeStateClientsByWorkspaceId = new Map<string, Set<WebSocket>>();
	const runtimeStateClients = new Set<WebSocket>();
	const runtimeStateWorkspaceIdByClient = new Map<WebSocket, string>();
	// Webhook bookkeeping. Workspace paths come from the registry/stream setup,
	// previous boards from the last state read, and previous summary states from
	// each tracked session source, so transitions can be diffed without extra
	// work on the save path.
	const workspacePathByWorkspaceId = new Map<string, string>();
	const previousBoardByWorkspaceId = new Map<string, RuntimeBoardData>();
	const previousTerminalSummaryByWorkspaceId = new Map<string, Map<string, RuntimeTaskSessionSummary>>();
	let clineSessionContextVersion = 0;
	const runtimeStateWebSocketServer = new WebSocketServer({ noServer: true });
	const workspaceMetadataMonitor = createWorkspaceMetadataMonitor({
		onMetadataUpdated: (workspaceId, workspaceMetadata) => {
			const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
			if (!clients || clients.size === 0) {
				return;
			}
			const payload: RuntimeStateStreamWorkspaceMetadataMessage = {
				type: "workspace_metadata_updated",
				workspaceId,
				workspaceMetadata,
			};
			for (const client of clients) {
				sendRuntimeStateMessage(client, payload);
			}
		},
	});

	const enqueueWebhookPayload = (workspaceId: string, workspacePath: string, payload: RuntimeWebhookPayload) => {
		deps.webhookDispatcher?.enqueue({ workspaceId, workspacePath, payload });
	};

	/**
	 * Diff the board the hub last saw against the one just read. The first read
	 * after a restart only seeds the baseline: reporting every existing card as
	 * "created" would be noise, not an event.
	 */
	const emitBoardWebhookEvents = (workspaceId: string, workspacePath: string, board: RuntimeBoardData) => {
		if (!deps.webhookDispatcher) {
			return;
		}
		const previousBoard = previousBoardByWorkspaceId.get(workspaceId) ?? null;
		previousBoardByWorkspaceId.set(workspaceId, board);
		const payloads = collectBoardWebhookEvents({
			occurredAt: Date.now(),
			workspacePath,
			previousBoard,
			nextBoard: board,
		});
		for (const payload of payloads) {
			enqueueWebhookPayload(workspaceId, workspacePath, payload);
		}
	};

	/**
	 * Session summaries repeat on every turn update, so only state *edges* emit.
	 * The path is required: without it there is nothing meaningful to post.
	 */
	const emitSessionWebhookEvents = (
		workspaceId: string,
		previousState: string | null,
		summary: RuntimeTaskSessionSummary,
	) => {
		if (!deps.webhookDispatcher) {
			return;
		}
		const workspacePath = workspacePathByWorkspaceId.get(workspaceId);
		if (!workspacePath) {
			return;
		}
		const payloads = collectSessionWebhookEvents({
			occurredAt: summary.updatedAt || Date.now(),
			workspacePath,
			previousState,
			next: {
				taskId: summary.taskId,
				state: summary.state,
				agentId: summary.agentId ?? null,
				mode: summary.mode ?? null,
				reviewReason: summary.reviewReason ?? null,
				exitCode: summary.exitCode ?? null,
			},
		});
		for (const payload of payloads) {
			enqueueWebhookPayload(workspaceId, workspacePath, payload);
		}
	};

	const sendRuntimeStateMessage = (client: WebSocket, payload: RuntimeStateStreamMessage) => {
		if (client.readyState !== WebSocket.OPEN) {
			return;
		}
		try {
			client.send(JSON.stringify(payload));
		} catch {
			// Ignore websocket write errors; close handlers clean up disconnected sockets.
		}
	};

	const broadcastRuntimeProjectsUpdated = async (preferredCurrentProjectId: string | null): Promise<void> => {
		if (runtimeStateClients.size === 0) {
			return;
		}
		try {
			const payload = await deps.workspaceRegistry.buildProjectsPayload(preferredCurrentProjectId);
			for (const client of runtimeStateClients) {
				sendRuntimeStateMessage(client, {
					type: "projects_updated",
					currentProjectId: payload.currentProjectId,
					projects: payload.projects,
				} satisfies RuntimeStateStreamProjectsMessage);
			}
		} catch {
			// Ignore transient project summary failures; next update will resync.
		}
	};

	const broadcastClineMcpAuthStatusesUpdated = (statuses: RuntimeClineMcpServerAuthStatus[]) => {
		if (runtimeStateClients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamMcpAuthUpdatedMessage = {
			type: "mcp_auth_updated",
			statuses,
		};
		for (const client of runtimeStateClients) {
			sendRuntimeStateMessage(client, payload);
		}
	};

	const bumpClineSessionContextVersion = () => {
		clineSessionContextVersion += 1;
		if (runtimeStateClients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamClineSessionContextUpdatedMessage = {
			type: "cline_session_context_updated",
			version: clineSessionContextVersion,
		};
		for (const client of runtimeStateClients) {
			sendRuntimeStateMessage(client, payload);
		}
	};

	// Remove the unconditional projects broadcast from the summary flush.
	// Project state does not change when a task summary changes; the projects
	// payload is already broadcast in all the right places (workspace state
	// reset, project mutation, workspace setup). Keeping it here caused ~7
	// unnecessary buildProjectsPayload + broadcast cycles per second during
	// active agent runs.
	const flushTaskSessionSummaries = (workspaceId: string) => {
		const pending = pendingTaskSessionSummariesByWorkspaceId.get(workspaceId);
		if (!pending || pending.size === 0) {
			return;
		}
		pendingTaskSessionSummariesByWorkspaceId.delete(workspaceId);
		const summaries = Array.from(pending.values());
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (runtimeClients && runtimeClients.size > 0) {
			const payload: RuntimeStateStreamTaskSessionsMessage = {
				type: "task_sessions_updated",
				workspaceId,
				summaries,
			};
			for (const client of runtimeClients) {
				sendRuntimeStateMessage(client, payload);
			}
		}
	};

	const taskSessionSummaryListeners = new Set<(workspaceId: string, summary: RuntimeTaskSessionSummary) => void>();

	const emitTaskSessionSummary = (workspaceId: string, summary: RuntimeTaskSessionSummary): void => {
		for (const listener of taskSessionSummaryListeners) {
			try {
				listener(workspaceId, summary);
			} catch {
				// A listener must never break the terminal/Cline emitters.
			}
		}
	};

	const queueTaskSessionSummaryBroadcast = (workspaceId: string, summary: RuntimeTaskSessionSummary) => {
		const pending =
			pendingTaskSessionSummariesByWorkspaceId.get(workspaceId) ?? new Map<string, RuntimeTaskSessionSummary>();
		pending.set(summary.taskId, summary);
		pendingTaskSessionSummariesByWorkspaceId.set(workspaceId, pending);
		if (taskSessionBroadcastTimersByWorkspaceId.has(workspaceId)) {
			return;
		}
		const timer = setTimeout(() => {
			taskSessionBroadcastTimersByWorkspaceId.delete(workspaceId);
			flushTaskSessionSummaries(workspaceId);
		}, TASK_SESSION_STREAM_BATCH_MS);
		timer.unref();
		taskSessionBroadcastTimersByWorkspaceId.set(workspaceId, timer);
	};

	// Batch chat message broadcasts to avoid saturating the event loop with
	// per-token JSON.stringify + ws.send calls during active LLM streams.
	// Without batching, assistant-text-delta events (30–80/sec) each trigger
	// a synchronous WebSocket write, starving other event loop work. The
	// 50 ms window coalesces 1–4 token deltas into a single flush while
	// keeping perceived latency below a single frame.
	const flushTaskChatMessages = (workspaceId: string) => {
		const timer = taskChatBroadcastTimersByWorkspaceId.get(workspaceId);
		if (timer) {
			clearTimeout(timer);
		}
		taskChatBroadcastTimersByWorkspaceId.delete(workspaceId);
		const pending = pendingTaskChatMessagesByWorkspaceId.get(workspaceId);
		if (!pending || pending.length === 0) {
			return;
		}
		pendingTaskChatMessagesByWorkspaceId.delete(workspaceId);
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			return;
		}
		for (const { taskId, message } of pending) {
			const payload: RuntimeStateStreamTaskChatMessage = {
				type: "task_chat_message",
				workspaceId,
				taskId,
				message,
			};
			for (const client of runtimeClients) {
				sendRuntimeStateMessage(client, payload);
			}
		}
	};

	const broadcastTaskChatMessage = (workspaceId: string, taskId: string, message: ClineTaskMessage) => {
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			return;
		}
		const pending = pendingTaskChatMessagesByWorkspaceId.get(workspaceId) ?? [];
		pending.push({ taskId, message });
		pendingTaskChatMessagesByWorkspaceId.set(workspaceId, pending);
		if (taskChatBroadcastTimersByWorkspaceId.has(workspaceId)) {
			return;
		}
		const timer = setTimeout(() => {
			flushTaskChatMessages(workspaceId);
		}, TASK_CHAT_STREAM_BATCH_MS);
		timer.unref();
		taskChatBroadcastTimersByWorkspaceId.set(workspaceId, timer);
	};

	// A clear supersedes any deltas still sitting in the 50 ms batch window for
	// that task. Without this the buffered deltas flush *after* the cleared
	// frame, and the web UI reducer (which empties taskChatMessagesByTaskId for
	// the task on task_chat_cleared, then upserts on task_chat_message) would
	// resurrect content the user just wiped. Deltas for other tasks stay queued
	// on the existing timer.
	const discardPendingTaskChatMessages = (workspaceId: string, taskId: string) => {
		const pending = pendingTaskChatMessagesByWorkspaceId.get(workspaceId);
		if (!pending) {
			return;
		}
		const remaining = pending.filter((entry) => entry.taskId !== taskId);
		if (remaining.length > 0) {
			pendingTaskChatMessagesByWorkspaceId.set(workspaceId, remaining);
			return;
		}
		const timer = taskChatBroadcastTimersByWorkspaceId.get(workspaceId);
		if (timer) {
			clearTimeout(timer);
		}
		taskChatBroadcastTimersByWorkspaceId.delete(workspaceId);
		pendingTaskChatMessagesByWorkspaceId.delete(workspaceId);
	};

	const broadcastTaskChatCleared = (workspaceId: string, taskId: string) => {
		discardPendingTaskChatMessages(workspaceId, taskId);
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamTaskChatClearedMessage = {
			type: "task_chat_cleared",
			workspaceId,
			taskId,
		};
		for (const client of runtimeClients) {
			sendRuntimeStateMessage(client, payload);
		}
	};

	const disposeTaskSessionSummaryBroadcast = (workspaceId: string) => {
		const timer = taskSessionBroadcastTimersByWorkspaceId.get(workspaceId);
		if (timer) {
			clearTimeout(timer);
		}
		taskSessionBroadcastTimersByWorkspaceId.delete(workspaceId);
		pendingTaskSessionSummariesByWorkspaceId.delete(workspaceId);
	};

	const disposeTaskChatMessageBroadcast = (workspaceId: string) => {
		const chatTimer = taskChatBroadcastTimersByWorkspaceId.get(workspaceId);
		if (chatTimer) {
			clearTimeout(chatTimer);
		}
		taskChatBroadcastTimersByWorkspaceId.delete(workspaceId);
		pendingTaskChatMessagesByWorkspaceId.delete(workspaceId);
	};

	const cleanupRuntimeStateClient = (client: WebSocket) => {
		const workspaceId = runtimeStateWorkspaceIdByClient.get(client);
		if (workspaceId) {
			workspaceMetadataMonitor.disconnectWorkspace(workspaceId);
			const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
			if (clients) {
				clients.delete(client);
				if (clients.size === 0) {
					runtimeStateClientsByWorkspaceId.delete(workspaceId);
				}
			}
		}
		runtimeStateWorkspaceIdByClient.delete(client);
		runtimeStateClients.delete(client);
	};

	const disposeWorkspace = (workspaceId: string, options?: DisposeRuntimeStateWorkspaceOptions) => {
		const unsubscribeSummary = terminalSummaryUnsubscribeByWorkspaceId.get(workspaceId);
		if (unsubscribeSummary) {
			try {
				unsubscribeSummary();
			} catch {
				// Ignore listener cleanup errors during project removal.
			}
		}
		terminalSummaryUnsubscribeByWorkspaceId.delete(workspaceId);
		const unsubscribeClineSummary = clineSummaryUnsubscribeByWorkspaceId.get(workspaceId);
		if (unsubscribeClineSummary) {
			try {
				unsubscribeClineSummary();
			} catch {
				// Ignore listener cleanup errors during project removal.
			}
		}
		clineSummaryUnsubscribeByWorkspaceId.delete(workspaceId);
		clinePreviousSummaryByWorkspaceId.delete(workspaceId);
		const unsubscribeClineMessage = clineMessageUnsubscribeByWorkspaceId.get(workspaceId);
		if (unsubscribeClineMessage) {
			try {
				unsubscribeClineMessage();
			} catch {
				// Ignore listener cleanup errors during project removal.
			}
		}
		clineMessageUnsubscribeByWorkspaceId.delete(workspaceId);
		previousTerminalSummaryByWorkspaceId.delete(workspaceId);
		workspacePathByWorkspaceId.delete(workspaceId);
		previousBoardByWorkspaceId.delete(workspaceId);
		disposeTaskSessionSummaryBroadcast(workspaceId);
		disposeTaskChatMessageBroadcast(workspaceId);
		workspaceMetadataMonitor.disposeWorkspace(workspaceId);

		if (!options?.disconnectClients) {
			return;
		}

		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			runtimeStateClientsByWorkspaceId.delete(workspaceId);
			return;
		}

		for (const runtimeClient of runtimeClients) {
			if (options.closeClientErrorMessage) {
				sendRuntimeStateMessage(runtimeClient, {
					type: "error",
					message: options.closeClientErrorMessage,
				} satisfies RuntimeStateStreamErrorMessage);
			}
			try {
				runtimeClient.close();
			} catch {
				// Ignore close failures while disposing removed workspace clients.
			}
			cleanupRuntimeStateClient(runtimeClient);
		}
		runtimeStateClientsByWorkspaceId.delete(workspaceId);
	};

	const broadcastRuntimeWorkspaceStateUpdated = async (workspaceId: string, workspacePath: string): Promise<void> => {
		const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		const hasClients = Boolean(clients && clients.size > 0);
		workspacePathByWorkspaceId.set(workspaceId, workspacePath);
		if (!hasClients && !deps.webhookDispatcher) {
			return;
		}
		try {
			if (hasClients) {
				const workspaceState = await deps.workspaceRegistry.buildWorkspaceStateSnapshot(workspaceId, workspacePath);
				emitBoardWebhookEvents(workspaceId, workspacePath, workspaceState.board);
				const payload: RuntimeStateStreamWorkspaceStateMessage = {
					type: "workspace_state_updated",
					workspaceId,
					workspaceState,
				};
				for (const client of clients ?? []) {
					sendRuntimeStateMessage(client, payload);
				}
				await workspaceMetadataMonitor.updateWorkspaceState({
					workspaceId,
					workspacePath,
					board: workspaceState.board,
				});
				return;
			}
			// Headless (no browser attached): read only the board. The full
			// snapshot resolves git metadata with synchronous probes, which must
			// not be reintroduced into the save path just to fire webhooks.
			if (!deps.loadWorkspaceBoard) {
				return;
			}
			const board = await deps.loadWorkspaceBoard(workspaceId);
			if (board) {
				emitBoardWebhookEvents(workspaceId, workspacePath, board);
			}
		} catch {
			// Ignore transient state read failures; next update will resync.
		}
	};

	/**
	 * One "this task needs your attention" frame per task.
	 *
	 * The same channel carries review-ready events and sessions the runtime
	 * interrupted, so the browser needs no second notification mechanism.
	 */
	const sendTaskNeedsAttention = (
		clients: Iterable<WebSocket>,
		input: {
			workspaceId: string;
			taskId: string;
			reason: RuntimeStateStreamTaskReadyForReviewMessage["reason"];
			triggeredAt: number;
		},
	) => {
		const payload: RuntimeStateStreamTaskReadyForReviewMessage = {
			type: "task_ready_for_review",
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			triggeredAt: input.triggeredAt,
			reason: input.reason,
		};
		for (const client of clients) {
			sendRuntimeStateMessage(client, payload);
		}
	};

	const broadcastTaskReadyForReview = (workspaceId: string, taskId: string, options?: TaskReadyForReviewOptions) => {
		if (options?.workspacePath) {
			workspacePathByWorkspaceId.set(workspaceId, options.workspacePath);
		}
		const workspacePath = options?.workspacePath ?? workspacePathByWorkspaceId.get(workspaceId);
		if (deps.webhookDispatcher && workspacePath) {
			enqueueWebhookPayload(
				workspaceId,
				workspacePath,
				buildTaskReadyForReviewWebhookPayload({
					occurredAt: Date.now(),
					workspacePath,
					taskId,
					reason: options?.reason ?? null,
				}),
			);
		}
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			return;
		}
		sendTaskNeedsAttention(runtimeClients, {
			workspaceId,
			taskId,
			reason: options?.attentionReason ?? "review",
			triggeredAt: Date.now(),
		});
	};

	/**
	 * Replay interruption notices for a freshly connected client.
	 *
	 * Startup reconciliation cannot broadcast anything useful: there are no
	 * clients yet, and a workspace may be reconciled while this very connection
	 * is being set up. Sending the notices after registration (the same place the
	 * Cline summary backfill happens) is what makes an interrupted card visible
	 * even when the board itself is unchanged.
	 */
	const replayInterruptedTaskNotices = (
		workspaceId: string,
		client: WebSocket,
		workspaceState: RuntimeStateStreamSnapshotMessage["workspaceState"],
	) => {
		const sessions = workspaceState?.sessions ?? {};
		for (const summary of Object.values(sessions)) {
			const interruption = summary.interruption;
			if (summary.state !== "interrupted" || !interruption) {
				continue;
			}
			sendTaskNeedsAttention([client], {
				workspaceId,
				taskId: summary.taskId,
				reason: "interrupted",
				// Stable per interruption so a reconnect does not re-notify the same
				// page load twice.
				triggeredAt: interruption.interruptedAt,
			});
		}
	};

	runtimeStateWebSocketServer.on("connection", async (client: WebSocket, context: unknown) => {
		client.on("close", () => {
			cleanupRuntimeStateClient(client);
		});
		try {
			const requestedWorkspaceId =
				typeof context === "object" &&
				context !== null &&
				"requestedWorkspaceId" in context &&
				typeof (context as { requestedWorkspaceId?: unknown }).requestedWorkspaceId === "string"
					? (context as { requestedWorkspaceId: string }).requestedWorkspaceId || null
					: null;
			const workspace: ResolvedWorkspaceStreamTarget = await deps.workspaceRegistry.resolveWorkspaceForStream(
				requestedWorkspaceId,
				{
					onRemovedWorkspace: ({ workspaceId, message }) => {
						disposeWorkspace(workspaceId, {
							disconnectClients: true,
							closeClientErrorMessage: message,
						});
					},
				},
			);
			if (client.readyState !== WebSocket.OPEN) {
				cleanupRuntimeStateClient(client);
				return;
			}

			/*
				Connection setup for workspace-scoped runtime streams is intentionally split into two phases.

				We need the initial snapshot to already contain the first workspace metadata payload, but we do not want
				the client to receive a separate "workspace_metadata_updated" event before that snapshot arrives.

				That race can happen if we register the websocket in runtimeStateClientsByWorkspaceId first and then call
				workspaceMetadataMonitor.connectWorkspace(...). connectWorkspace() performs an immediate refresh, and that
				refresh may broadcast "workspace_metadata_updated" to every currently registered workspace client. In that
				old ordering, a newly connected client could observe:

				1. workspace_metadata_updated
				2. snapshot

				which makes the initial load look wrong and forces the UI to process the same logical data twice in the
				opposite order from what readers expect.

				To avoid that, we:

				1. add the socket only to the global runtimeStateClients set so project-wide broadcasts still work
				2. build workspace state and connect the metadata monitor to get the initial metadata snapshot
				3. send the combined "snapshot" message
				4. only then register the socket in runtimeStateClientsByWorkspaceId so future incremental
				   workspace_metadata_updated events can flow normally

				The extra readyState checks and monitor cleanup below are paired with this delayed registration. If the
				socket closes while we are still assembling or sending the initial snapshot, we must disconnect the
				temporary metadata monitor subscription before returning, otherwise we would leave behind subscriber count
				state for a client that never finished the handshake.
			*/
			runtimeStateClients.add(client);
			let monitorWorkspaceId: string | null = null;
			let didConnectWorkspaceMonitor = false;

			try {
				let projectsPayload: {
					currentProjectId: string | null;
					projects: RuntimeStateStreamProjectsMessage["projects"];
				};
				let workspaceState: RuntimeStateStreamSnapshotMessage["workspaceState"];
				let workspaceMetadata: RuntimeStateStreamSnapshotMessage["workspaceMetadata"];
				if (workspace.workspaceId && workspace.workspacePath) {
					monitorWorkspaceId = workspace.workspaceId;
					workspacePathByWorkspaceId.set(workspace.workspaceId, workspace.workspacePath);
					[projectsPayload, workspaceState] = await Promise.all([
						deps.workspaceRegistry.buildProjectsPayload(workspace.workspaceId),
						deps.workspaceRegistry.buildWorkspaceStateSnapshot(workspace.workspaceId, workspace.workspacePath),
					]);
					workspaceMetadata = await workspaceMetadataMonitor.connectWorkspace({
						workspaceId: workspace.workspaceId,
						workspacePath: workspace.workspacePath,
						board: workspaceState.board,
					});
					didConnectWorkspaceMonitor = true;
					// Seed the webhook baseline. A baseline already recorded from
					// a save wins because it is at least as fresh as this snapshot.
					if (!previousBoardByWorkspaceId.has(workspace.workspaceId)) {
						previousBoardByWorkspaceId.set(workspace.workspaceId, workspaceState.board);
					}
				} else {
					projectsPayload = await deps.workspaceRegistry.buildProjectsPayload(null);
					workspaceState = null;
					workspaceMetadata = null;
				}
				if (client.readyState !== WebSocket.OPEN) {
					if (monitorWorkspaceId) {
						workspaceMetadataMonitor.disconnectWorkspace(monitorWorkspaceId);
					}
					cleanupRuntimeStateClient(client);
					return;
				}
				sendRuntimeStateMessage(client, {
					type: "snapshot",
					currentProjectId: projectsPayload.currentProjectId,
					projects: projectsPayload.projects,
					workspaceState,
					workspaceMetadata,
					clineSessionContextVersion,
				} satisfies RuntimeStateStreamSnapshotMessage);
				if (client.readyState !== WebSocket.OPEN) {
					if (monitorWorkspaceId) {
						workspaceMetadataMonitor.disconnectWorkspace(monitorWorkspaceId);
					}
					cleanupRuntimeStateClient(client);
					return;
				}
				if (monitorWorkspaceId) {
					const workspaceClients =
						runtimeStateClientsByWorkspaceId.get(monitorWorkspaceId) ?? new Set<WebSocket>();
					workspaceClients.add(client);
					runtimeStateClientsByWorkspaceId.set(monitorWorkspaceId, workspaceClients);
					runtimeStateWorkspaceIdByClient.set(client, monitorWorkspaceId);
					const clineSummaries = Array.from(
						clinePreviousSummaryByWorkspaceId.get(monitorWorkspaceId)?.values() ?? [],
					);
					if (clineSummaries.length > 0) {
						sendRuntimeStateMessage(client, {
							type: "task_sessions_updated",
							workspaceId: monitorWorkspaceId,
							summaries: clineSummaries,
						} satisfies RuntimeStateStreamTaskSessionsMessage);
					}
					replayInterruptedTaskNotices(monitorWorkspaceId, client, workspaceState);
				}
				if (workspace.removedRequestedWorkspacePath) {
					sendRuntimeStateMessage(client, {
						type: "error",
						message: `Project no longer exists on disk and was removed: ${workspace.removedRequestedWorkspacePath}`,
					} satisfies RuntimeStateStreamErrorMessage);
				}
				if (workspace.didPruneProjects) {
					void broadcastRuntimeProjectsUpdated(workspace.workspaceId);
				}
			} catch (error) {
				if (didConnectWorkspaceMonitor && monitorWorkspaceId) {
					workspaceMetadataMonitor.disconnectWorkspace(monitorWorkspaceId);
				}
				const message = error instanceof Error ? error.message : String(error);
				sendRuntimeStateMessage(client, {
					type: "error",
					message,
				} satisfies RuntimeStateStreamErrorMessage);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			sendRuntimeStateMessage(client, {
				type: "error",
				message,
			} satisfies RuntimeStateStreamErrorMessage);
			client.close();
		}
	});

	return {
		trackTerminalManager: (workspaceId: string, manager: TerminalSessionManager, workspacePath?: string) => {
			if (workspacePath) {
				workspacePathByWorkspaceId.set(workspaceId, workspacePath);
			}
			if (terminalSummaryUnsubscribeByWorkspaceId.has(workspaceId)) {
				return;
			}
			// Seed previous states so the first update does not look like a
			// start/finish edge for a session that was already running.
			const previousSummariesByTaskId = new Map<string, RuntimeTaskSessionSummary>();
			previousTerminalSummaryByWorkspaceId.set(workspaceId, previousSummariesByTaskId);
			for (const summary of manager.listSummaries()) {
				previousSummariesByTaskId.set(summary.taskId, summary);
			}
			const unsubscribe = manager.onSummary((summary) => {
				const previousSummary = previousSummariesByTaskId.get(summary.taskId);
				previousSummariesByTaskId.set(summary.taskId, summary);
				emitSessionWebhookEvents(workspaceId, previousSummary?.state ?? null, summary);
				queueTaskSessionSummaryBroadcast(workspaceId, summary);
				emitTaskSessionSummary(workspaceId, summary);
			});
			terminalSummaryUnsubscribeByWorkspaceId.set(workspaceId, unsubscribe);
		},
		trackClineTaskSessionService: (workspaceId: string, workspacePath: string, service: ClineTaskSessionService) => {
			if (clineSummaryUnsubscribeByWorkspaceId.has(workspaceId)) {
				return;
			}
			workspacePathByWorkspaceId.set(workspaceId, workspacePath);
			const previousSummariesByTaskId = new Map<string, RuntimeTaskSessionSummary>();
			clinePreviousSummaryByWorkspaceId.set(workspaceId, previousSummariesByTaskId);
			for (const summary of service.listSummaries()) {
				previousSummariesByTaskId.set(summary.taskId, summary);
				queueTaskSessionSummaryBroadcast(workspaceId, summary);
			}
			const unsubscribe = service.onSummary((summary) => {
				const previousSummary = previousSummariesByTaskId.get(summary.taskId);
				previousSummariesByTaskId.set(summary.taskId, summary);
				emitSessionWebhookEvents(workspaceId, previousSummary?.state ?? null, summary);
				queueTaskSessionSummaryBroadcast(workspaceId, summary);
				emitTaskSessionSummary(workspaceId, summary);
				const didCheckpointChange =
					previousSummary?.latestTurnCheckpoint?.commit !== summary.latestTurnCheckpoint?.commit ||
					previousSummary?.previousTurnCheckpoint?.commit !== summary.previousTurnCheckpoint?.commit;
				if (didCheckpointChange) {
					void broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);
				}
				if (
					previousSummary &&
					previousSummary.state !== "awaiting_review" &&
					summary.state === "awaiting_review" &&
					(summary.reviewReason === "hook" ||
						summary.reviewReason === "attention" ||
						summary.reviewReason === "error")
				) {
					broadcastTaskReadyForReview(workspaceId, summary.taskId, {
						workspacePath,
						reason: summary.reviewReason,
					});
				}
			});
			clineSummaryUnsubscribeByWorkspaceId.set(workspaceId, unsubscribe);
			const unsubscribeMessage = service.onMessage((taskId, message) => {
				broadcastTaskChatMessage(workspaceId, taskId, message);
			});
			clineMessageUnsubscribeByWorkspaceId.set(workspaceId, unsubscribeMessage);
		},
		broadcastTaskChatMessage,
		broadcastTaskChatCleared,
		handleUpgrade: (request, socket, head, context) => {
			runtimeStateWebSocketServer.handleUpgrade(request, socket, head, (ws) => {
				runtimeStateWebSocketServer.emit("connection", ws, context);
			});
		},
		disposeWorkspace,
		broadcastRuntimeWorkspaceStateUpdated,
		broadcastRuntimeProjectsUpdated,
		broadcastClineMcpAuthStatusesUpdated,
		bumpClineSessionContextVersion,
		subscribeTaskSessionSummary: (listener) => {
			taskSessionSummaryListeners.add(listener);
			return () => {
				taskSessionSummaryListeners.delete(listener);
			};
		},
		broadcastTaskReadyForReview,
		close: async () => {
			for (const timer of taskSessionBroadcastTimersByWorkspaceId.values()) {
				clearTimeout(timer);
			}
			taskSessionBroadcastTimersByWorkspaceId.clear();
			pendingTaskSessionSummariesByWorkspaceId.clear();
			for (const chatTimer of taskChatBroadcastTimersByWorkspaceId.values()) {
				clearTimeout(chatTimer);
			}
			taskChatBroadcastTimersByWorkspaceId.clear();
			pendingTaskChatMessagesByWorkspaceId.clear();
			for (const unsubscribe of terminalSummaryUnsubscribeByWorkspaceId.values()) {
				try {
					unsubscribe();
				} catch {
					// Ignore listener cleanup errors during shutdown.
				}
			}
			terminalSummaryUnsubscribeByWorkspaceId.clear();
			for (const unsubscribe of clineSummaryUnsubscribeByWorkspaceId.values()) {
				try {
					unsubscribe();
				} catch {
					// Ignore listener cleanup errors during shutdown.
				}
			}
			clineSummaryUnsubscribeByWorkspaceId.clear();
			clinePreviousSummaryByWorkspaceId.clear();
			for (const unsubscribe of clineMessageUnsubscribeByWorkspaceId.values()) {
				try {
					unsubscribe();
				} catch {
					// Ignore listener cleanup errors during shutdown.
				}
			}
			clineMessageUnsubscribeByWorkspaceId.clear();
			workspaceMetadataMonitor.close();
			for (const client of runtimeStateClients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			runtimeStateClients.clear();
			runtimeStateClientsByWorkspaceId.clear();
			runtimeStateWorkspaceIdByClient.clear();
			workspacePathByWorkspaceId.clear();
			previousBoardByWorkspaceId.clear();
			previousTerminalSummaryByWorkspaceId.clear();
			await new Promise<void>((resolveCloseWebSockets) => {
				runtimeStateWebSocketServer.close(() => {
					resolveCloseWebSockets();
				});
			});
		},
	};
}

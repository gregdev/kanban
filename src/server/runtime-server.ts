import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";

import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { handleClineMcpOauthCallback } from "../cline-sdk/cline-mcp-runtime-service";
import {
	type ClineTaskSessionService,
	createInMemoryClineTaskSessionService,
} from "../cline-sdk/cline-task-session-service";
import { createClineWatcherRegistry } from "../cline-sdk/cline-watcher-registry";
import type {
	RuntimeBoardData,
	RuntimeCommandRunResponse,
	RuntimeRunUpdateResponse,
	RuntimeTaskSessionStartResponse,
	RuntimeUpdateStatusResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import {
	buildKanbanRuntimeUrl,
	getKanbanRuntimeHost,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
	getKanbanRuntimeTls,
	isKanbanRemoteHost,
} from "../core/runtime-endpoint";
import {
	checkRateLimit,
	clearRateLimit,
	extractBearerToken,
	extractSessionTokenFromCookie,
	isPasscodeEnabled,
	issueSession,
	recordFailedAttempt,
	validateInternalToken,
	validatePasscode,
	validateSession,
} from "../security/passcode-manager";
import { loadWorkspaceBoardById, loadWorkspaceScopeById } from "../state/workspace-state";
import {
	dequeueQueuedTaskStarts,
	getQueuedTaskStartIdList,
	readQueuedTaskStarts,
} from "../state/workspace-task-start-queue";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { createTerminalWebSocketBridge } from "../terminal/ws-server";
import { type RuntimeTrpcContext, type RuntimeTrpcWorkspaceScope, runtimeAppRouter } from "../trpc/app-router";
import { createHooksApi } from "../trpc/hooks-api";
import { createProjectsApi } from "../trpc/projects-api";
import { createRuntimeApi } from "../trpc/runtime-api";
import { createWorkspaceApi } from "../trpc/workspace-api";
import { getWebUiDir, normalizeRequestPath } from "./assets";
import { startReadyDependentTasks } from "./linked-task-autostart";
import { handleHttpRequest, handleSocketUpgrade } from "./middleware";
import type { RuntimeStateHub } from "./runtime-state-hub";
import { createStaticAssetResponse } from "./static-assets";
import type { WebhookDispatcher } from "./webhook-dispatcher";
import { runStartupAutoResume, type StartupAutoResumeSession } from "./startup-auto-resume";
import {
	enqueueDeferredTaskStarts,
	type QueuedTaskStartSessionRequest,
	type QueuedTaskStartWorkspaceScope,
	type RuntimeTaskStartQueue,
	startTaskSessionBatch,
	sweepQueuedTaskStarts,
} from "./task-start-queue";
import { startWorkspaceTaskSession } from "./task-session-start";
import { createTranscriptRetentionService, startTranscriptRetentionSchedule } from "./transcript-retention";
import type { WorkspaceRegistry } from "./workspace-registry";
import { ensureTaskWorktreeIfDoesntExist } from "../workspace/task-worktree";

interface DisposeTrackedWorkspaceResult {
	terminalManager: TerminalSessionManager | null;
	workspacePath: string | null;
}

export interface CreateRuntimeServerDependencies {
	workspaceRegistry: WorkspaceRegistry;
	runtimeStateHub: RuntimeStateHub;
	/** Delivery state + settings test button for outbound webhooks. */
	webhookDispatcher?: Pick<WebhookDispatcher, "getStatuses" | "deliverTest" | "invalidateEndpoints">;
	/** Informational line, e.g. the card move a linked-task auto-start performed. */
	log?: (message: string) => void;
	warn: (message: string) => void;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	/** Notified when a native Cline task session service is created for a workspace. */
	onClineTaskSessionServiceReady?: (workspaceId: string, service: ClineTaskSessionService) => void;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	resolveProjectInputPath: (inputPath: string, basePath: string) => string;
	assertPathIsDirectory: (targetPath: string) => Promise<void>;
	hasGitRepository: (path: string) => boolean;
	disposeWorkspace: (
		workspaceId: string,
		options?: {
			stopTerminalSessions?: boolean;
		},
	) => DisposeTrackedWorkspaceResult;
	collectProjectWorktreeTaskIdsForRemoval: (board: RuntimeWorkspaceStateResponse["board"]) => Set<string>;
	pickDirectoryPathFromSystemDialog: () => string | null;
	getUpdateStatus: () => RuntimeUpdateStatusResponse;
	runUpdateNow: () => Promise<RuntimeRunUpdateResponse>;
}

export interface RuntimeServer {
	url: string;
	close: () => Promise<void>;
}

function readWorkspaceIdFromRequest(request: IncomingMessage, requestUrl: URL): string | null {
	const headerValue = request.headers["x-kanban-workspace-id"];
	const headerWorkspaceId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (typeof headerWorkspaceId === "string") {
		const normalized = headerWorkspaceId.trim();
		if (normalized) {
			return normalized;
		}
	}
	const queryWorkspaceId = requestUrl.searchParams.get("workspaceId");
	if (typeof queryWorkspaceId === "string") {
		const normalized = queryWorkspaceId.trim();
		if (normalized) {
			return normalized;
		}
	}
	return null;
}

export async function createRuntimeServer(deps: CreateRuntimeServerDependencies): Promise<RuntimeServer> {
	const webUiDir = getWebUiDir();

	try {
		await readFile(join(webUiDir, "index.html"));
	} catch {
		throw new Error("Could not find web UI assets. Run `pnpm run build` to generate and package the web UI.");
	}

	const resolveWorkspaceScopeFromRequest = async (
		request: IncomingMessage,
		requestUrl: URL,
	): Promise<{
		requestedWorkspaceId: string | null;
		workspaceScope: RuntimeTrpcWorkspaceScope | null;
	}> => {
		const requestedWorkspaceId = readWorkspaceIdFromRequest(request, requestUrl);
		if (!requestedWorkspaceId) {
			return {
				requestedWorkspaceId: null,
				workspaceScope: null,
			};
		}
		const requestedWorkspaceScope = await loadWorkspaceScopeById(requestedWorkspaceId);
		if (!requestedWorkspaceScope) {
			return {
				requestedWorkspaceId,
				workspaceScope: null,
			};
		}
		return {
			requestedWorkspaceId,
			workspaceScope: {
				workspaceId: requestedWorkspaceScope.workspaceId,
				workspacePath: requestedWorkspaceScope.repoPath,
			},
		};
	};

	const getScopedTerminalManager = async (scope: RuntimeTrpcWorkspaceScope): Promise<TerminalSessionManager> =>
		await deps.ensureTerminalManagerForWorkspace(scope.workspaceId, scope.workspacePath);
	const clineTaskSessionServiceByWorkspaceId = new Map<string, ClineTaskSessionService>();
	/**
	 * Running agent task ids across every workspace this runtime manages.
	 *
	 * The session cap protects one shared machine, so it must not be
	 * workspace-local: two tasks running in project A still occupy slots for a
	 * start in project B. Shell terminals are excluded by the manager itself.
	 * Kept synchronous so the capacity decision and its reservation happen in
	 * one tick (see `startWorkspaceTaskSession`).
	 */
	const listRunningTaskSessionIds = (): string[] => {
		const taskIds = new Set<string>();
		for (const { terminalManager } of deps.workspaceRegistry.listManagedWorkspaces()) {
			for (const taskId of terminalManager.listRunningTaskSessionIds()) {
				taskIds.add(taskId);
			}
		}
		for (const service of clineTaskSessionServiceByWorkspaceId.values()) {
			for (const summary of service.listSummaries()) {
				if (summary.state === "running") {
					taskIds.add(summary.taskId);
				}
			}
		}
		return [...taskIds];
	};
	/**
	 * Finished-transcript retention. The settings preview and the manual clear go
	 * through tRPC; the scheduled pass below runs on the server's own timers.
	 *
	 * `listRuntimeOwnedTaskIds` is the same cross-workspace running set the
	 * session cap uses: a transcript the runtime is still writing must never be a
	 * prune candidate, even if `sessions.json` has not caught up yet.
	 */
	const transcriptRetention = createTranscriptRetentionService({
		listRuntimeOwnedTaskIds: listRunningTaskSessionIds,
		log: deps.log,
		warn: deps.warn,
	});

	/**
	 * Queued backlog starts ("start these when a slot frees").
	 *
	 * The batch, the cancel action, the save-time cleanup and the sweeper share
	 * this object so every queue write goes through one place. The sweeper is
	 * triggered by session summaries leaving `running`, which is the only moment
	 * a slot can free; the capacity guard inside `startWorkspaceTaskSession` stays
	 * the single authority, so a sweep can only ever be refused, never over-start.
	 */
	const startQueuedTaskSession = async (
		scope: RuntimeTrpcWorkspaceScope,
		request: QueuedTaskStartSessionRequest,
	): Promise<RuntimeTaskSessionStartResponse> =>
		await startWorkspaceTaskSession(
			{
				getScopedTerminalManager,
				getScopedClineTaskSessionService,
				loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
				listRunningTaskSessionIds,
				broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
				warn: deps.warn,
			},
			scope,
			{
				taskId: request.taskId,
				prompt: request.prompt,
				taskTitle: request.taskTitle,
				startInPlanMode: request.startInPlanMode,
				baseRef: request.baseRef,
				agentId: request.agentId,
				clineSettings: request.clineSettings,
			},
		);

	const queuedTaskStartDependencies = {
		loadBoard: async (scope: QueuedTaskStartWorkspaceScope): Promise<RuntimeBoardData> => {
			const board = await loadWorkspaceBoardById(scope.workspaceId);
			if (!board) {
				throw new Error(`Workspace ${scope.workspaceId} has no saved board.`);
			}
			return board;
		},
		loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
		startTaskSession: startQueuedTaskSession,
		broadcastWorkspaceState: (scope: QueuedTaskStartWorkspaceScope) => {
			void deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath);
		},
		warn: deps.warn,
	};

	const listQueuedTaskStartScopes = (): QueuedTaskStartWorkspaceScope[] => {
		const scopes: QueuedTaskStartWorkspaceScope[] = [];
		for (const workspace of deps.workspaceRegistry.listManagedWorkspaces()) {
			if (workspace.workspacePath) {
				scopes.push({ workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath });
			}
		}
		return scopes;
	};

	let queueSweepInFlight = false;
	let queueSweepTimer: NodeJS.Timeout | null = null;
	const runQueuedTaskStartSweep = (): void => {
		if (queueSweepInFlight) {
			return;
		}
		queueSweepInFlight = true;
		void (async () => {
			try {
				const result = await sweepQueuedTaskStarts(queuedTaskStartDependencies, listQueuedTaskStartScopes());
				if (result.started.length > 0) {
					void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(null);
				}
				for (const skipped of result.skipped) {
					if (skipped.reason !== "expired") {
						deps.warn(`Dropped queued task start. ${skipped.message}`);
					}
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.warn(`Queued task start sweep failed. ${message}`);
			} finally {
				queueSweepInFlight = false;
			}
		})();
	};

	/** Coalesces the burst of summary transitions a turn end produces. */
	const scheduleQueuedTaskStartSweep = (): void => {
		if (queueSweepTimer) {
			return;
		}
		queueSweepTimer = setTimeout(() => {
			queueSweepTimer = null;
			runQueuedTaskStartSweep();
		}, 250);
		queueSweepTimer.unref?.();
	};

	const taskStartQueue: RuntimeTaskStartQueue = {
		startBatch: async (scope, taskIds) =>
			await startTaskSessionBatch(
				{
					...queuedTaskStartDependencies,
					ensureWorktree: async (targetScope, card) => {
						const runtimeConfig = await deps.workspaceRegistry.loadScopedRuntimeConfig(targetScope);
						const ensured = await ensureTaskWorktreeIfDoesntExist({
							cwd: targetScope.workspacePath,
							taskId: card.id,
							baseRef: card.baseRef,
							worktreeSetup: runtimeConfig.worktreeSetup,
						});
						return ensured.ok
							? { ok: true, ...(ensured.warning ? { warning: ensured.warning } : {}) }
							: { ok: false, error: ensured.error };
					},
				},
				scope,
				taskIds,
			),
		enqueue: async (scope, taskId) => {
			await enqueueDeferredTaskStarts(scope.workspaceId, [taskId]);
			queuedTaskStartDependencies.broadcastWorkspaceState(scope);
		},
		cancel: async (scope, taskId) => {
			const remaining = await dequeueQueuedTaskStarts(scope.workspaceId, [taskId]);
			queuedTaskStartDependencies.broadcastWorkspaceState(scope);
			return getQueuedTaskStartIdList(remaining);
		},
		list: async (workspaceId) => getQueuedTaskStartIdList(await readQueuedTaskStarts(workspaceId)),
		syncWithBoard: async (scope, board) => {
			const backlogTaskIds = new Set(
				(board.columns.find((column) => column.id === "backlog")?.cards ?? []).map((card) => card.id),
			);
			const entries = await readQueuedTaskStarts(scope.workspaceId);
			const staleTaskIds = entries.filter((entry) => !backlogTaskIds.has(entry.taskId)).map((entry) => entry.taskId);
			if (staleTaskIds.length === 0) {
				return getQueuedTaskStartIdList(entries);
			}
			return getQueuedTaskStartIdList(await dequeueQueuedTaskStarts(scope.workspaceId, staleTaskIds));
		},
		sweepNow: runQueuedTaskStartSweep,
	};

	// A session leaving `running` is the only moment a slot can free, so that is
	// the sweeper's edge. The debounce coalesces the burst of transitions a single
	// turn end produces (activity, then state).
	const unsubscribeQueuedTaskSweep = deps.runtimeStateHub.subscribeTaskSessionSummary((_workspaceId, summary) => {
		if (summary.state !== "running") {
			scheduleQueuedTaskStartSweep();
		}
	});

	const clineWatcherRegistry = createClineWatcherRegistry();
	const getScopedClineTaskSessionService = async (
		scope: RuntimeTrpcWorkspaceScope,
	): Promise<ClineTaskSessionService> => {
		let service = clineTaskSessionServiceByWorkspaceId.get(scope.workspaceId);
		if (!service) {
			service = createInMemoryClineTaskSessionService({
				watcherRegistry: clineWatcherRegistry,
			});
			clineTaskSessionServiceByWorkspaceId.set(scope.workspaceId, service);
			deps.runtimeStateHub.trackClineTaskSessionService(scope.workspaceId, scope.workspacePath, service);
			deps.onClineTaskSessionServiceReady?.(scope.workspaceId, service);
		}
		return service;
	};
	const disposeClineTaskSessionServiceAsync = async (workspaceId: string): Promise<void> => {
		const service = clineTaskSessionServiceByWorkspaceId.get(workspaceId);
		if (!service) {
			return;
		}
		clineTaskSessionServiceByWorkspaceId.delete(workspaceId);
		await service.dispose();
	};
	const disposeClineTaskSessionService = (workspaceId: string): void => {
		void disposeClineTaskSessionServiceAsync(workspaceId);
	};
	const prepareForStateReset = async (): Promise<void> => {
		const workspaceIds = new Set<string>();
		for (const { workspaceId } of deps.workspaceRegistry.listManagedWorkspaces()) {
			workspaceIds.add(workspaceId);
		}
		for (const workspaceId of clineTaskSessionServiceByWorkspaceId.keys()) {
			workspaceIds.add(workspaceId);
		}
		const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
		if (activeWorkspaceId) {
			workspaceIds.add(activeWorkspaceId);
		}
		for (const workspaceId of workspaceIds) {
			await disposeClineTaskSessionServiceAsync(workspaceId);
			deps.disposeWorkspace(workspaceId, {
				stopTerminalSessions: true,
			});
		}
		deps.workspaceRegistry.clearActiveWorkspace();
	};

	const createTrpcContext = async (req: IncomingMessage): Promise<RuntimeTrpcContext> => {
		const requestUrl = new URL(req.url ?? "/", "http://localhost");
		const scope = await resolveWorkspaceScopeFromRequest(req, requestUrl);
		return {
			requestedWorkspaceId: scope.requestedWorkspaceId,
			workspaceScope: scope.workspaceScope,
			runtimeApi: createRuntimeApi({
				getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
				getActiveRuntimeConfig: deps.workspaceRegistry.getActiveRuntimeConfig,
				loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
				setActiveRuntimeConfig: deps.workspaceRegistry.setActiveRuntimeConfig,
				getScopedTerminalManager,
				getScopedClineTaskSessionService,
				listRunningTaskSessionIds,
				taskStartQueue,
				resolveInteractiveShellCommand: deps.resolveInteractiveShellCommand,
				runCommand: deps.runCommand,
				broadcastClineMcpAuthStatusesUpdated: deps.runtimeStateHub.broadcastClineMcpAuthStatusesUpdated,
				broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
				bumpClineSessionContextVersion: deps.runtimeStateHub.bumpClineSessionContextVersion,
				webhookDispatcher: deps.webhookDispatcher,
				transcriptRetention,
				prepareForStateReset,
				getUpdateStatus: deps.getUpdateStatus,
				runUpdateNow: deps.runUpdateNow,
				warn: deps.warn,
			}),
			workspaceApi: createWorkspaceApi({
				ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
				getScopedClineTaskSessionService,
				broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
				buildWorkspaceStateSnapshot: deps.workspaceRegistry.buildWorkspaceStateSnapshot,
				syncQueuedTaskStartsAfterSave: (scope, board) => taskStartQueue.syncWithBoard(scope, board),
				autoStartReadyDependentTasks: (workspaceScope, input) =>
					startReadyDependentTasks(
						{
							startTaskSession: (taskScope, request) =>
								startWorkspaceTaskSession(
									{
										getScopedTerminalManager,
										getScopedClineTaskSessionService,
										loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
										listRunningTaskSessionIds,
										broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
										warn: deps.warn,
									},
									taskScope,
									request,
								),
							isTaskSessionRunning: async (taskScope, taskId) => {
								const terminalManager = await getScopedTerminalManager(taskScope);
								if (terminalManager.getSummary(taskId)?.state === "running") {
									return true;
								}
								// Only consult an already-created Cline service; a running
								// Cline task always has one, and creating one here would boot
								// more machinery than a running-session check needs.
								const clineTaskSessionService = clineTaskSessionServiceByWorkspaceId.get(taskScope.workspaceId);
								return clineTaskSessionService?.getSummary(taskId)?.state === "running";
							},
							log: deps.log,
							warn: deps.warn,
						},
						{
							workspaceScope,
							...input,
						},
					),
				warn: deps.warn,
			}),
			projectsApi: createProjectsApi({
				getActiveWorkspacePath: deps.workspaceRegistry.getActiveWorkspacePath,
				getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
				rememberWorkspace: deps.workspaceRegistry.rememberWorkspace,
				setActiveWorkspace: deps.workspaceRegistry.setActiveWorkspace,
				clearActiveWorkspace: deps.workspaceRegistry.clearActiveWorkspace,
				resolveProjectInputPath: deps.resolveProjectInputPath,
				assertPathIsDirectory: deps.assertPathIsDirectory,
				hasGitRepository: deps.hasGitRepository,
				summarizeProjectTaskCounts: deps.workspaceRegistry.summarizeProjectTaskCounts,
				createProjectSummary: deps.workspaceRegistry.createProjectSummary,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
				getTerminalManagerForWorkspace: deps.workspaceRegistry.getTerminalManagerForWorkspace,
				disposeWorkspace: (workspaceId, options) => {
					disposeClineTaskSessionService(workspaceId);
					return deps.disposeWorkspace(workspaceId, options);
				},
				collectProjectWorktreeTaskIdsForRemoval: deps.collectProjectWorktreeTaskIdsForRemoval,
				warn: deps.warn,
				buildProjectsPayload: deps.workspaceRegistry.buildProjectsPayload,
				pickDirectoryPathFromSystemDialog: deps.pickDirectoryPathFromSystemDialog,
				serverCwd: process.cwd(),
			}),
			hooksApi: createHooksApi({
				getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
				broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
				broadcastTaskReadyForReview: deps.runtimeStateHub.broadcastTaskReadyForReview,
			}),
		};
	};

	const trpcHttpHandler = createHTTPHandler({
		basePath: "/api/trpc/",
		router: runtimeAppRouter,
		createContext: async ({ req }) => await createTrpcContext(req),
	});

	const isRemoteMode = isKanbanRemoteHost();

	const readRequestBody = (req: IncomingMessage, maxBytes = 4096): Promise<string> =>
		new Promise((resolve, reject) => {
			let body = "";
			let size = 0;
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBytes) {
					reject(new Error("Request body too large"));
					return;
				}
				body += chunk.toString("utf8");
			});
			req.on("end", () => resolve(body));
			req.on("error", reject);
		});

	const getRemoteIp = (req: IncomingMessage): string => req.socket.remoteAddress ?? "unknown";

	const tlsConfig = getKanbanRuntimeTls();
	const requestHandler = async (req: IncomingMessage, res: import("node:http").ServerResponse) => {
		try {
			if (handleHttpRequest(req, res).end) {
				return;
			}

			const requestUrl = new URL(req.url ?? "/", "http://localhost");
			const pathname = normalizeRequestPath(requestUrl.pathname);

			// ── Passcode gate (remote mode only) ──────────────────────────────
			const passcodeActive = isRemoteMode && isPasscodeEnabled();
			if (pathname === "/api/passcode/status") {
				if (passcodeActive) {
					const token = extractSessionTokenFromCookie(req.headers.cookie);
					const authenticated = token !== null && validateSession(token);
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ required: true, authenticated }));
				} else {
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ required: false, authenticated: true }));
				}
				return;
			}
			if (passcodeActive && req.method === "POST" && pathname === "/api/passcode/verify") {
				const ip = getRemoteIp(req);
				const rateLimit = checkRateLimit(ip);
				if (!rateLimit.allowed) {
					const retryAfterSec = rateLimit.lockedUntilMs
						? Math.ceil((rateLimit.lockedUntilMs - Date.now()) / 1000)
						: 30;
					res.writeHead(429, {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						"Retry-After": String(retryAfterSec),
					});
					res.end(JSON.stringify({ error: "Too many attempts. Please wait before trying again." }));
					return;
				}
				let body: string;
				try {
					body = await readRequestBody(req);
				} catch {
					res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "Invalid request body." }));
					return;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(body);
				} catch {
					res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "Invalid JSON." }));
					return;
				}
				const submitted =
					parsed !== null &&
					typeof parsed === "object" &&
					"passcode" in parsed &&
					typeof (parsed as Record<string, unknown>).passcode === "string"
						? ((parsed as Record<string, unknown>).passcode as string)
						: "";
				if (!validatePasscode(submitted)) {
					recordFailedAttempt(ip);
					res.writeHead(401, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ error: "Invalid passcode." }));
					return;
				}
				clearRateLimit(ip);
				const token = issueSession();
				const cookieFlags = [
					`kanban_session=${token}`,
					"HttpOnly",
					"SameSite=Strict",
					"Path=/",
					`Max-Age=${24 * 60 * 60}`,
					...(tlsConfig !== null ? ["Secure"] : []),
				].join("; ");
				res.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					"Set-Cookie": cookieFlags,
				});
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			if (passcodeActive) {
				// Check session cookie (browser flow) first, then internal bearer token (CLI flow).
				const sessionToken = extractSessionTokenFromCookie(req.headers.cookie);
				const sessionAuth = sessionToken !== null && validateSession(sessionToken);
				const bearerToken = extractBearerToken(req.headers.authorization);
				const internalAuth = bearerToken !== null && validateInternalToken(bearerToken);
				const authenticated = sessionAuth || internalAuth;
				if (!authenticated) {
					// Static assets (JS, CSS, images, fonts, icons, manifest) are served
					// freely even when unauthenticated. They contain no user data and are
					// required for the React app to boot and render the passcode gate.
					// Only API routes are hard-blocked; index.html is served normally so
					// PasscodeGateProvider in React can intercept before any API calls.
					if (pathname.startsWith("/api/")) {
						res.writeHead(401, {
							"Content-Type": "application/json; charset=utf-8",
							"Cache-Control": "no-store",
						});
						res.end(JSON.stringify({ error: "Authentication required." }));
						return;
					}
					// Fall through — let the normal asset/index.html serving below handle it.
					// PasscodeGateProvider in main.tsx will render the gate before any
					// authenticated API calls are made.
				}
			}
			// ── End passcode gate ──────────────────────────────────────────────

			const oauthCallbackResponse = await handleClineMcpOauthCallback(requestUrl);
			if (oauthCallbackResponse) {
				res.writeHead(oauthCallbackResponse.statusCode, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
				});
				res.end(oauthCallbackResponse.body);
				return;
			}
			if (pathname.startsWith("/api/trpc")) {
				await trpcHttpHandler(req, res);
				return;
			}
			if (pathname.startsWith("/api/")) {
				res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
				res.end('{"error":"Not found"}');
				return;
			}

			// Static assets are served unauthenticated on purpose (see the
			// passcode gate above): they carry no user data and the React app
			// needs them to render the gate itself.
			const assetResponse = await createStaticAssetResponse({
				webUiDir,
				requestPathname: pathname,
				acceptEncoding: req.headers["accept-encoding"],
			});
			res.writeHead(assetResponse.statusCode, assetResponse.headers);
			res.end(assetResponse.body);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
		}
	};
	const server = tlsConfig
		? createHttpsServer({ key: tlsConfig.key, cert: tlsConfig.cert }, requestHandler)
		: createServer(requestHandler);
	server.on("upgrade", (request, socket, head) => {
		if (handleSocketUpgrade(request, socket).end) {
			return;
		}

		let requestUrl: URL;
		try {
			requestUrl = new URL(request.url ?? "/", getKanbanRuntimeOrigin());
		} catch {
			socket.destroy();
			return;
		}
		if (normalizeRequestPath(requestUrl.pathname) !== "/api/runtime/ws") {
			return;
		}
		// ── Passcode gate for WebSocket upgrades (remote mode only) ──────────
		const passcodeActive = isRemoteMode && isPasscodeEnabled();
		if (passcodeActive) {
			const sessionToken = extractSessionTokenFromCookie(request.headers.cookie);
			const sessionAuth = sessionToken !== null && validateSession(sessionToken);
			const bearerToken = extractBearerToken(request.headers.authorization);
			const internalAuth = bearerToken !== null && validateInternalToken(bearerToken);
			if (!sessionAuth && !internalAuth) {
				socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
		}
		// ── End passcode gate ─────────────────────────────────────────────────
		(request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled = true;
		const requestedWorkspaceId = requestUrl.searchParams.get("workspaceId")?.trim() || null;
		deps.runtimeStateHub.handleUpgrade(request, socket, head, { requestedWorkspaceId });
	});
	const terminalWebSocketBridge = createTerminalWebSocketBridge({
		server,
		resolveTerminalManager: (workspaceId) => deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId),
		isTerminalIoWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/io",
		isTerminalControlWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/control",
		validateUpgradeSession:
			isRemoteMode && isPasscodeEnabled()
				? (cookieHeader) => {
						const token = extractSessionTokenFromCookie(cookieHeader);
						return token !== null && validateSession(token);
					}
				: undefined,
	});
	server.on("upgrade", (request, socket) => {
		const handled = (request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled;
		if (handled) {
			return;
		}
		socket.destroy();
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(getKanbanRuntimePort(), getKanbanRuntimeHost(), () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to start local server.");
	}
	const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
	const url = activeWorkspaceId
		? buildKanbanRuntimeUrl(`/${encodeURIComponent(activeWorkspaceId)}`)
		: getKanbanRuntimeOrigin();

	// Retention is housekeeping, not startup work: the first pass waits for the
	// server to be serving (and for auto-resume to claim its sessions, which makes
	// them runtime-owned and therefore never expirable), then it repeats daily.
	const stopTranscriptRetention = startTranscriptRetentionSchedule({
		service: transcriptRetention,
		warn: deps.warn,
	});

	// Opt-in only: reconcile already made every stale task safe to restore. When
	// the user asked for auto-resume, start a bounded number of them now without
	// blocking server startup or waiting for a browser session.
	void (async () => {
		if (deps.workspaceRegistry.getActiveRuntimeConfig().autoResumeInterruptedTasks !== true) {
			return;
		}
		const reconciledSessions: StartupAutoResumeSession[] = [];
		for (const workspace of deps.workspaceRegistry.listManagedWorkspaces()) {
			if (!workspace.workspacePath) {
				continue;
			}
			for (const summary of deps.workspaceRegistry.getStartupReconciledSessions(workspace.workspaceId)) {
				reconciledSessions.push({
					workspaceId: workspace.workspaceId,
					workspacePath: workspace.workspacePath,
					summary,
				});
			}
		}
		await runStartupAutoResume({
			listReconciledSessions: () => reconciledSessions,
			loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
			getScopedClineTaskSessionService,
			startTaskSession: (scope, request) =>
				startWorkspaceTaskSession(
					{
						getScopedTerminalManager,
						getScopedClineTaskSessionService,
						loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
						listRunningTaskSessionIds,
						broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
						warn: deps.warn,
					},
					scope,
					request,
				),
			warn: deps.warn,
		});
		// Queue entries survive a restart and the slots they were waiting for are
		// gone, so try them once instead of waiting for the next transition.
		runQueuedTaskStartSweep();
	})().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		deps.warn(`Startup auto-resume failed. ${message}`);
	});

	return {
		url,
		close: async () => {
			stopTranscriptRetention();
			unsubscribeQueuedTaskSweep();
			if (queueSweepTimer) {
				clearTimeout(queueSweepTimer);
				queueSweepTimer = null;
			}
			await Promise.all(
				Array.from(clineTaskSessionServiceByWorkspaceId.values()).map(async (service) => {
					await service.dispose();
				}),
			);
			clineTaskSessionServiceByWorkspaceId.clear();
			await clineWatcherRegistry.close();
			await deps.runtimeStateHub.close();
			await terminalWebSocketBridge.close();
			await new Promise<void>((resolveClose, rejectClose) => {
				server.close((error) => {
					if (error) {
						rejectClose(error);
						return;
					}
					resolveClose();
				});
			});
		},
	};
}

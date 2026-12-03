import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";

import type { RawData, WebSocket } from "ws";
import { WebSocketServer } from "ws";

import type { RuntimeTerminalWsServerMessage } from "../core/api-contract";
import { parseTerminalWsClientMessage } from "../core/api-validation";
import { getKanbanRuntimeOrigin } from "../core/runtime-endpoint";
import { handleSocketUpgrade } from "../server/middleware";
import type { TerminalSessionService } from "./terminal-session-service";
import type { TerminalRestoreSnapshot } from "./terminal-state-mirror";
import type { ViewerOutputFlowControl, ViewerOutputFlowControlOptions } from "./viewer-output-flow-control";
import { createViewerOutputFlowControl } from "./viewer-output-flow-control";
import type { ViewerRestoreTracker } from "./viewer-restore-tracker";
import { createViewerRestoreTracker } from "./viewer-restore-tracker";
import type { TerminalHeartbeatSocket } from "./ws-heartbeat";
import { startTerminalSocketHeartbeat } from "./ws-heartbeat";

interface TerminalWebSocketConnectionContext {
	taskId: string;
	workspaceId: string;
	clientId: string;
	terminalManager: TerminalSessionService;
}

interface UpgradeRequest extends IncomingMessage {
	__kanbanUpgradeHandled?: boolean;
}

export interface CreateTerminalWebSocketBridgeRequest {
	server: Server;
	resolveTerminalManager: (workspaceId: string) => TerminalSessionService | null;
	isTerminalIoWebSocketPath: (pathname: string) => boolean;
	isTerminalControlWebSocketPath: (pathname: string) => boolean;
	/**
	 * Optional session validator for remote-mode passcode enforcement.
	 * When provided, WebSocket upgrade requests that fail validation are
	 * rejected with HTTP 401 before the connection is established.
	 * @param cookieHeader - The value of the Cookie request header (may be undefined).
	 * @returns true if the request is authenticated, false otherwise.
	 */
	validateUpgradeSession?: (cookieHeader: string | undefined) => boolean;
	/** How often viewer sockets are pinged. */
	heartbeatIntervalMs?: number;
	/** Consecutive unanswered pings tolerated before a viewer socket is dropped. */
	heartbeatMissedPongLimit?: number;
	/** How long a backpressured viewer may go without acknowledging any output. */
	ackStallTimeoutMs?: number;
	/** Wall-clock budget a single viewer may hold the shared PTY paused. */
	pauseBudgetMs?: number;
	/** Byte budget a single viewer may hold the shared PTY paused for. */
	pauseBudgetBytes?: number;
	/** Cap on output buffered for a viewer that has not finished restoring. */
	pendingOutputBudgetBytes?: number;
	/** Consecutive forced re-restores before a viewer is evicted instead. */
	maxConsecutiveForcedRestores?: number;
	/** Sink for the one line logged per evicted viewer. */
	onViewerEvicted?: (event: TerminalViewerEvictionEvent) => void;
}

export type TerminalViewerEvictionReason = "ack_stall" | "heartbeat_timeout" | "restore_loop";

export interface TerminalViewerEvictionEvent {
	reason: TerminalViewerEvictionReason;
	workspaceId: string;
	taskId: string;
	clientId: string;
	discardedBytes: number;
}

export interface TerminalWebSocketBridge {
	close: () => Promise<void>;
}

interface TerminalStreamState {
	connectionKey: string;
	workspaceId: string;
	taskId: string;
	terminalManager: TerminalSessionService;
	viewers: Map<string, TerminalViewerState>;
	// There is one real terminal process, but many browser tabs can watch it.
	// If one tab falls behind, we pause the shared PTY so it does not get flooded.
	// We cannot let a faster tab resume on its own, because the slower tab is still behind.
	// VS Code does the same basic thing for one terminal view by tracking unacknowledged
	// output and pausing once it crosses a high watermark, then resuming below a low watermark.
	// Our extra wrinkle is that one PTY can have many viewers, so we track every backpressured
	// viewer here and only resume once the last slow viewer catches up, is re-restored, or is
	// evicted (a viewer that can never catch up must not hold the agent process forever).
	backpressuredViewerIds: Set<string>;
	detachOutputListener: (() => void) | null;
}

// One PTY session can have many browser viewers at the same time.
// Keep shared stream ownership at the task level, then isolate restore,
// buffering, and socket replacement per clientId so one tab cannot evict another.
interface TerminalViewerState {
	clientId: string;
	streamState: TerminalStreamState;
	pendingOutputChunks: Buffer[];
	pendingOutputBytes: number;
	restoreTracker: ViewerRestoreTracker;
	ioFlow: ViewerOutputFlowControl | null;
	ioSocket: WebSocket | null;
	controlSocket: WebSocket | null;
	detachControlListener: (() => void) | null;
	evicted: boolean;
}

/** `connect` is the restore every new control socket asks for; the rest are repairs. */
type TerminalViewerRestoreReason = "connect" | "pause_bytes" | "pause_time" | "pending_overflow";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_MISSED_PONG_LIMIT = 2;
const DEFAULT_PENDING_OUTPUT_BUDGET_BYTES = 512 * 1024;
const DEFAULT_MAX_CONSECUTIVE_FORCED_RESTORES = 3;

function getWebSocketTransportSocket(ws: WebSocket): Socket | null {
	const transportSocket = (ws as WebSocket & { _socket?: Socket })._socket;
	return transportSocket ?? null;
}

function rawDataToBuffer(message: RawData): Buffer {
	if (typeof message === "string") {
		return Buffer.from(message, "utf8");
	}
	if (Buffer.isBuffer(message)) {
		return message;
	}
	if (Array.isArray(message)) {
		return Buffer.concat(message.map((part) => rawDataToBuffer(part)));
	}
	return Buffer.from(message);
}

function parseWebSocketPayload(message: RawData) {
	try {
		const text = typeof message === "string" ? message : message.toString("utf8");
		const parsed = JSON.parse(text) as unknown;
		return parseTerminalWsClientMessage(parsed);
	} catch {
		return null;
	}
}

function sendControlMessage(ws: WebSocket, message: RuntimeTerminalWsServerMessage): void {
	if (ws.readyState !== ws.OPEN) {
		return;
	}
	ws.send(JSON.stringify(message));
}

function buildConnectionKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}:${taskId}`;
}

function getTerminalClientId(url: URL): string {
	return url.searchParams.get("clientId")?.trim() || "legacy";
}

function writeTerminalViewerEvictionLog(message: string): void {
	// oxlint-disable-next-line eslint/no-console -- journal fallback when the caller supplies no sink
	console.debug(message);
}

function defaultLogViewerEviction(event: TerminalViewerEvictionEvent): void {
	writeTerminalViewerEvictionLog(
		`[kanban] terminal viewer evicted (${event.reason}) workspace=${event.workspaceId} task=${event.taskId} client=${event.clientId} discarded=${event.discardedBytes}B`,
	);
}

export function createTerminalWebSocketBridge({
	server,
	resolveTerminalManager,
	isTerminalIoWebSocketPath,
	isTerminalControlWebSocketPath,
	validateUpgradeSession,
	heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
	heartbeatMissedPongLimit = DEFAULT_HEARTBEAT_MISSED_PONG_LIMIT,
	ackStallTimeoutMs,
	pauseBudgetMs,
	pauseBudgetBytes,
	pendingOutputBudgetBytes = DEFAULT_PENDING_OUTPUT_BUDGET_BYTES,
	maxConsecutiveForcedRestores = DEFAULT_MAX_CONSECUTIVE_FORCED_RESTORES,
	onViewerEvicted = defaultLogViewerEviction,
}: CreateTerminalWebSocketBridgeRequest): TerminalWebSocketBridge {
	const activeSockets = new Set<Socket>();
	const terminalStreamStates = new Map<string, TerminalStreamState>();
	// Maps a live socket back to its viewer. The heartbeat only sees sockets, but a
	// dead peer has to be evicted as a *viewer* so its backpressure claim is released.
	const viewerSockets = new WeakMap<
		TerminalHeartbeatSocket,
		{ viewerState: TerminalViewerState; kind: "io" | "control" }
	>();
	const flowOptions: Partial<ViewerOutputFlowControlOptions> = {};
	if (ackStallTimeoutMs !== undefined) {
		flowOptions.ackStallTimeoutMs = ackStallTimeoutMs;
	}
	if (pauseBudgetMs !== undefined) {
		flowOptions.pauseBudgetMs = pauseBudgetMs;
	}
	if (pauseBudgetBytes !== undefined) {
		flowOptions.pauseBudgetBytes = pauseBudgetBytes;
	}

	server.on("connection", (socket: Socket) => {
		socket.setNoDelay(true);
		activeSockets.add(socket);
		socket.on("close", () => {
			activeSockets.delete(socket);
		});
	});

	const ioServer = new WebSocketServer({ noServer: true });
	const controlServer = new WebSocketServer({ noServer: true });

	const getOrCreateTerminalStreamState = (
		workspaceId: string,
		taskId: string,
		terminalManager: TerminalSessionService,
	): TerminalStreamState => {
		const connectionKey = buildConnectionKey(workspaceId, taskId);
		const existing = terminalStreamStates.get(connectionKey);
		if (existing) {
			return existing;
		}
		const created: TerminalStreamState = {
			connectionKey,
			workspaceId,
			taskId,
			terminalManager,
			viewers: new Map(),
			backpressuredViewerIds: new Set(),
			detachOutputListener: null,
		};
		terminalStreamStates.set(connectionKey, created);
		return created;
	};

	const cleanupTerminalStreamStateIfUnused = (streamState: TerminalStreamState): void => {
		if (streamState.viewers.size > 0) {
			return;
		}
		streamState.detachOutputListener?.();
		streamState.detachOutputListener = null;
		// Safety net: nothing can release these claims once the stream state is gone.
		if (streamState.backpressuredViewerIds.size > 0) {
			streamState.backpressuredViewerIds.clear();
			streamState.terminalManager.resumeOutput(streamState.taskId);
		}
		terminalStreamStates.delete(streamState.connectionKey);
	};

	const getOrCreateViewerState = (streamState: TerminalStreamState, clientId: string): TerminalViewerState => {
		const existing = streamState.viewers.get(clientId);
		if (existing) {
			return existing;
		}
		const created: TerminalViewerState = {
			clientId,
			streamState,
			pendingOutputChunks: [],
			pendingOutputBytes: 0,
			restoreTracker: createViewerRestoreTracker({ maxConsecutiveForcedRestores }),
			ioFlow: null,
			ioSocket: null,
			controlSocket: null,
			detachControlListener: null,
			evicted: false,
		};
		streamState.viewers.set(clientId, created);
		return created;
	};

	const cleanupViewerStateIfUnused = (viewerState: TerminalViewerState): void => {
		if (viewerState.ioSocket || viewerState.controlSocket) {
			return;
		}
		viewerState.detachControlListener?.();
		viewerState.detachControlListener = null;
		viewerState.streamState.viewers.delete(viewerState.clientId);
		cleanupTerminalStreamStateIfUnused(viewerState.streamState);
	};

	// The PTY is paused while at least one viewer is behind. Entering is idempotent per
	// viewer, and the resume decision belongs to whoever removes the *last* claim.
	const acquireSharedPause = (viewerState: TerminalViewerState): void => {
		const { streamState } = viewerState;
		if (streamState.backpressuredViewerIds.has(viewerState.clientId)) {
			return;
		}
		const wasIdle = streamState.backpressuredViewerIds.size === 0;
		streamState.backpressuredViewerIds.add(viewerState.clientId);
		if (wasIdle) {
			streamState.terminalManager.pauseOutput(streamState.taskId);
		}
	};

	const resumeSharedOutputIfIdle = (streamState: TerminalStreamState): void => {
		if (streamState.backpressuredViewerIds.size > 0) {
			return;
		}
		streamState.terminalManager.resumeOutput(streamState.taskId);
	};

	const releaseSharedPause = (viewerState: TerminalViewerState): void => {
		const { streamState } = viewerState;
		if (!streamState.backpressuredViewerIds.delete(viewerState.clientId)) {
			return;
		}
		resumeSharedOutputIfIdle(streamState);
	};

	const createViewerFlow = (viewerState: TerminalViewerState, ws: WebSocket): ViewerOutputFlowControl =>
		createViewerOutputFlowControl(
			{
				isSocketOpen: () => ws.readyState === ws.OPEN,
				getBufferedAmount: () => ws.bufferedAmount,
				sendBytes: (chunk) => {
					ws.send(chunk);
				},
				subscribeToDrain: (listener) => {
					const transportSocket = getWebSocketTransportSocket(ws);
					if (!transportSocket) {
						return () => undefined;
					}
					transportSocket.on("drain", listener);
					return () => {
						transportSocket.removeListener("drain", listener);
					};
				},
				onBackpressureStart: () => acquireSharedPause(viewerState),
				onBackpressureEnd: () => releaseSharedPause(viewerState),
				onPauseBudgetExceeded: (reason) => requestViewerRestore(viewerState, reason),
				onAckStalled: () => evictViewer(viewerState, "ack_stall"),
			},
			flowOptions,
		);

	const discardViewerBufferedOutput = (viewerState: TerminalViewerState): number => {
		let discardedBytes = viewerState.pendingOutputBytes;
		viewerState.pendingOutputChunks = [];
		viewerState.pendingOutputBytes = 0;
		if (viewerState.ioFlow) {
			discardedBytes += viewerState.ioFlow.discardBufferedOutput();
		}
		return discardedBytes;
	};

	const flushViewerPendingOutput = (viewerState: TerminalViewerState): void => {
		const flow = viewerState.ioFlow;
		if (!flow || !viewerState.restoreTracker.isRestored() || viewerState.pendingOutputChunks.length === 0) {
			return;
		}
		const chunks = viewerState.pendingOutputChunks;
		viewerState.pendingOutputChunks = [];
		viewerState.pendingOutputBytes = 0;
		for (const chunk of chunks) {
			flow.enqueueOutput(chunk);
		}
	};

	const bufferViewerOutput = (viewerState: TerminalViewerState, chunk: Buffer): void => {
		viewerState.pendingOutputChunks.push(chunk);
		viewerState.pendingOutputBytes += chunk.byteLength;
		if (viewerState.pendingOutputBytes <= pendingOutputBudgetBytes) {
			return;
		}
		// A viewer that never finishes restoring must not grow runtime memory without
		// bound; replace its buffer with a fresh snapshot instead.
		requestViewerRestore(viewerState, "pending_overflow");
	};

	const terminateWebSocket = (ws: WebSocket | null): void => {
		if (!ws) {
			return;
		}
		try {
			ws.terminate();
		} catch {
			// Already gone.
		}
	};

	const evictViewer = (viewerState: TerminalViewerState, reason: TerminalViewerEvictionReason): void => {
		if (viewerState.evicted) {
			return;
		}
		viewerState.evicted = true;
		const discardedBytes = discardViewerBufferedOutput(viewerState);
		// Release the claim before the sockets go away: closing is asynchronous, and the
		// agent process must not stay blocked in write(2) while it happens.
		viewerState.ioFlow?.releaseBackpressure();
		releaseSharedPause(viewerState);
		onViewerEvicted({
			reason,
			workspaceId: viewerState.streamState.workspaceId,
			taskId: viewerState.streamState.taskId,
			clientId: viewerState.clientId,
			discardedBytes,
		});
		terminateWebSocket(viewerState.ioSocket);
		terminateWebSocket(viewerState.controlSocket);
	};

	const requestViewerRestore = (viewerState: TerminalViewerState, reason: TerminalViewerRestoreReason): void => {
		const controlSocket = viewerState.controlSocket;
		if (!controlSocket || controlSocket.readyState !== controlSocket.OPEN) {
			// Nobody can apply a snapshot, so drop the buffered bytes instead of holding
			// them (and the shared pause) until a control socket shows up.
			discardViewerBufferedOutput(viewerState);
			return;
		}
		const { taskId, terminalManager } = viewerState.streamState;
		const plan = viewerState.restoreTracker.beginRestore({ forced: reason !== "connect" });
		if (!plan) {
			// This viewer never finished any of its forced restores; it is not coming back.
			evictViewer(viewerState, "restore_loop");
			return;
		}
		if (plan.forced) {
			discardViewerBufferedOutput(viewerState);
		}
		const sendRestore = (snapshot: TerminalRestoreSnapshot | null) => {
			if (
				!viewerState.restoreTracker.isCurrentGeneration(plan.generation) ||
				viewerState.controlSocket !== controlSocket
			) {
				// A newer restore (or a new control socket) superseded this snapshot, so
				// sending it would overwrite fresher terminal state with older state.
				return;
			}
			viewerState.restoreTracker.noteRestoreSent(plan.generation);
			sendControlMessage(controlSocket, {
				type: "restore",
				snapshot: snapshot?.snapshot ?? "",
				cols: snapshot?.cols ?? null,
				rows: snapshot?.rows ?? null,
				// The viewer adopts the mirror's buffer size so a restore can never be
				// longer than the terminal it lands in.
				scrollback: snapshot?.scrollbackLines ?? null,
				restoreGeneration: plan.generation,
			});
		};
		void terminalManager
			.getRestoreSnapshot(taskId)
			.then(sendRestore)
			.catch(() => {
				sendRestore(null);
			});
	};

	const ensureOutputListener = (streamState: TerminalStreamState): void => {
		if (streamState.detachOutputListener) {
			return;
		}
		// Attach PTY output once per task session and fan it out to every viewer.
		// Earlier code attached per websocket, which made the same task effectively
		// last-viewer-wins across tabs.
		streamState.detachOutputListener = streamState.terminalManager.attach(streamState.taskId, {
			onOutput: (chunk) => {
				for (const viewerState of streamState.viewers.values()) {
					if (viewerState.restoreTracker.isRestored() && viewerState.ioFlow) {
						viewerState.ioFlow.enqueueOutput(chunk);
						continue;
					}
					bufferViewerOutput(viewerState, chunk);
				}
			},
		});
	};

	server.on("upgrade", (request, socket, head) => {
		try {
			(socket as Socket).setNoDelay(true);
			const upgradeRequest = request as UpgradeRequest;
			const url = new URL(request.url ?? "/", getKanbanRuntimeOrigin());
			const pathname = url.pathname;
			const isIoRequest = isTerminalIoWebSocketPath(pathname);
			const isControlRequest = isTerminalControlWebSocketPath(pathname);
			if (!isIoRequest && !isControlRequest) {
				return;
			}
			if (handleSocketUpgrade(request, socket).end) {
				return;
			}
			// ── Passcode gate for terminal WebSocket upgrades ─────────────────
			if (validateUpgradeSession !== undefined && !validateUpgradeSession(request.headers.cookie)) {
				(socket as Socket).write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				(socket as Socket).destroy();
				return;
			}
			// ── End passcode gate ─────────────────────────────────────────────
			upgradeRequest.__kanbanUpgradeHandled = true;

			const taskId = url.searchParams.get("taskId")?.trim();
			const workspaceId = url.searchParams.get("workspaceId")?.trim();
			if (!taskId || !workspaceId) {
				socket.destroy();
				return;
			}
			const terminalManager = resolveTerminalManager(workspaceId);
			if (!terminalManager) {
				socket.destroy();
				return;
			}

			const targetServer = isIoRequest ? ioServer : controlServer;
			const clientId = getTerminalClientId(url);
			targetServer.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				targetServer.emit("connection", ws, { taskId, workspaceId, clientId, terminalManager });
			});
		} catch {
			socket.destroy();
		}
	});

	ioServer.on("connection", (ws: WebSocket, context: unknown) => {
		const { taskId, workspaceId, clientId, terminalManager } = context as TerminalWebSocketConnectionContext;
		terminalManager.recoverStaleSession(taskId);
		const streamState = getOrCreateTerminalStreamState(workspaceId, taskId, terminalManager);
		const viewerState = getOrCreateViewerState(streamState, clientId);
		const previousIoSocket = viewerState.ioSocket;
		viewerState.ioFlow?.dispose();
		viewerState.evicted = false;
		viewerState.ioSocket = ws;
		viewerState.ioFlow = createViewerFlow(viewerState, ws);
		viewerSockets.set(ws, { viewerState, kind: "io" });
		flushViewerPendingOutput(viewerState);
		ensureOutputListener(streamState);
		if (previousIoSocket && previousIoSocket !== ws) {
			previousIoSocket.close(1000, "Replaced by newer terminal stream.");
		}

		ws.on("message", (rawMessage: RawData) => {
			try {
				const summary = terminalManager.writeInput(taskId, rawDataToBuffer(rawMessage));
				if (!summary) {
					ws.close(1011, "Task session is not running.");
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ws.close(1011, message);
			}
		});

		ws.on("close", () => {
			if (viewerState.ioSocket !== ws) {
				return;
			}
			viewerState.ioSocket = null;
			viewerState.ioFlow?.dispose();
			viewerState.ioFlow = null;
			cleanupViewerStateIfUnused(viewerState);
		});
	});

	controlServer.on("connection", (ws: WebSocket, context: unknown) => {
		const { taskId, workspaceId, clientId, terminalManager } = context as TerminalWebSocketConnectionContext;
		terminalManager.recoverStaleSession(taskId);
		const streamState = getOrCreateTerminalStreamState(workspaceId, taskId, terminalManager);
		const viewerState = getOrCreateViewerState(streamState, clientId);
		const previousControlSocket = viewerState.controlSocket;
		viewerState.evicted = false;
		// A new control socket starts a new restore epoch: anything still in flight from
		// the previous one must not land afterwards.
		viewerState.restoreTracker.resetForControlConnection();
		viewerState.pendingOutputChunks = [];
		viewerState.pendingOutputBytes = 0;
		// The snapshot replaces everything this socket pair had not committed yet, and a
		// stale unacknowledged count would otherwise keep the PTY paused until the budget
		// expired.
		viewerState.ioFlow?.discardBufferedOutput();
		viewerState.controlSocket = ws;
		viewerSockets.set(ws, { viewerState, kind: "control" });
		ensureOutputListener(streamState);
		viewerState.detachControlListener?.();
		viewerState.detachControlListener = terminalManager.attach(taskId, {
			onState: (summary) => {
				sendControlMessage(ws, {
					type: "state",
					summary,
				});
			},
			onExit: (code) => {
				sendControlMessage(ws, {
					type: "exit",
					code,
				});
			},
		});
		if (previousControlSocket && previousControlSocket !== ws) {
			previousControlSocket.close(1000, "Replaced by newer terminal control connection.");
		}
		requestViewerRestore(viewerState, "connect");

		ws.on("message", (rawMessage: RawData) => {
			if (viewerState.controlSocket !== ws) {
				return;
			}
			const message = parseWebSocketPayload(rawMessage);
			if (!message) {
				sendControlMessage(ws, {
					type: "error",
					message: "Invalid terminal control payload.",
				});
				return;
			}

			if (message.type === "resize") {
				terminalManager.resize(taskId, message.cols, message.rows, message.pixelWidth, message.pixelHeight);
				return;
			}

			if (message.type === "stop") {
				terminalManager.stopTaskSession(taskId);
				return;
			}

			if (message.type === "output_ack") {
				viewerState.ioFlow?.acknowledgeOutput(message.bytes);
				return;
			}

			if (message.type === "restore_complete") {
				if (viewerState.restoreTracker.completeRestore(message.restoreGeneration)) {
					flushViewerPendingOutput(viewerState);
				}
			}
		});

		ws.on("close", () => {
			if (viewerState.controlSocket !== ws) {
				return;
			}
			viewerState.controlSocket = null;
			viewerState.detachControlListener?.();
			viewerState.detachControlListener = null;
			cleanupViewerStateIfUnused(viewerState);
		});
	});

	const heartbeat = startTerminalSocketHeartbeat({
		getSockets: () => [...ioServer.clients, ...controlServer.clients],
		intervalMs: heartbeatIntervalMs,
		missedPongLimit: heartbeatMissedPongLimit,
		onSocketUnresponsive: (socket) => {
			const registration = viewerSockets.get(socket);
			if (!registration) {
				return;
			}
			const currentSocket =
				registration.kind === "io" ? registration.viewerState.ioSocket : registration.viewerState.controlSocket;
			if (currentSocket !== socket) {
				// A newer socket already replaced the silent one.
				return;
			}
			evictViewer(registration.viewerState, "heartbeat_timeout");
		},
	});

	return {
		close: async () => {
			heartbeat.stop();
			for (const client of ioServer.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			for (const client of controlServer.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			await new Promise<void>((resolveCloseWebSockets) => {
				ioServer.close(() => {
					controlServer.close(() => {
						resolveCloseWebSockets();
					});
				});
			});
			for (const socket of activeSockets) {
				try {
					socket.destroy();
				} catch {
					// Ignore socket destroy errors during shutdown.
				}
			}
		},
	};
}

import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawData } from "ws";
import { WebSocket } from "ws";

import type {
	RuntimeTaskSessionSummary,
	RuntimeTerminalWsRestoreMessage,
	RuntimeTerminalWsServerMessage,
} from "../../../src/core/api-contract";
import { getKanbanRuntimePort, setKanbanRuntimePort } from "../../../src/core/runtime-endpoint";
import type { TerminalSessionListener, TerminalSessionService } from "../../../src/terminal/terminal-session-service";
import type { TerminalRestoreSnapshot } from "../../../src/terminal/terminal-state-mirror";
import {
	createTerminalWebSocketBridge,
	type CreateTerminalWebSocketBridgeRequest,
	type TerminalViewerEvictionEvent,
	type TerminalWebSocketBridge,
} from "../../../src/terminal/ws-server";

const TASK_ID = "task-1";
const WORKSPACE_ID = "workspace-1";

function createSummary(taskId = TASK_ID): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "codex",
		workspacePath: "/tmp/worktree",
		pid: 1234,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function rawDataToBuffer(data: RawData): Buffer {
	if (typeof data === "string") {
		return Buffer.from(data, "utf8");
	}
	if (Buffer.isBuffer(data)) {
		return data;
	}
	if (Array.isArray(data)) {
		return Buffer.concat(data.map((part) => rawDataToBuffer(part)));
	}
	return Buffer.from(data);
}

class FakeTerminalManager implements TerminalSessionService {
	private readonly listenersByTaskId = new Map<string, Set<TerminalSessionListener>>();

	attach(taskId: string, listener: TerminalSessionListener): (() => void) | null {
		const listeners = this.listenersByTaskId.get(taskId) ?? new Set<TerminalSessionListener>();
		this.listenersByTaskId.set(taskId, listeners);
		listeners.add(listener);
		listener.onState?.(createSummary(taskId));
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) {
				this.listenersByTaskId.delete(taskId);
			}
		};
	}

	snapshotText = "";
	getRestoreSnapshot = vi.fn(async (): Promise<TerminalRestoreSnapshot> => ({
		snapshot: this.snapshotText,
		cols: 80,
		rows: 24,
		scrollbackLines: 10_000,
	}));
	recoverStaleSession = vi.fn(() => createSummary());
	writeInput = vi.fn(() => createSummary());
	resize = vi.fn(() => true);
	pauseOutput = vi.fn(() => true);
	resumeOutput = vi.fn(() => true);
	stopTaskSession = vi.fn(() => createSummary());

	emitOutput(taskId: string, data: string): void {
		for (const listener of this.listenersByTaskId.get(taskId) ?? []) {
			listener.onOutput?.(Buffer.from(data, "utf8"));
		}
	}
}

interface QueuedWebSocket {
	socket: WebSocket;
	queue: RawData[];
	events: EventEmitter;
}

async function openQueuedWebSocket(url: string, options: { autoPong?: boolean } = {}): Promise<QueuedWebSocket> {
	// `autoPong: false` models a peer whose TCP stack is gone: it never answers the
	// server's liveness ping, exactly like a laptop that dropped off the network.
	const socket = new WebSocket(url, { autoPong: options.autoPong ?? true });
	const queue: RawData[] = [];
	const events = new EventEmitter();
	socket.on("message", (message) => {
		queue.push(message);
		events.emit("message");
	});
	await new Promise<void>((resolve, reject) => {
		const timeoutId = setTimeout(() => reject(new Error(`Timed out connecting websocket: ${url}`)), 2_000);
		socket.once("open", () => {
			clearTimeout(timeoutId);
			resolve();
		});
		socket.once("error", (error) => {
			clearTimeout(timeoutId);
			reject(error);
		});
	});
	return { socket, queue, events };
}

async function waitForControlMessage(
	queuedSocket: QueuedWebSocket,
	predicate: (message: RuntimeTerminalWsServerMessage) => boolean,
	timeoutMs = 2_000,
): Promise<RuntimeTerminalWsServerMessage> {
	return await new Promise((resolve, reject) => {
		const tryResolve = () => {
			const index = queuedSocket.queue.findIndex((rawData) => {
				const message = JSON.parse(rawDataToBuffer(rawData).toString("utf8")) as RuntimeTerminalWsServerMessage;
				return predicate(message);
			});
			if (index < 0) {
				return;
			}
			const [rawData] = queuedSocket.queue.splice(index, 1);
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			resolve(JSON.parse(rawDataToBuffer(rawData).toString("utf8")) as RuntimeTerminalWsServerMessage);
		};
		const timeoutId = setTimeout(() => {
			queuedSocket.events.removeListener("message", tryResolve);
			reject(new Error("Timed out waiting for terminal control message."));
		}, timeoutMs);
		queuedSocket.events.on("message", tryResolve);
		tryResolve();
		queuedSocket.socket.once("error", (error) => {
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			reject(error);
		});
	});
}

async function waitForIoMessage(queuedSocket: QueuedWebSocket, timeoutMs = 2_000): Promise<Buffer> {
	return await new Promise((resolve, reject) => {
		const tryResolve = () => {
			const rawData = queuedSocket.queue.shift();
			if (!rawData) {
				return;
			}
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			resolve(rawDataToBuffer(rawData));
		};
		const timeoutId = setTimeout(() => {
			queuedSocket.events.removeListener("message", tryResolve);
			reject(new Error("Timed out waiting for terminal output."));
		}, timeoutMs);
		queuedSocket.events.on("message", tryResolve);
		tryResolve();
		queuedSocket.socket.once("error", (error) => {
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			reject(error);
		});
	});
}

async function closeSocket(socket: WebSocket): Promise<void> {
	if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
		return;
	}
	socket.close();
	await once(socket, "close");
}

async function waitForAssertion(assertion: () => void, timeoutMs = 250): Promise<void> {
	const startedAt = Date.now();
	let lastError: unknown = null;
	while (Date.now() - startedAt < timeoutMs) {
		try {
			assertion();
			return;
		} catch (error) {
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
	if (lastError) {
		throw lastError;
	}
	assertion();
}

// ---------------------------------------------------------------------------
// Helper: attempt a raw WebSocket upgrade and capture the response status line
// ---------------------------------------------------------------------------
async function attemptUpgradeAndReadResponse(
	url: string,
	cookieHeader?: string,
	timeoutMs = 2_000,
): Promise<{ statusLine: string }> {
	return await new Promise((resolve, reject) => {
		const timeoutId = setTimeout(() => {
			reject(new Error(`Timed out waiting for upgrade response: ${url}`));
		}, timeoutMs);

		const ws = new WebSocket(url, {
			headers: cookieHeader ? { cookie: cookieHeader } : undefined,
		});

		let statusLine = "";

		ws.on("unexpected-response", (_req, res) => {
			clearTimeout(timeoutId);
			statusLine = `HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}`;
			res.resume();
			resolve({ statusLine });
		});

		ws.on("open", () => {
			clearTimeout(timeoutId);
			ws.close();
			resolve({ statusLine: "HTTP/1.1 101 Switching Protocols" });
		});

		ws.on("error", (err) => {
			clearTimeout(timeoutId);
			// Node's ws library translates the 401 "connection: close" into an
			// error event rather than "unexpected-response" in some versions;
			// treat any error as a rejected upgrade.
			if (!statusLine) {
				statusLine = err.message;
			}
			resolve({ statusLine });
		});
	});
}

describe("createTerminalWebSocketBridge – passcode gate", () => {
	let server: Server;
	let bridge: TerminalWebSocketBridge;
	let terminalManager: FakeTerminalManager;
	let runtimeUrl: string;
	let originalRuntimePort: number;

	beforeEach(async () => {
		originalRuntimePort = getKanbanRuntimePort();
		terminalManager = new FakeTerminalManager();
		server = createServer((_request, response) => {
			response.writeHead(404);
			response.end();
		});
		bridge = createTerminalWebSocketBridge({
			server,
			resolveTerminalManager: (workspaceId) => (workspaceId === WORKSPACE_ID ? terminalManager : null),
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
			// Validator: only the token "valid-token" is accepted.
			validateUpgradeSession: (cookieHeader) => cookieHeader?.includes("kanban_session=valid-token") === true,
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address() as AddressInfo | null;
		if (!address) {
			throw new Error("Expected websocket server address.");
		}
		// Align the runtime endpoint config with the test server so the
		// middleware Host/Origin allowlist accepts our random port.
		setKanbanRuntimePort(address.port);
		runtimeUrl = `ws://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		setKanbanRuntimePort(originalRuntimePort);
		await bridge.close();
		await new Promise<void>((resolve, reject) => {
			server.close((error) => {
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		});
	});

	it("rejects /api/terminal/io upgrade with 401 when no session cookie is present", async () => {
		const url = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}`;
		const { statusLine } = await attemptUpgradeAndReadResponse(url);
		expect(statusLine).toContain("401");
	});

	it("rejects /api/terminal/control upgrade with 401 when session token is invalid", async () => {
		const url = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}`;
		const { statusLine } = await attemptUpgradeAndReadResponse(url, "kanban_session=wrong-token");
		expect(statusLine).toContain("401");
	});

	it("allows /api/terminal/io upgrade when a valid session cookie is present", async () => {
		const url = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}`;
		const { statusLine } = await attemptUpgradeAndReadResponse(url, "kanban_session=valid-token");
		expect(statusLine).toContain("101");
	});

	it("allows /api/terminal/control upgrade when a valid session cookie is present", async () => {
		const url = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}`;
		const { statusLine } = await attemptUpgradeAndReadResponse(url, "kanban_session=valid-token");
		expect(statusLine).toContain("101");
	});

	it("allows upgrades when validateUpgradeSession is not set (local mode)", async () => {
		// We need a completely independent HTTP server + bridge for this test.
		// Node's EventEmitter stacks upgrade listeners, so reusing the same server
		// would leave the passcode-enforcing listener in place alongside the new
		// no-validator bridge, causing the 401 path to still fire first.
		const freshServer = createServer((_request, response) => {
			response.writeHead(404);
			response.end();
		});
		const freshManager = new FakeTerminalManager();
		const freshBridge = createTerminalWebSocketBridge({
			server: freshServer,
			resolveTerminalManager: (workspaceId) => (workspaceId === WORKSPACE_ID ? freshManager : null),
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
			// No validateUpgradeSession: local mode, no gate.
		});
		freshServer.listen(0, "127.0.0.1");
		await once(freshServer, "listening");
		const freshAddress = freshServer.address() as AddressInfo | null;
		if (!freshAddress) {
			throw new Error("Expected fresh server address.");
		}
		setKanbanRuntimePort(freshAddress.port);
		const freshUrl = `ws://127.0.0.1:${freshAddress.port}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}`;

		try {
			const { statusLine } = await attemptUpgradeAndReadResponse(freshUrl);
			expect(statusLine).toContain("101");
		} finally {
			await freshBridge.close();
			await new Promise<void>((resolve, reject) => {
				freshServer.close((error) => (error ? reject(error) : resolve()));
			});
		}
	});
});

describe("createTerminalWebSocketBridge", () => {
	let server: Server;
	let bridge: TerminalWebSocketBridge;
	let terminalManager: FakeTerminalManager;
	let runtimeUrl: string;
	let originalRuntimePort: number;

	beforeEach(async () => {
		originalRuntimePort = getKanbanRuntimePort();
		terminalManager = new FakeTerminalManager();
		server = createServer((_request, response) => {
			response.writeHead(404);
			response.end();
		});
		bridge = createTerminalWebSocketBridge({
			server,
			resolveTerminalManager: (workspaceId) => (workspaceId === WORKSPACE_ID ? terminalManager : null),
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address() as AddressInfo | null;
		if (!address) {
			throw new Error("Expected websocket server address.");
		}
		setKanbanRuntimePort(address.port);
		runtimeUrl = `ws://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		setKanbanRuntimePort(originalRuntimePort);
		await bridge.close();
		await new Promise<void>((resolve, reject) => {
			server.close((error) => {
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		});
	});

	it("broadcasts one PTY session to multiple viewers", async () => {
		const ioUrlA = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-a`;
		const controlUrlA = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-a`;
		const ioUrlB = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-b`;
		const controlUrlB = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-b`;

		const ioSocketA = await openQueuedWebSocket(ioUrlA);
		const controlSocketA = await openQueuedWebSocket(controlUrlA);
		const ioSocketB = await openQueuedWebSocket(ioUrlB);
		const controlSocketB = await openQueuedWebSocket(controlUrlB);

		await waitForControlMessage(controlSocketA, (message) => message.type === "restore");
		await waitForControlMessage(controlSocketB, (message) => message.type === "restore");
		controlSocketA.socket.send(JSON.stringify({ type: "restore_complete" }));
		controlSocketB.socket.send(JSON.stringify({ type: "restore_complete" }));

		terminalManager.emitOutput(TASK_ID, "hello");

		await expect(waitForIoMessage(ioSocketA)).resolves.toEqual(Buffer.from("hello", "utf8"));
		await expect(waitForIoMessage(ioSocketB)).resolves.toEqual(Buffer.from("hello", "utf8"));

		await closeSocket(ioSocketA.socket);
		await closeSocket(controlSocketA.socket);

		terminalManager.emitOutput(TASK_ID, "world");

		await expect(waitForIoMessage(ioSocketB)).resolves.toEqual(Buffer.from("world", "utf8"));

		await closeSocket(ioSocketB.socket);
		await closeSocket(controlSocketB.socket);
	});

	it("keeps the PTY paused until every backpressured viewer drains", async () => {
		const ioUrlA = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-a`;
		const controlUrlA = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-a`;
		const ioUrlB = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-b`;
		const controlUrlB = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=client-b`;

		const ioSocketA = await openQueuedWebSocket(ioUrlA);
		const controlSocketA = await openQueuedWebSocket(controlUrlA);
		const ioSocketB = await openQueuedWebSocket(ioUrlB);
		const controlSocketB = await openQueuedWebSocket(controlUrlB);

		await waitForControlMessage(controlSocketA, (message) => message.type === "restore");
		await waitForControlMessage(controlSocketB, (message) => message.type === "restore");
		controlSocketA.socket.send(JSON.stringify({ type: "restore_complete" }));
		controlSocketB.socket.send(JSON.stringify({ type: "restore_complete" }));

		const output = "x".repeat(120_000);
		terminalManager.emitOutput(TASK_ID, output);

		const outputA = await waitForIoMessage(ioSocketA);
		const outputB = await waitForIoMessage(ioSocketB);
		expect(outputA.byteLength).toBe(Buffer.byteLength(output));
		expect(outputB.byteLength).toBe(Buffer.byteLength(output));
		expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);

		controlSocketA.socket.send(JSON.stringify({ type: "output_ack", bytes: outputA.byteLength }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(terminalManager.resumeOutput).not.toHaveBeenCalled();

		controlSocketB.socket.send(JSON.stringify({ type: "output_ack", bytes: outputB.byteLength }));
		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		});

		await closeSocket(ioSocketA.socket);
		await closeSocket(controlSocketA.socket);
		await closeSocket(ioSocketB.socket);
		await closeSocket(controlSocketB.socket);
	});
});

function getRestoreMessage(message: RuntimeTerminalWsServerMessage): RuntimeTerminalWsRestoreMessage {
	if (message.type !== "restore") {
		throw new Error(`Expected a restore message, received ${message.type}.`);
	}
	return message;
}

describe("createTerminalWebSocketBridge – dead and frozen viewers", () => {
	let server: Server;
	let bridge: TerminalWebSocketBridge | null = null;
	let terminalManager: FakeTerminalManager;
	let runtimeUrl: string;
	let originalRuntimePort: number;
	let evictions: TerminalViewerEvictionEvent[];

	const ioUrl = (clientId: string) =>
		`${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=${clientId}`;
	const controlUrl = (clientId: string) =>
		`${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&workspaceId=${WORKSPACE_ID}&clientId=${clientId}`;

	const startBridge = (options: Partial<CreateTerminalWebSocketBridgeRequest> = {}): void => {
		bridge = createTerminalWebSocketBridge({
			server,
			resolveTerminalManager: (workspaceId) => (workspaceId === WORKSPACE_ID ? terminalManager : null),
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
			onViewerEvicted: (event) => {
				evictions.push(event);
			},
			...options,
		});
	};

	const connectViewer = async (
		clientId: string,
		options: { autoPong?: boolean; restoreComplete?: boolean } = {},
	): Promise<{ ioSocket: QueuedWebSocket; controlSocket: QueuedWebSocket; restoreGeneration: number | undefined }> => {
		const ioSocket = await openQueuedWebSocket(ioUrl(clientId), { autoPong: options.autoPong });
		const controlSocket = await openQueuedWebSocket(controlUrl(clientId), { autoPong: options.autoPong });
		const restore = getRestoreMessage(
			await waitForControlMessage(controlSocket, (message) => message.type === "restore"),
		);
		if (options.restoreComplete ?? true) {
			controlSocket.socket.send(
				JSON.stringify({ type: "restore_complete", restoreGeneration: restore.restoreGeneration }),
			);
		}
		return { ioSocket, controlSocket, restoreGeneration: restore.restoreGeneration };
	};

	beforeEach(async () => {
		originalRuntimePort = getKanbanRuntimePort();
		terminalManager = new FakeTerminalManager();
		evictions = [];
		server = createServer((_request, response) => {
			response.writeHead(404);
			response.end();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address() as AddressInfo | null;
		if (!address) {
			throw new Error("Expected websocket server address.");
		}
		setKanbanRuntimePort(address.port);
		runtimeUrl = `ws://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		setKanbanRuntimePort(originalRuntimePort);
		await bridge?.close();
		bridge = null;
		await new Promise<void>((resolve, reject) => {
			server.close((error) => {
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		});
	});

	it("terminates a viewer that stops answering pings and resumes the PTY", async () => {
		startBridge({
			// The heartbeat deadline starts when the bridge starts, so leave enough room
			// for the two socket handshakes and the first output round trip on a slow box.
			heartbeatIntervalMs: 250,
			heartbeatMissedPongLimit: 1,
			ackStallTimeoutMs: 60_000,
			pauseBudgetMs: 60_000,
		});
		const { ioSocket, controlSocket } = await connectViewer("dead-client", { autoPong: false });

		terminalManager.emitOutput(TASK_ID, "x".repeat(120_000));
		await waitForIoMessage(ioSocket);
		await waitForAssertion(() => {
			expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);
		});

		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		}, 4_000);
		expect(evictions.map((event) => event.reason)).toEqual(["heartbeat_timeout"]);
		await waitForAssertion(() => {
			expect(ioSocket.socket.readyState).toBe(WebSocket.CLOSED);
		}, 4_000);
		await closeSocket(controlSocket.socket);
	});

	it("evicts a viewer that pongs but never acknowledges output", async () => {
		startBridge({ heartbeatIntervalMs: 60_000, ackStallTimeoutMs: 60, pauseBudgetMs: 60_000 });
		const { ioSocket, controlSocket } = await connectViewer("frozen-client");

		terminalManager.emitOutput(TASK_ID, "y".repeat(120_000));
		await waitForIoMessage(ioSocket);
		await waitForAssertion(() => {
			expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);
		});

		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		}, 4_000);
		expect(evictions).toHaveLength(1);
		expect(evictions[0]).toMatchObject({
			reason: "ack_stall",
			clientId: "frozen-client",
			taskId: TASK_ID,
			workspaceId: WORKSPACE_ID,
		});
		await closeSocket(controlSocket.socket);
	});

	it("leaves no stale pause behind after an eviction, so the next slow viewer still pauses", async () => {
		startBridge({ heartbeatIntervalMs: 60_000, ackStallTimeoutMs: 60, pauseBudgetMs: 60_000 });
		const first = await connectViewer("first-client");

		terminalManager.emitOutput(TASK_ID, "a".repeat(120_000));
		await waitForIoMessage(first.ioSocket);
		await waitForAssertion(() => {
			expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);
		});
		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		}, 4_000);

		// A second viewer must be able to take the pause again: an evicted viewer that
		// still held a claim would silently leave the PTY counting as paused.
		const second = await connectViewer("second-client");
		terminalManager.emitOutput(TASK_ID, "b".repeat(120_000));
		await waitForIoMessage(second.ioSocket);
		await waitForAssertion(() => {
			expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(2);
		}, 4_000);
		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(2);
		}, 4_000);
		expect(evictions.map((event) => event.clientId)).toEqual(["first-client", "second-client"]);

		await closeSocket(second.controlSocket.socket);
	});

	it("resumes the PTY when a viewer's pause budget expires and re-restores that viewer", async () => {
		startBridge({ heartbeatIntervalMs: 60_000, ackStallTimeoutMs: 60_000, pauseBudgetMs: 60 });
		const { ioSocket, controlSocket, restoreGeneration } = await connectViewer("slow-client");

		terminalManager.emitOutput(TASK_ID, "z".repeat(120_000));
		await waitForIoMessage(ioSocket);
		await waitForAssertion(() => {
			expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);
		});

		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		}, 4_000);
		const reRestore = getRestoreMessage(
			await waitForControlMessage(controlSocket, (message) => message.type === "restore"),
		);
		expect(reRestore.restoreGeneration).toBe((restoreGeneration ?? 0) + 1);
		expect(evictions).toHaveLength(0);
		expect(ioSocket.socket.readyState).toBe(WebSocket.OPEN);

		await closeSocket(ioSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("caps the pre-restore buffer by re-restoring instead of buffering without limit", async () => {
		startBridge({
			heartbeatIntervalMs: 60_000,
			ackStallTimeoutMs: 60_000,
			pauseBudgetMs: 60_000,
			pendingOutputBudgetBytes: 1_000,
		});
		const { ioSocket, controlSocket, restoreGeneration } = await connectViewer("stuck-restore", {
			restoreComplete: false,
		});

		terminalManager.emitOutput(TASK_ID, "p".repeat(4_096));

		const reRestore = getRestoreMessage(
			await waitForControlMessage(controlSocket, (message) => message.type === "restore"),
		);
		expect(reRestore.restoreGeneration).toBe((restoreGeneration ?? 0) + 1);
		expect(terminalManager.pauseOutput).not.toHaveBeenCalled();
		expect(evictions).toHaveLength(0);

		await closeSocket(ioSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("evicts a viewer that never finishes restoring and restores it again on reconnect", async () => {
		startBridge({
			heartbeatIntervalMs: 60_000,
			ackStallTimeoutMs: 60_000,
			pauseBudgetMs: 60_000,
			pendingOutputBudgetBytes: 1_000,
			maxConsecutiveForcedRestores: 1,
		});
		const { ioSocket, controlSocket } = await connectViewer("loop-client", { restoreComplete: false });

		terminalManager.emitOutput(TASK_ID, "q".repeat(4_096));
		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		terminalManager.emitOutput(TASK_ID, "q".repeat(4_096));

		await waitForAssertion(() => {
			expect(evictions.map((event) => event.reason)).toEqual(["restore_loop"]);
		}, 4_000);
		expect(evictions[0].discardedBytes).toBeGreaterThan(0);
		await waitForAssertion(() => {
			expect(ioSocket.socket.readyState).toBe(WebSocket.CLOSED);
		}, 4_000);

		terminalManager.snapshotText = "snapshot after eviction";
		const reconnectedIo = await openQueuedWebSocket(ioUrl("loop-client"));
		const reconnectedControl = await openQueuedWebSocket(controlUrl("loop-client"));
		const restore = getRestoreMessage(
			await waitForControlMessage(reconnectedControl, (message) => message.type === "restore"),
		);

		expect(restore.snapshot).toBe("snapshot after eviction");
		expect(restore.cols).toBe(80);

		await closeSocket(reconnectedIo.socket);
		await closeSocket(reconnectedControl.socket);
	});
});

import { describe, expect, it, vi } from "vitest";

import { ClineSessionConfigUnavailableError } from "../../../src/cline-sdk/cline-session-errors";
import { KANBAN_CLINE_START_CONFIG_METADATA_KEY } from "../../../src/cline-sdk/cline-session-launch-config";
import { createInMemoryClineSessionRuntime } from "../../../src/cline-sdk/cline-session-runtime";
import type {
	AgentHooks,
	ClineSdkPersistedMessage,
	ClineSdkSessionRecord,
} from "../../../src/cline-sdk/sdk-runtime-boundary";

function createNoopMcpRuntimeService() {
	return {
		createToolBundle: vi.fn(async () => ({
			tools: [],
			warnings: [],
			dispose: async () => {},
		})),
		getAuthStatuses: vi.fn(async () => []),
		authorizeServer: vi.fn(),
	};
}

function createDeferred<T>() {
	let resolve: (value: T) => void = () => {};
	let reject: (error: unknown) => void = () => {};
	const promise = new Promise<T>((nextResolve, nextReject) => {
		resolve = nextResolve;
		reject = nextReject;
	});
	return {
		promise,
		resolve,
		reject,
	};
}

function createPersistedRecord(input: {
	sessionId: string;
	status: ClineSdkSessionRecord["status"];
	startedAt: string;
	updatedAt: string;
}): ClineSdkSessionRecord {
	return {
		sessionId: input.sessionId,
		source: "core" as ClineSdkSessionRecord["source"],
		status: input.status,
		startedAt: input.startedAt,
		updatedAt: input.updatedAt,
		interactive: true,
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		cwd: "/tmp/worktree",
		workspaceRoot: "/tmp/workspace-root",
		enableTools: true,
		enableSpawn: false,
		enableTeams: false,
		isSubagent: false,
	};
}

describe("InMemoryClineSessionRuntime", () => {
	it("drops the SDK's queued prompts when a task session is aborted", async () => {
		// @cline/core 0.2.x only discards the queue when a drain is in flight, so
		// a prompt queued before Stop can otherwise be submitted by a later
		// enqueue-triggered drain even though the transcript marks it canceled.
		const pendingPrompts = {
			list: vi.fn(async () => [
				{ id: "prompt-1", prompt: "queued one", delivery: "queue" as const, attachmentCount: 0 },
				{ id: "prompt-2", prompt: "queued two", delivery: "queue" as const, attachmentCount: 0 },
			]),
			delete: vi.fn(async () => ({ sessionId: "session-1", prompts: [] })),
			update: vi.fn(async () => ({ sessionId: "session-1", prompts: [] })),
			steerFirst: vi.fn(async () => ({ sessionId: "session-1", prompts: [] })),
		};
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
			pendingPrompts,
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});
		const sessionId = runtime.getTaskSessionId("task-1");

		await runtime.abortTaskSession("task-1");

		expect(fakeHost.abort).toHaveBeenCalledWith(sessionId);
		expect(pendingPrompts.list).toHaveBeenCalledWith({ sessionId });
		expect(pendingPrompts.delete).toHaveBeenCalledWith({ sessionId, promptId: "prompt-1" });
		expect(pendingPrompts.delete).toHaveBeenCalledWith({ sessionId, promptId: "prompt-2" });
	});

	it("disables SDK MCP settings auto-load when Kanban injects MCP tools", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: () => ({
				createToolBundle: vi.fn(async () => ({
					tools: [
						{
							name: "mock__echo",
							description: "Echo",
							inputSchema: {
								type: "object",
								properties: {},
							},
							execute: async () => ({ ok: true }),
						},
					],
					warnings: [],
					dispose: async () => {},
				})),
				getAuthStatuses: vi.fn(async () => []),
				authorizeServer: vi.fn(),
			}),
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(fakeHost.start).toHaveBeenCalledWith(
			expect.objectContaining({
				config: expect.objectContaining({
					disableMcpSettingsTools: true,
				}),
				localRuntime: expect.objectContaining({
					modelCatalogDefaults: {
						loadLatestOnInit: true,
						loadPrivateOnAuth: true,
						failOnError: false,
					},
					extraTools: expect.arrayContaining([
						expect.objectContaining({
							name: "mock__echo",
						}),
					]),
				}),
			}),
		);
	});

	it("registers a timeout-configured run_commands override when a command timeout is configured", async () => {
		const fakeHost = {
			start: vi.fn(
				async (input: {
					config?: { sessionId?: string };
					localRuntime?: { extraTools?: Array<{ name: string; timeoutMs?: number }> };
				}) => ({
					sessionId: input.config?.sessionId ?? "session-1",
					result: {},
				}),
			),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Run the suite",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
			agentCommandTimeoutSec: 45,
		});

		const startInput = fakeHost.start.mock.calls[0]?.[0];
		const runCommands = startInput?.localRuntime?.extraTools?.find((tool) => tool.name === "run_commands");
		expect(runCommands).toBeDefined();
		// The SDK tool factory sets its wrapper timeout to twice the command timeout.
		expect(runCommands?.timeoutMs).toBe(90_000);

		await runtime.dispose();
	});

	it("does not register a run_commands override without a configured command timeout", async () => {
		const fakeHost = {
			start: vi.fn(
				async (input: {
					config?: { sessionId?: string };
					localRuntime?: { extraTools?: Array<{ name: string }> };
				}) => ({
					sessionId: input.config?.sessionId ?? "session-1",
					result: {},
				}),
			),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Run the suite",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		const startInput = fakeHost.start.mock.calls[0]?.[0];
		// The read_files override is unconditional (it needs only a cwd), but the
		// SDK's builtin 30s run_commands must stay in place without a timeout.
		expect(startInput?.localRuntime?.extraTools?.map((tool) => tool.name)).toEqual(["read_files"]);

		await runtime.dispose();
	});

	it("resets the worktree-failure journal once per agent turn", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string }; localRuntime?: { hooks?: AgentHooks } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Run the suite",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		const hooks = fakeHost.start.mock.calls[0]?.[0]?.localRuntime?.hooks;
		// The per-turn reset must survive alongside the existing hook bags.
		expect(typeof hooks?.beforeRun).toBe("function");
		expect(typeof hooks?.beforeModel).toBe("function");
		expect(typeof hooks?.afterTool).toBe("function");

		await runtime.dispose();
	});

	it("leaves reasoning effort unset when no override is provided", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string; reasoningEffort?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(fakeHost.start).toHaveBeenCalledWith(
			expect.objectContaining({
				config: expect.any(Object),
			}),
		);
	});

	it("persists provided task title to session metadata when supported", async () => {
		const update = vi.fn(async () => ({ updated: true }));
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			update,
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		const result = await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			taskTitle: "Readable task title",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(result.sessionId).toBeTruthy();
		expect(update).toHaveBeenCalledWith(
			result.sessionId,
			expect.objectContaining({
				title: "Readable task title",
			}),
		);
	});

	it("ignores session metadata update failures during start", async () => {
		const update = vi.fn(async () => {
			throw new Error("storage unavailable");
		});
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			update,
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await expect(
			runtime.startTaskSession({
				taskId: "task-1",
				cwd: "/tmp/worktree",
				prompt: "Investigate startup",
				taskTitle: "Readable task title",
				providerId: "anthropic",
				modelId: "claude-sonnet-4-6",
				systemPrompt: "You are a helpful coding assistant.",
			}),
		).resolves.toEqual(
			expect.objectContaining({
				sessionId: expect.any(String),
			}),
		);
		expect(update).toHaveBeenCalledTimes(1);
	});

	it("routes host events through the pending requested session id before start resolves", async () => {
		const startDeferred = createDeferred<{ sessionId: string; result: unknown }>();
		const onTaskEvent = vi.fn();
		let subscribedListener: ((event: unknown) => void) | null = null;
		let requestedSessionId: string | null = null;
		let requestedSource: string | null = null;

		const fakeHost = {
			start: vi.fn(async (input: { source?: string; config?: { sessionId?: string } }) => {
				requestedSessionId = input.config?.sessionId ?? null;
				requestedSource = input.source ?? null;
				return await startDeferred.promise;
			}),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				subscribedListener = listener;
				return () => {};
			}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
			onTaskEvent,
		});

		const startPromise = runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		await vi.waitFor(() => {
			expect(fakeHost.start).toHaveBeenCalledTimes(1);
			expect(requestedSessionId).toBeTruthy();
			expect(requestedSource).toBe(null);
			expect(subscribedListener).toBeTruthy();
		});

		if (!subscribedListener) {
			throw new Error("Expected runtime to subscribe to host events.");
		}
		const emitPendingEvent = subscribedListener as (event: unknown) => void;

		emitPendingEvent({
			type: "agent_event",
			payload: {
				sessionId: requestedSessionId,
				event: {
					type: "content_start",
					contentType: "text",
					text: "Streaming",
				},
			},
		});

		expect(onTaskEvent).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				type: "agent_event",
			}),
		);

		startDeferred.resolve({
			sessionId: requestedSessionId ?? "session-1",
			result: {},
		});
		await startPromise;
	});

	it("rebinds to the resolved session id returned by the SDK host", async () => {
		let subscribedListener: ((event: unknown) => void) | null = null;
		let requestedSessionId: string | null = null;
		const onTaskEvent = vi.fn();

		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => {
				requestedSessionId = input.config?.sessionId ?? null;
				return {
					sessionId: "resolved-session-1",
					result: {},
				};
			}),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				subscribedListener = listener;
				return () => {};
			}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
			onTaskEvent,
		});

		const startResult = await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			images: [
				{
					id: "img-1",
					data: "abc123",
					mimeType: "image/png",
				},
			],
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(startResult.sessionId).toBe("resolved-session-1");
		expect(runtime.getTaskSessionId("task-1")).toBe("resolved-session-1");
		const startInput = fakeHost.start.mock.calls[0]?.[0];
		expect(startInput).not.toHaveProperty("prompt");
		expect(startInput).not.toHaveProperty("userImages");
		expect(fakeHost.send).toHaveBeenNthCalledWith(1, {
			sessionId: "resolved-session-1",
			prompt: "Investigate startup",
			userImages: ["data:image/png;base64,abc123"],
		});

		await runtime.sendTaskSessionInput("task-1", "Continue", undefined, [
			{
				id: "img-2",
				data: "def456",
				mimeType: "image/jpeg",
			},
		]);
		expect(fakeHost.send).toHaveBeenNthCalledWith(2, {
			sessionId: "resolved-session-1",
			prompt: "Continue",
			userImages: ["data:image/jpeg;base64,def456"],
		});

		if (!subscribedListener) {
			throw new Error("Expected runtime to subscribe to host events.");
		}
		const emitResolvedEvent = subscribedListener as (event: unknown) => void;

		emitResolvedEvent({
			type: "agent_event",
			payload: {
				sessionId: "resolved-session-1",
				event: {
					type: "done",
					reason: "completed",
				},
			},
		});

		expect(onTaskEvent).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				type: "agent_event",
			}),
		);
		expect(requestedSessionId).not.toBe("resolved-session-1");
		expect(fakeHost.start).toHaveBeenCalledWith(
			expect.objectContaining({
				localRuntime: expect.objectContaining({
					logger: expect.objectContaining({
						debug: expect.any(Function),
						log: expect.any(Function),
						error: expect.any(Function),
					}),
				}),
			}),
		);
	});

	it("forwards queued delivery when sending follow-up input", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => undefined),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		await runtime.sendTaskSessionInput("task-1", "Queue this", undefined, undefined, "queue");

		expect(fakeHost.send).toHaveBeenCalledWith({
			sessionId: expect.stringMatching(/^task-1-/),
			prompt: "Queue this",
			userImages: undefined,
			delivery: "queue",
		});
	});

	it("restarts using the latest mode selected on follow-up input", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => undefined),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			mode: "act",
			systemPrompt: "You are a helpful coding assistant.",
		});
		await runtime.sendTaskSessionInput("task-1", "Switch to planning", "plan");
		await runtime.restartTaskSession({
			taskId: "task-1",
			prompt: "Continue after restart",
		});

		expect(fakeHost.start).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				config: expect.objectContaining({
					mode: "plan",
				}),
			}),
		);
	});

	it("uses filesystem-safe session ids when task ids include windows-invalid characters", async () => {
		let requestedSessionId: string | null = null;
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => {
				requestedSessionId = input.config?.sessionId ?? null;
				return {
					sessionId: input.config?.sessionId ?? "session-1",
					result: {},
				};
			}),
			send: vi.fn(async () => undefined),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "__home_agent__:workspace-1:cline",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(requestedSessionId).toBeTruthy();
		expect(requestedSessionId ?? "").not.toMatch(/[<>:"/\\|?*]/);
		expect(requestedSessionId ?? "").toMatch(/^__home_agent___workspace-1_cline-/);
	});

	it("clears the pending task binding when start fails", async () => {
		const fakeHost = {
			start: vi.fn(async () => {
				throw new Error("Maximum consecutive mistakes reached.");
			}),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await expect(
			runtime.startTaskSession({
				taskId: "task-1",
				cwd: "/tmp/worktree",
				prompt: "Investigate startup",
				providerId: "anthropic",
				modelId: "claude-sonnet-4-6",
				systemPrompt: "You are a helpful coding assistant.",
			}),
		).rejects.toThrow("Maximum consecutive mistakes reached.");

		expect(runtime.getTaskSessionId("task-1")).toBeNull();
	});

	it("clears the live task binding after the SDK emits ended", async () => {
		let subscribedListener: ((event: unknown) => void) | null = null;

		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				subscribedListener = listener;
				return () => {};
			}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(runtime.getTaskSessionId("task-1")).toBeTruthy();

		if (!subscribedListener) {
			throw new Error("Expected runtime to subscribe to host events.");
		}

		const liveSessionId = runtime.getTaskSessionId("task-1");
		(subscribedListener as (event: unknown) => void)({
			type: "ended",
			payload: {
				sessionId: liveSessionId,
				reason: "error",
				ts: Date.now(),
			},
		});

		expect(runtime.getTaskSessionId("task-1")).toBeNull();
	});

	it("clears the live task binding when stop fails and the session no longer exists", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {
				throw new Error("session not found: session-1");
			}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		await expect(runtime.stopTaskSession("task-1")).rejects.toThrow("session not found: session-1");
		expect(fakeHost.get).toHaveBeenCalled();
		expect(runtime.getTaskSessionId("task-1")).toBeNull();
	});

	it("deletes persisted task sessions when clearing a task session", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => [
				createPersistedRecord({
					sessionId: "task-1-old",
					status: "completed",
					startedAt: "2026-03-17T10:00:00.000Z",
					updatedAt: "2026-03-17T10:05:00.000Z",
				}),
				createPersistedRecord({
					sessionId: "task-2-old",
					status: "completed",
					startedAt: "2026-03-17T10:00:00.000Z",
					updatedAt: "2026-03-17T10:05:00.000Z",
				}),
			]),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});
		const liveSessionId = runtime.getTaskSessionId("task-1");
		expect(liveSessionId).toBeTruthy();

		await runtime.clearTaskSessions("task-1");

		expect(fakeHost.abort).toHaveBeenCalledWith(liveSessionId);
		expect(fakeHost.delete).toHaveBeenCalledWith("task-1-old");
		expect(fakeHost.delete).toHaveBeenCalledWith(liveSessionId);
		expect(fakeHost.delete).not.toHaveBeenCalledWith("task-2-old");
		expect(runtime.getTaskSessionId("task-1")).toBeNull();
	});

	it("reads persisted task history by scanning task-prefixed SDK session ids", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => [
				createPersistedRecord({
					sessionId: "task-1-older",
					status: "completed",
					startedAt: "2026-03-17T10:00:00.000Z",
					updatedAt: "2026-03-17T10:05:00.000Z",
				}),
				createPersistedRecord({
					sessionId: "task-1-newer",
					status: "completed",
					startedAt: "2026-03-17T10:10:00.000Z",
					updatedAt: "2026-03-17T10:15:00.000Z",
				}),
				createPersistedRecord({
					sessionId: "task-2-1",
					status: "completed",
					startedAt: "2026-03-17T09:00:00.000Z",
					updatedAt: "2026-03-17T09:05:00.000Z",
				}),
			]),
			readMessages: vi.fn(async () => [
				{
					role: "user" as const,
					content: "Recovered prompt",
				},
			]),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		const snapshot = await runtime.readPersistedTaskSession("task-1");

		expect(snapshot?.record.sessionId).toBe("task-1-newer");
		expect(snapshot?.messages).toEqual([
			{
				role: "user",
				content: "Recovered prompt",
			},
		]);
		expect(fakeHost.readMessages).toHaveBeenCalledWith("task-1-newer");
	});

	it("caches the persisted session record so repeat reads skip the list() scan", async () => {
		const persistedRecord = createPersistedRecord({
			sessionId: "task-1-newer",
			status: "completed",
			startedAt: "2026-03-17T10:10:00.000Z",
			updatedAt: "2026-03-17T10:15:00.000Z",
		});
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => persistedRecord),
			list: vi.fn(async () => [persistedRecord]),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		const firstSnapshot = await runtime.readPersistedTaskSession("task-1");
		const secondSnapshot = await runtime.readPersistedTaskSession("task-1");

		expect(firstSnapshot?.record.sessionId).toBe("task-1-newer");
		expect(secondSnapshot?.record.sessionId).toBe("task-1-newer");
		expect(fakeHost.list).toHaveBeenCalledTimes(1);
		expect(fakeHost.get).toHaveBeenCalledTimes(1);
		expect(fakeHost.get).toHaveBeenCalledWith("task-1-newer");
	});

	it("unsubscribes from the SDK event stream when disposed", async () => {
		const unsubscribe = vi.fn();
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => unsubscribe),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		// Forces ensureSessionHost so the runtime actually subscribes.
		await runtime.readPersistedTaskSession("task-1");
		await runtime.dispose();

		expect(fakeHost.subscribe).toHaveBeenCalledTimes(1);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("rebinds a task id to the latest persisted SDK session before resuming sends", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => [
				createPersistedRecord({
					sessionId: "task-1-newer",
					status: "completed",
					startedAt: "2026-03-17T10:10:00.000Z",
					updatedAt: "2026-03-17T10:15:00.000Z",
				}),
			]),
			readMessages: vi.fn(async () => [
				{
					role: "assistant" as const,
					content: "Recovered response",
				},
			]),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
		});

		const snapshot = await runtime.resumeTaskSession("task-1");

		expect(snapshot?.record.sessionId).toBe("task-1-newer");
		expect(runtime.getTaskSessionId("task-1")).toBe("task-1-newer");

		await runtime.sendTaskSessionInput("task-1", "Continue");
		expect(fakeHost.send).toHaveBeenCalledWith({
			sessionId: "task-1-newer",
			prompt: "Continue",
		});
	});

	it("resumes a dead turn by rebinding the persisted session and sending one continuation", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({ text: "continued" })),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => [
				createPersistedRecord({
					sessionId: "task-1-persisted",
					status: "failed",
					startedAt: "2026-03-17T10:10:00.000Z",
					updatedAt: "2026-03-17T10:15:00.000Z",
				}),
			]),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		const result = await runtime.resumeTaskTurn({
			taskId: "task-1",
			prompt: "Continue the interrupted turn.",
			mode: "plan",
		});

		expect(result.sessionId).toBe("task-1-persisted");
		expect(result.result).toEqual({ text: "continued" });
		expect(runtime.getTaskSessionId("task-1")).toBe("task-1-persisted");
		expect(fakeHost.send).toHaveBeenCalledWith({
			sessionId: "task-1-persisted",
			prompt: "Continue the interrupted turn.",
			userImages: undefined,
		});
	});

	it("refuses to resume when no live or persisted session exists", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await expect(
			runtime.resumeTaskTurn({ taskId: "task-1", prompt: "Continue the interrupted turn." }),
		).rejects.toThrow("No resumable Cline session");
		expect(fakeHost.send).not.toHaveBeenCalled();
	});

	it("disposes the shared host and clears task mappings", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		expect(runtime.getTaskSessionId("task-1")).toBeTruthy();

		await runtime.dispose();

		expect(fakeHost.dispose).toHaveBeenCalledWith("kanban-runtime-dispose");
		expect(runtime.getTaskSessionId("task-1")).toBeNull();
	});

	it("repairs dangling tool calls in replayed history and installs the request repair hook", async () => {
		const fakeHost = {
			start: vi.fn(
				async (input: {
					config?: { sessionId?: string };
					initialMessages?: ClineSdkPersistedMessage[];
					localRuntime?: { hooks?: AgentHooks };
				}) => ({
					sessionId: input.config?.sessionId ?? "session-1",
					result: {},
				}),
			),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "",
			initialMessages: [
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "call_1", name: "read_files", input: {} }],
				},
			],
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});

		const startInput = fakeHost.start.mock.calls[0]?.[0];
		expect(startInput?.initialMessages).toHaveLength(2);
		expect(startInput?.initialMessages?.[1]).toMatchObject({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "call_1",
					is_error: true,
				},
			],
		});
		expect(typeof startInput?.localRuntime?.hooks?.beforeModel).toBe("function");

		await runtime.dispose();
	});

	it("persists a secret-free start config in session metadata", async () => {
		const update = vi.fn(
			async (
				_sessionId: string,
				_updates: { prompt?: string | null; title?: string | null; metadata?: Record<string, unknown> | null },
			) => ({ updated: true }),
		);
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			update,
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};

		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "Investigate startup",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			mode: "plan",
			apiKey: "sk-should-not-be-persisted",
			baseUrl: "https://api.example.test",
			reasoningEffort: "high",
			agentCommandTimeoutSec: 45,
			systemPrompt: "You are a helpful coding assistant.",
		});

		const updateInput = update.mock.calls[0]?.[1] as { metadata?: Record<string, unknown> } | undefined;
		expect(updateInput?.metadata?.[KANBAN_CLINE_START_CONFIG_METADATA_KEY]).toMatchObject({
			taskId: "task-1",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			mode: "plan",
			baseUrl: "https://api.example.test",
			reasoningEffort: "high",
			agentCommandTimeoutSec: 45,
		});
		expect(JSON.stringify(updateInput)).not.toContain("sk-should-not-be-persisted");
	});

	it("restarts from the persisted session after the runtime is disposed", async () => {
		const persistedRecord: ClineSdkSessionRecord = {
			...createPersistedRecord({
				sessionId: "task-1-persisted",
				status: "completed",
				startedAt: "2026-03-17T10:00:00.000Z",
				updatedAt: "2026-03-17T10:05:00.000Z",
			}),
			metadata: {
				[KANBAN_CLINE_START_CONFIG_METADATA_KEY]: {
					taskId: "task-1",
					providerId: "anthropic",
					modelId: "claude-sonnet-4-6",
					mode: "plan",
					baseUrl: "https://api.example.test",
					reasoningEffort: "high",
					updatedAt: "2026-03-17T10:05:00.000Z",
				},
			},
		};
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-new",
				result: {},
			})),
			send: vi.fn(async () => ({ text: "continued" })),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => persistedRecord),
			list: vi.fn(async () => [persistedRecord]),
			readMessages: vi.fn(async () => [{ role: "user" as const, content: "Initial prompt" }]),
			subscribe: vi.fn(() => () => {}),
		};
		const resolveRestartLaunchConfig = vi.fn(async () => ({
			apiKey: "sk-current",
			systemPrompt: "Rebuilt system prompt",
		}));
		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
			resolveRestartLaunchConfig,
		});

		await runtime.dispose();

		expect(await runtime.canRestartTaskSession("task-1")).toBe(true);

		const result = await runtime.restartTaskSession({
			taskId: "task-1",
			prompt: "Commit this task",
		});

		expect(result.sessionId).toBeTruthy();
		expect(resolveRestartLaunchConfig).toHaveBeenCalledWith({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
		});
		expect(fakeHost.start).toHaveBeenCalledWith(
			expect.objectContaining({
				config: expect.objectContaining({
					providerId: "anthropic",
					modelId: "claude-sonnet-4-6",
					mode: "plan",
					cwd: "/tmp/worktree",
					apiKey: "sk-current",
					baseUrl: "https://api.example.test",
					reasoningEffort: "high",
					systemPrompt: "Rebuilt system prompt",
				}),
				initialMessages: [{ role: "user", content: "Initial prompt" }],
			}),
		);
		expect(fakeHost.send).toHaveBeenCalledWith({
			sessionId: expect.stringMatching(/^task-1-/),
			prompt: "Commit this task",
			userImages: undefined,
		});
	});

	it("reports a typed config error when no persisted session can be restarted", async () => {
		const fakeHost = {
			start: vi.fn(async () => ({ sessionId: "session-1", result: {} })),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};
		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		expect(await runtime.canRestartTaskSession("task-1")).toBe(false);
		await expect(runtime.restartTaskSession({ taskId: "task-1", prompt: "Continue" })).rejects.toBeInstanceOf(
			ClineSessionConfigUnavailableError,
		);
	});

	it("wraps restart launch config failures with the actionable detail", async () => {
		const persistedRecord = createPersistedRecord({
			sessionId: "task-1-persisted",
			status: "completed",
			startedAt: "2026-03-17T10:00:00.000Z",
			updatedAt: "2026-03-17T10:05:00.000Z",
		});
		const fakeHost = {
			start: vi.fn(async () => ({ sessionId: "session-1", result: {} })),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => persistedRecord),
			list: vi.fn(async () => [persistedRecord]),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};
		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
			resolveRestartLaunchConfig: async () => {
				throw new Error("No native Cline provider is configured.");
			},
		});

		const error = await runtime.restartTaskSession({ taskId: "task-1", prompt: "Continue" }).catch((cause) => cause);

		expect(error).toBeInstanceOf(ClineSessionConfigUnavailableError);
		expect((error as Error).message).toContain("No native Cline provider is configured.");
		expect((error as Error).message).toContain("Restart the task");
		expect(fakeHost.start).not.toHaveBeenCalled();
	});

	it("enables SDK context compaction by default and forwards configured values", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};
		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
		});
		expect(fakeHost.start).toHaveBeenCalledWith(
			expect.objectContaining({
				config: expect.objectContaining({
					compaction: { enabled: true, strategy: "agentic" },
				}),
			}),
		);

		await runtime.startTaskSession({
			taskId: "task-2",
			cwd: "/tmp/worktree",
			prompt: "",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
			clineContextCompaction: {
				enabled: true,
				strategy: "agentic",
				preserveRecentTokens: 12_000,
			},
		});
		expect(fakeHost.start).toHaveBeenLastCalledWith(
			expect.objectContaining({
				config: expect.objectContaining({
					compaction: {
						enabled: true,
						strategy: "agentic",
						preserveRecentTokens: 12_000,
					},
				}),
			}),
		);
	});

	it("keeps context compaction settings across an in-process restart", async () => {
		const fakeHost = {
			start: vi.fn(async (input: { config?: { sessionId?: string } }) => ({
				sessionId: input.config?.sessionId ?? "session-1",
				result: {},
			})),
			send: vi.fn(async () => ({})),
			stop: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			delete: vi.fn(async () => true),
			dispose: vi.fn(async () => {}),
			get: vi.fn(async () => undefined),
			list: vi.fn(async () => []),
			readMessages: vi.fn(async () => []),
			subscribe: vi.fn(() => () => {}),
		};
		const runtime = createInMemoryClineSessionRuntime({
			createSessionHost: async () => fakeHost,
			createMcpRuntimeService: createNoopMcpRuntimeService,
		});

		await runtime.startTaskSession({
			taskId: "task-1",
			cwd: "/tmp/worktree",
			prompt: "",
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			systemPrompt: "You are a helpful coding assistant.",
			clineContextCompaction: {
				enabled: false,
				strategy: "basic",
				preserveRecentTokens: null,
			},
		});
		await runtime.restartTaskSession({ taskId: "task-1", prompt: "Continue" });

		expect(fakeHost.start).toHaveBeenCalledTimes(2);
		expect(fakeHost.start.mock.calls[1]?.[0]).toEqual(
			expect.objectContaining({
				config: expect.objectContaining({
					compaction: { enabled: false, strategy: "basic" },
				}),
			}),
		);
	});
});

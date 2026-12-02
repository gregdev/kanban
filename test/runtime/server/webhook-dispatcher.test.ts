/**
 * Delivery contract for outbound webhooks.
 *
 * These tests pin the three properties the dispatcher exists for: enqueueing is
 * fire-and-forget, failures back off and eventually give up, and a dead
 * endpoint is auto-disabled instead of costing every future event.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildTaskCreatedWebhookPayload, type RuntimeWebhookEndpoint } from "../../../src/core/webhooks";
import { createWebhookDispatcher, type WebhookDispatcher } from "../../../src/server/webhook-dispatcher";

const WORKSPACE_ID = "ws-webhooks";
const WORKSPACE_PATH = "/repo";

const ALL_EVENTS_ENDPOINT: RuntimeWebhookEndpoint = {
	id: "hook-1",
	url: "https://example.test/hook",
	events: [],
	secret: "s3cret",
};

function taskCreatedPayload(taskId: string) {
	return buildTaskCreatedWebhookPayload({
		occurredAt: 1,
		workspacePath: WORKSPACE_PATH,
		task: { id: taskId, title: `Task ${taskId}`, column: "backlog", baseRef: "main" },
	});
}

function enqueueTaskCreated(dispatcher: WebhookDispatcher, taskId: string): void {
	dispatcher.enqueue({
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		payload: taskCreatedPayload(taskId),
	});
}

const dispatchers: WebhookDispatcher[] = [];

function createDispatcher(options: Partial<Parameters<typeof createWebhookDispatcher>[0]> = {}): WebhookDispatcher {
	const dispatcher = createWebhookDispatcher({
		resolveEndpoints: async () => [ALL_EVENTS_ENDPOINT],
		...options,
	});
	dispatchers.push(dispatcher);
	return dispatcher;
}

const hangingFetch: typeof fetch = (_url, init) =>
	new Promise((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => {
			reject(new DOMException("Aborted", "AbortError"));
		});
	});

afterEach(() => {
	for (const dispatcher of dispatchers.splice(0)) {
		dispatcher.close();
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("webhook dispatcher", () => {
	it("enqueues synchronously and delivers on a later tick", async () => {
		vi.useFakeTimers();
		const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
		const dispatcher = createDispatcher({ fetchImpl: fetchImpl as unknown as typeof fetch });

		enqueueTaskCreated(dispatcher, "task-1");

		// The whole point: nothing has been delivered (or even resolved) yet.
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(dispatcher.pendingDeliveryCount()).toBe(1);

		await vi.advanceTimersByTimeAsync(50);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(ALL_EVENTS_ENDPOINT.url);
		expect(init.method).toBe("POST");
		const headers = init.headers as Record<string, string>;
		expect(headers["x-kanban-event"]).toBe("task.created");
		expect(headers["x-kanban-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
		expect(JSON.parse(String(init.body))).toMatchObject({ event: "task.created", taskId: "task-1" });
	});

	it("retries failures with exponential backoff and then gives up", async () => {
		vi.useFakeTimers();
		const fetchImpl = vi.fn(async () => {
			throw new Error("connection refused");
		});
		const dispatcher = createDispatcher({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			maxAttempts: 3,
			baseBackoffMs: 1_000,
			maxBackoffMs: 10_000,
		});

		enqueueTaskCreated(dispatcher, "task-1");

		await vi.advanceTimersByTimeAsync(50);
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// First retry waits out the base backoff.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(fetchImpl).toHaveBeenCalledTimes(2);

		// Second retry doubles it.
		await vi.advanceTimersByTimeAsync(2_000);
		expect(fetchImpl).toHaveBeenCalledTimes(3);

		// Attempt budget is spent: no further retries, and the queue drains.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(dispatcher.pendingDeliveryCount()).toBe(0);

		const [status] = await dispatcher.getStatuses(WORKSPACE_ID, WORKSPACE_PATH);
		expect(status?.consecutiveFailures).toBe(3);
		expect(status?.lastError).toContain("connection refused");
	});

	it("auto-disables an endpoint after N consecutive failures", async () => {
		vi.useFakeTimers();
		const fetchImpl = vi.fn(async () => new Response("nope", { status: 500 }));
		const dispatcher = createDispatcher({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			failureThreshold: 2,
			maxAttempts: 1,
		});

		enqueueTaskCreated(dispatcher, "task-1");
		enqueueTaskCreated(dispatcher, "task-2");
		await vi.advanceTimersByTimeAsync(50);
		expect(fetchImpl).toHaveBeenCalledTimes(2);

		const [disabled] = await dispatcher.getStatuses(WORKSPACE_ID, WORKSPACE_PATH);
		expect(disabled?.consecutiveFailures).toBe(2);
		expect(disabled?.disabledReason).toContain("2 consecutive failed deliveries");
		expect(disabled?.lastStatusCode).toBe(500);

		// A dead endpoint costs nothing but its own queue slot: later events are
		// not attempted at all.
		enqueueTaskCreated(dispatcher, "task-3");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("drops the oldest queued events when the bounded queue overflows", async () => {
		vi.useFakeTimers();
		const warn = vi.fn();
		const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
		const dispatcher = createDispatcher({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			maxQueueSize: 2,
			warn,
		});

		enqueueTaskCreated(dispatcher, "task-1");
		enqueueTaskCreated(dispatcher, "task-2");
		enqueueTaskCreated(dispatcher, "task-3");
		enqueueTaskCreated(dispatcher, "task-4");

		expect(dispatcher.pendingDeliveryCount()).toBe(2);
		expect(dispatcher.droppedEventCount()).toBe(2);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("queue full"));

		await vi.advanceTimersByTimeAsync(50);
		const deliveredTaskIds = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(
			([, init]) => (JSON.parse(String(init.body)) as { taskId: string }).taskId,
		);
		expect(deliveredTaskIds).toEqual(["task-3", "task-4"]);
	});

	it("only delivers events an endpoint subscribed to", async () => {
		vi.useFakeTimers();
		const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
		const dispatcher = createDispatcher({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			resolveEndpoints: async () => [{ ...ALL_EVENTS_ENDPOINT, events: ["session.finished"] }],
		});

		enqueueTaskCreated(dispatcher, "task-1");
		await vi.advanceTimersByTimeAsync(50);

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(dispatcher.pendingDeliveryCount()).toBe(0);
	});

	it("times out a hanging endpoint and reports the failure", async () => {
		vi.useFakeTimers();
		const dispatcher = createDispatcher({ fetchImpl: hangingFetch, requestTimeoutMs: 5_000 });

		const resultPromise = dispatcher.deliverTest({
			workspacePath: WORKSPACE_PATH,
			endpoint: ALL_EVENTS_ENDPOINT,
		});
		await vi.advanceTimersByTimeAsync(5_000);
		const result = await resultPromise;

		expect(result.ok).toBe(false);
		expect(result.statusCode).toBeNull();
		expect(result.error).toBe("timed out after 5000ms");
	});

	it("drops the event and logs when the endpoint lookup fails", async () => {
		vi.useFakeTimers();
		const warn = vi.fn();
		const dispatcher = createDispatcher({
			resolveEndpoints: async () => {
				throw new Error("config unreadable");
			},
			warn,
		});

		enqueueTaskCreated(dispatcher, "task-1");
		await vi.advanceTimersByTimeAsync(50);

		expect(dispatcher.pendingDeliveryCount()).toBe(0);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not read endpoints"));
	});

	it("reports a successful ping for the settings test button", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
		const dispatcher = createDispatcher({ fetchImpl: fetchImpl as unknown as typeof fetch });

		const result = await dispatcher.deliverTest({
			workspacePath: WORKSPACE_PATH,
			endpoint: ALL_EVENTS_ENDPOINT,
		});

		expect(result).toEqual({ ok: true, statusCode: 200, error: null });
		const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(JSON.parse(String(init.body))).toMatchObject({ event: "ping", taskId: null });
	});
});

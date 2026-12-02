// Fire-and-forget delivery of Kanban webhook events.
//
// Two invariants matter more than feature completeness here:
//
//  1. Enqueueing is synchronous and bounded. A board save or a session
//     transition must never wait on a receiver, so `enqueue` only appends to an
//     in-memory queue (dropping the oldest entry when full, with a logged
//     counter) and schedules a timer. Delivery happens off that timer.
//  2. A dead endpoint costs nothing but its own queue slot. Every attempt has a
//     hard timeout, failures back off exponentially, and an endpoint that keeps
//     failing is auto-disabled with the reason surfaced in settings.
//
// Only `http:`/`https:` endpoints are supported. The upstream PR that prompted
// this feature also accepted unix sockets; that is a deliberate omission for a
// local tool.
import type { RuntimeWebhookStatus } from "../core/api-contract";
import {
	buildPingWebhookPayload,
	shouldDeliverWebhookEvent,
	type RuntimeWebhookEndpoint,
	type RuntimeWebhookPayload,
} from "../core/webhooks";
import { buildWebhookRequestHeaders } from "./webhook-signature";

/** Hard cap for a single delivery attempt. */
export const WEBHOOK_REQUEST_TIMEOUT_MS = 5_000;
/** Bounded queue so a stalled receiver cannot grow memory without limit. */
export const WEBHOOK_MAX_QUEUE_SIZE = 200;
/** Attempts per event before it is dropped (success or auto-disable ends it sooner). */
export const WEBHOOK_MAX_ATTEMPTS = 3;
export const WEBHOOK_BASE_BACKOFF_MS = 1_000;
export const WEBHOOK_MAX_BACKOFF_MS = 30_000;
/** Consecutive failed deliveries before an endpoint stops being attempted. */
export const WEBHOOK_FAILURE_THRESHOLD = 5;
const WEBHOOK_PUMP_INTERVAL_MS = 100;
/** Concurrent in-flight deliveries (attempts + endpoint lookups). */
const WEBHOOK_MAX_CONCURRENT_DELIVERIES = 4;
/** How long a resolved endpoint list is reused before re-reading project config. */
const WEBHOOK_ENDPOINT_CACHE_MS = 2_000;

export interface EnqueueWebhookEventInput {
	workspaceId: string;
	workspacePath: string;
	payload: RuntimeWebhookPayload;
}

export interface WebhookDeliveryResult {
	ok: boolean;
	statusCode: number | null;
	error: string | null;
}

export interface WebhookDispatcher {
	/** Synchronous: never awaits config reads, network calls, or timers. */
	enqueue: (input: EnqueueWebhookEventInput) => void;
	getStatuses: (workspaceId: string, workspacePath: string) => Promise<RuntimeWebhookStatus[]>;
	/** Drop the cached endpoint list so a settings save applies immediately. */
	invalidateEndpoints: (workspaceId: string) => void;
	/** One-shot `ping` for the settings test button; never queued or retried. */
	deliverTest: (input: { workspacePath: string; endpoint: RuntimeWebhookEndpoint }) => Promise<WebhookDeliveryResult>;
	/** Test/inspection helpers. */
	pendingDeliveryCount: () => number;
	droppedEventCount: () => number;
	close: () => void;
}

interface QueuedEvent {
	input: EnqueueWebhookEventInput;
}

interface PendingDelivery {
	event: EnqueueWebhookEventInput;
	endpoint: RuntimeWebhookEndpoint;
	/** Attempts already made. */
	attempt: number;
	nextAttemptAt: number;
}

interface EndpointState {
	url: string;
	consecutiveFailures: number;
	disabledReason: string | null;
	lastStatusCode: number | null;
	lastError: string | null;
	lastAttemptAt: number | null;
}

export interface CreateWebhookDispatcherOptions {
	/** Resolves the configured endpoints for a workspace (project config). */
	resolveEndpoints: (workspacePath: string) => Promise<RuntimeWebhookEndpoint[]>;
	fetchImpl?: typeof fetch;
	now?: () => number;
	warn?: (message: string) => void;
	requestTimeoutMs?: number;
	maxQueueSize?: number;
	maxAttempts?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	failureThreshold?: number;
}

const unrefTimer = (timer: ReturnType<typeof setTimeout>) => {
	(timer as { unref?: () => void }).unref?.();
};

export function createWebhookDispatcher(options: CreateWebhookDispatcherOptions): WebhookDispatcher {
	const fetchImpl = options.fetchImpl ?? fetch;
	const now = options.now ?? Date.now;
	const warn = options.warn ?? (() => {});
	const requestTimeoutMs = options.requestTimeoutMs ?? WEBHOOK_REQUEST_TIMEOUT_MS;
	const maxQueueSize = options.maxQueueSize ?? WEBHOOK_MAX_QUEUE_SIZE;
	const maxAttempts = options.maxAttempts ?? WEBHOOK_MAX_ATTEMPTS;
	const baseBackoffMs = options.baseBackoffMs ?? WEBHOOK_BASE_BACKOFF_MS;
	const maxBackoffMs = options.maxBackoffMs ?? WEBHOOK_MAX_BACKOFF_MS;
	const failureThreshold = options.failureThreshold ?? WEBHOOK_FAILURE_THRESHOLD;

	const pendingEvents: QueuedEvent[] = [];
	const pendingDeliveries: PendingDelivery[] = [];
	const endpointsByWorkspaceId = new Map<
		string,
		{ endpoints: RuntimeWebhookEndpoint[]; loadedAt: number; load: Promise<RuntimeWebhookEndpoint[]> | null }
	>();
	const endpointStatesByWorkspaceId = new Map<string, Map<string, EndpointState>>();
	let inFlight = 0;
	let pumpTimer: ReturnType<typeof setTimeout> | null = null;
	let pumpDueAt = 0;
	let droppedEvents = 0;
	let closed = false;

	const getEndpointStates = (workspaceId: string): Map<string, EndpointState> => {
		let states = endpointStatesByWorkspaceId.get(workspaceId);
		if (!states) {
			states = new Map();
			endpointStatesByWorkspaceId.set(workspaceId, states);
		}
		return states;
	};

	/**
	 * State for an endpoint, reset when their configured URL changed: a user who
	 * fixes a broken URL expects a fresh attempt, not the auto-disable left over
	 * from the old one.
	 */
	const getEndpointState = (workspaceId: string, endpoint: RuntimeWebhookEndpoint): EndpointState => {
		const states = getEndpointStates(workspaceId);
		const existing = states.get(endpoint.id);
		if (existing && existing.url === endpoint.url) {
			return existing;
		}
		const fresh: EndpointState = {
			url: endpoint.url,
			consecutiveFailures: 0,
			disabledReason: null,
			lastStatusCode: null,
			lastError: null,
			lastAttemptAt: null,
		};
		states.set(endpoint.id, fresh);
		return fresh;
	};

	const loadEndpoints = async (workspacePath: string, workspaceId: string): Promise<RuntimeWebhookEndpoint[]> => {
		const cached = endpointsByWorkspaceId.get(workspaceId);
		if (cached?.load) {
			// A concurrent lookup owns the error path below; joiners must not
			// surface a second unhandled rejection for the same failure.
			try {
				return await cached.load;
			} catch {
				return [];
			}
		}
		if (cached && now() - cached.loadedAt < WEBHOOK_ENDPOINT_CACHE_MS) {
			return cached.endpoints;
		}
		const load = options.resolveEndpoints(workspacePath);
		endpointsByWorkspaceId.set(workspaceId, {
			endpoints: cached?.endpoints ?? [],
			loadedAt: cached?.loadedAt ?? 0,
			load,
		});
		try {
			const endpoints = await load;
			endpointsByWorkspaceId.set(workspaceId, { endpoints, loadedAt: now(), load: null });
			const states = getEndpointStates(workspaceId);
			const liveIds = new Set(endpoints.map((endpoint) => endpoint.id));
			for (const id of states.keys()) {
				if (!liveIds.has(id)) {
					states.delete(id);
				}
			}
			return endpoints;
		} catch (error) {
			endpointsByWorkspaceId.delete(workspaceId);
			warn(`[webhooks] could not read endpoints for ${workspacePath}: ${describeError(error)}`);
			return [];
		}
	};

	/**
	 * One HTTP attempt. Never throws: a refused connection, a timeout, and a
	 * non-2xx response all come back as a failed `WebhookDeliveryResult`, because
	 * delivery failures must not become unhandled rejections in the runtime.
	 */
	const performRequest = async (input: {
		endpointUrl: string;
		secret: string | null;
		payload: RuntimeWebhookPayload;
	}): Promise<WebhookDeliveryResult> => {
		const rawBody = JSON.stringify(input.payload);
		// Seconds, and part of the signed payload so receivers can enforce a
		// replay window instead of trusting a captured body forever.
		const timestamp = Math.floor(now() / 1000);
		const headers = buildWebhookRequestHeaders({
			secret: input.secret,
			timestamp,
			rawBody,
			event: input.payload.event,
		});
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
		unrefTimer(timeout);
		let statusCode: number | null = null;
		let error: string | null = null;
		try {
			const response = await fetchImpl(input.endpointUrl, {
				method: "POST",
				headers,
				body: rawBody,
				signal: controller.signal,
				redirect: "error",
			});
			statusCode = response.status;
			try {
				// Consume the body so the socket can be reused; the content is
				// irrelevant and a broken body must not turn a 2xx into a failure.
				await response.arrayBuffer();
			} catch {
				// Ignore body read failures.
			}
			if (!response.ok) {
				error = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
			}
		} catch (caught) {
			error = controller.signal.aborted ? `timed out after ${requestTimeoutMs}ms` : describeError(caught);
		} finally {
			clearTimeout(timeout);
		}
		return { ok: error === null, statusCode, error };
	};

	const registerFailure = (workspaceId: string, delivery: PendingDelivery, result: WebhookDeliveryResult) => {
		const state = getEndpointState(workspaceId, delivery.endpoint);
		state.consecutiveFailures += 1;
		state.lastAttemptAt = now();
		state.lastStatusCode = result.statusCode;
		state.lastError = result.error;
		if (state.consecutiveFailures >= failureThreshold) {
			state.disabledReason = `Disabled after ${state.consecutiveFailures} consecutive failed deliveries. Last error: ${result.error}`;
			warn(
				`[webhooks] endpoint ${delivery.endpoint.id} auto-disabled after ${state.consecutiveFailures} failures: ${result.error}`,
			);
			return;
		}
		if (delivery.attempt + 1 >= maxAttempts) {
			return;
		}
		// Exponential backoff: base, 2x base, 4x base... capped.
		const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** delivery.attempt);
		pendingDeliveries.push({
			...delivery,
			attempt: delivery.attempt + 1,
			nextAttemptAt: now() + backoffMs,
		});
	};

	const runDelivery = async (delivery: PendingDelivery) => {
		const state = getEndpointState(delivery.event.workspaceId, delivery.endpoint);
		if (state.disabledReason) {
			// The endpoint was disabled while this delivery waited in the queue.
			return;
		}
		const result = await performRequest({
			endpointUrl: delivery.endpoint.url,
			secret: delivery.endpoint.secret,
			payload: delivery.event.payload,
		});
		if (result.ok) {
			state.consecutiveFailures = 0;
			state.lastAttemptAt = now();
			state.lastStatusCode = result.statusCode;
			state.lastError = null;
			return;
		}
		registerFailure(delivery.event.workspaceId, delivery, result);
	};

	/** Resolve endpoints once per event, then queue one delivery per subscriber. */
	const expandEvent = async (entry: QueuedEvent) => {
		const { input } = entry;
		const endpoints = await loadEndpoints(input.workspacePath, input.workspaceId);
		for (const endpoint of endpoints) {
			if (!shouldDeliverWebhookEvent(endpoint, input.payload.event)) {
				continue;
			}
			if (getEndpointState(input.workspaceId, endpoint).disabledReason) {
				continue;
			}
			pendingDeliveries.push({
				event: input,
				endpoint,
				attempt: 0,
				nextAttemptAt: now(),
			});
		}
	};

	const schedulePump = (delayMs: number) => {
		if (closed) {
			return;
		}
		const dueAt = now() + Math.max(0, delayMs);
		if (pumpTimer) {
			if (dueAt >= pumpDueAt) {
				return;
			}
			clearTimeout(pumpTimer);
		}
		pumpDueAt = dueAt;
		pumpTimer = setTimeout(
			() => {
				pumpTimer = null;
				pumpDueAt = 0;
				void pump();
			},
			Math.max(0, delayMs),
		);
		unrefTimer(pumpTimer);
	};

	/** Keep ticking while retries wait out their backoff, without busy-looping. */
	const scheduleNextPump = () => {
		if (closed) {
			return;
		}
		if (pendingEvents.length > 0) {
			schedulePump(WEBHOOK_PUMP_INTERVAL_MS);
			return;
		}
		if (pendingDeliveries.length === 0) {
			return;
		}
		let earliest = Number.POSITIVE_INFINITY;
		for (const delivery of pendingDeliveries) {
			earliest = Math.min(earliest, delivery.nextAttemptAt);
		}
		schedulePump(Math.min(WEBHOOK_PUMP_INTERVAL_MS, Math.max(0, earliest - now())));
	};

	const enqueue = (input: EnqueueWebhookEventInput) => {
		if (closed) {
			return;
		}
		pendingEvents.push({ input });
		if (pendingEvents.length > maxQueueSize) {
			const overflow = pendingEvents.splice(0, pendingEvents.length - maxQueueSize);
			droppedEvents += overflow.length;
			warn(
				`[webhooks] queue full (${maxQueueSize}); dropped ${overflow.length} event(s): ${overflow
					.map((entry) => entry.input.payload.event)
					.join(", ")}`,
			);
		}
		schedulePump(0);
	};

	/**
	 * Arms a timer at the earliest useful moment. `pump` never runs inline from
	 * `enqueue`, so a board save or session transition cannot be delayed by
	 * endpoint resolution or a slow receiver.
	 */
	const pump = async () => {
		if (closed) {
			return;
		}
		while (inFlight < WEBHOOK_MAX_CONCURRENT_DELIVERIES && pendingEvents.length > 0) {
			const entry = pendingEvents.shift();
			if (!entry) {
				break;
			}
			inFlight += 1;
			void expandEvent(entry)
				.catch((error) => {
					warn(`[webhooks] could not resolve endpoints: ${describeError(error)}`);
				})
				.finally(() => {
					inFlight -= 1;
					schedulePump(0);
				});
		}
		const ts = now();
		while (inFlight < WEBHOOK_MAX_CONCURRENT_DELIVERIES) {
			const index = pendingDeliveries.findIndex((delivery) => delivery.nextAttemptAt <= ts);
			if (index === -1) {
				break;
			}
			const [delivery] = pendingDeliveries.splice(index, 1);
			inFlight += 1;
			void runDelivery(delivery)
				.catch((error) => {
					warn(`[webhooks] delivery to ${delivery.endpoint.url} threw: ${describeError(error)}`);
				})
				.finally(() => {
					inFlight -= 1;
					schedulePump(0);
				});
		}
		scheduleNextPump();
	};

	return {
		enqueue,
		getStatuses: async (workspaceId, workspacePath) => {
			const endpoints = await loadEndpoints(workspacePath, workspaceId);
			return endpoints.map((endpoint) => {
				const state = getEndpointState(workspaceId, endpoint);
				return {
					id: endpoint.id,
					url: endpoint.url,
					consecutiveFailures: state.consecutiveFailures,
					disabledReason: state.disabledReason,
					lastStatusCode: state.lastStatusCode,
					lastError: state.lastError,
					lastAttemptAt: state.lastAttemptAt,
				};
			});
		},
		invalidateEndpoints: (workspaceId) => {
			endpointsByWorkspaceId.delete(workspaceId);
		},
		deliverTest: async ({ workspacePath, endpoint }) => {
			const payload = buildPingWebhookPayload({
				occurredAt: now(),
				workspacePath,
				endpointId: endpoint.id,
			});
			return await performRequest({
				endpointUrl: endpoint.url,
				secret: endpoint.secret,
				payload,
			});
		},
		pendingDeliveryCount: () => pendingEvents.length + pendingDeliveries.length,
		droppedEventCount: () => droppedEvents,
		close: () => {
			closed = true;
			if (pumpTimer) {
				clearTimeout(pumpTimer);
			}
			pumpTimer = null;
			pendingEvents.length = 0;
			pendingDeliveries.length = 0;
			endpointsByWorkspaceId.clear();
			endpointStatesByWorkspaceId.clear();
		},
	};
}

function describeError(error: unknown): string {
	if (error instanceof Error) {
		return error.message || error.name;
	}
	return String(error);
}

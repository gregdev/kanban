// Outbound webhook configuration and payload shapes.
//
// Endpoints are per-instance integrations, so they live in the global config
// (`~/.cline/kanban/config.json`) next to `agentEnv` - never in a repository
// file, because a signed endpoint is a credential and a tracked file the app
// rewrites dirties the working tree. There is no runtime registration API:
// settings survive restarts and no live registry can drift or be corrupted.
//
// This module is deliberately browser-safe (no `node:crypto`): the settings UI
// imports the same event names and normalization the runtime uses. Signing and
// delivery live in `src/server/webhook-signature.ts` and
// `src/server/webhook-dispatcher.ts`.
import { z } from "zod";

/** Events a webhook endpoint can subscribe to. */
export const runtimeWebhookSubscribableEventNames = [
	"task.created",
	"task.moved",
	"task.completed",
	"task.ready_for_review",
	"session.started",
	"session.finished",
] as const;
export const runtimeWebhookSubscribableEventNameSchema = z.enum(runtimeWebhookSubscribableEventNames);
export type RuntimeWebhookSubscribableEventName = z.infer<typeof runtimeWebhookSubscribableEventNameSchema>;

/**
 * `ping` is not subscribable: the settings test button targets one endpoint
 * directly so a user can prove connectivity before saving anything.
 */
export const runtimeWebhookEventNameSchema = z.enum([...runtimeWebhookSubscribableEventNames, "ping"]);
export type RuntimeWebhookEventName = z.infer<typeof runtimeWebhookEventNameSchema>;

export const runtimeWebhookEndpointSchema = z.object({
	/** Stable identifier used for per-endpoint delivery state (auto-disable). */
	id: z.string(),
	/** Only `http:` and `https:` are supported; unix sockets are a deliberate omission. */
	url: z.string(),
	/** Empty list means "every event". */
	events: z.array(runtimeWebhookSubscribableEventNameSchema),
	/** Shared secret for `X-Kanban-Signature`; `null` sends unsigned deliveries. */
	secret: z.string().nullable(),
});
export type RuntimeWebhookEndpoint = z.infer<typeof runtimeWebhookEndpointSchema>;

export function isSupportedWebhookUrl(value: string): boolean {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

/** Filter to known events and put them in the canonical order so config diffs stay stable. */
export function normalizeRuntimeWebhookEvents(value: unknown): RuntimeWebhookSubscribableEventName[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const requested = new Set(value.filter((event): event is string => typeof event === "string" && event.length > 0));
	return runtimeWebhookSubscribableEventNames.filter((event) => requested.has(event));
}

/**
 * Drop entries that can never be delivered (missing id, non-http(s) URL,
 * duplicate id). Mirrors `normalizeAgentEnv`: bad input is ignored rather than
 * failing the whole settings save.
 */
export function normalizeRuntimeWebhookEndpoints(value: unknown): RuntimeWebhookEndpoint[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const normalized: RuntimeWebhookEndpoint[] = [];
	const seenIds = new Set<string>();
	for (const entry of value) {
		if (!entry || typeof entry !== "object") {
			continue;
		}
		const raw = entry as Record<string, unknown>;
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		const url = typeof raw.url === "string" ? raw.url.trim() : "";
		if (!id || !url || !isSupportedWebhookUrl(url) || seenIds.has(id)) {
			continue;
		}
		seenIds.add(id);
		const secret = typeof raw.secret === "string" ? raw.secret : "";
		normalized.push({
			id,
			url,
			events: normalizeRuntimeWebhookEvents(raw.events),
			secret: secret.length > 0 ? secret : null,
		});
	}
	return normalized;
}

export function areRuntimeWebhookEndpointsEqual(
	left: readonly RuntimeWebhookEndpoint[] | null | undefined,
	right: readonly RuntimeWebhookEndpoint[] | null | undefined,
): boolean {
	const normalizedLeft = normalizeRuntimeWebhookEndpoints(left ?? []);
	const normalizedRight = normalizeRuntimeWebhookEndpoints(right ?? []);
	if (normalizedLeft.length !== normalizedRight.length) {
		return false;
	}
	return normalizedLeft.every((endpoint, index) => {
		const other = normalizedRight[index];
		if (!other) {
			return false;
		}
		return (
			endpoint.id === other.id &&
			endpoint.url === other.url &&
			endpoint.secret === other.secret &&
			endpoint.events.length === other.events.length &&
			endpoint.events.every((event, eventIndex) => event === other.events[eventIndex])
		);
	});
}

/**
 * Whether a resolved endpoint wants this event. `ping` always goes to the
 * endpoint it was requested for, and an endpoint with no explicit event list
 * subscribes to everything.
 */
export function shouldDeliverWebhookEvent(
	endpoint: Pick<RuntimeWebhookEndpoint, "events">,
	event: RuntimeWebhookEventName,
): boolean {
	if (event === "ping") {
		return true;
	}
	if (endpoint.events.length === 0) {
		return true;
	}
	return endpoint.events.includes(event);
}

/** The JSON body every delivery sends. `data` carries the event-specific fields. */
export interface RuntimeWebhookPayload<TData extends Record<string, unknown> = Record<string, unknown>> {
	event: RuntimeWebhookEventName;
	occurredAt: number;
	workspacePath: string;
	taskId: string | null;
	data: TData;
}

/** Card fields webhook consumers need, independent of the internal board shape. */
export interface RuntimeWebhookTaskSnapshot {
	id: string;
	title: string;
	column: string;
	baseRef: string;
}

export function buildTaskCreatedWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	task: RuntimeWebhookTaskSnapshot;
}): RuntimeWebhookPayload<{ task: RuntimeWebhookTaskSnapshot }> {
	return {
		event: "task.created",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: input.task.id,
		data: { task: input.task },
	};
}

export function buildTaskMovedWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	task: RuntimeWebhookTaskSnapshot;
	from: string;
	to: string;
}): RuntimeWebhookPayload<{ task: RuntimeWebhookTaskSnapshot; from: string; to: string }> {
	return {
		event: "task.moved",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: input.task.id,
		data: { task: input.task, from: input.from, to: input.to },
	};
}

export function buildTaskCompletedWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	task: RuntimeWebhookTaskSnapshot;
	from: string;
	to: string;
}): RuntimeWebhookPayload<{ task: RuntimeWebhookTaskSnapshot; from: string; to: string }> {
	return {
		event: "task.completed",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: input.task.id,
		data: { task: input.task, from: input.from, to: input.to },
	};
}

export function buildTaskReadyForReviewWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	taskId: string;
	reason: string | null;
}): RuntimeWebhookPayload<{ reason: string | null }> {
	return {
		event: "task.ready_for_review",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: input.taskId,
		data: { reason: input.reason },
	};
}

export interface RuntimeWebhookSessionSnapshot {
	taskId: string;
	state: string;
	previousState: string | null;
	agentId: string | null;
	mode?: string | null;
	reviewReason?: string | null;
	exitCode?: number | null;
}

export function buildSessionStartedWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	session: RuntimeWebhookSessionSnapshot;
}): RuntimeWebhookPayload<{ agentId: string | null; mode: string | null; previousState: string | null }> {
	return {
		event: "session.started",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: input.session.taskId,
		data: {
			agentId: input.session.agentId,
			mode: input.session.mode ?? null,
			previousState: input.session.previousState,
		},
	};
}

export function buildSessionFinishedWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	session: RuntimeWebhookSessionSnapshot;
}): RuntimeWebhookPayload<{
	agentId: string | null;
	state: string;
	previousState: string | null;
	reviewReason: string | null;
	exitCode: number | null;
}> {
	return {
		event: "session.finished",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: input.session.taskId,
		data: {
			agentId: input.session.agentId,
			state: input.session.state,
			previousState: input.session.previousState,
			reviewReason: input.session.reviewReason ?? null,
			exitCode: input.session.exitCode ?? null,
		},
	};
}

export function buildPingWebhookPayload(input: {
	occurredAt: number;
	workspacePath: string;
	endpointId: string;
}): RuntimeWebhookPayload<{ endpointId: string }> {
	return {
		event: "ping",
		occurredAt: input.occurredAt,
		workspacePath: input.workspacePath,
		taskId: null,
		data: { endpointId: input.endpointId },
	};
}

// Draft helpers for the project webhook settings.
//
// Endpoints live in the project config file (`webhooks`), so the dialog edits a
// list of rows and saves the whole list through the normal config save. Keeping
// the conversions pure here means the dialog only seeds, compares and saves.
import {
	isSupportedWebhookUrl,
	normalizeRuntimeWebhookEvents,
	type RuntimeWebhookEndpoint,
	type RuntimeWebhookSubscribableEventName,
} from "@runtime-webhooks";
import type { RuntimeConfigResponse } from "@/runtime/types";

export interface WebhookEndpointDraft {
	id: string;
	url: string;
	/** Empty means "every event", matching the runtime. */
	events: RuntimeWebhookSubscribableEventName[];
	secret: string;
}

export function createWebhookEndpointDrafts(config: RuntimeConfigResponse | null): WebhookEndpointDraft[] {
	return (config?.webhooks ?? []).map((endpoint) => ({
		id: endpoint.id,
		url: endpoint.url,
		events: normalizeRuntimeWebhookEvents(endpoint.events),
		secret: endpoint.secret ?? "",
	}));
}

/** Next stable `webhook-<n>` id so React keys and status lookups stay stable. */
export function getNextWebhookId(rows: readonly WebhookEndpointDraft[]): string {
	let next = 1;
	for (const row of rows) {
		const match = /^webhook-(\d+)$/.exec(row.id);
		if (match) {
			next = Math.max(next, Number(match[1]) + 1);
		}
	}
	return `webhook-${next}`;
}

export function createWebhookEndpointDraft(rows: readonly WebhookEndpointDraft[]): WebhookEndpointDraft {
	return {
		id: getNextWebhookId(rows),
		url: "",
		// New rows start explicit so the user sees which events exist.
		events: [],
		secret: "",
	};
}

/**
 * Draft rows -> persisted endpoints. Blank rows are skipped (an "Add" click the
 * user abandoned), and invalid URLs are dropped here as a backstop; the dialog
 * surfaces them as a save error first.
 */
export function buildWebhookEndpointsFromDraft(rows: readonly WebhookEndpointDraft[]): RuntimeWebhookEndpoint[] {
	const endpoints: RuntimeWebhookEndpoint[] = [];
	for (const row of rows) {
		const url = row.url.trim();
		if (!url || !isSupportedWebhookUrl(url)) {
			continue;
		}
		const secret = row.secret.length > 0 ? row.secret : null;
		endpoints.push({
			id: row.id,
			url,
			events: normalizeRuntimeWebhookEvents(row.events),
			secret,
		});
	}
	return endpoints;
}

/** First row whose non-empty URL is not a usable http(s) endpoint. */
export function findInvalidWebhookUrl(rows: readonly WebhookEndpointDraft[]): string | null {
	for (const row of rows) {
		const url = row.url.trim();
		if (url.length > 0 && !isSupportedWebhookUrl(url)) {
			return url;
		}
	}
	return null;
}

export function areWebhookEndpointDraftsEqual(
	left: readonly WebhookEndpointDraft[],
	right: readonly WebhookEndpointDraft[],
): boolean {
	return (
		JSON.stringify(buildWebhookEndpointsFromDraft(left)) === JSON.stringify(buildWebhookEndpointsFromDraft(right))
	);
}

export const WEBHOOK_EVENT_LABELS: Record<RuntimeWebhookSubscribableEventName, string> = {
	"task.created": "task created",
	"task.moved": "task moved",
	"task.completed": "task completed",
	"task.ready_for_review": "ready for review",
	"session.started": "session started",
	"session.finished": "session finished",
};

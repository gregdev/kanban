// Request signing for outbound webhook deliveries.
//
// Receivers verify the HMAC over `<timestamp>.<raw body>`, which lets them
// enforce a replay window instead of accepting any captured body forever:
// compare `X-Kanban-Timestamp` against their own clock, then verify
// `X-Kanban-Signature` with the shared secret.
import { createHmac } from "node:crypto";
import type { RuntimeWebhookEventName } from "../core/webhooks";

export const WEBHOOK_SIGNATURE_HEADER = "x-kanban-signature";
export const WEBHOOK_TIMESTAMP_HEADER = "x-kanban-timestamp";

/** `sha256=<hex digest>` over `${timestamp}.${rawBody}`. */
export function createWebhookSignature(secret: string, timestamp: number, rawBody: string): string {
	const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
	return `sha256=${digest}`;
}

export function buildWebhookRequestHeaders(input: {
	secret: string | null;
	/** Unix epoch seconds; part of the signed payload. */
	timestamp: number;
	rawBody: string;
	event: RuntimeWebhookEventName;
}): Record<string, string> {
	return {
		"content-type": "application/json",
		"user-agent": "kanban-webhooks/1",
		"x-kanban-event": input.event,
		[WEBHOOK_TIMESTAMP_HEADER]: String(input.timestamp),
		...(input.secret
			? { [WEBHOOK_SIGNATURE_HEADER]: createWebhookSignature(input.secret, input.timestamp, input.rawBody) }
			: {}),
	};
}

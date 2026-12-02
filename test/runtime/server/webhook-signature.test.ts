import { describe, expect, it } from "vitest";

import {
	buildWebhookRequestHeaders,
	createWebhookSignature,
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "../../../src/server/webhook-signature";

const BODY = JSON.stringify({
	event: "ping",
	occurredAt: 1_700_000_000_000,
	workspacePath: "/repo",
	taskId: null,
	data: { endpointId: "hook-1" },
});
// Precomputed HMAC-SHA256 of `1700000000.<BODY>` with secret "s3cret", so the
// test pins the wire contract instead of re-deriving it with the same code.
const EXPECTED_SIGNATURE = "28c5d8f955b76aabe84cbe7fb21cd7e72ca66d007127d962e238289dc589a711";

describe("webhook signatures", () => {
	it("signs <timestamp>.<body> as sha256=<hex>", () => {
		expect(createWebhookSignature("s3cret", 1_700_000_000, BODY)).toBe(`sha256=${EXPECTED_SIGNATURE}`);
	});

	it("changes when the secret, timestamp or body changes", () => {
		const signature = createWebhookSignature("s3cret", 1_700_000_000, BODY);
		expect(createWebhookSignature("other", 1_700_000_000, BODY)).not.toBe(signature);
		expect(createWebhookSignature("s3cret", 1_700_000_001, BODY)).not.toBe(signature);
		expect(createWebhookSignature("s3cret", 1_700_000_000, `${BODY} `)).not.toBe(signature);
	});

	it("builds signed headers that include the timestamp in the payload", () => {
		const headers = buildWebhookRequestHeaders({
			secret: "s3cret",
			timestamp: 1_700_000_000,
			rawBody: BODY,
			event: "ping",
		});
		expect(headers[WEBHOOK_TIMESTAMP_HEADER]).toBe("1700000000");
		expect(headers[WEBHOOK_SIGNATURE_HEADER]).toBe(`sha256=${EXPECTED_SIGNATURE}`);
		expect(headers["content-type"]).toBe("application/json");
		expect(headers["x-kanban-event"]).toBe("ping");
	});

	it("omits the signature header for endpoints without a secret", () => {
		const headers = buildWebhookRequestHeaders({
			secret: null,
			timestamp: 1_700_000_000,
			rawBody: BODY,
			event: "ping",
		});
		expect(headers[WEBHOOK_SIGNATURE_HEADER]).toBeUndefined();
		expect(headers[WEBHOOK_TIMESTAMP_HEADER]).toBe("1700000000");
	});
});

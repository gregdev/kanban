import { describe, expect, it } from "vitest";

import {
	areWebhookEndpointDraftsEqual,
	buildWebhookEndpointsFromDraft,
	createWebhookEndpointDraft,
	createWebhookEndpointDrafts,
	findInvalidWebhookUrl,
	getNextWebhookId,
	type WebhookEndpointDraft,
} from "@/components/webhook-settings-draft";
import type { RuntimeConfigResponse } from "@/runtime/types";

function configWithWebhooks(webhooks: NonNullable<RuntimeConfigResponse["webhooks"]>): RuntimeConfigResponse {
	return { webhooks } as RuntimeConfigResponse;
}

describe("createWebhookEndpointDrafts", () => {
	it("returns no rows when the project has no endpoints", () => {
		expect(createWebhookEndpointDrafts(null)).toEqual([]);
		expect(createWebhookEndpointDrafts({} as RuntimeConfigResponse)).toEqual([]);
	});

	it("seeds rows from the project config, keeping events in canonical order", () => {
		const drafts = createWebhookEndpointDrafts(
			configWithWebhooks([
				{
					id: "slack",
					url: "https://hooks.example.test/abc",
					events: ["session.finished", "task.created"],
					secret: "s3cret",
				},
				{ id: "n8n", url: "http://localhost:5678/hook", events: [], secret: null },
			]),
		);
		expect(drafts).toEqual([
			{
				id: "slack",
				url: "https://hooks.example.test/abc",
				events: ["task.created", "session.finished"],
				secret: "s3cret",
			},
			{ id: "n8n", url: "http://localhost:5678/hook", events: [], secret: "" },
		]);
	});
});

describe("webhook row ids", () => {
	it("picks the next free webhook-<n> id", () => {
		expect(getNextWebhookId([])).toBe("webhook-1");
		expect(getNextWebhookId([{ id: "webhook-2", url: "", events: [], secret: "" }])).toBe("webhook-3");
		expect(getNextWebhookId([{ id: "custom", url: "", events: [], secret: "" }])).toBe("webhook-1");
		expect(createWebhookEndpointDraft([{ id: "webhook-7", url: "", events: [], secret: "" }])).toEqual({
			id: "webhook-8",
			url: "",
			events: [],
			secret: "",
		});
	});
});

describe("buildWebhookEndpointsFromDraft", () => {
	it("trims the URL, drops blank rows and persists an empty secret as null", () => {
		const rows: WebhookEndpointDraft[] = [
			{ id: "a", url: "  https://example.test/hook  ", events: ["task.completed"], secret: "" },
			{ id: "b", url: "   ", events: [], secret: "ignored" },
			{ id: "c", url: "not-a-url", events: [], secret: "" },
		];
		expect(buildWebhookEndpointsFromDraft(rows)).toEqual([
			{ id: "a", url: "https://example.test/hook", events: ["task.completed"], secret: null },
		]);
	});
});

describe("webhook draft validation and comparison", () => {
	it("reports the first URL that is not http(s)", () => {
		expect(findInvalidWebhookUrl([{ id: "a", url: " https://ok.test ", events: [], secret: "" }])).toBeNull();
		expect(findInvalidWebhookUrl([{ id: "a", url: "unix:///tmp/sock", events: [], secret: "" }])).toBe(
			"unix:///tmp/sock",
		);
		// Blank rows are simply dropped on save, not treated as invalid.
		expect(findInvalidWebhookUrl([{ id: "a", url: "  ", events: [], secret: "" }])).toBeNull();
	});

	it("compares drafts by what would be persisted", () => {
		const leftRow: WebhookEndpointDraft = {
			id: "a",
			url: "https://example.test/hook",
			events: ["task.moved"],
			secret: "",
		};
		const right: WebhookEndpointDraft[] = [
			{ id: "a", url: " https://example.test/hook ", events: ["task.moved"], secret: "" },
		];
		expect(areWebhookEndpointDraftsEqual([leftRow], right)).toBe(true);
		expect(areWebhookEndpointDraftsEqual([leftRow], [{ ...leftRow, events: ["task.created"] }])).toBe(false);
	});
});

import { describe, expect, it } from "vitest";

import {
	areRuntimeWebhookEndpointsEqual,
	buildPingWebhookPayload,
	buildSessionFinishedWebhookPayload,
	buildSessionStartedWebhookPayload,
	buildTaskCompletedWebhookPayload,
	buildTaskCreatedWebhookPayload,
	buildTaskMovedWebhookPayload,
	buildTaskReadyForReviewWebhookPayload,
	normalizeRuntimeWebhookEndpoints,
	shouldDeliverWebhookEvent,
	type RuntimeWebhookEndpoint,
	type RuntimeWebhookSubscribableEventName,
} from "../../../src/core/webhooks";

const TASK = {
	id: "task-1",
	title: "Wire up webhooks",
	column: "in_progress",
	baseRef: "main",
};

describe("webhook endpoint normalization", () => {
	it("keeps valid http(s) endpoints and drops everything unusable", () => {
		const normalized = normalizeRuntimeWebhookEndpoints([
			{ id: " a ", url: " https://example.test/hook ", events: ["task.created"], secret: " shh " },
			{ id: "b", url: "http://localhost:5678/webhook" },
			{ id: "b", url: "https://duplicate-id.test" },
			{ id: "", url: "https://missing-id.test" },
			{ id: "socket", url: "unix:///tmp/hook.sock" },
			{ id: "file", url: "file:///etc/passwd" },
			"not-an-endpoint",
		]);

		expect(normalized).toEqual([
			// Secrets are kept verbatim: trimming one would silently change the
			// HMAC a receiver is verifying against.
			{ id: "a", url: "https://example.test/hook", events: ["task.created"], secret: " shh " },
			{ id: "b", url: "http://localhost:5678/webhook", events: [], secret: null },
		]);
	});

	it("filters unknown events and stores them in the canonical order", () => {
		const [endpoint] = normalizeRuntimeWebhookEndpoints([
			{
				id: "a",
				url: "https://example.test",
				events: ["session.finished", "nope", "task.created", "session.finished"],
				secret: "",
			},
		]);
		expect(endpoint?.events).toEqual(["task.created", "session.finished"]);
		expect(endpoint?.secret).toBeNull();
	});

	it("compares endpoints by normalized content", () => {
		const left: RuntimeWebhookEndpoint[] = [
			{ id: "a", url: "https://example.test", events: ["task.moved"], secret: null },
		];
		expect(areRuntimeWebhookEndpointsEqual(left, left)).toBe(true);
		expect(
			areRuntimeWebhookEndpointsEqual(left, [
				{ id: "a", url: "https://example.test", events: ["task.moved"], secret: "changed" },
			]),
		).toBe(false);
		expect(areRuntimeWebhookEndpointsEqual(left, [])).toBe(false);
	});
});

describe("webhook event subscription", () => {
	it("treats an empty event list as every event", () => {
		expect(shouldDeliverWebhookEvent({ events: [] }, "task.created")).toBe(true);
		expect(shouldDeliverWebhookEvent({ events: [] }, "session.finished")).toBe(true);
	});

	it("only delivers subscribed events, but always delivers ping", () => {
		const endpoint = { events: ["task.completed"] as RuntimeWebhookSubscribableEventName[] };
		expect(shouldDeliverWebhookEvent(endpoint, "task.completed")).toBe(true);
		expect(shouldDeliverWebhookEvent(endpoint, "task.moved")).toBe(false);
		expect(shouldDeliverWebhookEvent(endpoint, "ping")).toBe(true);
	});
});

describe("webhook payload builders", () => {
	it("builds a task.created payload", () => {
		expect(buildTaskCreatedWebhookPayload({ occurredAt: 1000, workspacePath: "/repo", task: TASK })).toEqual({
			event: "task.created",
			occurredAt: 1000,
			workspacePath: "/repo",
			taskId: "task-1",
			data: { task: TASK },
		});
	});

	it("includes the from/to columns on moves and completions", () => {
		expect(
			buildTaskMovedWebhookPayload({
				occurredAt: 1000,
				workspacePath: "/repo",
				task: TASK,
				from: "backlog",
				to: "in_progress",
			}).data,
		).toEqual({ task: TASK, from: "backlog", to: "in_progress" });
		expect(
			buildTaskCompletedWebhookPayload({
				occurredAt: 1000,
				workspacePath: "/repo",
				task: TASK,
				from: "review",
				to: "trash",
			}),
		).toMatchObject({
			event: "task.completed",
			taskId: "task-1",
			data: { from: "review", to: "trash" },
		});
	});

	it("builds ready-for-review and session payloads", () => {
		expect(
			buildTaskReadyForReviewWebhookPayload({
				occurredAt: 1000,
				workspacePath: "/repo",
				taskId: "task-1",
				reason: "hook",
			}),
		).toMatchObject({ event: "task.ready_for_review", taskId: "task-1", data: { reason: "hook" } });

		expect(
			buildSessionStartedWebhookPayload({
				occurredAt: 1000,
				workspacePath: "/repo",
				session: { taskId: "task-1", state: "running", previousState: "idle", agentId: "cline", mode: "act" },
			}),
		).toMatchObject({
			event: "session.started",
			taskId: "task-1",
			data: { agentId: "cline", mode: "act", previousState: "idle" },
		});

		expect(
			buildSessionFinishedWebhookPayload({
				occurredAt: 1000,
				workspacePath: "/repo",
				session: {
					taskId: "task-1",
					state: "awaiting_review",
					previousState: "running",
					agentId: "cline",
					reviewReason: "hook",
					exitCode: 0,
				},
			}),
		).toMatchObject({
			event: "session.finished",
			data: { state: "awaiting_review", reviewReason: "hook", exitCode: 0 },
		});
	});

	it("builds a ping with no task", () => {
		expect(buildPingWebhookPayload({ occurredAt: 1000, workspacePath: "/repo", endpointId: "hook-1" })).toEqual({
			event: "ping",
			occurredAt: 1000,
			workspacePath: "/repo",
			taskId: null,
			data: { endpointId: "hook-1" },
		});
	});
});

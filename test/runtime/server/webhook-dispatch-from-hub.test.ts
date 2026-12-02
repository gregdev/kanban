/**
 * The runtime state hub is the only emitter of outbound webhooks.
 *
 * Two things are asserted here: the hub derives board events from the state
 * reads it already performs, and a hanging receiver cannot slow a save down
 * (delivery is observable as fire-and-forget).
 */
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api-contract";
import type { RuntimeWebhookEndpoint } from "../../../src/core/webhooks";
import { createRuntimeStateHub, type RuntimeStateHub } from "../../../src/server/runtime-state-hub";
import { createWebhookDispatcher, type WebhookDispatcher } from "../../../src/server/webhook-dispatcher";

const WORKSPACE_ID = "ws-hub-webhooks";
const WORKSPACE_PATH = "/repo";

const ENDPOINT: RuntimeWebhookEndpoint = {
	id: "hook-1",
	url: "https://example.test/hook",
	events: [],
	secret: "s3cret",
};

function createCard(id: string): RuntimeBoardCard {
	return {
		id,
		title: `Task ${id}`,
		prompt: `Prompt ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createBoard(cardIds: string[]): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: cardIds.map(createCard) },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

function createHub(deps: {
	getBoard: () => RuntimeBoardData;
	webhookDispatcher?: Pick<WebhookDispatcher, "enqueue">;
}): RuntimeStateHub {
	return createRuntimeStateHub({
		workspaceRegistry: {
			resolveWorkspaceForStream: async () => ({
				workspaceId: WORKSPACE_ID,
				workspacePath: WORKSPACE_PATH,
				removedRequestedWorkspacePath: null,
				didPruneProjects: false,
			}),
			buildProjectsPayload: async () => ({ currentProjectId: WORKSPACE_ID, projects: [] }),
			buildWorkspaceStateSnapshot: async () => ({
				repoPath: WORKSPACE_PATH,
				statePath: WORKSPACE_PATH,
				git: { currentBranch: null, defaultBranch: null, branches: [] },
				board: deps.getBoard(),
				sessions: {},
				revision: 0,
			}),
		},
		webhookDispatcher: deps.webhookDispatcher,
		loadWorkspaceBoard: async () => deps.getBoard(),
	});
}

const hubs: RuntimeStateHub[] = [];
const dispatchers: WebhookDispatcher[] = [];

afterEach(async () => {
	for (const hub of hubs.splice(0)) {
		await hub.close();
	}
	for (const dispatcher of dispatchers.splice(0)) {
		dispatcher.close();
	}
});

describe("webhook emission from the runtime state hub", () => {
	it("emits board events from workspace state reads without a browser client", async () => {
		const recorded: Array<{ workspacePath: string; event: string; taskId: string | null }> = [];
		let board = createBoard([]);
		const hub = createHub({
			getBoard: () => board,
			webhookDispatcher: {
				enqueue: ({ workspacePath, payload }) =>
					recorded.push({ workspacePath, event: payload.event, taskId: payload.taskId }),
			},
		});
		hubs.push(hub);

		// First read seeds the baseline and emits nothing.
		board = createBoard(["task-1"]);
		await hub.broadcastRuntimeWorkspaceStateUpdated(WORKSPACE_ID, WORKSPACE_PATH);
		expect(recorded).toEqual([]);

		board = createBoard(["task-1", "task-2"]);
		await hub.broadcastRuntimeWorkspaceStateUpdated(WORKSPACE_ID, WORKSPACE_PATH);
		expect(recorded).toEqual([{ workspacePath: WORKSPACE_PATH, event: "task.created", taskId: "task-2" }]);
	});

	it("emits task.ready_for_review even when no client is connected", async () => {
		const recorded: Array<{ event: string; taskId: string | null }> = [];
		const hub = createHub({
			getBoard: () => createBoard([]),
			webhookDispatcher: {
				enqueue: ({ payload }) => recorded.push({ event: payload.event, taskId: payload.taskId }),
			},
		});
		hubs.push(hub);

		hub.broadcastTaskReadyForReview(WORKSPACE_ID, "task-1", { workspacePath: WORKSPACE_PATH, reason: "hook" });

		expect(recorded).toEqual([{ event: "task.ready_for_review", taskId: "task-1" }]);
	});

	it("does not wait for a hanging endpoint before a save-path update resolves", async () => {
		const dispatcher = createWebhookDispatcher({
			resolveEndpoints: async () => [ENDPOINT],
			// Never resolves until aborted; the hub must not await it.
			fetchImpl: (_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});
		dispatchers.push(dispatcher);

		let board = createBoard([]);
		const hub = createHub({ getBoard: () => board, webhookDispatcher: dispatcher });
		hubs.push(hub);

		await hub.broadcastRuntimeWorkspaceStateUpdated(WORKSPACE_ID, WORKSPACE_PATH);
		board = createBoard(["task-1"]);

		const startedAt = Date.now();
		await hub.broadcastRuntimeWorkspaceStateUpdated(WORKSPACE_ID, WORKSPACE_PATH);
		const elapsedMs = Date.now() - startedAt;

		// The event (and the hanging delivery that follows it) is off the save path.
		expect(elapsedMs).toBeLessThan(500);
		expect(dispatcher.pendingDeliveryCount()).toBe(1);
	});
});

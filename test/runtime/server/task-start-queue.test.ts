import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api-contract";
import { startTaskSessionBatch, sweepQueuedTaskStarts } from "../../../src/server/task-start-queue";
import {
	enqueueQueuedTaskStarts,
	getQueuedTaskStartIdList,
	readQueuedTaskStarts,
} from "../../../src/state/workspace-task-start-queue";
import { createTempDir } from "../../utilities/temp-dir";

const WORKSPACE_ID = "workspace-sweep-test";
const SCOPE = { workspaceId: WORKSPACE_ID, workspacePath: "/tmp/repo" };
const HOUR_MS = 60 * 60 * 1000;

function createCard(taskId: string): RuntimeBoardCard {
	return {
		id: taskId,
		title: `Task ${taskId}`,
		prompt: `Task ${taskId}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createBoard({ backlog, inProgress = [] }: { backlog: string[]; inProgress?: string[] }): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: backlog.map(createCard) },
			{ id: "in_progress", title: "In Progress", cards: inProgress.map(createCard) },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

function createSummary(taskId: string) {
	return {
		taskId,
		state: "running" as const,
		agentId: "claude" as const,
		workspacePath: "/tmp/repo",
		pid: 1,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function createDependencies(overrides: {
	startTaskSession: (scope: unknown, request: { taskId: string }) => Promise<unknown>;
	board?: RuntimeBoardData;
	maxAgeHours?: number;
	now?: () => number;
}) {
	return {
		loadBoard: async () => overrides.board ?? createBoard({ backlog: [] }),
		loadScopedRuntimeConfig: async () => ({ queuedTaskStartMaxAgeHours: overrides.maxAgeHours ?? 24 }),
		startTaskSession: overrides.startTaskSession as never,
		broadcastWorkspaceState: () => {},
		warn: () => {},
		...(overrides.now ? { now: overrides.now } : {}),
	};
}

describe("queued task starts", () => {
	let cleanupHome: () => void;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeEach(() => {
		const temp = createTempDir("kanban-home-task-start-queue-");
		cleanupHome = temp.cleanup;
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = temp.path;
		process.env.USERPROFILE = temp.path;
	});

	afterEach(() => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanupHome();
	});

	it("starts every requested backlog card when nothing is capped", async () => {
		const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
			ok: true as const,
			summary: createSummary(request.taskId),
		}));

		const result = await startTaskSessionBatch(
			{
				...createDependencies({
					startTaskSession,
					board: createBoard({ backlog: ["a", "b", "c"] }),
				}),
				ensureWorktree: async () => ({ ok: true }),
			},
			SCOPE,
			["a", "b", "c"],
			1_000,
		);

		expect(result.started.map((started) => started.taskId)).toEqual(["a", "b", "c"]);
		expect(result.queued).toEqual([]);
		expect(await readQueuedTaskStarts(WORKSPACE_ID)).toEqual([]);
	});

	it("queues the refused task and every task after it when the cap is full", async () => {
		const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => {
			if (request.taskId === "b") {
				return {
					ok: false as const,
					summary: null,
					error: "Agent session limit of 1 reached.",
					capacity: { running: ["a"], limit: 1 },
				};
			}
			return { ok: true as const, summary: createSummary(request.taskId) };
		});

		const result = await startTaskSessionBatch(
			{
				...createDependencies({
					startTaskSession,
					board: createBoard({ backlog: ["a", "b", "c"] }),
				}),
				ensureWorktree: async () => ({ ok: true }),
			},
			SCOPE,
			["a", "b", "c"],
			1_000,
		);

		expect(result.started.map((started) => started.taskId)).toEqual(["a"]);
		expect(result.queued).toEqual(["b", "c"]);
		expect(result.capacity).toEqual({ running: ["a"], limit: 1 });
		expect(getQueuedTaskStartIdList(await readQueuedTaskStarts(WORKSPACE_ID))).toEqual(["b", "c"]);
	});

	it("ignores cards that are no longer in backlog", async () => {
		const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
			ok: true as const,
			summary: createSummary(request.taskId),
		}));

		const result = await startTaskSessionBatch(
			{
				...createDependencies({
					startTaskSession,
					board: createBoard({ backlog: ["a"], inProgress: ["b"] }),
				}),
				ensureWorktree: async () => ({ ok: true }),
			},
			SCOPE,
			["a", "b"],
			1_000,
		);

		expect(result.started.map((started) => started.taskId)).toEqual(["a"]);
		expect(result.queued).toEqual([]);
		expect(startTaskSession).toHaveBeenCalledTimes(1);
	});

	it("starts the oldest queued entry first and stops when the cap is still full", async () => {
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["newer"], 2_000);
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["older"], 1_000);
		const attempts: string[] = [];
		const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => {
			attempts.push(request.taskId);
			return {
				ok: false as const,
				summary: null,
				error: "Agent session limit of 1 reached.",
				capacity: { running: ["occupying"], limit: 1 },
			};
		});

		const result = await sweepQueuedTaskStarts(
			createDependencies({
				startTaskSession,
				board: createBoard({ backlog: ["older", "newer"] }),
				now: () => 2_000,
			}),
			[SCOPE],
		);

		expect(attempts).toEqual(["older"]);
		expect(result.started).toEqual([]);
		expect(result.stoppedAtCapacity).toBe(true);
		// A full cap is not a failure: the entries keep waiting.
		expect(getQueuedTaskStartIdList(await readQueuedTaskStarts(WORKSPACE_ID))).toEqual(["older", "newer"]);
	});

	it("drops expired, missing and moved entries as it sweeps", async () => {
		const now = 5 * HOUR_MS;
		// Only the oldest entry is past the configured max age.
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["expired"], now - 3 * HOUR_MS);
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["gone"], now - 10 * 60 * 1000);
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["moved"], now - 5 * 60 * 1000);
		const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
			ok: true as const,
			summary: createSummary(request.taskId),
		}));

		const result = await sweepQueuedTaskStarts(
			createDependencies({
				startTaskSession,
				board: createBoard({ backlog: [], inProgress: ["moved"] }),
				maxAgeHours: 1,
				now: () => now,
			}),
			[SCOPE],
		);

		expect(startTaskSession).not.toHaveBeenCalled();
		expect(result.started).toEqual([]);
		expect(result.skipped.map((skipped) => skipped.reason).sort()).toEqual([
			"expired",
			"missing_card",
			"not_backlog",
		]);
		expect(await readQueuedTaskStarts(WORKSPACE_ID)).toEqual([]);
	});

	it("starts a queued entry and drops it from the queue", async () => {
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["queued-task"], 1_000);
		const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
			ok: true as const,
			summary: createSummary(request.taskId),
		}));

		const result = await sweepQueuedTaskStarts(
			createDependencies({
				startTaskSession,
				board: createBoard({ backlog: ["queued-task"] }),
				now: () => 2_000,
			}),
			[SCOPE],
		);

		expect(result.started).toEqual([{ taskId: "queued-task" }]);
		expect(await readQueuedTaskStarts(WORKSPACE_ID)).toEqual([]);
	});
});

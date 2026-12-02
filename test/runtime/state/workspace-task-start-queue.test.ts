import { existsSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	appendQueuedTaskStarts,
	dequeueQueuedTaskStarts,
	enqueueQueuedTaskStarts,
	getQueuedTaskStartIdList,
	getWorkspaceTaskStartQueuePath,
	isQueuedTaskStartExpired,
	pruneExpiredQueuedTaskStarts,
	readQueuedTaskStarts,
	removeQueuedTaskStarts,
	writeQueuedTaskStarts,
} from "../../../src/state/workspace-task-start-queue";
import { createTempDir } from "../../utilities/temp-dir";

const HOUR_MS = 60 * 60 * 1000;
const WORKSPACE_ID = "workspace-queue-test";

describe("queued task start entry helpers", () => {
	it("appends new task ids and keeps the oldest first", () => {
		const first = appendQueuedTaskStarts([], ["b", "a"], 1_000);

		expect(getQueuedTaskStartIdList(first)).toEqual(["a", "b"]);
		// A later append cannot jump an older entry, and duplicates are ignored.
		const second = appendQueuedTaskStarts(first, ["c", "a"], 2_000);
		expect(getQueuedTaskStartIdList(second)).toEqual(["a", "b", "c"]);
	});

	it("drops expired entries based on the configured max age", () => {
		const now = 10 * HOUR_MS;
		const entries = [
			{ taskId: "fresh", enqueuedAt: now - 1 * HOUR_MS },
			{ taskId: "stale", enqueuedAt: now - 30 * HOUR_MS },
		];

		expect(isQueuedTaskStartExpired(entries[1]!, 24, now)).toBe(true);
		expect(getQueuedTaskStartIdList(pruneExpiredQueuedTaskStarts(entries, 24, now))).toEqual(["fresh"]);
	});

	it("removes specific entries without touching the rest", () => {
		const entries = appendQueuedTaskStarts([], ["a", "b", "c"], 1_000);
		expect(getQueuedTaskStartIdList(removeQueuedTaskStarts(entries, ["b"]))).toEqual(["a", "c"]);
	});
});

describe("workspace task start queue file", () => {
	let tempHome: string;
	let cleanupHome: () => void;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeEach(() => {
		const temp = createTempDir("kanban-home-queue-");
		tempHome = temp.path;
		cleanupHome = temp.cleanup;
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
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

	it("round-trips entries and removes the file once the queue drains", async () => {
		expect(await readQueuedTaskStarts(WORKSPACE_ID)).toEqual([]);

		const written = await enqueueQueuedTaskStarts(WORKSPACE_ID, ["task-b", "task-a"], 1_000);
		expect(getQueuedTaskStartIdList(written)).toEqual(["task-a", "task-b"]);
		expect(existsSync(getWorkspaceTaskStartQueuePath(WORKSPACE_ID))).toBe(true);

		// Duplicate enqueue keeps the original timestamp (oldest intent wins).
		const again = await enqueueQueuedTaskStarts(WORKSPACE_ID, ["task-b"], 5_000);
		expect(again).toEqual([
			{ taskId: "task-a", enqueuedAt: 1_000 },
			{ taskId: "task-b", enqueuedAt: 1_000 },
		]);

		const remaining = await dequeueQueuedTaskStarts(WORKSPACE_ID, ["task-a"]);
		expect(getQueuedTaskStartIdList(remaining)).toEqual(["task-b"]);

		await dequeueQueuedTaskStarts(WORKSPACE_ID, ["task-b"]);
		expect(await readQueuedTaskStarts(WORKSPACE_ID)).toEqual([]);
		expect(existsSync(getWorkspaceTaskStartQueuePath(WORKSPACE_ID))).toBe(false);
	});

	it("ignores a corrupt queue file instead of failing", async () => {
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const { dirname } = await import("node:path");
		const queuePath = getWorkspaceTaskStartQueuePath(WORKSPACE_ID);
		mkdirSync(dirname(queuePath), { recursive: true });
		writeFileSync(queuePath, "{not json", "utf8");

		expect(await readQueuedTaskStarts(WORKSPACE_ID)).toEqual([]);
	});

	it("replaces the queue wholesale when asked to", async () => {
		await enqueueQueuedTaskStarts(WORKSPACE_ID, ["a", "b"], 1_000);
		const replaced = await writeQueuedTaskStarts(WORKSPACE_ID, [{ taskId: "c", enqueuedAt: 2_000 }]);

		expect(getQueuedTaskStartIdList(replaced)).toEqual(["c"]);
		expect(getQueuedTaskStartIdList(await readQueuedTaskStarts(WORKSPACE_ID))).toEqual(["c"]);
	});
});

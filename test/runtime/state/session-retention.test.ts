import { describe, expect, it } from "vitest";

import {
	describeSessionRetentionPlan,
	formatByteSize,
	matchSessionDirectoryTaskId,
	mergeSessionRetentionTask,
	selectExpiredSessionDirs,
	selectPrunableSessionTaskIds,
	SESSION_RETENTION_DAY_MS,
	type SessionRetentionDirectoryEntry,
	type SessionRetentionTask,
	summarizeSessionRetentionPlan,
} from "../../../src/state/session-retention";

const NOW = 1_700_000_000_000;
const DAY = SESSION_RETENTION_DAY_MS;

function daysAgo(days: number): number {
	return NOW - days * DAY;
}

function sessionDir(name: string, modifiedAt: number | null, sizeBytes = 1024): SessionRetentionDirectoryEntry {
	return { name, path: `/home/.cline/data/sessions/${name}`, sizeBytes, modifiedAt };
}

/** A finished, at-rest task sitting in Done. */
function doneTask(overrides: Partial<SessionRetentionTask> = {}): SessionRetentionTask {
	return {
		columnId: "trash",
		state: "awaiting_review",
		lastActivityAt: daysAgo(30),
		runtimeOwned: false,
		...overrides,
	};
}

describe("selectExpiredSessionDirs", () => {
	it("expires an old transcript of a Done task", () => {
		const plan = selectExpiredSessionDirs({
			now: NOW,
			retentionDays: 7,
			entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(30))],
			tasks: { aaaaa: doneTask() },
		});

		expect(plan.kept).toEqual([]);
		expect(plan.expiring).toHaveLength(1);
		expect(plan.expiring[0]?.taskId).toBe("aaaaa");
		expect(plan.expiring[0]?.entry.name).toBe("aaaaa-1700000000000-abcdefgh");
		expect(selectPrunableSessionTaskIds(plan)).toEqual(["aaaaa"]);
	});

	it("keeps a recent transcript of a Done task", () => {
		const plan = selectExpiredSessionDirs({
			now: NOW,
			retentionDays: 7,
			entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(2))],
			tasks: { aaaaa: doneTask() },
		});

		expect(plan.expiring).toEqual([]);
		expect(plan.kept.map((item) => item.reason)).toEqual(["recent"]);
	});

	it("uses the newest of the directory mtime and the session summary", () => {
		// An old directory whose summary was touched yesterday is recent: the
		// transcript was still being written after the directory was created.
		const plan = selectExpiredSessionDirs({
			now: NOW,
			retentionDays: 7,
			entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(30))],
			tasks: { aaaaa: doneTask({ lastActivityAt: daysAgo(1) }) },
		});

		expect(plan.expiring).toEqual([]);
		expect(plan.kept[0]?.lastActivityAt).toBe(daysAgo(1));
	});

	it("keeps a running session even when it is old and Done", () => {
		const plan = selectExpiredSessionDirs({
			now: NOW,
			retentionDays: 7,
			entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(90))],
			tasks: { aaaaa: doneTask({ state: "running" }) },
		});

		expect(plan.expiring).toEqual([]);
		expect(plan.kept.map((item) => item.reason)).toEqual(["live_session"]);
	});

	it("keeps every session whose task is not in Done", () => {
		for (const columnId of ["backlog", "in_progress", "review"] as const) {
			const plan = selectExpiredSessionDirs({
				now: NOW,
				retentionDays: 7,
				entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(90))],
				tasks: { aaaaa: doneTask({ columnId }) },
			});

			expect(plan.expiring, columnId).toEqual([]);
			expect(
				plan.kept.map((item) => item.reason),
				columnId,
			).toEqual(["not_done"]);
		}
	});

	it("keeps a directory no task claims and reports it as an orphan", () => {
		const entries = [
			sessionDir("zzzzz-1700000000000-abcdefgh", daysAgo(90), 4096),
			sessionDir("__home_agent__kanban_claude-1700000000000-abcdefgh", daysAgo(90)),
			sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(90)),
		];
		const plan = selectExpiredSessionDirs({
			now: NOW,
			retentionDays: 7,
			entries,
			tasks: { aaaaa: doneTask() },
		});

		expect(plan.expiring.map((item) => item.entry.name)).toEqual(["aaaaa-1700000000000-abcdefgh"]);
		expect(plan.kept).toHaveLength(2);
		expect(plan.kept.every((item) => item.reason === "orphan")).toBe(true);
		expect(summarizeSessionRetentionPlan(plan)).toMatchObject({
			expiringCount: 1,
			expiringBytes: 1024,
			orphanCount: 2,
			prunableTaskCount: 1,
		});
	});
});

it("keeps a directory that could not be read", () => {
	const plan = selectExpiredSessionDirs({
		now: NOW,
		retentionDays: 7,
		entries: [sessionDir("aaaaa-1700000000000-abcdefgh", null)],
		tasks: { aaaaa: doneTask() },
	});

	expect(plan.expiring).toEqual([]);
	expect(plan.kept.map((item) => item.reason)).toEqual(["unreadable"]);
});

it("keeps a Done task whose session record is missing", () => {
	const plan = selectExpiredSessionDirs({
		now: NOW,
		retentionDays: 7,
		entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(90))],
		tasks: { aaaaa: doneTask({ state: null }) },
	});

	expect(plan.expiring).toEqual([]);
	expect(plan.kept.map((item) => item.reason)).toEqual(["no_session_record"]);
});

it("keeps a session the runtime still owns", () => {
	const plan = selectExpiredSessionDirs({
		now: NOW,
		retentionDays: 7,
		entries: [sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(90))],
		tasks: { aaaaa: doneTask({ runtimeOwned: true }) },
	});

	expect(plan.expiring).toEqual([]);
	expect(plan.kept.map((item) => item.reason)).toEqual(["runtime_owned"]);
});

it("keeps everything when retention is disabled", () => {
	const entries = [
		sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(900)),
		sessionDir("zzzzz-1700000000000-abcdefgh", daysAgo(900)),
	];
	const plan = selectExpiredSessionDirs({
		now: NOW,
		retentionDays: 0,
		entries,
		tasks: { aaaaa: doneTask() },
	});

	expect(plan.expiring).toEqual([]);
	expect(plan.kept.every((item) => item.reason === "retention_disabled")).toBe(true);
});

it("ignores the age window for the manual clear but still respects Done", () => {
	const plan = selectExpiredSessionDirs({
		now: NOW,
		retentionDays: 0,
		ignoreAge: true,
		entries: [
			sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(0)),
			sessionDir("bbbbb-1700000000000-abcdefgh", daysAgo(0)),
		],
		tasks: { aaaaa: doneTask(), bbbbb: doneTask({ columnId: "review" }) },
	});

	expect(plan.expiring.map((item) => item.taskId)).toEqual(["aaaaa"]);
	expect(plan.kept.map((item) => item.reason)).toEqual(["not_done"]);
});

it("keeps the summary entry of a task that still has a kept transcript", () => {
	const plan = selectExpiredSessionDirs({
		now: NOW,
		retentionDays: 7,
		entries: [
			sessionDir("aaaaa-1600000000000-abcdefgh", daysAgo(90)),
			sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(1)),
			sessionDir("bbbbb-1600000000000-abcdefgh", daysAgo(90)),
		],
		tasks: { aaaaa: doneTask(), bbbbb: doneTask() },
	});

	expect(plan.expiring.map((item) => item.entry.name)).toEqual([
		"aaaaa-1600000000000-abcdefgh",
		"bbbbb-1600000000000-abcdefgh",
	]);
	// `aaaaa` keeps its entry because one of its transcripts survives.
	expect(selectPrunableSessionTaskIds(plan)).toEqual(["bbbbb"]);
});

describe("matchSessionDirectoryTaskId", () => {
	it("matches the task id prefix and prefers the longest match", () => {
		expect(matchSessionDirectoryTaskId("aaaaa-1700000000000-abcdefgh", ["aaaaa"])).toBe("aaaaa");
		expect(matchSessionDirectoryTaskId("aaaaa-1700000000000-abcdefgh", ["aaaaaa", "aaaaa"])).toBe("aaaaa");
		expect(matchSessionDirectoryTaskId("aaaaaa-1700000000000-abcdefgh", ["aaaaaa", "aaaaa"])).toBe("aaaaaa");
		expect(matchSessionDirectoryTaskId("bbbbb-1700000000000-abcdefgh", ["aaaaa"])).toBeNull();
		// A bare task id still matches: the SDK can write a session id with no suffix.
		expect(matchSessionDirectoryTaskId("aaaaa", ["aaaaa"])).toBe("aaaaa");
	});
});

describe("mergeSessionRetentionTask", () => {
	it("resolves a cross-workspace conflict towards keeping the transcript", () => {
		const merged = mergeSessionRetentionTask(doneTask(), {
			columnId: "review",
			state: "idle",
			lastActivityAt: daysAgo(1),
			runtimeOwned: true,
		});

		// The non-Done column wins, ownership is sticky, and the newest activity wins.
		expect(merged).toEqual({
			columnId: "review",
			state: "awaiting_review",
			lastActivityAt: daysAgo(1),
			runtimeOwned: true,
		});
	});

	it("keeps a running state from either side", () => {
		expect(mergeSessionRetentionTask(doneTask({ state: "interrupted" }), doneTask({ state: "running" })).state).toBe(
			"running",
		);
		expect(mergeSessionRetentionTask(doneTask({ state: "running" }), doneTask({ state: "idle" })).state).toBe(
			"running",
		);
	});
});

describe("retention reporting", () => {
	it("describes one plan in a single log line", () => {
		const plan = selectExpiredSessionDirs({
			now: NOW,
			retentionDays: 7,
			entries: [
				sessionDir("aaaaa-1700000000000-abcdefgh", daysAgo(90), 2 * 1024 * 1024),
				sessionDir("bbbbb-1700000000000-abcdefgh", daysAgo(1)),
				sessionDir("ccccc-1700000000000-abcdefgh", daysAgo(90)),
			],
			tasks: { aaaaa: doneTask(), bbbbb: doneTask(), ccccc: doneTask({ columnId: "review" }) },
		});

		expect(describeSessionRetentionPlan(plan)).toBe("1 transcript (2.0 MB), 2 skipped (not_done 1, recent 1)");
	});

	it("formats byte sizes compactly", () => {
		expect(formatByteSize(0)).toBe("0 B");
		expect(formatByteSize(512)).toBe("512 B");
		expect(formatByteSize(1536)).toBe("1.5 KB");
		expect(formatByteSize(20 * 1024 * 1024)).toBe("20 MB");
	});
});

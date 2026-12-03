// Service-level test for transcript retention: a real temp home, a real
// `sessions.json`, and real session directories, so the assertions are about
// what actually lands on disk rather than about the plan object.
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardColumnId } from "../../../src/core/api-contract";
import { createTranscriptRetentionService } from "../../../src/server/transcript-retention";
import { SESSION_RETENTION_DAY_MS } from "../../../src/state/session-retention";
import { createTempDir } from "../../utilities/temp-dir";

const NOW = 1_700_000_000_000;
const WORKSPACE_ID = "kanban";

interface FixtureSession {
	taskId: string;
	state: string;
}

interface FixtureCard {
	taskId: string;
	columnId: RuntimeBoardColumnId;
}

function seededSummary(session: FixtureSession) {
	return {
		taskId: session.taskId,
		state: session.state,
		agentId: "cline",
		workspacePath: null,
		pid: null,
		startedAt: NOW - 90 * SESSION_RETENTION_DAY_MS,
		updatedAt: NOW - 90 * SESSION_RETENTION_DAY_MS,
		lastOutputAt: NOW - 90 * SESSION_RETENTION_DAY_MS,
		reviewReason: null,
		exitCode: null,
	};
}

function card(taskId: string) {
	return {
		id: taskId,
		title: taskId,
		prompt: "do the thing",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: NOW,
		updatedAt: NOW,
	};
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * A temp home with one workspace holding the given cards and sessions, plus one
 * session directory per provided session name (all aged 90 days unless a
 * `recent` name is listed).
 */
function createFixture(input: {
	cards: FixtureCard[];
	sessions: FixtureSession[];
	sessionDirs: Array<{ name: string; recent?: boolean; contents?: string }>;
}): { home: string; sessionsRoot: string; sessionsPath: string; cleanup: () => void } {
	const { path: home, cleanup } = createTempDir("kanban-transcript-retention-");
	const sessionsRoot = join(home, ".cline", "data", "sessions");
	const workspaceDir = join(home, ".cline", "kanban", "workspaces", WORKSPACE_ID);
	mkdirSync(sessionsRoot, { recursive: true });

	const columns: RuntimeBoardColumnId[] = ["backlog", "in_progress", "review", "trash"];
	writeJson(join(workspaceDir, "board.json"), {
		columns: columns.map((columnId) => ({
			id: columnId,
			title: columnId,
			cards: input.cards.filter((entry) => entry.columnId === columnId).map((entry) => card(entry.taskId)),
		})),
		dependencies: [],
	});
	const sessionsPath = join(workspaceDir, "sessions.json");
	writeJson(
		sessionsPath,
		Object.fromEntries(input.sessions.map((session) => [session.taskId, seededSummary(session)])),
	);
	writeJson(join(workspaceDir, "meta.json"), { revision: 3, updatedAt: NOW });

	const oldSeconds = (NOW - 90 * SESSION_RETENTION_DAY_MS) / 1000;
	const recentSeconds = (NOW - SESSION_RETENTION_DAY_MS) / 1000;
	for (const entry of input.sessionDirs) {
		const dirPath = join(sessionsRoot, entry.name);
		mkdirSync(dirPath, { recursive: true });
		const messagesPath = join(dirPath, `${entry.name}.messages.json`);
		writeFileSync(messagesPath, entry.contents ?? "x".repeat(2048), "utf8");
		writeFileSync(join(dirPath, `${entry.name}.json`), "{}\n", "utf8");
		const seconds = entry.recent ? recentSeconds : oldSeconds;
		utimesSync(dirPath, seconds, seconds);
		utimesSync(messagesPath, seconds, seconds);
	}

	return { home, sessionsRoot, sessionsPath, cleanup };
}

async function withTemporaryHome<T>(home: string, run: () => Promise<T>): Promise<T> {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		return await run();
	} finally {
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
	}
}

function writeGlobalConfig(home: string, transcriptRetentionDays: number): void {
	writeJson(join(home, ".cline", "kanban", "config.json"), {
		selectedAgentId: "cline",
		transcriptRetentionDays,
	});
}

function workspaceScope(home: string) {
	return {
		listWorkspaces: async () => [{ workspaceId: WORKSPACE_ID, workspacePath: join(home, "projects", WORKSPACE_ID) }],
	};
}

function readSessionsFile(sessionsPath: string): Record<string, { taskId: string }> {
	// Throws when the file is not valid JSON, which is exactly the regression the
	// service must never introduce.
	return JSON.parse(readFileSync(sessionsPath, "utf8")) as Record<string, { taskId: string }>;
}

describe("transcript retention service", { concurrent: false }, () => {
	it("prunes only the expected directories and leaves sessions.json valid", async () => {
		const fixture = createFixture({
			cards: [
				{ taskId: "aaaaa", columnId: "trash" },
				{ taskId: "bbbbb", columnId: "review" },
				{ taskId: "ccccc", columnId: "trash" },
			],
			sessions: [
				{ taskId: "aaaaa", state: "awaiting_review" },
				{ taskId: "bbbbb", state: "awaiting_review" },
				{ taskId: "ccccc", state: "interrupted" },
			],
			sessionDirs: [
				{ name: "aaaaa-1690000000000-oldfinished" },
				{ name: "bbbbb-1690000000000-oldreview" },
				{ name: "ccccc-1699990000000-recentdone", recent: true },
				{ name: "zzzzz-1690000000000-orphaned" },
			],
		});

		try {
			// The retention window comes from the global config, not from the caller:
			// this is the wiring the scheduled pass uses at runtime.
			writeGlobalConfig(fixture.home, 7);
			const logs: string[] = [];
			const warnings: string[] = [];
			const service = createTranscriptRetentionService({
				...workspaceScope(fixture.home),
				sessionsRootPath: () => fixture.sessionsRoot,
				now: () => NOW,
				log: (message) => logs.push(message),
				warn: (message) => warnings.push(message),
			});

			const result = await withTemporaryHome(fixture.home, async () => await service.runScheduledPass());

			expect(warnings).toEqual([]);
			expect(result.removedSessionCount).toBe(1);
			expect(result.removedTaskCount).toBe(1);
			expect(result.reclaimedBytes).toBeGreaterThan(0);
			expect(result.plan.expiring.map((item) => item.taskId)).toEqual(["aaaaa"]);

			expect(existsSync(join(fixture.sessionsRoot, "aaaaa-1690000000000-oldfinished"))).toBe(false);
			expect(existsSync(join(fixture.sessionsRoot, "bbbbb-1690000000000-oldreview"))).toBe(true);
			expect(existsSync(join(fixture.sessionsRoot, "ccccc-1699990000000-recentdone"))).toBe(true);
			expect(existsSync(join(fixture.sessionsRoot, "zzzzz-1690000000000-orphaned"))).toBe(true);

			const sessions = readSessionsFile(fixture.sessionsPath);
			expect(Object.keys(sessions).sort()).toEqual(["bbbbb", "ccccc"]);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("1 session directory");
			// The orphan directory is reported in the same line, never deleted.
			expect(logs[0]).toContain("orphan 1");
		} finally {
			fixture.cleanup();
		}
	});
});

describe("transcript retention service safety rules", { concurrent: false }, () => {
	it("keeps a transcript the runtime still owns", async () => {
		const fixture = createFixture({
			cards: [{ taskId: "ddddd", columnId: "trash" }],
			sessions: [{ taskId: "ddddd", state: "idle" }],
			sessionDirs: [{ name: "ddddd-1690000000000-owned" }],
		});
		try {
			const service = createTranscriptRetentionService({
				...workspaceScope(fixture.home),
				sessionsRootPath: () => fixture.sessionsRoot,
				loadRetentionDays: async () => 7,
				listRuntimeOwnedTaskIds: () => ["ddddd"],
				now: () => NOW,
			});

			const result = await withTemporaryHome(fixture.home, async () => await service.runScheduledPass());

			expect(result.removedSessionCount).toBe(0);
			expect(result.plan.kept.map((item) => item.reason)).toEqual(["runtime_owned"]);
			expect(existsSync(join(fixture.sessionsRoot, "ddddd-1690000000000-owned"))).toBe(true);
			expect(Object.keys(readSessionsFile(fixture.sessionsPath))).toEqual(["ddddd"]);
		} finally {
			fixture.cleanup();
		}
	});

	it("does nothing when retention is disabled", async () => {
		const fixture = createFixture({
			cards: [{ taskId: "aaaaa", columnId: "trash" }],
			sessions: [{ taskId: "aaaaa", state: "awaiting_review" }],
			sessionDirs: [{ name: "aaaaa-1690000000000-ancient" }],
		});
		try {
			const service = createTranscriptRetentionService({
				...workspaceScope(fixture.home),
				sessionsRootPath: () => fixture.sessionsRoot,
				loadRetentionDays: async () => 0,
				now: () => NOW,
			});

			const result = await withTemporaryHome(fixture.home, async () => await service.runScheduledPass());

			expect(result).toMatchObject({ removedSessionCount: 0, removedTaskCount: 0, reclaimedBytes: 0 });
			expect(result.plan.expiring).toEqual([]);
			expect(existsSync(join(fixture.sessionsRoot, "aaaaa-1690000000000-ancient"))).toBe(true);
			expect(Object.keys(readSessionsFile(fixture.sessionsPath))).toEqual(["aaaaa"]);
		} finally {
			fixture.cleanup();
		}
	});

	it("previews and clears only finished tasks, ignoring the age window", async () => {
		const fixture = createFixture({
			cards: [
				{ taskId: "eeeee", columnId: "trash" },
				{ taskId: "fffff", columnId: "review" },
				{ taskId: "ggggg", columnId: "in_progress" },
			],
			sessions: [
				{ taskId: "eeeee", state: "awaiting_review" },
				{ taskId: "fffff", state: "awaiting_review" },
				{ taskId: "ggggg", state: "running" },
			],
			sessionDirs: [
				{ name: "eeeee-1699990000000-recentdone", recent: true },
				{ name: "fffff-1690000000000-oldreview" },
				{ name: "ggggg-1690000000000-oldrunning" },
			],
		});
		try {
			const service = createTranscriptRetentionService({
				...workspaceScope(fixture.home),
				sessionsRootPath: () => fixture.sessionsRoot,
				// The manual clear must not consult the configured window at all.
				loadRetentionDays: async () => 365,
				now: () => NOW,
			});

			const preview = await withTemporaryHome(fixture.home, async () => await service.previewFinishedTranscripts());
			expect(preview.sessionCount).toBe(1);
			expect(preview.taskCount).toBe(1);
			expect(preview.totalBytes).toBeGreaterThan(0);
			// A preview never deletes anything.
			expect(existsSync(join(fixture.sessionsRoot, "eeeee-1699990000000-recentdone"))).toBe(true);

			const cleared = await withTemporaryHome(fixture.home, async () => await service.clearFinishedTranscripts());
			expect(cleared.ok).toBe(true);
			expect(cleared.removedSessionCount).toBe(1);
			expect(cleared.removedTaskCount).toBe(1);

			expect(existsSync(join(fixture.sessionsRoot, "eeeee-1699990000000-recentdone"))).toBe(false);
			expect(existsSync(join(fixture.sessionsRoot, "fffff-1690000000000-oldreview"))).toBe(true);
			expect(existsSync(join(fixture.sessionsRoot, "ggggg-1690000000000-oldrunning"))).toBe(true);
			expect(Object.keys(readSessionsFile(fixture.sessionsPath)).sort()).toEqual(["fffff", "ggggg"]);
		} finally {
			fixture.cleanup();
		}
	});
});

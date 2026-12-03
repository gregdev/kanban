// Prunes finished task transcripts, on purpose and on a schedule.
//
// `~/.cline/data/sessions` holds one directory per native Cline session and the
// per-workspace `sessions.json` keeps a summary entry for each of them. Neither
// was ever reclaimed, so they grew forever. This service joins the two views,
// asks the pure planner (`src/state/session-retention.ts`) what may go, deletes
// only those directories, and drops the summary entries whose transcripts are
// gone.
//
// Deliberate constraints:
// - Only Done-task transcripts are candidates. A card in backlog, In Progress or
//   Review keeps its transcript, and a session the runtime still owns (or that
//   is mid-turn) is never touched. Orphan directories are reported, not deleted.
// - Nothing here writes `board.json`: cards are the browser's file.
// - Directory trees are deleted *outside* the workspace lock so a slow disk can
//   never block a board save.
// - The pass runs off the request path (startup, then daily) and a failure is a
//   warning, never a startup failure.
import type { Dirent } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { resolveClineSdkDataDir } from "../cline-sdk/sdk-runtime-boundary";
import { loadGlobalRuntimeConfig } from "../config/runtime-config";
import type {
	RuntimeBoardData,
	RuntimeClearFinishedTranscriptsResponse,
	RuntimeFinishedTranscriptPreview,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { getTaskColumnId } from "../core/task-board-mutations";
import {
	describeSessionRetentionSkips,
	formatByteSize,
	mergeSessionRetentionTask,
	selectExpiredSessionDirs,
	selectPrunableSessionTaskIds,
	type SessionRetentionDirectoryEntry,
	type SessionRetentionPlan,
	type SessionRetentionTask,
	summarizeSessionRetentionPlan,
} from "../state/session-retention";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	loadWorkspaceSessionsById,
	pruneWorkspaceSessionsById,
	type PruneWorkspaceSessionsResult,
} from "../state/workspace-state";

/** How often the scheduled pass re-checks the disk. */
export const TRANSCRIPT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * Startup grace period. The server must answer requests before a sweep of the
 * disk starts, and startup auto-resume needs its sessions claimed first (a
 * claimed session is `runtime_owned`, which the planner never expires).
 */
export const TRANSCRIPT_RETENTION_STARTUP_DELAY_MS = 5_000;

export interface TranscriptRetentionWorkspace {
	workspaceId: string;
	workspacePath: string;
}

export interface TranscriptRetentionDependencies {
	/** Defaults to `~/.cline/data/sessions`, resolved from the Cline SDK data dir. */
	sessionsRootPath?: () => string;
	listWorkspaces?: () => Promise<TranscriptRetentionWorkspace[]>;
	loadBoard?: (workspaceId: string) => Promise<RuntimeBoardData>;
	loadSessions?: (workspaceId: string) => Promise<Record<string, RuntimeTaskSessionSummary>>;
	pruneSessions?: (workspaceId: string, taskIds: readonly string[]) => Promise<PruneWorkspaceSessionsResult>;
	/** Configured window in days; `0` means the scheduled pass has nothing to do. */
	loadRetentionDays?: () => Promise<number>;
	/**
	 * Task ids the runtime currently owns in memory across every workspace. Kept
	 * as a callback (not a snapshot) so a pass started before a session begins
	 * still sees it.
	 */
	listRuntimeOwnedTaskIds?: () => readonly string[];
	log?: (message: string) => void;
	warn?: (message: string) => void;
	now?: () => number;
}

export interface RunTranscriptRetentionResult {
	plan: SessionRetentionPlan;
	removedSessionCount: number;
	removedTaskCount: number;
	reclaimedBytes: number;
}

export interface TranscriptRetentionService {
	/** Settings preview: what "Clear finished task history" would delete now. */
	previewFinishedTranscripts: () => Promise<RuntimeFinishedTranscriptPreview>;
	/** Settings action: delete them. Same safety rules, no age window. */
	clearFinishedTranscripts: () => Promise<RuntimeClearFinishedTranscriptsResponse>;
	/** Scheduled pass using the configured retention window. */
	runScheduledPass: () => Promise<RunTranscriptRetentionResult>;
}

async function measureDirectoryBytes(path: string, depth = 0): Promise<number> {
	if (depth > 8) {
		return 0;
	}
	let dirents: Dirent[];
	try {
		dirents = await readdir(path, { withFileTypes: true });
	} catch {
		return 0;
	}
	let total = 0;
	for (const dirent of dirents) {
		const childPath = join(path, dirent.name);
		if (dirent.isDirectory()) {
			total += await measureDirectoryBytes(childPath, depth + 1);
			continue;
		}
		if (!dirent.isFile()) {
			continue;
		}
		try {
			total += (await stat(childPath)).size;
		} catch {
			// A file that disappeared mid-walk simply contributes nothing.
		}
	}
	return total;
}

/**
 * Every session directory under the SDK sessions root.
 *
 * A directory that cannot be stat'ed is reported with `modifiedAt: null`, which
 * the planner treats as "unreadable, keep it" rather than as age zero.
 */
async function readSessionDirectories(root: string): Promise<SessionRetentionDirectoryEntry[]> {
	let dirents: Dirent[];
	try {
		dirents = await readdir(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const entries: SessionRetentionDirectoryEntry[] = [];
	for (const dirent of dirents) {
		if (!dirent.isDirectory()) {
			continue;
		}
		const path = join(root, dirent.name);
		let modifiedAt: number | null = null;
		let sizeBytes = 0;
		try {
			modifiedAt = (await stat(path)).mtimeMs;
			sizeBytes = await measureDirectoryBytes(path);
		} catch {
			modifiedAt = null;
			sizeBytes = 0;
		}
		entries.push({ name: dirent.name, path, sizeBytes, modifiedAt });
	}
	return entries;
}

function newestActivity(summary: RuntimeTaskSessionSummary | undefined): number | null {
	if (!summary) {
		return null;
	}
	const candidates = [summary.updatedAt, summary.lastOutputAt, summary.startedAt, summary.lastHookAt];
	let newest: number | null = null;
	for (const candidate of candidates) {
		if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
			continue;
		}
		newest = newest === null ? candidate : Math.max(newest, candidate);
	}
	return newest;
}

interface ResolvedTranscriptRetentionDeps {
	sessionsRootPath: () => string;
	listWorkspaces: () => Promise<TranscriptRetentionWorkspace[]>;
	loadBoard: (workspaceId: string) => Promise<RuntimeBoardData>;
	loadSessions: (workspaceId: string) => Promise<Record<string, RuntimeTaskSessionSummary>>;
	pruneSessions: (workspaceId: string, taskIds: readonly string[]) => Promise<PruneWorkspaceSessionsResult>;
	loadRetentionDays: () => Promise<number>;
	listRuntimeOwnedTaskIds: () => readonly string[];
	log: (message: string) => void;
	warn: (message: string) => void;
	now: () => number;
}

function resolveDeps(deps: TranscriptRetentionDependencies): ResolvedTranscriptRetentionDeps {
	return {
		sessionsRootPath: deps.sessionsRootPath ?? (() => join(resolveClineSdkDataDir(), "sessions")),
		listWorkspaces:
			deps.listWorkspaces ??
			(async () =>
				(await listWorkspaceIndexEntries()).map((entry) => ({
					workspaceId: entry.workspaceId,
					workspacePath: entry.repoPath,
				}))),
		loadBoard: deps.loadBoard ?? loadWorkspaceBoardById,
		loadSessions: deps.loadSessions ?? loadWorkspaceSessionsById,
		pruneSessions: deps.pruneSessions ?? pruneWorkspaceSessionsById,
		loadRetentionDays:
			deps.loadRetentionDays ?? (async () => (await loadGlobalRuntimeConfig()).transcriptRetentionDays),
		listRuntimeOwnedTaskIds: deps.listRuntimeOwnedTaskIds ?? (() => []),
		log: deps.log ?? (() => {}),
		warn: deps.warn ?? (() => {}),
		now: deps.now ?? Date.now,
	};
}

/**
 * Task state across every workspace, keyed by task id.
 *
 * A session directory whose task id no board or session file claims is an orphan
 * and stays unmatched here. Workspace reads are isolated: one unreadable project
 * must not abort the pass for the others.
 */
async function loadTaskStates(
	deps: ResolvedTranscriptRetentionDeps,
	runtimeOwnedTaskIds: ReadonlySet<string>,
): Promise<{ tasks: Record<string, SessionRetentionTask>; workspaceTaskIds: Map<string, Set<string>> }> {
	const tasks: Record<string, SessionRetentionTask> = {};
	const workspaceTaskIds = new Map<string, Set<string>>();
	const merge = (taskId: string, next: SessionRetentionTask) => {
		tasks[taskId] = mergeSessionRetentionTask(tasks[taskId], next);
	};

	let workspaces: TranscriptRetentionWorkspace[];
	try {
		workspaces = await deps.listWorkspaces();
	} catch (error) {
		deps.warn(`Could not list workspaces for transcript retention. ${toErrorMessage(error)}`);
		return { tasks, workspaceTaskIds };
	}

	for (const workspace of workspaces) {
		const taskIds = new Set<string>();
		workspaceTaskIds.set(workspace.workspaceId, taskIds);
		const [board, sessions] = await Promise.all([
			deps.loadBoard(workspace.workspaceId).catch((error: unknown) => {
				deps.warn(`Could not read the board for ${workspace.workspacePath}. ${toErrorMessage(error)}`);
				return null;
			}),
			deps.loadSessions(workspace.workspaceId).catch((error: unknown) => {
				deps.warn(`Could not read sessions for ${workspace.workspacePath}. ${toErrorMessage(error)}`);
				return null;
			}),
		]);
		const sessionByTaskId = sessions ?? {};
		for (const [taskId, summary] of Object.entries(sessionByTaskId)) {
			taskIds.add(taskId);
			merge(taskId, {
				columnId: board ? getTaskColumnId(board, taskId) : null,
				state: summary.state,
				lastActivityAt: newestActivity(summary),
				runtimeOwned: runtimeOwnedTaskIds.has(taskId),
			});
		}
		for (const column of board?.columns ?? []) {
			for (const card of column.cards) {
				taskIds.add(card.id);
				const summary = sessionByTaskId[card.id];
				merge(card.id, {
					columnId: column.id,
					state: summary?.state ?? null,
					lastActivityAt: newestActivity(summary),
					runtimeOwned: runtimeOwnedTaskIds.has(card.id),
				});
			}
		}
	}

	return { tasks, workspaceTaskIds };
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface PlannedTranscripts {
	plan: SessionRetentionPlan;
	workspaceTaskIds: Map<string, Set<string>>;
}

async function planFinishedTranscripts(
	deps: ResolvedTranscriptRetentionDeps,
	options: { retentionDays: number; ignoreAge: boolean },
): Promise<PlannedTranscripts> {
	const runtimeOwnedTaskIds = new Set(deps.listRuntimeOwnedTaskIds());
	const { tasks, workspaceTaskIds } = await loadTaskStates(deps, runtimeOwnedTaskIds);
	const entries = await readSessionDirectories(deps.sessionsRootPath());
	const plan = selectExpiredSessionDirs({
		now: deps.now(),
		retentionDays: options.retentionDays,
		entries,
		tasks,
		ignoreAge: options.ignoreAge,
	});
	return { plan, workspaceTaskIds };
}

/**
 * Delete the planned directories, then drop the summary entries they leave
 * behind. Directories are removed first: if the delete fails the summary stays,
 * so the next pass sees the same candidate again instead of losing its trail.
 */
async function pruneFinishedTranscripts(
	deps: ResolvedTranscriptRetentionDeps,
	planned: PlannedTranscripts,
): Promise<RunTranscriptRetentionResult> {
	const removed: SessionRetentionPlan["expiring"] = [];
	let reclaimedBytes = 0;
	for (const item of planned.plan.expiring) {
		try {
			await rm(item.entry.path, { recursive: true, force: true });
			removed.push(item);
			reclaimedBytes += item.entry.sizeBytes;
		} catch (error) {
			deps.warn(`Could not delete session directory ${item.entry.path}. ${toErrorMessage(error)}`);
		}
	}

	const removedPlan: SessionRetentionPlan = { expiring: removed, kept: planned.plan.kept };
	const prunableTaskIds = selectPrunableSessionTaskIds(removedPlan);
	let removedTaskCount = 0;
	for (const [workspaceId, taskIds] of planned.workspaceTaskIds) {
		const scopedTaskIds = prunableTaskIds.filter((taskId) => taskIds.has(taskId));
		if (scopedTaskIds.length === 0) {
			continue;
		}
		try {
			const result = await deps.pruneSessions(workspaceId, scopedTaskIds);
			removedTaskCount += result.removedTaskIds.length;
		} catch (error) {
			deps.warn(`Could not prune session summaries for ${workspaceId}. ${toErrorMessage(error)}`);
		}
	}

	return {
		plan: removedPlan,
		removedSessionCount: removed.length,
		removedTaskCount,
		reclaimedBytes,
	};
}

function describePruneResult(label: string, result: RunTranscriptRetentionResult): string {
	const summary = summarizeSessionRetentionPlan(result.plan);
	const directories = result.removedSessionCount === 1 ? "directory" : "directories";
	const entries = result.removedTaskCount === 1 ? "entry" : "entries";
	// The kept reasons include orphans, so an unmatched directory is reported in
	// the same line instead of disappearing silently.
	return `${label}: ${result.removedSessionCount} session ${directories} (${formatByteSize(summary.expiringBytes)}), ${result.removedTaskCount} sessions.json ${entries}, ${summary.keptCount} kept${describeSessionRetentionSkips(result.plan)}`;
}

export function createTranscriptRetentionService(
	dependencies: TranscriptRetentionDependencies = {},
): TranscriptRetentionService {
	const deps = resolveDeps(dependencies);

	return {
		previewFinishedTranscripts: async (): Promise<RuntimeFinishedTranscriptPreview> => {
			// `ignoreAge` is what makes this "every finished transcript", which is
			// the clearest thing to show before a destructive confirmation.
			const planned = await planFinishedTranscripts(deps, { retentionDays: 0, ignoreAge: true });
			let totalBytes = 0;
			for (const item of planned.plan.expiring) {
				totalBytes += item.entry.sizeBytes;
			}
			const prunableTaskIds = selectPrunableSessionTaskIds(planned.plan);
			return {
				taskCount: prunableTaskIds.length,
				sessionCount: planned.plan.expiring.length,
				totalBytes,
			};
		},
		clearFinishedTranscripts: async (): Promise<RuntimeClearFinishedTranscriptsResponse> => {
			try {
				const planned = await planFinishedTranscripts(deps, { retentionDays: 0, ignoreAge: true });
				const result = await pruneFinishedTranscripts(deps, planned);
				if (result.removedSessionCount > 0) {
					deps.log(describePruneResult("Cleared finished task history", result));
				}
				return {
					ok: true,
					removedSessionCount: result.removedSessionCount,
					removedTaskCount: result.removedTaskCount,
					reclaimedBytes: result.reclaimedBytes,
				};
			} catch (error) {
				const message = toErrorMessage(error);
				deps.warn(`Could not clear finished task history. ${message}`);
				return {
					ok: false,
					removedSessionCount: 0,
					removedTaskCount: 0,
					reclaimedBytes: 0,
					error: message,
				};
			}
		},
		runScheduledPass: async (): Promise<RunTranscriptRetentionResult> => {
			let retentionDays = 0;
			try {
				retentionDays = await deps.loadRetentionDays();
			} catch (error) {
				deps.warn(`Could not read the transcript retention setting. ${toErrorMessage(error)}`);
			}
			if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
				return { plan: { expiring: [], kept: [] }, removedSessionCount: 0, removedTaskCount: 0, reclaimedBytes: 0 };
			}
			const planned = await planFinishedTranscripts(deps, { retentionDays, ignoreAge: false });
			const result = await pruneFinishedTranscripts(deps, planned);
			if (result.removedSessionCount > 0) {
				deps.log(
					describePruneResult(
						`Pruned finished task transcripts older than ${retentionDays} day${retentionDays === 1 ? "" : "s"}`,
						result,
					),
				);
			}
			return result;
		},
	};
}

export interface StartTranscriptRetentionScheduleInput {
	service: TranscriptRetentionService;
	intervalMs?: number;
	startupDelayMs?: number;
	warn?: (message: string) => void;
}

/**
 * Runs one pass shortly after startup and then once a day.
 *
 * The first pass is delayed on purpose: the server has to answer requests first,
 * and startup auto-resume claims its sessions during that window, which is what
 * makes them `runtime_owned` (never expirable). Both timers are unref'd so a
 * short-lived process is not held open by retention. Returns an idempotent stop
 * function.
 */
export function startTranscriptRetentionSchedule(input: StartTranscriptRetentionScheduleInput): () => void {
	let stopped = false;
	let interval: NodeJS.Timeout | null = null;
	const run = () => {
		if (stopped) {
			return;
		}
		void input.service.runScheduledPass().catch((error: unknown) => {
			input.warn?.(`Transcript retention pass failed. ${toErrorMessage(error)}`);
		});
	};
	const startupTimer = setTimeout(() => {
		if (stopped) {
			return;
		}
		run();
		interval = setInterval(run, input.intervalMs ?? TRANSCRIPT_RETENTION_INTERVAL_MS);
		interval.unref?.();
	}, input.startupDelayMs ?? TRANSCRIPT_RETENTION_STARTUP_DELAY_MS);
	startupTimer.unref?.();

	return () => {
		if (stopped) {
			return;
		}
		stopped = true;
		clearTimeout(startupTimer);
		if (interval) {
			clearInterval(interval);
			interval = null;
		}
	};
}

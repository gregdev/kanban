// Pure planning for Cline task transcript retention.
//
// Nothing ever pruned `~/.cline/data/sessions`, so one directory per session
// accumulated forever and the per-workspace `sessions.json` grew with it. The
// plan is a *decision* over two lists - the task state the runtime knows and the
// directory listing on disk - and it lives here, away from the filesystem code,
// so every safety rule can be unit tested without a temp home.
//
// The rules, in evaluation order (first match wins):
//
// 1. `retention_disabled` - the window is `0` ("keep forever") and the caller is
//    not running the manual clear, which deliberately ignores the window.
// 2. `unreadable` - the directory could not be stat'ed. Nothing is deleted on a
//    guess.
// 3. `orphan` - the directory name does not match a known task. Home-agent chat
//    sessions and leftovers from deleted task ids land here, so they are
//    reported, never deleted.
// 4. `not_done` - the card is not in Done. Backlog, In Progress and Review
//    transcripts are always kept: a Review card is the auto-review commit turn,
//    and a backlog card can be started again.
// 5. `no_session_record` - there is no persisted summary to prove the session is
//    at rest. A session directory can exist before its first `sessions.json`
//    write, so this is the safe answer.
// 6. `live_session` - the summary says `running`. `@clinebot/core` has no
//    pre-run state, so `running` is the only live state to protect.
// 7. `runtime_owned` - the runtime holds a live session for the task even if the
//    persisted summary has not caught up yet.
// 8. `recent` - inside the retention window.
//
// Only what survives all of those is `expiring`.
import type { RuntimeBoardColumnId, RuntimeTaskSessionState } from "../core/api-contract";

export const SESSION_RETENTION_DAY_MS = 24 * 60 * 60 * 1000;

/** Why a session directory was kept. */
export type SessionRetentionSkipReason =
	| "retention_disabled"
	| "unreadable"
	| "orphan"
	| "not_done"
	| "no_session_record"
	| "live_session"
	| "runtime_owned"
	| "recent";

/** One directory under the SDK sessions root, as the filesystem layer sees it. */
export interface SessionRetentionDirectoryEntry {
	/** Directory name, e.g. `<taskId>-<timestamp>-<random>`. */
	name: string;
	/** Absolute directory path. */
	path: string;
	/** Total bytes on disk; `0` when it could not be measured. */
	sizeBytes: number;
	/** Last-modified time in ms, or `null` when the directory could not be read. */
	modifiedAt: number | null;
}

/**
 * What the runtime knows about one task, merged across every workspace that
 * mentions it (a task id is random, but two projects could still collide, so a
 * conflict always resolves towards keeping the transcript).
 */
export interface SessionRetentionTask {
	/** Column of the task's card, or `null` when no card holds it. */
	columnId: RuntimeBoardColumnId | null;
	/** Persisted session summary state, or `null` when there is no summary. */
	state: RuntimeTaskSessionState | null;
	/** Newest known activity from the summary (ms), or `null` when unknown. */
	lastActivityAt: number | null;
	/** True when the runtime currently owns a live session for this task. */
	runtimeOwned: boolean;
}

export interface SelectExpiredSessionDirsInput {
	now: number;
	/**
	 * Retention window in days. `0` (or anything not a positive finite number)
	 * means "keep forever" unless `ignoreAge` is set.
	 */
	retentionDays: number;
	/** On-disk session directories. */
	entries: readonly SessionRetentionDirectoryEntry[];
	/** Task state by task id. Missing task ids are treated as orphans. */
	tasks?: Readonly<Record<string, SessionRetentionTask>>;
	/**
	 * Ignore the age window and treat every otherwise-eligible session as
	 * expired. This is the manual "Clear finished task history" action: it must
	 * still respect Done, liveness and ownership, but it is not gated on age.
	 */
	ignoreAge?: boolean;
}

export interface SessionRetentionDecision {
	entry: SessionRetentionDirectoryEntry;
	/** Matched task id, or `null` for a directory no task claims. */
	taskId: string | null;
	/** Activity timestamp the decision used (ms), or `null` when unknown. */
	lastActivityAt: number | null;
}

export interface ExpiringSessionDirectory extends SessionRetentionDecision {
	taskId: string;
	lastActivityAt: number;
}

export interface KeptSessionDirectory extends SessionRetentionDecision {
	reason: SessionRetentionSkipReason;
}

export interface SessionRetentionPlan {
	expiring: ExpiringSessionDirectory[];
	kept: KeptSessionDirectory[];
}

/**
 * Resolve the task a session directory belongs to.
 *
 * Session ids are minted as `<taskId>-<timestamp>-<random>`, and the SDK's own
 * `clearTaskSessions` matches them by that same prefix, so retention uses it
 * too. The longest match wins so a task id can never shadow a longer one.
 * Windows-invalid characters are replaced with `_` when the id is minted, which
 * only affects synthetic ids such as home-agent sessions; those never match a
 * task here and are therefore reported as orphans instead of deleted.
 */
export function matchSessionDirectoryTaskId(name: string, taskIds: Iterable<string>): string | null {
	let best: string | null = null;
	for (const taskId of taskIds) {
		if (!taskId) {
			continue;
		}
		if (name !== taskId && !name.startsWith(`${taskId}-`)) {
			continue;
		}
		if (best === null || taskId.length > best.length) {
			best = taskId;
		}
	}
	return best;
}

function resolveRetentionWindowMs(retentionDays: number): number | null {
	if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
		return null;
	}
	return retentionDays * SESSION_RETENTION_DAY_MS;
}

/**
 * A session is expirable only when its task is Done, at rest, and older than the
 * window. Everything else is kept and tagged with the reason, so the runtime can
 * log what it deliberately left alone.
 */
export function selectExpiredSessionDirs(input: SelectExpiredSessionDirsInput): SessionRetentionPlan {
	const ignoreAge = input.ignoreAge === true;
	const windowMs = ignoreAge ? null : resolveRetentionWindowMs(input.retentionDays);
	const tasks = input.tasks ?? {};
	const taskIds = Object.keys(tasks);
	const expiring: ExpiringSessionDirectory[] = [];
	const kept: KeptSessionDirectory[] = [];

	for (const entry of input.entries) {
		const taskId = matchSessionDirectoryTaskId(entry.name, taskIds);
		const task = taskId ? tasks[taskId] : undefined;
		const summaryActivity = task?.lastActivityAt ?? null;
		const lastActivityAt =
			entry.modifiedAt === null
				? summaryActivity
				: summaryActivity === null
					? entry.modifiedAt
					: Math.max(entry.modifiedAt, summaryActivity);
		const decision: SessionRetentionDecision = { entry, taskId, lastActivityAt };

		// `retentionDays = 0` is the documented "keep forever" default; only the
		// manual clear opts out of the age window entirely.
		if (!ignoreAge && windowMs === null) {
			kept.push({ ...decision, reason: "retention_disabled" });
			continue;
		}
		if (entry.modifiedAt === null) {
			kept.push({ ...decision, reason: "unreadable" });
			continue;
		}
		if (!taskId || !task) {
			kept.push({ ...decision, reason: "orphan" });
			continue;
		}
		if (task.columnId !== "trash") {
			kept.push({ ...decision, reason: "not_done" });
			continue;
		}
		if (task.state === null) {
			kept.push({ ...decision, reason: "no_session_record" });
			continue;
		}
		if (task.state === "running") {
			kept.push({ ...decision, reason: "live_session" });
			continue;
		}
		if (task.runtimeOwned) {
			kept.push({ ...decision, reason: "runtime_owned" });
			continue;
		}
		if (windowMs !== null && (lastActivityAt === null || input.now - lastActivityAt < windowMs)) {
			kept.push({ ...decision, reason: "recent" });
			continue;
		}
		expiring.push({ ...decision, taskId, lastActivityAt: lastActivityAt ?? input.now });
	}

	return { expiring, kept };
}

/**
 * Merge one task's view from another workspace. Conflicts keep the transcript:
 * any non-Done column wins, a live state wins, and runtime ownership is sticky.
 */
export function mergeSessionRetentionTask(
	current: SessionRetentionTask | undefined,
	next: SessionRetentionTask,
): SessionRetentionTask {
	if (!current) {
		return next;
	}
	return {
		columnId: current.columnId === "trash" ? next.columnId : current.columnId,
		state: current.state === "running" || next.state === "running" ? "running" : (current.state ?? next.state),
		lastActivityAt:
			current.lastActivityAt === null
				? next.lastActivityAt
				: next.lastActivityAt === null
					? current.lastActivityAt
					: Math.max(current.lastActivityAt, next.lastActivityAt),
		runtimeOwned: current.runtimeOwned || next.runtimeOwned,
	};
}

/**
 * Tasks whose every session directory is expiring, so their `sessions.json`
 * entry can go too. A task with any surviving directory keeps its summary, which
 * is what keeps a partially pruned task readable.
 */
export function selectPrunableSessionTaskIds(plan: SessionRetentionPlan): string[] {
	const expiringTaskIds = new Set(plan.expiring.map((item) => item.taskId));
	for (const kept of plan.kept) {
		if (kept.taskId) {
			expiringTaskIds.delete(kept.taskId);
		}
	}
	return [...expiringTaskIds];
}

export interface SessionRetentionPlanSummary {
	expiringCount: number;
	expiringBytes: number;
	/** Tasks whose summary entry will also be dropped. */
	prunableTaskCount: number;
	keptCount: number;
	orphanCount: number;
}

export function summarizeSessionRetentionPlan(plan: SessionRetentionPlan): SessionRetentionPlanSummary {
	let expiringBytes = 0;
	for (const item of plan.expiring) {
		expiringBytes += item.entry.sizeBytes;
	}
	return {
		expiringCount: plan.expiring.length,
		expiringBytes,
		prunableTaskCount: selectPrunableSessionTaskIds(plan).length,
		keptCount: plan.kept.length,
		orphanCount: plan.kept.filter((item) => item.reason === "orphan").length,
	};
}

/**
 * Why sessions were kept, as ` (not_done 2, orphan 1)`, or `""` when nothing was
 * kept. This is how orphans get *reported* instead of silently ignored.
 */
export function describeSessionRetentionSkips(plan: SessionRetentionPlan): string {
	const skippedByReason = new Map<SessionRetentionSkipReason, number>();
	for (const item of plan.kept) {
		skippedByReason.set(item.reason, (skippedByReason.get(item.reason) ?? 0) + 1);
	}
	if (skippedByReason.size === 0) {
		return "";
	}
	const detail = [...skippedByReason.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([reason, count]) => `${reason} ${count}`)
		.join(", ");
	return ` (${detail})`;
}

/** One line for the runtime log, e.g. `12 transcripts (34.2 MB), 3 skipped (not_done 2, recent 1)`. */
export function describeSessionRetentionPlan(plan: SessionRetentionPlan): string {
	const summary = summarizeSessionRetentionPlan(plan);
	const noun = summary.expiringCount === 1 ? "transcript" : "transcripts";
	return `${summary.expiringCount} ${noun} (${formatByteSize(summary.expiringBytes)}), ${summary.keptCount} skipped${describeSessionRetentionSkips(plan)}`;
}

/** Compact byte size for log lines and the settings preview. */
export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "0 B";
	}
	if (bytes < 1024) {
		return `${Math.round(bytes)} B`;
	}
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex += 1;
	}
	return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

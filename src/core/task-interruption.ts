// Provenance and human-readable wording for a session the runtime left behind.
//
// The board must never treat "the runtime went away" as "the task finished":
// the worktree is kept (it may hold the only copy of the work) and the card
// stays in the column it was in. Everything user-facing about that decision is
// derived from `RuntimeTaskSessionInterruption` here, so the startup log line,
// the card badge, and the notification body cannot drift.
import type {
	RuntimeTaskSessionInterruption,
	RuntimeTaskSessionInterruptionCause,
	RuntimeTaskSessionState,
} from "./api-contract";

export const TASK_SESSION_INTERRUPTION_CAUSE_DESCRIPTION: Record<RuntimeTaskSessionInterruptionCause, string> = {
	// Startup reconciliation cannot distinguish a crash from a graceful restart
	// or a host reboot - all of them leave the same phantom `running` summary.
	runtime_restart: "the Kanban runtime stopped while this task was running (crash, restart, or machine shutdown)",
	runtime_shutdown: "the Kanban runtime shut down while this task was running",
};

export interface CreateTaskSessionInterruptionInput {
	cause: RuntimeTaskSessionInterruptionCause;
	previousState: RuntimeTaskSessionState;
	worktreeRetained: boolean;
	interruptedAt: number;
}

export function createTaskSessionInterruption(
	input: CreateTaskSessionInterruptionInput,
): RuntimeTaskSessionInterruption {
	return {
		cause: input.cause,
		previousState: input.previousState,
		worktreeRetained: input.worktreeRetained,
		interruptedAt: input.interruptedAt,
	};
}

/** True when this summary carries evidence that the runtime interrupted it. */
export function hasTaskSessionInterruption(
	summary: { interruption?: RuntimeTaskSessionInterruption | null } | null | undefined,
): summary is { interruption: RuntimeTaskSessionInterruption } {
	return Boolean(summary?.interruption);
}

/**
 * Why it stopped and what happened to the worktree, without a timestamp.
 *
 * Callers that show a specific moment (the card tooltip) prepend their own
 * localised time; the startup log keeps the sentence as-is plus a path.
 */
export function describeTaskSessionInterruptionCause(interruption: RuntimeTaskSessionInterruption): string {
	return (
		TASK_SESSION_INTERRUPTION_CAUSE_DESCRIPTION[interruption.cause] ??
		TASK_SESSION_INTERRUPTION_CAUSE_DESCRIPTION.runtime_restart
	);
}

export function describeTaskSessionInterruptionRetention(interruption: RuntimeTaskSessionInterruption): string {
	return interruption.worktreeRetained
		? "Its worktree was kept so any uncommitted work can still be recovered."
		: "No worktree was found on disk for this task.";
}

/** Standalone sentence for callers that have no place to show a timestamp. */
export function describeTaskSessionInterruption(interruption: RuntimeTaskSessionInterruption): string {
	return `Interrupted: ${describeTaskSessionInterruptionCause(interruption)}. ${describeTaskSessionInterruptionRetention(
		interruption,
	)}`;
}

export interface InterruptedTaskLogReport {
	taskId: string;
	agentId: string | null;
	interruption: RuntimeTaskSessionInterruption;
	/** On-disk worktree for the task, when it could be resolved. */
	worktree: { path: string; retained: boolean } | null;
	/** Column the card stayed in, as the board labels it ("Review"). */
	columnLabel: string;
}

/**
 * The single log line per interrupted task.
 *
 * Startup reconciliation used to rewrite the board silently, which is how a
 * restart could move a card to Done (and take its worktree with it) without
 * anyone noticing. This line says what happened, where the card stayed, and
 * whether the work is still on disk.
 */
export function describeInterruptedTaskForLog(report: InterruptedTaskLogReport): string {
	const causeDescription =
		TASK_SESSION_INTERRUPTION_CAUSE_DESCRIPTION[report.interruption.cause] ??
		TASK_SESSION_INTERRUPTION_CAUSE_DESCRIPTION.runtime_restart;
	const worktreeReport = report.worktree?.retained
		? `worktree kept at ${report.worktree.path}`
		: report.worktree
			? `no worktree on disk at ${report.worktree.path}`
			: "worktree state unknown";
	return `Interrupted task "${report.taskId}" (${report.agentId ?? "unknown agent"}) in ${report.columnLabel}: ${causeDescription}; ${worktreeReport}. The card stays where it was; resume it from the card or move it to Done once the work is safe.`;
}

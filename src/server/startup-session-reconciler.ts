// Startup reconciliation for task sessions persisted in workspace state.
//
// A crash, hard kill, power loss, or WSL/VM restart leaves `running` session
// summaries on disk even though no process survives. This module turns those
// phantom sessions into `interrupted` summaries and persists them so the board,
// the CLI, and `kanban task list` agree before any browser connects.
//
// Interruption is NOT completion. The card stays in the column it was in, and
// the task worktree is deliberately left on disk: a commit turn killed
// mid-flight may hold the only copy of the work. Moving the card to Done used
// to be considered safe because Done offers restore-from-trash, but that move
// also ran the Done cleanup, which deleted the worktree - so a restart could
// destroy work that never reached the base ref. Done is now reached only by the
// user, or by the evidence-based completion rule in the auto-review reconciler.
//
// Every reconciled summary carries a `RuntimeTaskSessionInterruption` record:
// when it happened, what ended it, and whether the worktree was retained. That
// record is what the card badge, the tooltip, and the startup log line read.

import type {
	RuntimeBoardData,
	RuntimeTaskSessionInterruptionCause,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { createTaskSessionInterruption } from "../core/task-interruption";
import { applySessionColumnsToBoard, type SessionColumnCorrection } from "../core/task-session-column";
import { mutateWorkspaceState } from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { type RetainedTaskWorktree, listRetainedTaskWorktrees } from "../workspace/retained-task-worktrees";
import { getTaskWorktreePresence } from "../workspace/task-worktree";

/** Worktree retention for one reconciled task, reported to the caller to log. */
export interface ReconciledTaskWorktree {
	taskId: string;
	/** Absolute path the task worktree would live at. */
	path: string;
	/** True when the worktree is still on disk (interrupted work is kept). */
	retained: boolean;
}

export interface ReconcileStartupWorkspaceSessionsInput {
	workspacePath: string;
	/**
	 * Persisted board. Used to find Done cards whose worktree was deliberately
	 * kept by `keepTaskWorktreesOnDone`; that scan must not depend on a session
	 * having been interrupted, so it runs even when nothing was reconciled.
	 */
	board: RuntimeBoardData;
	terminalManager: TerminalSessionManager;
	/**
	 * Sessions loaded from workspace state. Native Cline summaries are reconciled
	 * from this snapshot instead of through the terminal manager, because their
	 * live owner is the Cline session service, not a PTY.
	 */
	persistedSessions: Record<string, RuntimeTaskSessionSummary>;
	/**
	 * Resolves the on-disk worktree for a task. Injected so tests can describe
	 * retention without creating real worktrees.
	 */
	resolveTaskWorktree?: (input: { workspacePath: string; taskId: string }) => Promise<{
		path: string;
		exists: boolean;
	}>;
	now?: () => number;
}

export interface ReconcileStartupWorkspaceSessionsResult {
	/** Summaries that were persisted as active (running) and are now interrupted. */
	reconciledSummaries: RuntimeTaskSessionSummary[];
	/** Worktree retention per reconciled task, so callers can report it. */
	reconciledWorktrees: ReconciledTaskWorktree[];
	/**
	 * Cards whose column contradicted a still-live session and were moved to the
	 * column that session implies. Legacy row repair: before this existed, a card
	 * could sit in backlog forever while its session was `running` or
	 * `awaiting_review`.
	 */
	boardColumnCorrections: SessionColumnCorrection[];
	/**
	 * Done cards whose worktree was kept by `keepTaskWorktreesOnDone`. Never
	 * deleted here - the count only makes the disk usage visible.
	 */
	retainedTaskWorktrees: RetainedTaskWorktree[];
	/** Convenience count for the one startup log line. */
	retainedWorktreeCount: number;
	/** Whether the reconciled session state was written back to disk. */
	persisted: boolean;
}

async function defaultResolveTaskWorktree(input: { workspacePath: string; taskId: string }): Promise<{
	path: string;
	exists: boolean;
}> {
	return await getTaskWorktreePresence({
		repoPath: input.workspacePath,
		taskId: input.taskId,
	});
}

// Cline resumability is deliberately not decided here. Every persisted active
// Cline session becomes interrupted, and `ClineTaskSessionService` later asks
// `readPersistedTaskSession` before claiming it can resume (see
// reconcileInterruptedTaskSession / isTaskSessionResumable).
function reconcilePersistedClineSessions(
	persistedSessions: Record<string, RuntimeTaskSessionSummary>,
	terminalReconciledTaskIds: Set<string>,
): RuntimeTaskSessionSummary[] {
	const reconciled: RuntimeTaskSessionSummary[] = [];
	for (const [taskId, summary] of Object.entries(persistedSessions)) {
		if (terminalReconciledTaskIds.has(taskId) || summary.state !== "running" || summary.agentId !== "cline") {
			continue;
		}
		// Keep the persisted `running` state: the interrupt step needs it to
		// record what the session was doing before the runtime died.
		reconciled.push({ ...summary, taskId });
	}
	return reconciled;
}

async function markReconciledSummariesInterrupted(
	input: ReconcileStartupWorkspaceSessionsInput,
	candidates: RuntimeTaskSessionSummary[],
	options: { cause: RuntimeTaskSessionInterruptionCause; now: () => number },
): Promise<{ summaries: RuntimeTaskSessionSummary[]; worktrees: ReconciledTaskWorktree[] }> {
	const resolveTaskWorktree = input.resolveTaskWorktree ?? defaultResolveTaskWorktree;
	const reconciledAt = options.now();
	const summaries: RuntimeTaskSessionSummary[] = [];
	const worktrees: ReconciledTaskWorktree[] = [];
	for (const summary of candidates) {
		// A probe failure must not block reconciliation; treat it as "unknown
		// retention" and let the card say the worktree could not be found.
		const worktree = await resolveTaskWorktree({
			workspacePath: input.workspacePath,
			taskId: summary.taskId,
		}).catch(() => null);
		if (worktree) {
			worktrees.push({
				taskId: summary.taskId,
				path: worktree.path,
				retained: worktree.exists,
			});
		}
		summaries.push({
			...summary,
			state: "interrupted",
			reviewReason: "interrupted",
			pid: null,
			updatedAt: reconciledAt,
			interruption: createTaskSessionInterruption({
				cause: options.cause,
				// `reconcileStaleSessions()` already flipped the manager's summary
				// to `interrupted`, so read what the session was doing from the
				// persisted snapshot instead.
				previousState: input.persistedSessions[summary.taskId]?.state === "running" ? "running" : summary.state,
				worktreeRetained: worktree?.exists ?? false,
				interruptedAt: reconciledAt,
			}),
		});
	}
	return { summaries, worktrees };
}

export async function reconcileStartupWorkspaceSessions(
	input: ReconcileStartupWorkspaceSessionsInput,
): Promise<ReconcileStartupWorkspaceSessionsResult> {
	const terminalReconciled = input.terminalManager.reconcileStaleSessions();
	const clineReconciled = reconcilePersistedClineSessions(
		input.persistedSessions,
		new Set(terminalReconciled.map((summary) => summary.taskId)),
	);
	const candidates = [...terminalReconciled, ...clineReconciled];
	const { summaries: reconciledSummaries, worktrees } =
		candidates.length === 0
			? { summaries: [] as RuntimeTaskSessionSummary[], worktrees: [] as ReconciledTaskWorktree[] }
			: await markReconciledSummariesInterrupted(input, candidates, {
					cause: "runtime_restart",
					now: input.now ?? Date.now,
				});
	// Retained worktrees are not tied to a session: a Done card whose worktree was
	// kept has no session at all. Scan unconditionally, and fail safe so a
	// directory probe can never block startup.
	const retainedTaskWorktrees = await listRetainedTaskWorktrees({
		repoPath: input.workspacePath,
		board: input.board,
	}).catch((): RetainedTaskWorktree[] => []);
	const retainedWorktreeCount = retainedTaskWorktrees.length;

	const mutation = await mutateWorkspaceState<SessionColumnCorrection[]>(input.workspacePath, (state) => {
		const nextSessions = {
			...state.sessions,
		};
		for (const summary of reconciledSummaries) {
			nextSessions[summary.taskId] = summary;
		}
		// Compare the board against the *post-reconcile* sessions: a session that
		// just became `interrupted` pins no column, so its card keeps the column the
		// user left it in. Only a still-live or awaiting-review session pins one.
		const pinned = applySessionColumnsToBoard(state.board, nextSessions);
		if (reconciledSummaries.length === 0 && pinned.corrections.length === 0) {
			return { board: state.board, value: [], save: false };
		}
		return {
			board: pinned.board,
			sessions: nextSessions,
			value: pinned.corrections,
		};
	});

	return {
		reconciledSummaries,
		reconciledWorktrees: worktrees,
		boardColumnCorrections: mutation.value,
		retainedTaskWorktrees,
		retainedWorktreeCount,
		persisted: mutation.saved,
	};
}

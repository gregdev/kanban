// Records the real cause of a "worktree is gone" failure in the runtime
// journal.
//
// The model gets a per-tool message (see cline-worktree-diagnosis), but the
// journal needs one line with the task id, worktree path and error code - and it
// must not repeat for every retry inside the same turn. `beforeRun` is the
// per-turn seam: a retry loop inside one turn logs once, and a later turn that
// hits the same failure logs again.
import type { MissingWorktreeDiagnosis } from "./cline-worktree-diagnosis";
import type { AgentHooks } from "./sdk-runtime-boundary";

export interface WorktreeFailureLog {
	/** Starts a new agent turn, so the next worktree failure is logged again. */
	beginTurn(): void;
	/** Logs at most once per turn. */
	record(diagnosis: MissingWorktreeDiagnosis): void;
}

export interface CreateClineWorktreeFailureLogOptions {
	taskId: string;
	/** Test seam; the runtime journal is the default destination. */
	log?: (message: string) => void;
}

export function describeWorktreeFailureForLog(input: { taskId: string; diagnosis: MissingWorktreeDiagnosis }): string {
	return (
		`Task ${input.taskId}: ${input.diagnosis.detail} failed because worktree ${input.diagnosis.worktreePath} is gone ` +
		`(${input.diagnosis.code}). The agent was told to re-create the worktree instead of retrying.`
	);
}

function logToRuntimeJournal(message: string): void {
	// The runtime is a CLI process, so stderr is what the journal captures.
	// `process.stderr.write` (not `console.warn`) keeps this working in modules
	// where the lint config forbids direct console use, while landing on the
	// same stream the `[kanban]` warnings from src/cli.ts use.
	process.stderr.write(`[kanban] ${message}\n`);
}

export function createClineWorktreeFailureLog(options: CreateClineWorktreeFailureLogOptions): WorktreeFailureLog {
	const log = options.log ?? logToRuntimeJournal;
	let loggedThisTurn = false;
	return {
		beginTurn(): void {
			loggedThisTurn = false;
		},
		record(diagnosis: MissingWorktreeDiagnosis): void {
			if (loggedThisTurn) {
				return;
			}
			loggedThisTurn = true;
			log(describeWorktreeFailureForLog({ taskId: options.taskId, diagnosis }));
		},
	};
}

export function createClineWorktreeFailureLogHooks(failureLog: WorktreeFailureLog): AgentHooks {
	return {
		beforeRun: () => {
			failureLog.beginTurn();
		},
	};
}

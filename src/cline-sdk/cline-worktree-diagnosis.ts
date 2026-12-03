// Explains the misleading ENOENT a native Cline session sees once its task
// worktree has disappeared.
//
// Node reports a deleted process working directory as ENOENT on the *command*
// path, so spawning the shell inside a removed worktree fails with
// `spawn /bin/bash ENOENT` even though /bin/bash exists. A model reading that
// message concludes the shell executor is dead and stops working, which is what
// happened in the session that motivated this helper: `pwd`, `echo` and
// `git --version` all "failed" the same way, reads of `.git`, `package.json`
// and `AGENTS.md` inside the worktree failed with ENOENT, and the agent then
// reported that no work was possible.
import { statSync } from "node:fs";
import { resolve } from "node:path";

/** The only error code that can mean "the session cwd is gone". */
const MISSING_PATH_ERROR_CODE = "ENOENT";

// `@clinebot/core`'s bash executor replaces the spawn error with a plain
// `Error("Failed to execute command: " + message)`, so `code`, `path` and
// `syscall` are gone by the time Kanban sees it. Match only the spawn
// signature, never arbitrary stderr: a command that prints ENOENT itself and
// exits non-zero must keep its normal output.
const SPAWN_ENOENT_PATTERN = /\bspawn\b[^\n]*\bENOENT\b/u;

const MAX_CAUSE_DEPTH = 3;

interface ErrorRecord {
	code?: unknown;
	message?: unknown;
	cause?: unknown;
}

function readErrorRecord(value: unknown): ErrorRecord | null {
	return typeof value === "object" && value !== null ? (value as ErrorRecord) : null;
}

function readFailureMessage(error: unknown): string {
	if (typeof error === "string") {
		return error;
	}
	const message = readErrorRecord(error)?.message;
	return typeof message === "string" ? message : "";
}

/**
 * True when a failure means "a path does not exist".
 *
 * Filesystem errors keep `code` (and often `path`/`syscall`), so `ENOENT` on the
 * error or anywhere in its `cause` chain is enough. The SDK's bash executor
 * drops that metadata, so its re-wrapped `spawn <executable> ENOENT` message is
 * the fallback signal.
 */
export function isMissingPathFailure(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
		const record = readErrorRecord(current);
		if (!record) {
			break;
		}
		if (record.code === MISSING_PATH_ERROR_CODE) {
			return true;
		}
		current = record.cause;
	}
	return SPAWN_ENOENT_PATTERN.test(readFailureMessage(error));
}

export interface MissingWorktreeDiagnosis {
	/** Actionable text shown to the model instead of the raw ENOENT. */
	message: string;
	/** What failed, in sentence form (`Command execution`, `Reading <path>`). */
	detail: string;
	/** Worktree path the session was started in. */
	worktreePath: string;
	/** Error code that triggered the diagnosis. */
	code: string;
}

export interface DiagnoseMissingWorktreeFailureInput {
	error: unknown;
	/** Session working directory: the task worktree Kanban created. */
	cwd: string;
	/** What failed, in sentence form (`Command execution`, `Reading <path>`). */
	detail: string;
	/** Existence probe; injectable so the decision stays testable and pure. */
	directoryExists?: (path: string) => boolean;
}

/**
 * Builds the wording shared by the model-facing error and the runtime journal.
 * Keep this the single source of truth so the two cannot drift.
 */
export function buildMissingWorktreeMessage(input: { detail: string; worktreePath: string }): string {
	return (
		`${input.detail} failed because this task's worktree ${input.worktreePath} no longer exists. ` +
		"A deleted working directory is reported as ENOENT on the command or file path, so the shell and the binaries are fine - the directory is gone. " +
		"Likely causes: the card was moved to Done and its worktree was cleaned up; the task was restored or resumed in a different worktree; the worktree was removed manually. " +
		"Next step: stop retrying commands here and ask the user to re-create this task's worktree (resuming the task does that) or restore the task, then retry."
	);
}

function isDirectoryPresent(path: string): boolean {
	try {
		// statSync follows symlinks, so a worktree symlink whose target was
		// deleted counts as missing too.
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function resolveSessionCwd(cwd: string): string {
	try {
		return resolve(cwd);
	} catch {
		// `process.cwd()` throws when the runtime's own directory was deleted, so
		// fall back to the path the session was configured with.
		return cwd;
	}
}

/**
 * Turns a filesystem/command failure inside a deleted worktree into an
 * actionable explanation, or `null` when the original error must be kept.
 *
 * A diagnosis needs both halves: the failure is ENOENT *and* the session cwd is
 * gone. ENOENT while the cwd still exists is a genuinely missing binary or
 * file, and blaming the worktree would be wrong.
 */
export function diagnoseMissingWorktreeFailure(
	input: DiagnoseMissingWorktreeFailureInput,
): MissingWorktreeDiagnosis | null {
	if (input.cwd.trim().length === 0) {
		return null;
	}
	if (!isMissingPathFailure(input.error)) {
		return null;
	}
	const worktreePath = resolveSessionCwd(input.cwd);
	const directoryExists = input.directoryExists ?? isDirectoryPresent;
	if (directoryExists(worktreePath)) {
		return null;
	}
	return {
		message: buildMissingWorktreeMessage({ detail: input.detail, worktreePath }),
		detail: input.detail,
		worktreePath,
		code: MISSING_PATH_ERROR_CODE,
	};
}

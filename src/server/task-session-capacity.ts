// Global task-session capacity.
//
// Every agent session costs CPU, memory, and model tokens on one shared
// machine, so Kanban lets the user cap how many run at once. The cap is global
// (across all workspaces) and `0` means unlimited, which is the default.
//
// The arithmetic lives here as a pure function so it can be unit tested without
// spawning anything. `startWorkspaceTaskSession` is the only caller that
// enforces it: the UI start action, CLI `task start`, linked-task auto-start,
// and startup auto-resume all funnel through that one function.
//
// A restart of a task that already occupies a slot is deliberately allowed: the
// requested task is excluded from the count, so replacing a running session
// never needs a second slot and never double-counts itself.
import type { RuntimeTaskSessionCapacity } from "../core/api-contract";

/** Machine-readable reason carried by a capacity refusal in CLI output. */
export const TASK_SESSION_CAPACITY_REASON = "session_capacity_exceeded";

export interface EvaluateTaskSessionCapacityInput {
	/** Task ids with a live, running agent session (every workspace). */
	runningSessionIds: Iterable<string>;
	/**
	 * Task ids whose session is being started right now. In-flight starts count
	 * against the cap even though they have no summary yet, otherwise two
	 * simultaneous starts both see the last free slot.
	 */
	startingSessionIds?: Iterable<string>;
	/** The task this start is for; excluded from the count so a restart fits. */
	requestedTaskId: string;
	/** `0` (or any non-positive value) means unlimited. */
	limit: number;
}

export interface TaskSessionCapacityEvaluation {
	allowed: boolean;
	limit: number;
	/**
	 * Task ids currently occupying a slot (running or starting), excluding the
	 * requested task, sorted for stable messages and test assertions.
	 */
	runningTaskIds: string[];
}

/**
 * Decides whether one more task session fits. Occupied slots are the union of
 * running and starting task ids minus the requested task, so a restart replaces
 * its own slot instead of competing for a new one.
 */
export function evaluateTaskSessionCapacity(input: EvaluateTaskSessionCapacityInput): TaskSessionCapacityEvaluation {
	const occupiedTaskIds = new Set<string>();
	for (const taskId of input.runningSessionIds) {
		occupiedTaskIds.add(taskId);
	}
	for (const taskId of input.startingSessionIds ?? []) {
		occupiedTaskIds.add(taskId);
	}
	occupiedTaskIds.delete(input.requestedTaskId);
	const runningTaskIds = [...occupiedTaskIds].sort();
	const limit = Math.max(0, Math.trunc(input.limit));
	return {
		allowed: limit === 0 || runningTaskIds.length < limit,
		limit,
		runningTaskIds,
	};
}

/**
 * One sentence for every surface (tRPC error string, CLI JSON, logs) that has
 * to explain the refusal, so the explanation cannot drift between them.
 */
export function describeTaskSessionCapacityLimit(capacity: RuntimeTaskSessionCapacity): string {
	const running = capacity.running.length > 0 ? capacity.running.join(", ") : "none";
	return `Agent session limit of ${capacity.limit} reached. Running: ${running}. Stop a running task or raise "Max concurrent task sessions" in Settings -> Advanced.`;
}

/**
 * A capacity refusal thrown by callers that cannot return a response object
 * (the CLI). Carries the structured occupancy so JSON output stays useful.
 */
export class TaskSessionCapacityError extends Error {
	readonly capacity: RuntimeTaskSessionCapacity;

	constructor(capacity: RuntimeTaskSessionCapacity) {
		super(describeTaskSessionCapacityLimit(capacity));
		this.name = "TaskSessionCapacityError";
		this.capacity = capacity;
	}
}

// The single keep-or-remove decision for a task worktree when its card reaches
// Done.
//
// Cleaning up a worktree used to be an unconditional side effect of moving a
// card to Done. `keepTaskWorktreesOnDone` makes the worktree survive so a
// reviewer can compare the agent's approach, run the tests, or copy a file out
// before it is gone.
//
// Both surfaces that finish a task go through this function. The runtime Done
// cleanup is a tRPC call (`workspace.deleteWorktree`), which reads the global
// runtime config here; the CLI `task done` path cannot use the server's
// in-process cleanup, so it reads the same config and calls the same decision.
// An explicit user cleanup (a card action or the settings bulk cleanup) always
// wins over the policy, which is why `explicit` exists.

export type TaskWorktreeCleanupDecision = "remove" | "retain";

export interface TaskWorktreeCleanupPolicyInput {
	/** Global `keepTaskWorktreesOnDone` preference. */
	keepTaskWorktreesOnDone: boolean;
	/** True when the user explicitly asked to remove this worktree. */
	explicit?: boolean;
}

export function decideTaskWorktreeCleanup(input: TaskWorktreeCleanupPolicyInput): TaskWorktreeCleanupDecision {
	if (input.explicit === true) {
		return "remove";
	}
	return input.keepTaskWorktreesOnDone ? "retain" : "remove";
}

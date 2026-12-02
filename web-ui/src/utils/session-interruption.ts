import {
	describeTaskSessionInterruptionCause,
	describeTaskSessionInterruptionRetention,
} from "@runtime-task-interruption";

import type { RuntimeTaskSessionInterruption } from "@/runtime/types";

/**
 * Tooltip copy for a card whose session the runtime interrupted.
 *
 * The badge has to answer all three questions at a glance: interrupted, when,
 * and by what - plus whether the work is still on disk. Keep this pure so the
 * card, the detail panel, and the notification body share one wording.
 */
export function describeInterruptedSession(
	interruption: RuntimeTaskSessionInterruption | null | undefined,
	options?: { formatTime?: (at: number) => string },
): string {
	if (!interruption) {
		return "The agent session was interrupted before it finished.";
	}
	const formatTime = options?.formatTime ?? ((at: number) => new Date(at).toLocaleString());
	return `Interrupted ${formatTime(interruption.interruptedAt)}: ${describeTaskSessionInterruptionCause(
		interruption,
	)}. ${describeTaskSessionInterruptionRetention(interruption)}`;
}

/** Short one-line notification body for an interruption. */
export function describeInterruptedSessionBriefly(interruption: RuntimeTaskSessionInterruption): string {
	return interruption.worktreeRetained
		? "The agent was interrupted mid-turn. Its worktree was kept."
		: "The agent was interrupted mid-turn. No worktree was found on disk.";
}

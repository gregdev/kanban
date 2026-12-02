import { CircleSlash } from "lucide-react";

import { cn } from "@/components/ui/cn";
import type { RuntimeTaskSessionInterruption } from "@/runtime/types";
import { describeInterruptedSession } from "@/utils/session-interruption";

/**
 * Marks a card whose agent session was killed by the runtime going away.
 *
 * Interruption is not completion: the card stays where it was, and this badge
 * is what keeps that visible instead of leaving a stale-looking card. The
 * native `title` tooltip carries the full reason (when, why, worktree kept) so
 * the badge also works outside the app-level TooltipProvider.
 */
export function InterruptedSessionBadge({
	interruption,
	className,
}: {
	interruption: RuntimeTaskSessionInterruption | null | undefined;
	className?: string;
}): React.ReactElement {
	const description = interruption
		? describeInterruptedSession(interruption)
		: "The agent session was interrupted before it finished.";
	return (
		<span
			title={description}
			className={cn(
				"inline-flex max-w-full items-center gap-1 rounded-md border border-status-red/40 bg-status-red/10 px-1.5 py-0.5 text-xs font-medium text-status-red",
				className,
			)}
		>
			<CircleSlash size={12} className="shrink-0" />
			<span className="shrink-0">Interrupted</span>
			<span className="sr-only">: {description}</span>
		</span>
	);
}

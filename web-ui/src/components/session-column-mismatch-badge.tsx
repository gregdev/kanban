import { ArrowRight } from "lucide-react";

import { cn } from "@/components/ui/cn";
import type { RuntimeTaskSessionState } from "@/runtime/types";
import { SESSION_PINNED_COLUMN_LABEL, type SessionPinnedColumnId } from "@runtime-task-session-column";

/**
 * Marks a card whose shown column disagrees with the session the client holds.
 *
 * The board and the sessions are written by different actors (the browser saves
 * the board, the runtime owns the sessions), so the client can briefly render a
 * card in the wrong column - task `e2877` sat in backlog for a whole agent turn
 * with an `awaiting_review` session. The runtime repairs the persisted board; this
 * badge keeps the disagreement visible in the meantime instead of silently
 * trusting the stale column. It resolves its column through the same
 * `@runtime-task-session-column` mapping the runtime uses, so the two cannot
 * drift apart.
 */
export function SessionColumnMismatchBadge({
	sessionState,
	appliedColumnId,
	className,
}: {
	sessionState: RuntimeTaskSessionState;
	appliedColumnId: SessionPinnedColumnId;
	className?: string;
}): React.ReactElement {
	const columnLabel = SESSION_PINNED_COLUMN_LABEL[appliedColumnId];
	const description =
		sessionState === "awaiting_review"
			? `This card's session is waiting for review, so it belongs in ${columnLabel} rather than in the column it is displayed in. The board is catching up with the session.`
			: `This card's session is still running, so it belongs in ${columnLabel} rather than in the column it is displayed in. The board is catching up with the session.`;
	return (
		<span
			title={description}
			className={cn(
				"inline-flex max-w-full items-center gap-1 rounded-md border border-status-blue/40 bg-status-blue/10 px-1.5 py-0.5 text-xs font-medium text-status-blue",
				className,
			)}
		>
			<ArrowRight size={12} className="shrink-0" />
			<span className="shrink-0">{columnLabel}</span>
			<span className="sr-only">: {description}</span>
		</span>
	);
}

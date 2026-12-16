import { AlertTriangle } from "lucide-react";

import { cn } from "@/components/ui/cn";
import type { TaskAutoReviewNotice } from "@/types";

/**
 * Marks a Review card whose automatic commit stopped after committing in the
 * worktree: the commit never reached the card's base ref, so the card stays in
 * Review (and keeps its manual Commit action) instead of disappearing to Done.
 */
export function CommitNotLandedBadge({
	notice,
	className,
}: {
	notice: TaskAutoReviewNotice;
	className?: string;
}): React.ReactElement {
	const description = `Auto-commit finished in the worktree, but its commit did not reach ${notice.baseRef}. The card stays in Review so you can commit it manually.`;
	return (
		<span
			title={description}
			className={cn(
				"inline-flex max-w-full items-center gap-1 rounded-md border border-status-orange/40 bg-status-orange/10 px-1.5 py-0.5 text-xs font-medium text-status-orange",
				className,
			)}
		>
			<AlertTriangle size={12} className="shrink-0" />
			<span className="truncate">Commit did not reach {notice.baseRef}</span>
			<span className="sr-only">: {description}</span>
		</span>
	);
}

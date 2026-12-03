import { AlertTriangle } from "lucide-react";

import { cn } from "@/components/ui/cn";
import { getBoardColumnTitle } from "@/data/board-data";
import type { TaskRestoreFailure } from "@/stores/task-restore-failure-store";

/**
 * Marks a card whose last restore attempt failed, with the reason kept on the
 * card instead of in a toast the user may never have seen.
 *
 * The badge names both columns involved (where the card is, where the restore
 * wanted to put it) because "nothing happened" is indistinguishable from "it
 * failed" without that context. The native `title` carries the full reason so it
 * also works outside the app-level TooltipProvider.
 */
export function RestoreFailedBadge({
	failure,
	className,
}: {
	failure: TaskRestoreFailure;
	className?: string;
}): React.ReactElement {
	const currentColumn = getBoardColumnTitle(failure.columnId);
	const targetColumn = getBoardColumnTitle(failure.targetColumnId);
	const description = `Restore failed: ${failure.reason} The card is still in ${currentColumn}; a successful restore moves it to ${targetColumn}.`;
	return (
		<span
			title={description}
			className={cn(
				"inline-flex max-w-full items-center gap-1 rounded-md border border-status-orange/40 bg-status-orange/10 px-1.5 py-0.5 text-xs font-medium text-status-orange",
				className,
			)}
		>
			<AlertTriangle size={12} className="shrink-0" />
			<span className="shrink-0">Restore failed</span>
			<span className="sr-only">: {description}</span>
		</span>
	);
}

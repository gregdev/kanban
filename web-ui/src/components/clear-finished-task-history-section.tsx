// Settings action: reclaim the space finished task transcripts use.
//
// The retention window is a saved setting (see the Advanced section), but it only
// applies on the runtime's schedule. This is the "do it now" path: preview the
// real counts, confirm, and let the runtime run the same planner with the age
// window ignored. It never touches board cards or non-Done sessions.
import { Trash2 } from "lucide-react";
import { type ReactElement, useCallback, useState } from "react";

import { notifyError, showAppToast } from "@/components/app-toaster";
import { ClearFinishedTaskHistoryDialog } from "@/components/clear-finished-task-history-dialog";
import { Button } from "@/components/ui/button";
import { clearFinishedTaskHistory, fetchFinishedTranscriptPreview } from "@/runtime/runtime-config-query";
import type { RuntimeFinishedTranscriptPreview } from "@/runtime/types";

export function ClearFinishedTaskHistorySection({
	workspaceId,
	disabled,
}: {
	workspaceId: string | null;
	disabled: boolean;
}): ReactElement {
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [preview, setPreview] = useState<RuntimeFinishedTranscriptPreview | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [isClearing, setIsClearing] = useState(false);

	const handleOpen = useCallback(() => {
		setPreview(null);
		setPreviewError(null);
		setIsDialogOpen(true);
		void (async () => {
			try {
				setPreview(await fetchFinishedTranscriptPreview(workspaceId));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				setPreviewError(`Could not count finished transcripts. ${message}`);
			}
		})();
	}, [workspaceId]);

	const handleCancel = useCallback(() => {
		if (isClearing) {
			return;
		}
		setIsDialogOpen(false);
	}, [isClearing]);

	const handleConfirm = useCallback(() => {
		setIsClearing(true);
		setPreviewError(null);
		void (async () => {
			try {
				const result = await clearFinishedTaskHistory(workspaceId);
				if (!result.ok) {
					setPreviewError(result.error ?? "Could not clear finished task history.");
					return;
				}
				if (result.removedSessionCount === 0) {
					showAppToast({ intent: "none", message: "No finished task transcripts to clear." });
				} else {
					const sessions = result.removedSessionCount === 1 ? "transcript" : "transcripts";
					const entries = result.removedTaskCount === 1 ? "task summary" : "task summaries";
					showAppToast({
						intent: "success",
						message: `Cleared ${result.removedSessionCount} finished ${sessions} and ${result.removedTaskCount} ${entries}.`,
					});
				}
				setIsDialogOpen(false);
			} catch (error) {
				notifyError(
					`Could not clear finished task history. ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				setIsClearing(false);
			}
		})();
	}, [workspaceId]);

	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
				Clear finished task history
			</h6>
			<p className="text-text-secondary text-[13px] m-0 mb-2">
				Delete the transcripts of tasks that are already in Done, and their session summary entries, without waiting
				for the retention window. You will see the exact count first. Board cards, Backlog/In Progress/Review
				transcripts, and any running session are left alone.
			</p>
			<Button variant="danger" size="sm" icon={<Trash2 size={14} />} onClick={handleOpen} disabled={disabled}>
				Clear finished task history
			</Button>
			<ClearFinishedTaskHistoryDialog
				open={isDialogOpen}
				preview={preview}
				isClearing={isClearing}
				error={previewError}
				onCancel={handleCancel}
				onConfirm={handleConfirm}
			/>
		</div>
	);
}

// Confirmation for "Clear finished task history".
// Purely presentational: the section owns the preview fetch and the mutation, so
// this stays a small dialog that can be exercised on its own.
import type { ReactElement } from "react";

import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import type { RuntimeFinishedTranscriptPreview } from "@/runtime/types";

/** Short byte size for the confirmation copy (kept local so the dialog has no runtime deps). */
function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "0 B";
	}
	if (bytes < 1024) {
		return `${Math.round(bytes)} B`;
	}
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex += 1;
	}
	return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

export function ClearFinishedTaskHistoryDialog({
	open,
	preview,
	isClearing,
	error,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	/** `null` while the preview is still loading. */
	preview: RuntimeFinishedTranscriptPreview | null;
	isClearing: boolean;
	error: string | null;
	onCancel: () => void;
	onConfirm: () => void;
}): ReactElement {
	const sessionLabel = preview?.sessionCount === 1 ? "transcript" : "transcripts";
	const taskLabel = preview?.taskCount === 1 ? "task" : "tasks";
	const nothingToDelete = preview !== null && preview.sessionCount === 0;

	return (
		<AlertDialog
			open={open}
			onOpenChange={(isOpen) => {
				if (!isOpen) onCancel();
			}}
		>
			<AlertDialogHeader>
				<AlertDialogTitle>Clear finished task history?</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody>
				{preview === null ? (
					<p className="m-0 flex items-center gap-2 text-text-secondary">
						<Spinner size={12} /> Counting finished transcripts…
					</p>
				) : nothingToDelete ? (
					<AlertDialogDescription>
						Nothing to clear: no task in Done has a stored transcript right now.
					</AlertDialogDescription>
				) : (
					<>
						<AlertDialogDescription>
							This deletes {preview.sessionCount} {sessionLabel} ({formatBytes(preview.totalBytes)}) belonging to{" "}
							{preview.taskCount} finished {taskLabel}, and removes their session summary entries from the
							affected projects&apos; <span className="font-mono">sessions.json</span>.
						</AlertDialogDescription>
						<p className="m-0 text-text-primary">
							Only Done-task transcripts are touched. Nothing in Backlog, In Progress or Review is deleted, no
							card is moved or removed, and a session the runtime is still running is kept.
						</p>
						<p className="m-0 text-text-primary">This action cannot be undone.</p>
					</>
				)}
				{error ? <p className="m-0 text-status-red">{error}</p> : null}
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button variant="default" onClick={onCancel} disabled={isClearing}>
						Cancel
					</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button
						variant="danger"
						onClick={(event) => {
							// Keep the dialog open while the delete runs so the spinner and any
							// failure stay visible.
							event.preventDefault();
							onConfirm();
						}}
						disabled={isClearing || preview === null || nothingToDelete}
						icon={isClearing ? <Spinner size={12} /> : undefined}
					>
						{isClearing ? "Clearing…" : "Clear finished history"}
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}

// Settings action for worktrees kept by `keepTaskWorktreesOnDone`.
//
// The count is fetched from the runtime (the same scan that drives the card
// action) rather than from a prop, so opening Settings is enough to see the
// disk usage a keep policy has accumulated. The confirmation always goes
// through the runtime: a bulk cleanup removes worktrees through the same
// helper as the normal Done cleanup, and refuses dirty ones until the second
// "remove anyway" confirmation.
import { AlertTriangle, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type ReactElement } from "react";

import { showAppToast } from "@/components/app-toaster";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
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
import { cleanupRetainedTaskWorktrees, fetchRetainedTaskWorktrees } from "@/runtime/task-worktree-retention";
import type { RuntimeRetainedTaskWorktree } from "@/runtime/types";
import { clearTaskWorktreeRetained } from "@/stores/retained-worktrees-store";

const HELP_CLASS_NAME = "text-text-secondary text-[13px] m-0";

function describeWorktreeCount(count: number): string {
	return count === 1 ? "1 retained task worktree" : `${count} retained task worktrees`;
}

export function RetainedWorktreesSettingsSection({
	workspaceId,
	disabled,
}: {
	workspaceId: string | null;
	disabled: boolean;
}): ReactElement {
	const [worktrees, setWorktrees] = useState<RuntimeRetainedTaskWorktree[]>([]);
	const [isLoading, setIsLoading] = useState(false);
	const [isCleaning, setIsCleaning] = useState(false);
	const [isConfirmOpen, setIsConfirmOpen] = useState(false);
	const [dirtyCount, setDirtyCount] = useState(0);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		if (!workspaceId) {
			setWorktrees([]);
			return;
		}
		setIsLoading(true);
		setError(null);
		try {
			setWorktrees(await fetchRetainedTaskWorktrees(workspaceId));
		} catch (refreshError) {
			setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
		} finally {
			setIsLoading(false);
		}
	}, [workspaceId]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const applyCleanupResult = useCallback(async (result: Awaited<ReturnType<typeof cleanupRetainedTaskWorktrees>>) => {
		for (const entry of result.removed) {
			clearTaskWorktreeRetained(entry.taskId);
		}
		setWorktrees((current) => {
			const removedIds = new Set(result.removed.map((entry) => entry.taskId));
			return current.filter((entry) => !removedIds.has(entry.taskId));
		});
		if (result.failed.length > 0) {
			setError(result.failed.map((entry) => `${entry.taskId}: ${entry.error}`).join("\n"));
		}
		if (result.removed.length > 0) {
			showAppToast({
				intent: "success",
				message: `Removed ${describeWorktreeCount(result.removed.length)}.`,
			});
		}
		if (result.dirty.length > 0) {
			// A second, explicit confirmation is the only way to remove these.
			setDirtyCount(result.dirty.length);
			return false;
		}
		return true;
	}, []);

	const runCleanup = useCallback(
		async (confirmDirty: boolean) => {
			if (!workspaceId) {
				return;
			}
			setIsCleaning(true);
			setError(null);
			try {
				const result = await cleanupRetainedTaskWorktrees(workspaceId, { confirmDirty });
				const finished = await applyCleanupResult(result);
				if (finished) {
					setIsConfirmOpen(false);
					setDirtyCount(0);
				}
			} catch (cleanupError) {
				setError(cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
			} finally {
				setIsCleaning(false);
			}
		},
		[applyCleanupResult, workspaceId],
	);

	const count = worktrees.length;
	const controlsDisabled = disabled || !workspaceId || isLoading || isCleaning;

	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
				Retained task worktrees
			</h6>
			<p className={cn(HELP_CLASS_NAME, "mb-2")}>
				Done cards whose worktree was kept instead of deleted. Each one holds a full checkout on disk, so clean them
				up once you no longer need to compare the agent's work, run the tests, or copy a file out.
			</p>
			{error ? (
				<div className="mb-2 flex items-start gap-2 text-status-red text-[13px] whitespace-pre-wrap">
					<AlertTriangle size={14} className="mt-0.5 shrink-0" />
					<span>{error}</span>
				</div>
			) : null}
			<div className="flex items-center justify-between gap-3">
				<div className="min-w-0">
					{isLoading ? (
						<span className="inline-flex items-center gap-2 text-[13px] text-text-secondary">
							<Spinner size={12} /> Checking retained worktrees...
						</span>
					) : count === 0 ? (
						<span className="text-[13px] text-text-secondary">No retained task worktrees.</span>
					) : (
						<span className="text-[13px] text-text-primary">{describeWorktreeCount(count)} will be removed.</span>
					)}
				</div>
				<Button
					variant="danger"
					size="sm"
					icon={<Trash2 size={14} />}
					disabled={controlsDisabled || count === 0}
					onClick={() => {
						setDirtyCount(0);
						setIsConfirmOpen(true);
					}}
				>
					Clean up all retained worktrees
				</Button>
			</div>

			<AlertDialog
				open={isConfirmOpen && dirtyCount === 0}
				onOpenChange={(open) => {
					if (!open) {
						setIsConfirmOpen(false);
					}
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>Remove {describeWorktreeCount(count)}?</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						This deletes the worktree directories and their commits. Kanban saves a patch before removing a
						worktree, but that is best effort, not a backup.
					</AlertDialogDescription>
					<p className="text-text-primary">This action cannot be undone.</p>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button variant="default" disabled={isCleaning}>
							Cancel
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant="danger"
							disabled={isCleaning}
							onClick={() => {
								void runCleanup(false);
							}}
						>
							{isCleaning ? "Cleaning up..." : "Remove worktrees"}
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>

			<AlertDialog
				open={isConfirmOpen && dirtyCount > 0}
				onOpenChange={(open) => {
					if (!open) {
						setDirtyCount(0);
						void refresh();
					}
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>Uncommitted changes in {dirtyCount} worktree(s)</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						{dirtyCount === 1 ? "One worktree has" : `${dirtyCount} worktrees have`} uncommitted tracked changes.
						They were left untouched. Remove them anyway to discard that work.
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button
							variant="default"
							disabled={isCleaning}
							onClick={() => {
								setIsConfirmOpen(false);
								setDirtyCount(0);
								void refresh();
							}}
						>
							Keep them
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant="danger"
							disabled={isCleaning}
							onClick={() => {
								void runCleanup(true);
							}}
						>
							{isCleaning ? "Cleaning up..." : "Remove anyway"}
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}

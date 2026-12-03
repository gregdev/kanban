import { ChevronLeft, ChevronRight, Files } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { DiffCommentsFooter } from "@/components/detail-panels/diff-comments-footer";
import type { DiffLineComment } from "@/components/detail-panels/diff-comments";
import type { FileDiffGroup } from "@/components/detail-panels/diff-file-groups";
import { getAdjacentDiffFilePath, resolveDiffFileIndex } from "@/components/detail-panels/diff-file-navigation";
import type { DiffViewMode } from "@/components/detail-panels/diff-view-mode-preference";
import { SplitDiff, UnifiedDiff } from "@/components/detail-panels/diff-view";
import { truncatePathMiddle } from "@/components/shared/diff-renderer";
import { BottomSheet } from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";

type DiffLineVariant = "added" | "removed" | "context";

export interface NarrowDiffViewerProps {
	groups: FileDiffGroup[];
	selectedPath: string | null;
	onSelectedPathChange: (path: string) => void;
	viewMode: DiffViewMode;
	onViewModeChange: (mode: DiffViewMode) => void;
	comments: Map<string, DiffLineComment>;
	onAddComment: (filePath: string, lineNumber: number, lineText: string, variant: DiffLineVariant) => void;
	onUpdateComment: (filePath: string, lineNumber: number, variant: DiffLineVariant, text: string) => void;
	onDeleteComment: (filePath: string, lineNumber: number, variant: DiffLineVariant) => void;
	commentCount: number;
	onClearComments: () => void;
	onAddComments?: () => void;
	onSendComments?: () => void;
}

/**
 * One file at a time with prev/next navigation and a sticky header. This is the
 * narrow-viewport replacement for the desktop layout's always-visible file
 * tree: the file list lives in a bottom sheet opened from the header.
 */
export function NarrowDiffViewer({
	groups,
	selectedPath,
	onSelectedPathChange,
	viewMode,
	onViewModeChange,
	comments,
	onAddComment,
	onUpdateComment,
	onDeleteComment,
	commentCount,
	onClearComments,
	onAddComments,
	onSendComments,
}: NarrowDiffViewerProps): React.ReactElement {
	const [isFileSheetOpen, setIsFileSheetOpen] = useState(false);
	const paths = useMemo(() => groups.map((group) => group.path), [groups]);
	const activeIndex = resolveDiffFileIndex(paths, selectedPath);
	const activeGroup = activeIndex === -1 ? null : (groups[activeIndex] ?? null);
	const activePath = activeGroup?.path ?? null;
	const previousPath = getAdjacentDiffFilePath(paths, selectedPath, -1);
	const nextPath = getAdjacentDiffFilePath(paths, selectedPath, 1);

	// The diff can change underneath the selection (a new agent turn, a file
	// restored out of git). Keeping the stale path would render an empty
	// viewer, so converge on the first file and tell the controlled parent.
	useEffect(() => {
		if (activePath !== null && activePath !== selectedPath) {
			onSelectedPathChange(activePath);
		}
	}, [activePath, onSelectedPathChange, selectedPath]);

	const handleSelectPath = (path: string): void => {
		onSelectedPathChange(path);
		setIsFileSheetOpen(false);
	};

	if (!activeGroup || !activePath) {
		return <div className="flex flex-1 items-center justify-center text-xs text-text-tertiary">No files to show</div>;
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-surface-0">
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
				<section>
					<div className="kb-diff-mobile-header sticky top-0 z-20 border-b border-border bg-surface-1 px-1 py-1">
						<div className="flex items-center gap-1">
							<Button
								variant="ghost"
								size="sm"
								icon={<ChevronLeft size={14} />}
								aria-label="Previous file"
								disabled={previousPath === null}
								onClick={() => {
									if (previousPath !== null) {
										onSelectedPathChange(previousPath);
									}
								}}
							/>
							<button
								type="button"
								aria-label="Show changed files"
								onClick={() => setIsFileSheetOpen(true)}
								className="flex min-w-0 flex-1 cursor-pointer flex-col items-start rounded-sm px-1 py-0.5 text-left hover:bg-surface-3"
							>
								<span className="w-full truncate text-[12px] text-text-primary" title={activePath}>
									{truncatePathMiddle(activePath)}
								</span>
								<span className="flex w-full items-center gap-2 font-mono text-[10px] text-text-tertiary">
									<Files size={11} aria-hidden />
									<span>
										{activeIndex + 1} / {paths.length}
									</span>
									{activeGroup.added > 0 ? (
										<span className="text-status-green">+{activeGroup.added}</span>
									) : null}
									{activeGroup.removed > 0 ? (
										<span className="text-status-red">-{activeGroup.removed}</span>
									) : null}
								</span>
							</button>
							<Button
								variant="ghost"
								size="sm"
								icon={<ChevronRight size={14} />}
								aria-label="Next file"
								disabled={nextPath === null}
								onClick={() => {
									if (nextPath !== null) {
										onSelectedPathChange(nextPath);
									}
								}}
							/>
							<Button
								variant="ghost"
								size="sm"
								aria-pressed={viewMode === "split"}
								aria-label={viewMode === "split" ? "Show unified diff" : "Show split diff"}
								className="h-6 shrink-0 px-1.5 text-[11px]"
								onClick={() => onViewModeChange(viewMode === "split" ? "unified" : "split")}
							>
								{viewMode === "split" ? "Unified" : "Split"}
							</Button>
						</div>
					</div>
					<div className="px-3 py-2">
						<div className="rounded-md border border-border bg-surface-1" style={{ overflow: "hidden" }}>
							{activeGroup.entries.map((entry) =>
								entry.isBinary ? null : viewMode === "split" ? (
									<SplitDiff
										key={entry.id}
										path={activePath}
										oldText={entry.oldText}
										newText={entry.newText}
										comments={comments}
										onAddComment={(lineNumber, lineText, variant) =>
											onAddComment(activePath, lineNumber, lineText, variant)
										}
										onUpdateComment={(lineNumber, variant, text) =>
											onUpdateComment(activePath, lineNumber, variant, text)
										}
										onDeleteComment={(lineNumber, variant) =>
											onDeleteComment(activePath, lineNumber, variant)
										}
									/>
								) : (
									<UnifiedDiff
										key={entry.id}
										path={activePath}
										oldText={entry.oldText}
										newText={entry.newText}
										comments={comments}
										onAddComment={(lineNumber, lineText, variant) =>
											onAddComment(activePath, lineNumber, lineText, variant)
										}
										onUpdateComment={(lineNumber, variant, text) =>
											onUpdateComment(activePath, lineNumber, variant, text)
										}
										onDeleteComment={(lineNumber, variant) =>
											onDeleteComment(activePath, lineNumber, variant)
										}
									/>
								),
							)}
						</div>
					</div>
				</section>
			</div>
			<DiffCommentsFooter
				commentCount={commentCount}
				isVisible={commentCount > 0 && Boolean(onAddComments || onSendComments)}
				onClearAll={onClearComments}
				onAdd={onAddComments}
				onSend={onSendComments}
			/>
			<BottomSheet
				open={isFileSheetOpen}
				onOpenChange={setIsFileSheetOpen}
				title="Changed files"
				description="Choose a changed file to show in the diff."
			>
				<div className="flex flex-col gap-0.5">
					{groups.map((group) => (
						<button
							key={group.path}
							type="button"
							onClick={() => handleSelectPath(group.path)}
							className={cn(
								"kb-diff-mobile-file-row flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-left text-[12px]",
								group.path === activePath
									? "bg-surface-3 text-text-primary"
									: "text-text-secondary hover:bg-surface-2",
							)}
						>
							<span className="min-w-0 flex-1 truncate" title={group.path}>
								{truncatePathMiddle(group.path)}
							</span>
							<span className="flex shrink-0 gap-2 font-mono text-[10px]">
								{group.added > 0 ? <span className="text-status-green">+{group.added}</span> : null}
								{group.removed > 0 ? <span className="text-status-red">-{group.removed}</span> : null}
							</span>
						</button>
					))}
				</div>
			</BottomSheet>
		</div>
	);
}

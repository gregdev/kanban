import { ChevronDown, ChevronRight, Copy } from "lucide-react";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { commentKey, type DiffLineComment, formatCommentsForTerminal } from "@/components/detail-panels/diff-comments";
import { DiffCommentsFooter } from "@/components/detail-panels/diff-comments-footer";
import { buildFileDiffGroups } from "@/components/detail-panels/diff-file-groups";
import { type DiffViewMode, useNarrowDiffViewMode } from "@/components/detail-panels/diff-view-mode-preference";
import { SplitDiff, UnifiedDiff } from "@/components/detail-panels/diff-view";
import { NarrowDiffViewer } from "@/components/detail-panels/narrow-diff-viewer";
import { truncatePathMiddle } from "@/components/shared/diff-renderer";
import { ContextMenuArea, type ContextMenuSectionSpec } from "@/components/ui/context-menu";
import type { RuntimeWorkspaceFileChange } from "@/runtime/types";
import { copyTextToClipboard } from "@/utils/clipboard";
import { useIsMobileViewport } from "@/utils/react-use";

export type { DiffLineComment };
export type { DiffViewMode };

function getSectionTopWithinScrollContainer(container: HTMLElement, section: HTMLElement): number {
	const containerRect = container.getBoundingClientRect();
	const sectionRect = section.getBoundingClientRect();
	return container.scrollTop + sectionRect.top - (containerRect.top + container.clientTop);
}

export function DiffViewerPanel({
	workspaceFiles,
	selectedPath,
	onSelectedPathChange,
	onAddToTerminal,
	onSendToTerminal,
	comments,
	onCommentsChange,
	viewMode = "unified",
}: {
	workspaceFiles: RuntimeWorkspaceFileChange[] | null;
	selectedPath: string | null;
	onSelectedPathChange: (path: string) => void;
	onAddToTerminal?: (formatted: string) => void;
	onSendToTerminal?: (formatted: string) => void;
	comments: Map<string, DiffLineComment>;
	onCommentsChange: (comments: Map<string, DiffLineComment>) => void;
	viewMode?: DiffViewMode;
}): React.ReactElement {
	const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const sectionElementsRef = useRef<Record<string, HTMLElement | null>>({});
	const scrollSyncSelectionRef = useRef<{ path: string; at: number } | null>(null);
	const suppressScrollSyncUntilRef = useRef(0);
	const programmaticScrollUntilRef = useRef(0);
	const programmaticScrollClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const isNarrowViewport = useIsMobileViewport();
	// Narrow screens default to unified but keep the reader's own choice: this
	// persisted preference is the override, not a silent replacement of it.
	const [narrowViewMode, setNarrowViewMode] = useNarrowDiffViewMode();

	const groupedByPath = useMemo(() => buildFileDiffGroups(workspaceFiles), [workspaceFiles]);

	const resolveActivePath = useCallback((): string | null => {
		const container = scrollContainerRef.current;
		if (!container || groupedByPath.length === 0) {
			return null;
		}

		const probeOffset = container.scrollTop + 80;
		let activePath = groupedByPath[0]?.path ?? null;
		for (const group of groupedByPath) {
			const section = sectionElementsRef.current[group.path];
			if (!section) {
				continue;
			}
			if (getSectionTopWithinScrollContainer(container, section) <= probeOffset) {
				activePath = group.path;
				continue;
			}
			break;
		}

		return activePath;
	}, [groupedByPath]);

	const handleDiffScroll = useCallback(() => {
		if (Date.now() < programmaticScrollUntilRef.current) {
			return;
		}
		if (Date.now() < suppressScrollSyncUntilRef.current) {
			return;
		}
		const activePath = resolveActivePath();
		if (!activePath || activePath === selectedPath) {
			return;
		}

		scrollSyncSelectionRef.current = {
			path: activePath,
			at: Date.now(),
		};
		onSelectedPathChange(activePath);
	}, [onSelectedPathChange, resolveActivePath, selectedPath]);

	const scrollToPath = useCallback((path: string) => {
		const container = scrollContainerRef.current;
		const section = sectionElementsRef.current[path];
		if (!container || !section) {
			return;
		}
		programmaticScrollUntilRef.current = Date.now() + 320;
		if (programmaticScrollClearTimerRef.current) {
			clearTimeout(programmaticScrollClearTimerRef.current);
		}
		programmaticScrollClearTimerRef.current = setTimeout(() => {
			programmaticScrollUntilRef.current = 0;
			programmaticScrollClearTimerRef.current = null;
		}, 320);
		const sectionStyle = window.getComputedStyle(section);
		const marginTop = Number.parseFloat(sectionStyle.marginTop) || 0;
		const targetScrollTop = Math.max(0, getSectionTopWithinScrollContainer(container, section) - marginTop);
		container.scrollTop = targetScrollTop;
	}, []);

	useEffect(() => {
		return () => {
			if (programmaticScrollClearTimerRef.current) {
				clearTimeout(programmaticScrollClearTimerRef.current);
			}
		};
	}, []);

	useEffect(() => {
		if (!selectedPath) {
			return;
		}

		const syncSelection = scrollSyncSelectionRef.current;
		if (syncSelection && syncSelection.path === selectedPath && Date.now() - syncSelection.at < 150) {
			scrollSyncSelectionRef.current = null;
			return;
		}
		scrollSyncSelectionRef.current = null;
		scrollToPath(selectedPath);
	}, [scrollToPath, selectedPath]);

	const handleAddComment = useCallback(
		(filePath: string, lineNumber: number, lineText: string, variant: "added" | "removed" | "context") => {
			const key = commentKey(filePath, lineNumber, variant);
			if (comments.has(key)) {
				return;
			}
			const next = new Map(comments);
			// Remove any existing empty comment boxes before opening a new one
			for (const [existingKey, existingComment] of next) {
				if (existingComment.comment.trim() === "") {
					next.delete(existingKey);
				}
			}
			next.set(key, {
				filePath,
				lineNumber,
				lineText,
				variant,
				comment: "",
			});
			onCommentsChange(next);
		},
		[comments, onCommentsChange],
	);

	const handleUpdateComment = useCallback(
		(filePath: string, lineNumber: number, variant: "added" | "removed" | "context", text: string) => {
			const key = commentKey(filePath, lineNumber, variant);
			const existing = comments.get(key);
			if (!existing) {
				return;
			}
			const next = new Map(comments);
			next.set(key, { ...existing, comment: text });
			onCommentsChange(next);
		},
		[comments, onCommentsChange],
	);

	const handleDeleteComment = useCallback(
		(filePath: string, lineNumber: number, variant: "added" | "removed" | "context") => {
			const next = new Map(comments);
			next.delete(commentKey(filePath, lineNumber, variant));
			onCommentsChange(next);
		},
		[comments, onCommentsChange],
	);

	const nonEmptyComments = useMemo(() => {
		return Array.from(comments.values()).filter((c) => c.comment.trim().length > 0);
	}, [comments]);

	const buildFormattedComments = useCallback((): string | null => {
		if (nonEmptyComments.length === 0) {
			return null;
		}
		const sorted = [...nonEmptyComments].sort((a, b) => {
			const pathCmp = a.filePath.localeCompare(b.filePath);
			if (pathCmp !== 0) {
				return pathCmp;
			}
			return a.lineNumber - b.lineNumber;
		});
		return formatCommentsForTerminal(sorted);
	}, [nonEmptyComments]);

	const handleAddComments = useCallback(() => {
		const formatted = buildFormattedComments();
		if (!formatted || !onAddToTerminal) {
			return;
		}
		onAddToTerminal(formatted);
		onCommentsChange(new Map());
	}, [buildFormattedComments, onAddToTerminal, onCommentsChange]);

	const handleSendComments = useCallback(() => {
		const formatted = buildFormattedComments();
		if (!formatted || !onSendToTerminal) {
			return;
		}
		onSendToTerminal(formatted);
		onCommentsChange(new Map());
	}, [buildFormattedComments, onCommentsChange, onSendToTerminal]);

	const handleClearAllComments = useCallback(() => {
		onCommentsChange(new Map());
	}, [onCommentsChange]);

	const hasAnyComments = comments.size > 0;
	const nonEmptyCount = nonEmptyComments.length;

	useHotkeys(
		"meta+enter,ctrl+enter",
		(event) => {
			if (!onAddToTerminal || nonEmptyCount === 0) {
				return;
			}
			event.preventDefault();
			handleAddComments();
		},
		{
			enabled: Boolean(onAddToTerminal),
			enableOnFormTags: true,
			enableOnContentEditable: true,
			ignoreEventWhen: (event) => event.defaultPrevented,
			preventDefault: true,
		},
		[handleAddComments, nonEmptyCount, onAddToTerminal],
	);

	useHotkeys(
		"meta+shift+enter,ctrl+shift+enter",
		(event) => {
			if (!onSendToTerminal || nonEmptyCount === 0) {
				return;
			}
			event.preventDefault();
			handleSendComments();
		},
		{
			enabled: Boolean(onSendToTerminal),
			enableOnFormTags: true,
			enableOnContentEditable: true,
			ignoreEventWhen: (event) => event.defaultPrevented,
			preventDefault: true,
		},
		[handleSendComments, nonEmptyCount, onSendToTerminal],
	);

	return (
		<div
			style={{
				display: "flex",
				flex: "1 1 0",
				flexDirection: "column",
				minWidth: 0,
				minHeight: 0,
				background: "var(--color-surface-0)",
			}}
		>
			{groupedByPath.length === 0 ? (
				<div className="kb-empty-state-center" style={{ flex: 1 }}>
					<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-tertiary">
						<svg
							width="40"
							height="40"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
							strokeLinejoin="round"
						>
							<rect x="3" y="3" width="8" height="18" rx="1" />
							<rect x="13" y="3" width="8" height="18" rx="1" />
						</svg>
					</div>
				</div>
			) : isNarrowViewport ? (
				<NarrowDiffViewer
					groups={groupedByPath}
					selectedPath={selectedPath}
					onSelectedPathChange={onSelectedPathChange}
					viewMode={narrowViewMode}
					onViewModeChange={setNarrowViewMode}
					comments={comments}
					onAddComment={handleAddComment}
					onUpdateComment={handleUpdateComment}
					onDeleteComment={handleDeleteComment}
					commentCount={nonEmptyCount}
					onClearComments={handleClearAllComments}
					onAddComments={onAddToTerminal ? handleAddComments : undefined}
					onSendComments={onSendToTerminal ? handleSendComments : undefined}
				/>
			) : (
				<>
					<div
						ref={scrollContainerRef}
						onScroll={handleDiffScroll}
						style={{
							flex: "1 1 0",
							minHeight: 0,
							overflowY: "auto",
							overscrollBehavior: "contain",
							padding: "0 12px 12px",
						}}
					>
						{groupedByPath.map((group) => {
							const isExpanded = expandedPaths[group.path] ?? true;
							const hasBinaryEntry = group.entries.some((entry) => entry.isBinary);
							const menuSections: ContextMenuSectionSpec[] = [
								{
									id: "copy",
									items: [
										{
											id: "copy-path",
											label: "Copy path",
											icon: Copy,
											onSelect: () => {
												void copyTextToClipboard(group.path, "Path copied");
											},
										},
										{
											id: "copy-file-name",
											label: "Copy file name",
											icon: Copy,
											onSelect: () => {
												const fileName = group.path.split("/").pop() ?? group.path;
												void copyTextToClipboard(fileName, "File name copied");
											},
										},
									],
								},
							];
							return (
								<section
									key={group.path}
									ref={(node) => {
										sectionElementsRef.current[group.path] = node;
									}}
									style={{ marginTop: 12 }}
								>
									<ContextMenuArea sections={menuSections}>
										<button
											type="button"
											className="kb-diff-file-header flex w-full items-center gap-2 rounded-t-md border border-border bg-surface-1 px-2 py-1.5 text-left text-[12px] text-text-primary hover:bg-surface-3 active:bg-surface-4 cursor-pointer"
											aria-expanded={isExpanded}
											aria-current={selectedPath === group.path ? "true" : undefined}
											onClick={() => {
												const container = scrollContainerRef.current;
												const sectionEl = sectionElementsRef.current[group.path];
												const previousTop = sectionEl?.getBoundingClientRect().top ?? null;
												const nextExpanded = !(expandedPaths[group.path] ?? true);
												suppressScrollSyncUntilRef.current = Date.now() + 250;
												setExpandedPaths((prev) => ({
													...prev,
													[group.path]: nextExpanded,
												}));
												requestAnimationFrame(() => {
													if (previousTop == null || !container || !sectionEl) {
														return;
													}
													const nextTop = sectionEl.getBoundingClientRect().top;
													container.scrollTop += nextTop - previousTop;
												});
											}}
										>
											{isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
											<span
												className="truncate"
												title={group.path}
												style={{ flex: "1 1 auto", minWidth: 0 }}
											>
												{truncatePathMiddle(group.path)}
											</span>
											<span style={{ flexShrink: 0 }}>
												<span className="text-status-green">+{group.added}</span>{" "}
												<span className="text-status-red">-{group.removed}</span>
												{group.added === 0 && group.removed === 0 && hasBinaryEntry ? (
													<span className="ml-2 text-text-tertiary">Binary</span>
												) : null}
											</span>
										</button>
									</ContextMenuArea>
									{isExpanded ? (
										<div
											className="rounded-b-md border-x border-b border-border bg-surface-1"
											style={{ overflow: "hidden" }}
										>
											{group.entries.map((entry) => (
												<div key={entry.id} className="kb-diff-entry">
													{entry.isBinary ? null : viewMode === "split" ? (
														<SplitDiff
															path={group.path}
															oldText={entry.oldText}
															newText={entry.newText}
															comments={comments}
															onAddComment={(lineNumber, lineText, variant) =>
																handleAddComment(group.path, lineNumber, lineText, variant)
															}
															onUpdateComment={(lineNumber, variant, text) =>
																handleUpdateComment(group.path, lineNumber, variant, text)
															}
															onDeleteComment={(lineNumber, variant) =>
																handleDeleteComment(group.path, lineNumber, variant)
															}
														/>
													) : (
														<UnifiedDiff
															path={group.path}
															oldText={entry.oldText}
															newText={entry.newText}
															comments={comments}
															onAddComment={(lineNumber, lineText, variant) =>
																handleAddComment(group.path, lineNumber, lineText, variant)
															}
															onUpdateComment={(lineNumber, variant, text) =>
																handleUpdateComment(group.path, lineNumber, variant, text)
															}
															onDeleteComment={(lineNumber, variant) =>
																handleDeleteComment(group.path, lineNumber, variant)
															}
														/>
													)}
												</div>
											))}
										</div>
									) : null}
								</section>
							);
						})}
					</div>
					<DiffCommentsFooter
						commentCount={nonEmptyCount}
						isVisible={hasAnyComments}
						onClearAll={handleClearAllComments}
						onAdd={onAddToTerminal ? handleAddComments : undefined}
						onSend={onSendToTerminal ? handleSendComments : undefined}
					/>
				</>
			)}
		</div>
	);
}

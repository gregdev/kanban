import { Draggable } from "@hello-pangea/dnd";
import { getRuntimeAgentCatalogEntry } from "@runtime-agent-catalog";
import { formatClineToolCallLabel } from "@runtime-cline-tool-call-display";
import { findSessionColumnMismatch } from "@runtime-task-session-column";
import { buildTaskWorktreeDisplayPath } from "@runtime-task-worktree-path";
import {
	AlertCircle,
	AlertTriangle,
	Ban,
	Bot,
	ExternalLink,
	FolderX,
	GitBranch,
	GitCommit,
	GitPullRequest,
	Link2,
	Pencil,
	Play,
	RotateCcw,
	SquarePen,
	Trash2,
	XCircle,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BoardCardOverflowMenu } from "@/components/board-card-overflow-menu";
import { CommitNotLandedBadge } from "@/components/commit-not-landed-badge";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { type MenuItemSpec, type MenuSectionSpec } from "@/components/ui/menu-sections";
import { NextUpTasksBadge } from "@/components/dependencies/next-up-tasks-badge";
import { WaitingOnTasksBadge } from "@/components/dependencies/waiting-on-tasks-badge";
import {
	formatClineReasoningEffortLabel,
	formatClineSelectedModelButtonText,
	resolveClineModelDisplayName,
} from "@/components/detail-panels/cline-model-picker-options";
import { InterruptedSessionBadge } from "@/components/interrupted-session-badge";
import { SessionColumnMismatchBadge } from "@/components/session-column-mismatch-badge";
import { QueuedTaskStartBadge } from "@/components/queued-task-start-badge";
import { RestoreFailedBadge } from "@/components/restore-failed-badge";
import { TaskUsageBadge } from "@/components/task-usage-badge";
import { NeedsInputBadge } from "@/components/needs-input-badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";
import { useIsTaskStartQueued } from "@/stores/queued-task-starts-store";
import { useIsTaskWorktreeRetained } from "@/stores/retained-worktrees-store";
import { useTaskRestoreFailure } from "@/stores/task-restore-failure-store";
import type { BoardCard as BoardCardModel, BoardColumnId } from "@/types";
import { getTaskAutoReviewCancelButtonLabel } from "@/types";
import type { WaitingOnTask } from "@/utils/linked-task-queue";
import { formatPathForDisplay } from "@/utils/path-display";
import { useMeasure } from "@/utils/react-use";
import { getTaskUserAttentionPrompt, isTaskAwaitingUserInput } from "@/utils/task-attention";
import { clampTextWithInlineSuffix, getTaskDisplayTitle, getTaskPromptDescription } from "@/utils/task-prompt";
import { hasRecordedTaskUsage } from "@/utils/task-usage";
import { DEFAULT_TEXT_MEASURE_FONT, measureTextWidth, readElementFontShorthand } from "@/utils/text-measure";

interface CardSessionActivity {
	dotColor: string;
	text: string;
}

const SESSION_ACTIVITY_COLOR = {
	thinking: "var(--color-status-blue)",
	success: "var(--color-status-green)",
	waiting: "var(--color-status-gold)",
	error: "var(--color-status-red)",
	warning: "var(--color-status-orange)",
	muted: "var(--color-text-tertiary)",
	secondary: "var(--color-text-secondary)",
} as const;

const DESCRIPTION_COLLAPSE_LINES = 3;
const DESCRIPTION_EXPANDED_MAX_LINES = 10;
const DESCRIPTION_EXPAND_LABEL = "See more";
const DESCRIPTION_COLLAPSE_LABEL = "Less";
const DESCRIPTION_COLLAPSE_SUFFIX = `… ${DESCRIPTION_EXPAND_LABEL}`;
const DESCRIPTION_EXPANDED_SUFFIX = `… ${DESCRIPTION_COLLAPSE_LABEL}`;

function reconstructTaskWorktreeDisplayPath(taskId: string, workspacePath: string | null | undefined): string | null {
	if (!workspacePath) {
		return null;
	}
	try {
		return buildTaskWorktreeDisplayPath(taskId, workspacePath);
	} catch {
		return null;
	}
}

function extractToolInputSummaryFromActivityText(activityText: string, toolName: string): string | null {
	const escapedToolName = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = activityText.match(
		new RegExp(`^(?:Using|Completed|Failed|Calling)\\s+${escapedToolName}(?::\\s*(.+))?$`),
	);
	if (!match) {
		return null;
	}
	const rawSummary = match[1]?.trim() ?? "";
	if (!rawSummary) {
		return null;
	}
	if (activityText.startsWith("Failed ")) {
		const [operationSummary] = rawSummary.split(": ");
		return operationSummary?.trim() || null;
	}
	return rawSummary;
}

function parseToolCallFromActivityText(
	activityText: string,
): { toolName: string; toolInputSummary: string | null } | null {
	const match = activityText.match(/^(?:Using|Completed|Failed|Calling)\s+([^:()]+?)(?::\s*(.+))?$/);
	if (!match?.[1]) {
		return null;
	}
	const toolName = match[1].trim();
	if (!toolName) {
		return null;
	}
	const rawSummary = match[2]?.trim() ?? "";
	if (!rawSummary) {
		return { toolName, toolInputSummary: null };
	}
	if (activityText.startsWith("Failed ")) {
		const [operationSummary] = rawSummary.split(": ");
		return {
			toolName,
			toolInputSummary: operationSummary?.trim() || null,
		};
	}
	return {
		toolName,
		toolInputSummary: rawSummary,
	};
}

function resolveToolCallLabel(
	activityText: string | undefined,
	toolName: string | null,
	toolInputSummary: string | null,
): string | null {
	if (toolName) {
		const parsedSummary = extractToolInputSummaryFromActivityText(activityText ?? "", toolName);
		if (!toolInputSummary && !parsedSummary) {
			return null;
		}
		return formatClineToolCallLabel(toolName, toolInputSummary ?? parsedSummary);
	}
	if (!activityText) {
		return null;
	}
	const parsed = parseToolCallFromActivityText(activityText);
	if (!parsed) {
		return null;
	}
	return formatClineToolCallLabel(parsed.toolName, parsed.toolInputSummary);
}

function isCardCreditLimitError(summary: RuntimeTaskSessionSummary | undefined): boolean {
	if (!summary) {
		return false;
	}
	if (summary.state !== "awaiting_review" && summary.state !== "failed" && summary.state !== "interrupted") {
		return false;
	}
	return summary.latestHookActivity?.notificationType === "credit_limit";
}

function getCardSessionActivity(summary: RuntimeTaskSessionSummary | undefined): CardSessionActivity | null {
	if (!summary) {
		return null;
	}
	if (isCardCreditLimitError(summary)) {
		return { dotColor: SESSION_ACTIVITY_COLOR.warning, text: "Out of credits" };
	}
	if (isTaskAwaitingUserInput(summary)) {
		return {
			dotColor: SESSION_ACTIVITY_COLOR.waiting,
			text: getTaskUserAttentionPrompt(summary) ?? "Waiting for your response",
		};
	}
	const hookActivity = summary.latestHookActivity;
	const activityText = hookActivity?.activityText?.trim();
	const toolName = hookActivity?.toolName?.trim() ?? null;
	const toolInputSummary = hookActivity?.toolInputSummary?.trim() ?? null;
	const finalMessage = hookActivity?.finalMessage?.trim();
	const hookEventName = hookActivity?.hookEventName?.trim() ?? null;
	if (summary.state === "awaiting_review" && finalMessage) {
		return { dotColor: SESSION_ACTIVITY_COLOR.success, text: finalMessage };
	}
	if (
		finalMessage &&
		!toolName &&
		(hookEventName === "assistant_delta" || hookEventName === "agent_end" || hookEventName === "turn_start")
	) {
		return {
			dotColor: summary.state === "running" ? SESSION_ACTIVITY_COLOR.thinking : SESSION_ACTIVITY_COLOR.success,
			text: finalMessage,
		};
	}
	if (activityText) {
		let dotColor: string =
			summary.state === "failed" ? SESSION_ACTIVITY_COLOR.error : SESSION_ACTIVITY_COLOR.thinking;
		let text = activityText;
		const toolCallLabel = resolveToolCallLabel(activityText, toolName, toolInputSummary);
		if (toolCallLabel) {
			if (text.startsWith("Failed ")) {
				dotColor = SESSION_ACTIVITY_COLOR.error;
			}
			return {
				dotColor,
				text: toolCallLabel,
			};
		}
		if (text.startsWith("Final: ")) {
			dotColor = SESSION_ACTIVITY_COLOR.success;
			text = text.slice(7);
		} else if (text.startsWith("Agent: ")) {
			text = text.slice(7);
		} else if (text.startsWith("Waiting for approval")) {
			dotColor = SESSION_ACTIVITY_COLOR.waiting;
		} else if (text.startsWith("Waiting for review")) {
			dotColor = SESSION_ACTIVITY_COLOR.success;
		} else if (text.startsWith("Failed ")) {
			dotColor = SESSION_ACTIVITY_COLOR.error;
		} else if (text === "Agent active" || text === "Working on task" || text.startsWith("Resumed")) {
			return { dotColor: SESSION_ACTIVITY_COLOR.thinking, text: "Thinking..." };
		}
		return { dotColor, text };
	}
	if (summary.state === "failed") {
		const failedText = finalMessage ?? activityText ?? "Task failed to start";
		return { dotColor: SESSION_ACTIVITY_COLOR.error, text: failedText };
	}
	if (summary.state === "awaiting_review") {
		return { dotColor: SESSION_ACTIVITY_COLOR.success, text: "Waiting for review" };
	}
	if (summary.state === "running") {
		return { dotColor: SESSION_ACTIVITY_COLOR.thinking, text: "Thinking..." };
	}
	return null;
}

/**
 * One board card. Every prop is a scalar, a reference that only changes when
 * that card changes (`card`, `sessionSummary`, `nextUpTasks`, `waitingOnTasks`),
 * or a stable handler, so the default shallow memo comparison is enough to skip
 * a re-render when the board re-renders for another card, a session tick, or an
 * unrelated loading flag. Call sites must keep those inputs stable - see
 * `board-column.tsx` for the per-card click handler and `kanban-board.tsx` for
 * the "Up next" / "Waiting on" lists.
 */
export const BoardCard = memo(function BoardCard({
	card,
	index,
	columnId,
	sessionSummary,
	selected = false,
	onClick,
	onStart,
	onMoveToTrash,
	onCleanupRetainedWorktree,
	onResumeSession,
	onRemoveQueuedTaskStart,
	onSaveTitle,
	onCommit,
	onOpenPr,
	onCancelAutomaticAction,
	isCommitLoading = false,
	isOpenPrLoading = false,
	isMoveToTrashLoading = false,
	onDependencyPointerDown,
	onDependencyPointerEnter,
	onDependencyLinkSelect,
	onBeginDependencyLink,
	canBeginDependencyLink = false,
	isDependencySource = false,
	isDependencyTarget = false,
	isDependencyLinking = false,
	workspacePath,
	defaultClineModelId = null,
	nextUpTasks,
	waitingOnTasks,
}: {
	card: BoardCardModel;
	index: number;
	columnId: BoardColumnId;
	sessionSummary?: RuntimeTaskSessionSummary;
	selected?: boolean;
	/**
	 * Receives the card so a parent can hand one stable handler to every card
	 * instead of allocating a closure per card per render.
	 */
	onClick?: (card: BoardCardModel) => void;
	onStart?: (taskId: string) => void;
	onMoveToTrash?: (taskId: string) => void;
	/** Removes a Done card's retained worktree (explicit user action). */
	onCleanupRetainedWorktree?: (taskId: string) => void;
	onResumeSession?: (taskId: string) => void;
	/** Drops this card from the "start when a slot frees" queue. */
	onRemoveQueuedTaskStart?: (taskId: string) => void;
	onSaveTitle?: (taskId: string, title: string) => void;
	onCommit?: (taskId: string) => void;
	onOpenPr?: (taskId: string) => void;
	onCancelAutomaticAction?: (taskId: string) => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	isMoveToTrashLoading?: boolean;
	onDependencyPointerDown?: (taskId: string, event: MouseEvent<HTMLElement>) => void;
	onDependencyPointerEnter?: (taskId: string) => void;
	/** Completes an armed "Link to Task" when this card is clicked or tapped. */
	onDependencyLinkSelect?: (taskId: string) => void;
	/** Starts a click/tap link from this card's overflow menu. */
	onBeginDependencyLink?: (taskId: string) => void;
	/** Whether this card has at least one task it could link to. */
	canBeginDependencyLink?: boolean;
	isDependencySource?: boolean;
	isDependencyTarget?: boolean;
	isDependencyLinking?: boolean;
	workspacePath?: string | null;
	defaultClineModelId?: string | null;
	nextUpTasks?: BoardCardModel[];
	waitingOnTasks?: WaitingOnTask[];
}): React.ReactElement {
	const [isHovered, setIsHovered] = useState(false);
	const [isEditingTitle, setIsEditingTitle] = useState(false);
	const [draftTitle, setDraftTitle] = useState(card.title);
	const titleInputRef = useRef<HTMLInputElement | null>(null);
	const titleEditCancelledRef = useRef(false);
	const [descriptionContainerRef, descriptionRect] = useMeasure<HTMLDivElement>();
	const descriptionRef = useRef<HTMLParagraphElement | null>(null);
	const [descriptionWidthFallback, setDescriptionWidthFallback] = useState(0);
	const [descriptionFont, setDescriptionFont] = useState(DEFAULT_TEXT_MEASURE_FONT);
	const [isDescriptionExpanded, setIsDescriptionExpanded] = useState(false);
	const reviewWorkspaceSnapshot = useTaskWorkspaceSnapshotValue(card.id);
	const isTrashCard = columnId === "trash";
	const descriptionWidth = descriptionRect.width > 0 ? descriptionRect.width : descriptionWidthFallback;
	const rawSessionActivity = useMemo(() => getCardSessionActivity(sessionSummary), [sessionSummary]);
	const lastSessionActivityRef = useRef<CardSessionActivity | null>(null);
	const lastSessionActivityCardIdRef = useRef<string | null>(null);
	if (lastSessionActivityCardIdRef.current !== card.id) {
		lastSessionActivityCardIdRef.current = card.id;
		lastSessionActivityRef.current = null;
	}
	if (rawSessionActivity) {
		lastSessionActivityRef.current = rawSessionActivity;
	}
	const sessionActivity = rawSessionActivity ?? lastSessionActivityRef.current;
	const needsInput = columnId === "review" && isTaskAwaitingUserInput(sessionSummary);
	const needsInputPrompt = needsInput ? getTaskUserAttentionPrompt(sessionSummary) : null;
	// Interruption is not completion: the card keeps living where it was, so the
	// resume affordance belongs on the card instead of only in Done.
	const isInterruptedSession = !isTrashCard && sessionSummary?.state === "interrupted";
	// The session the client already has is authoritative for liveness. If this
	// card's column disagrees with it (a stale save put it back in backlog while
	// the agent ran), say so instead of quietly rendering the stale column.
	const sessionColumnMismatch = findSessionColumnMismatch({
		columnId,
		sessionState: sessionSummary?.state,
	});
	// Read from the queue store instead of a prop: only the affected card should
	// re-render when the queue changes.
	const isQueuedToStart = useIsTaskStartQueued(card.id);
	// Same reasoning for the restore-failure marker: it stays on the card after a
	// failed restore so the outcome cannot be missed like a transient toast.
	const restoreFailure = useTaskRestoreFailure(card.id);
	const autoReviewNotice = columnId === "review" ? (card.autoReviewNotice ?? null) : null;
	// Same store pattern as the start queue: only the affected card re-renders
	// when the retained set changes.
	const isWorktreeRetained = useIsTaskWorktreeRetained(card.id);
	const displayTitle = useMemo(() => getTaskDisplayTitle(card), [card]);
	const displayDescription = useMemo(
		() => getTaskPromptDescription(card.prompt, displayTitle),
		[card.prompt, displayTitle],
	);

	useLayoutEffect(() => {
		if (descriptionRect.width > 0 || !displayDescription) {
			return;
		}
		const nextWidth = descriptionRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
		if (nextWidth > 0 && nextWidth !== descriptionWidthFallback) {
			setDescriptionWidthFallback(nextWidth);
		}
	}, [descriptionRect.width, descriptionWidthFallback, displayDescription]);

	useLayoutEffect(() => {
		setDescriptionFont(readElementFontShorthand(descriptionRef.current, DEFAULT_TEXT_MEASURE_FONT));
	}, [descriptionWidth, displayDescription]);

	useEffect(() => {
		setIsDescriptionExpanded(false);
	}, [card.id, displayDescription]);

	useEffect(() => {
		setDraftTitle(card.title);
		setIsEditingTitle(false);
	}, [card.id, card.title]);

	useEffect(() => {
		if (!isEditingTitle) {
			return;
		}
		window.requestAnimationFrame(() => {
			titleInputRef.current?.focus();
			titleInputRef.current?.select();
		});
	}, [isEditingTitle]);

	const stopEvent = (event: MouseEvent<HTMLElement>) => {
		event.preventDefault();
		event.stopPropagation();
	};

	const submitTitle = () => {
		if (titleEditCancelledRef.current) {
			titleEditCancelledRef.current = false;
			return;
		}
		setIsEditingTitle(false);
		if (!onSaveTitle) {
			return;
		}
		const trimmed = draftTitle.trim();
		if (trimmed === card.title) {
			return;
		}
		onSaveTitle(card.id, trimmed);
	};

	const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			titleInputRef.current?.blur();
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			titleEditCancelledRef.current = true;
			setDraftTitle(card.title);
			setIsEditingTitle(false);
			titleInputRef.current?.blur();
		}
	};

	const isDescriptionMeasured = descriptionRect.width > 0;

	const descriptionDisplay = useMemo(() => {
		if (!displayDescription) {
			return {
				collapsed: { text: "", isTruncated: false },
				expanded: { text: "", isTruncated: false },
			};
		}
		if (descriptionWidth <= 0) {
			return {
				collapsed: { text: displayDescription, isTruncated: false },
				expanded: { text: displayDescription, isTruncated: false },
			};
		}
		const measure = (value: string) => measureTextWidth(value, descriptionFont);
		return {
			collapsed: clampTextWithInlineSuffix(displayDescription, {
				maxWidthPx: descriptionWidth,
				maxLines: DESCRIPTION_COLLAPSE_LINES,
				suffix: DESCRIPTION_COLLAPSE_SUFFIX,
				measureText: measure,
			}),
			expanded: clampTextWithInlineSuffix(displayDescription, {
				maxWidthPx: descriptionWidth,
				maxLines: DESCRIPTION_EXPANDED_MAX_LINES,
				suffix: DESCRIPTION_EXPANDED_SUFFIX,
				measureText: measure,
			}),
		};
	}, [descriptionFont, descriptionWidth, displayDescription]);

	const isCreditLimit = isCardCreditLimitError(sessionSummary);
	const renderStatusMarker = () => {
		if (isCreditLimit) {
			return <AlertTriangle size={12} className="text-status-orange" />;
		}
		if (columnId === "in_progress") {
			if (sessionSummary?.state === "failed") {
				return <AlertCircle size={12} className="text-status-red" />;
			}
			// An interrupted session is not working on anything; the badge below
			// carries the state, and a spinner here would claim it is still running.
			if (sessionSummary?.state === "interrupted") {
				return null;
			}
			return <Spinner size={12} />;
		}
		return null;
	};
	const statusMarker = renderStatusMarker();
	const showWorkspaceStatus = columnId === "in_progress" || columnId === "review" || isTrashCard;
	const reviewWorkspacePath = reviewWorkspaceSnapshot
		? formatPathForDisplay(reviewWorkspaceSnapshot.path)
		: isTrashCard
			? reconstructTaskWorktreeDisplayPath(card.id, workspacePath)
			: null;
	const reviewRefLabel = reviewWorkspaceSnapshot?.branch ?? reviewWorkspaceSnapshot?.headCommit?.slice(0, 8) ?? "HEAD";
	const reviewChangeSummary = reviewWorkspaceSnapshot
		? reviewWorkspaceSnapshot.changedFiles == null
			? null
			: {
					filesLabel: `${reviewWorkspaceSnapshot.changedFiles} ${reviewWorkspaceSnapshot.changedFiles === 1 ? "file" : "files"}`,
					additions: reviewWorkspaceSnapshot.additions ?? 0,
					deletions: reviewWorkspaceSnapshot.deletions ?? 0,
				}
		: null;
	const showReviewGitActions = columnId === "review" && (reviewWorkspaceSnapshot?.changedFiles ?? 0) > 0;
	const isAnyGitActionLoading = isCommitLoading || isOpenPrLoading;
	const cancelAutomaticActionLabel =
		!isTrashCard && card.autoReviewEnabled ? getTaskAutoReviewCancelButtonLabel(card.autoReviewMode) : null;
	const agentOverrideLabel = useMemo(
		() => (card.agentId ? (getRuntimeAgentCatalogEntry(card.agentId)?.label ?? card.agentId) : null),
		[card.agentId],
	);
	const modelOverrideLabel = useMemo(() => {
		if (card.clineSettings === undefined) {
			return null;
		}
		const explicitReasoningLabel = card.clineSettings.reasoningEffort
			? formatClineReasoningEffortLabel(card.clineSettings.reasoningEffort)
			: !card.clineSettings.providerId && !card.clineSettings.modelId
				? "Default"
				: null;
		if (card.clineSettings.providerId && !card.clineSettings.modelId) {
			const providerLabel = `Provider: ${card.clineSettings.providerId}`;
			return explicitReasoningLabel ? `${providerLabel} (${explicitReasoningLabel})` : providerLabel;
		}
		const effectiveModelId = card.clineSettings.modelId ?? defaultClineModelId;
		if (!effectiveModelId) {
			return explicitReasoningLabel ? `Default model (${explicitReasoningLabel})` : null;
		}
		const modelName = resolveClineModelDisplayName(effectiveModelId);
		if (explicitReasoningLabel) {
			return `${modelName} (${explicitReasoningLabel})`;
		}
		const inheritedReasoningEffort = "";
		return formatClineSelectedModelButtonText({
			modelName,
			reasoningEffort: inheritedReasoningEffort,
			showReasoningEffort: Boolean(inheritedReasoningEffort),
		});
	}, [card.clineSettings, defaultClineModelId]);
	const taskAgentSettingsLabel = useMemo(() => {
		const parts = [agentOverrideLabel, modelOverrideLabel].filter((value): value is string => Boolean(value));
		return parts.length > 0 ? parts.join(" · ") : null;
	}, [agentOverrideLabel, modelOverrideLabel]);

	const activeDescriptionDisplay = isDescriptionExpanded ? descriptionDisplay.expanded : descriptionDisplay.collapsed;

	// Single source of truth for the card's actions: the same sections feed the
	// right-click menu and the overflow dropdown.
	const cardActionSections = useMemo<MenuSectionSpec[]>(() => {
		const resumeSessionItem: MenuItemSpec | null = onResumeSession
			? {
					id: "resume",
					// A Done card's worktree is gone, so restoring it starts a new one.
					// An interrupted card usually still has its worktree, so resuming
					// continues in place and the work stays where the agent left it.
					label: isTrashCard ? "Restore session in new worktree" : "Resume interrupted session",
					icon: RotateCcw,
					onSelect: () => onResumeSession(card.id),
				}
			: null;
		if (isTrashCard) {
			const doneItems: MenuItemSpec[] = [];
			if (isWorktreeRetained && onCleanupRetainedWorktree) {
				doneItems.push({
					id: "cleanup-worktree",
					label: "Clean up worktree",
					icon: FolderX,
					onSelect: () => onCleanupRetainedWorktree(card.id),
				});
			}
			if (resumeSessionItem) {
				doneItems.push(resumeSessionItem);
			}
			return doneItems.length > 0 ? [{ id: "restore", items: doneItems }] : [];
		}

		const sections: MenuSectionSpec[] = [];
		const primaryItems: MenuItemSpec[] = [];
		if (onClick) {
			primaryItems.push({
				id: "open",
				// `Rename task` below only edits the title, so this entry must read as
				// the way into the card detail view (prompt, base ref, agent).
				label: columnId === "backlog" ? "Edit task details" : "Open details",
				icon: columnId === "backlog" ? SquarePen : ExternalLink,
				onSelect: () => onClick(card),
			});
		}
		if (onSaveTitle) {
			primaryItems.push({
				id: "rename",
				label: "Rename task",
				icon: Pencil,
				// The title input takes focus as the menu closes, so the menu must
				// not hand focus back to its trigger (that would blur the input and
				// cancel the rename).
				keepFocusOnClose: true,
				onSelect: () => {
					setDraftTitle(card.title);
					setIsEditingTitle(true);
				},
			});
		}
		if (primaryItems.length > 0) {
			sections.push({ id: "primary", items: primaryItems });
		}

		const actionItems: MenuItemSpec[] = [];
		if (columnId === "backlog" && onStart) {
			actionItems.push({
				id: "start",
				label: "Start task",
				icon: Play,
				onSelect: () => onStart(card.id),
			});
		}
		if (showReviewGitActions && onCommit) {
			actionItems.push({
				id: "commit",
				label: "Commit",
				icon: GitCommit,
				disabled: isAnyGitActionLoading,
				onSelect: () => onCommit(card.id),
			});
		}
		if (showReviewGitActions && onOpenPr) {
			actionItems.push({
				id: "open-pr",
				label: "Open PR",
				icon: GitPullRequest,
				disabled: isAnyGitActionLoading,
				onSelect: () => onOpenPr(card.id),
			});
		}
		if (onBeginDependencyLink && canBeginDependencyLink) {
			actionItems.push({
				id: "link-to-task",
				label: "Link to Task",
				icon: Link2,
				onSelect: () => onBeginDependencyLink(card.id),
			});
		}
		if (onMoveToTrash) {
			actionItems.push({
				id: "move-to-done",
				label: "Move to Done",
				icon: Trash2,
				danger: true,
				disabled: isMoveToTrashLoading,
				onSelect: () => onMoveToTrash(card.id),
			});
		}
		if (actionItems.length > 0) {
			sections.push({ id: "actions", items: actionItems });
		}

		if (cancelAutomaticActionLabel && onCancelAutomaticAction) {
			sections.push({
				id: "automatic",
				items: [
					{
						id: "cancel-automatic",
						label: cancelAutomaticActionLabel,
						icon: Ban,
						onSelect: () => onCancelAutomaticAction(card.id),
					},
				],
			});
		}

		// An interrupted card is not finished, so its resume entry must be
		// reachable from the card itself - not only from the detail view.
		if (isQueuedToStart && onRemoveQueuedTaskStart) {
			primaryItems.push({
				id: "remove-queued-start",
				label: "Remove from start queue",
				icon: XCircle,
				onSelect: () => onRemoveQueuedTaskStart(card.id),
			});
		}
		if (isInterruptedSession && resumeSessionItem) {
			sections.push({ id: "recover", items: [resumeSessionItem] });
		}

		return sections;
	}, [
		canBeginDependencyLink,
		cancelAutomaticActionLabel,
		card,
		columnId,
		isAnyGitActionLoading,
		isInterruptedSession,
		isMoveToTrashLoading,
		isTrashCard,
		isWorktreeRetained,
		onCleanupRetainedWorktree,
		onBeginDependencyLink,
		onCancelAutomaticAction,
		onClick,
		onCommit,
		onMoveToTrash,
		onOpenPr,
		onResumeSession,
		onRemoveQueuedTaskStart,
		onSaveTitle,
		onStart,
		showReviewGitActions,
	]);

	return (
		<Draggable draggableId={card.id} index={index} isDragDisabled={false}>
			{(provided, snapshot) => {
				const isDragging = snapshot.isDragging;
				const cardContent = (
					<div
						ref={provided.innerRef}
						{...provided.draggableProps}
						{...provided.dragHandleProps}
						className="kb-board-card-shell"
						data-task-id={card.id}
						data-column-id={columnId}
						data-selected={selected}
						onMouseDownCapture={(event) => {
							// Completed tasks are read-only and cannot start dependency links.
							if (isTrashCard) {
								return;
							}
							if (isDependencyLinking) {
								event.preventDefault();
								event.stopPropagation();
								return;
							}
							if (!event.metaKey && !event.ctrlKey) {
								return;
							}
							const target = event.target as HTMLElement | null;
							if (target?.closest("button, a, input, textarea, [contenteditable='true']")) {
								return;
							}
							event.preventDefault();
							event.stopPropagation();
							onDependencyPointerDown?.(card.id, event);
						}}
						onClick={(event) => {
							if (isDependencyLinking) {
								event.preventDefault();
								event.stopPropagation();
								// While a "Link to Task" is armed a tap/click on this card
								// is the target selection, not a request to open it.
								onDependencyLinkSelect?.(card.id);
								return;
							}
							if (event.metaKey || event.ctrlKey) {
								return;
							}
							const target = event.target as HTMLElement | null;
							if (target?.closest("button, a, input, textarea, [contenteditable='true']")) {
								return;
							}
							if (!snapshot.isDragging && onClick) {
								onClick(card);
							}
						}}
						style={{
							...provided.draggableProps.style,
							marginBottom: 6,
							cursor: "grab",
						}}
						onMouseEnter={() => {
							setIsHovered(true);
							onDependencyPointerEnter?.(card.id);
						}}
						onMouseMove={() => {
							if (!isDependencyLinking) {
								return;
							}
							onDependencyPointerEnter?.(card.id);
						}}
						onMouseLeave={() => setIsHovered(false)}
					>
						<div
							className={cn(
								"rounded-md border border-border-bright bg-surface-2 p-2.5",
								"cursor-pointer hover:bg-surface-3 hover:border-border-bright",
								"group/card",
								isDragging && "shadow-lg",
								isHovered && "bg-surface-3 border-border-bright",
								isDependencySource && "kb-board-card-dependency-source",
								isDependencyTarget && "kb-board-card-dependency-target",
							)}
						>
							<div className="flex items-center -mr-2.5" style={{ minHeight: 24 }}>
								{statusMarker ? <div className="inline-flex items-center mr-2">{statusMarker}</div> : null}
								<div className="flex-1 min-w-0">
									{isEditingTitle ? (
										<input
											ref={titleInputRef}
											value={draftTitle}
											onChange={(event) => setDraftTitle(event.currentTarget.value)}
											onBlur={submitTitle}
											onKeyDown={handleTitleKeyDown}
											onMouseDown={(event) => {
												event.stopPropagation();
											}}
											onContextMenu={(event) => {
												event.stopPropagation();
											}}
											className="h-7 w-full rounded-md border border-border-focus bg-surface-2 px-2 text-sm font-medium text-text-primary focus:outline-none"
										/>
									) : (
										<Tooltip content={displayTitle} side="top">
											<p
												className={cn(
													"kb-line-clamp-1 m-0 font-medium text-sm",
													isTrashCard && "line-through text-text-tertiary",
												)}
											>
												{displayTitle}
											</p>
										</Tooltip>
									)}
								</div>
								{columnId === "backlog" ? (
									<Button
										icon={<Play size={14} />}
										variant="ghost"
										size="sm"
										aria-label="Start task"
										onMouseDown={stopEvent}
										onClick={(event) => {
											stopEvent(event);
											onStart?.(card.id);
										}}
									/>
								) : isTrashCard || isInterruptedSession ? (
									<Tooltip
										side="bottom"
										content={
											isTrashCard ? (
												<>
													Restore session
													<br />
													in new worktree
												</>
											) : (
												"Resume the interrupted session"
											)
										}
									>
										<Button
											icon={<RotateCcw size={12} />}
											variant="ghost"
											size="sm"
											aria-label={isTrashCard ? "Restore task from done" : "Resume interrupted task"}
											onMouseDown={stopEvent}
											onClick={(event) => {
												stopEvent(event);
												onResumeSession?.(card.id);
											}}
										/>
									</Tooltip>
								) : columnId === "review" ? (
									<Button
										icon={isMoveToTrashLoading ? <Spinner size={13} /> : <Trash2 size={13} />}
										variant="ghost"
										size="sm"
										disabled={isMoveToTrashLoading}
										aria-label="Move task to done"
										onMouseDown={stopEvent}
										onClick={(event) => {
											stopEvent(event);
											onMoveToTrash?.(card.id);
										}}
									/>
								) : null}
								<BoardCardOverflowMenu sections={cardActionSections} />
							</div>
							{needsInput ? (
								<div className="mt-1.5">
									<NeedsInputBadge hint={needsInputPrompt} />
								</div>
							) : null}
							{isQueuedToStart ? (
								<div className="mt-1.5">
									<QueuedTaskStartBadge />
								</div>
							) : null}
							{isInterruptedSession ? (
								<div className="mt-1.5">
									<InterruptedSessionBadge interruption={sessionSummary?.interruption} />
								</div>
							) : null}
							{sessionColumnMismatch && sessionSummary ? (
								<div className="mt-1.5">
									<SessionColumnMismatchBadge
										sessionState={sessionSummary.state}
										appliedColumnId={sessionColumnMismatch}
									/>
								</div>
							) : null}
							{restoreFailure ? (
								<div className="mt-1.5">
									<RestoreFailedBadge failure={restoreFailure} />
								</div>
							) : null}
							{autoReviewNotice ? (
								<div className="mt-1.5">
									<CommitNotLandedBadge notice={autoReviewNotice} />
								</div>
							) : null}
							{waitingOnTasks && waitingOnTasks.length > 0 ? (
								<div className="mt-1.5">
									<WaitingOnTasksBadge tasks={waitingOnTasks} />
								</div>
							) : null}
							{nextUpTasks && nextUpTasks.length > 0 ? (
								<div className="mt-1.5">
									<NextUpTasksBadge tasks={nextUpTasks} gatingColumnId={columnId} />
								</div>
							) : null}
							{displayDescription ? (
								<div ref={descriptionContainerRef}>
									<p
										ref={descriptionRef}
										className={cn(
											"text-sm leading-[1.4]",
											isTrashCard ? "text-text-tertiary" : "text-text-secondary",
											!isDescriptionMeasured && !isDescriptionExpanded && "line-clamp-3",
										)}
										style={{
											margin: "2px 0 0",
										}}
									>
										{activeDescriptionDisplay.isTruncated
											? activeDescriptionDisplay.text
											: displayDescription}
										{activeDescriptionDisplay.isTruncated ? (
											<>
												{"… "}
												<button
													type="button"
													className="inline cursor-pointer rounded-sm text-text-tertiary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [font:inherit]"
													aria-expanded={isDescriptionExpanded}
													aria-label={
														isDescriptionExpanded
															? "Collapse task description"
															: "Expand task description"
													}
													onMouseDown={stopEvent}
													onClick={(event) => {
														stopEvent(event);
														setIsDescriptionExpanded(!isDescriptionExpanded);
													}}
												>
													{isDescriptionExpanded ? DESCRIPTION_COLLAPSE_LABEL : DESCRIPTION_EXPAND_LABEL}
												</button>
											</>
										) : isDescriptionExpanded && descriptionDisplay.collapsed.isTruncated ? (
											<>
												{" "}
												<button
													type="button"
													className="inline cursor-pointer rounded-sm text-text-tertiary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [font:inherit]"
													aria-expanded={isDescriptionExpanded}
													aria-label="Collapse task description"
													onMouseDown={stopEvent}
													onClick={(event) => {
														stopEvent(event);
														setIsDescriptionExpanded(false);
													}}
												>
													{DESCRIPTION_COLLAPSE_LABEL}
												</button>
											</>
										) : null}
									</p>
								</div>
							) : null}
							{taskAgentSettingsLabel ? (
								<div className="mt-1">
									<span
										className={cn(
											"inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs",
											isTrashCard
												? "border-border text-text-tertiary bg-surface-1"
												: "border-status-blue/30 bg-status-blue/10 text-status-blue",
										)}
									>
										<Bot size={12} className="shrink-0" />
										<span className="truncate">{taskAgentSettingsLabel}</span>
									</span>
								</div>
							) : null}
							{hasRecordedTaskUsage(sessionSummary?.usage) ? (
								<div className="mt-1">
									<TaskUsageBadge usage={sessionSummary?.usage} />
								</div>
							) : null}
							{sessionActivity ? (
								<div
									className="flex gap-1.5 items-start mt-1.5"
									style={{
										color: isTrashCard ? SESSION_ACTIVITY_COLOR.muted : undefined,
									}}
								>
									<span
										className="inline-block shrink-0 rounded-full"
										style={{
											width: 6,
											height: 6,
											backgroundColor: isTrashCard ? SESSION_ACTIVITY_COLOR.muted : sessionActivity.dotColor,
											marginTop: 4,
										}}
									/>
									<div className="min-w-0 flex-1">
										<p className="m-0 font-mono truncate" style={{ fontSize: 12 }}>
											{sessionActivity.text}
										</p>
									</div>
								</div>
							) : null}
							{showWorkspaceStatus && reviewWorkspacePath ? (
								<p
									className="font-mono"
									style={{
										margin: "4px 0 0",
										fontSize: 12,
										lineHeight: 1.4,
										whiteSpace: "normal",
										overflowWrap: "anywhere",
										color: isTrashCard ? SESSION_ACTIVITY_COLOR.muted : undefined,
									}}
								>
									{isTrashCard ? (
										<span
											style={{
												color: SESSION_ACTIVITY_COLOR.muted,
												textDecoration: "line-through",
											}}
										>
											{reviewWorkspacePath}
										</span>
									) : reviewWorkspaceSnapshot ? (
										<>
											<span style={{ color: SESSION_ACTIVITY_COLOR.secondary }}>{reviewWorkspacePath}</span>
											<GitBranch
												size={10}
												style={{
													display: "inline",
													color: SESSION_ACTIVITY_COLOR.secondary,
													margin: "0px 4px 2px",
													verticalAlign: "middle",
												}}
											/>
											<span style={{ color: SESSION_ACTIVITY_COLOR.secondary }}>{reviewRefLabel}</span>
											{reviewChangeSummary ? (
												<>
													<span style={{ color: SESSION_ACTIVITY_COLOR.muted }}> (</span>
													<span style={{ color: SESSION_ACTIVITY_COLOR.muted }}>
														{reviewChangeSummary.filesLabel}
													</span>
													<span className="text-status-green"> +{reviewChangeSummary.additions}</span>
													<span className="text-status-red"> -{reviewChangeSummary.deletions}</span>
													<span style={{ color: SESSION_ACTIVITY_COLOR.muted }}>)</span>
												</>
											) : null}
										</>
									) : null}
								</p>
							) : null}
							{showReviewGitActions ? (
								<div className="flex gap-1.5 mt-1.5">
									<Button
										variant="primary"
										size="sm"
										icon={isCommitLoading ? <Spinner size={12} /> : undefined}
										disabled={isAnyGitActionLoading}
										style={{ flex: "1 1 0" }}
										onMouseDown={stopEvent}
										onClick={(event) => {
											stopEvent(event);
											onCommit?.(card.id);
										}}
									>
										Commit
									</Button>
									<Button
										variant="primary"
										size="sm"
										icon={isOpenPrLoading ? <Spinner size={12} /> : undefined}
										disabled={isAnyGitActionLoading}
										style={{ flex: "1 1 0" }}
										onMouseDown={stopEvent}
										onClick={(event) => {
											stopEvent(event);
											onOpenPr?.(card.id);
										}}
									>
										Open PR
									</Button>
								</div>
							) : null}
							{cancelAutomaticActionLabel && onCancelAutomaticAction ? (
								<Button
									size="sm"
									fill
									style={{ marginTop: 12 }}
									onMouseDown={stopEvent}
									onClick={(event) => {
										stopEvent(event);
										onCancelAutomaticAction(card.id);
									}}
								>
									{cancelAutomaticActionLabel}
								</Button>
							) : null}
						</div>
					</div>
				);

				const draggableContent = <ContextMenuArea sections={cardActionSections}>{cardContent}</ContextMenuArea>;

				if (isDragging && typeof document !== "undefined") {
					return createPortal(draggableContent, document.body);
				}
				return draggableContent;
			}}
		</Draggable>
	);
});

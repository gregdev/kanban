// Layout component for the native Cline chat panel.
// Rendering lives here, while session state and action wiring come from the
// controller hook so multiple surfaces can share the same behavior.

import { AlertTriangle, ArrowDown, Play } from "lucide-react";
import React, {
	type ReactElement,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";

import { ClineChatComposer } from "@/components/detail-panels/cline-chat-composer";
import { ClineChatMessageItem } from "@/components/detail-panels/cline-chat-message-item";
import {
	type ChatScrollBehavior,
	CHAT_SCROLL_PIN_EPSILON_PX,
	resolveChatFollowOutput,
} from "@/components/detail-panels/chat-scroll-pin";
import {
	buildClineAgentModelPickerOptions,
	buildClineSelectedModelButtonText,
	getClineReasoningEnabledModelIds,
} from "@/components/detail-panels/cline-model-picker-options";
import { ClineThinkingIndicator } from "@/components/detail-panels/cline-thinking-indicator";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Link } from "@/components/ui/link";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { useChatScrollPin } from "@/hooks/use-chat-scroll-pin";
import { useClineChatPanelController } from "@/hooks/use-cline-chat-panel-controller";
import type { ClineChatActionResult } from "@/hooks/use-cline-chat-runtime-actions";
import type { ClineChatMessage } from "@/hooks/use-cline-chat-session";
import { useRuntimeSettingsClineController } from "@/hooks/use-runtime-settings-cline-controller";
import type {
	RuntimeClineReasoningEffort,
	RuntimeConfigResponse,
	RuntimeTaskClineSettings,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { TaskImage } from "@/types";

const CLINE_BUY_CREDITS_URL = "https://app.cline.bot/";

/**
 * The wrapper every transcript row is rendered in. It must stay a block-level,
 * non-flex container: bubbles size themselves (`w-fit` + `max-w-[85%]`), and a
 * flex parent would turn them into shrink-refusing flex items so a wide code
 * block inside a message pushes the whole transcript sideways instead of
 * scrolling inside its own `<pre>`.
 */
export const CLINE_CHAT_TRANSCRIPT_ROW_CLASS =
	"animate-[kb-message-enter_150ms_ease-out] px-2 py-1 motion-reduce:animate-none!";

const ClineCreditLimitNotice = React.memo(function ClineCreditLimitNotice() {
	return (
		<div className="mx-1 flex items-start gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 px-3 py-2 text-xs text-status-orange">
			<AlertTriangle size={14} className="mt-0.5 shrink-0" />
			<p className="m-0 min-w-0">
				Out of Cline credits.{" "}
				<Link href={CLINE_BUY_CREDITS_URL} external>
					Buy more credits
				</Link>{" "}
				to continue.
			</p>
		</div>
	);
});

type ChatFooterContext = {
	showAgentProgressIndicator: boolean;
	isCreditLimitNoticeVisible: boolean;
};

const ChatFooter = React.memo(function ChatFooter({ context }: { context?: ChatFooterContext }) {
	if (!context) {
		return null;
	}
	return (
		<div className="flex flex-col gap-2 px-2 pb-2">
			{context.showAgentProgressIndicator ? <ClineThinkingIndicator /> : null}
			{context.isCreditLimitNoticeVisible ? <ClineCreditLimitNotice /> : null}
		</div>
	);
});

export interface ClineAgentChatPanelHandle {
	appendToDraft: (text: string) => void;
	sendText: (text: string) => Promise<void>;
}

export interface ClineAgentChatPanelProps {
	taskId: string;
	summary: RuntimeTaskSessionSummary | null;
	taskColumnId?: string;
	defaultMode?: RuntimeTaskSessionMode;
	composerPlaceholder?: string;
	showComposerModeToggle?: boolean;
	workspaceId?: string | null;
	runtimeConfig?: RuntimeConfigResponse | null;
	taskClineSettings?: RuntimeTaskClineSettings;
	taskHasExplicitClineSettings?: boolean;
	onClineSettingsSaved?: () => void;
	onTaskClineSettingsChanged?: (settings: {
		providerId: string;
		modelId: string;
		reasoningEffort: RuntimeClineReasoningEffort | "";
	}) => void;
	onSendMessage?: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode; images?: TaskImage[] },
	) => Promise<ClineChatActionResult>;
	onCancelTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	/** Explicitly resume a turn that stopped mid-flight (`error` / `interrupted`). */
	onResumeTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	onLoadMessages?: (taskId: string) => Promise<ClineChatMessage[] | null>;
	incomingMessages?: ClineChatMessage[] | null;
	incomingMessage?: ClineChatMessage | null;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	onMoveToTrash?: () => void;
	isMoveToTrashLoading?: boolean;
	onCancelAutomaticAction?: () => void;
	cancelAutomaticActionLabel?: string | null;
	showMoveToTrash?: boolean;
	/** Renders a read-only transcript with no composer or turn controls. */
	readOnly?: boolean;
}

export const ClineAgentChatPanel = React.forwardRef<ClineAgentChatPanelHandle, ClineAgentChatPanelProps>(
	function ClineAgentChatPanel(
		{
			taskId,
			summary,
			taskColumnId = "in_progress",
			defaultMode = "act",
			composerPlaceholder = "Ask Cline to add, edit, start, or link tasks",
			showComposerModeToggle = true,
			workspaceId = null,
			runtimeConfig = null,
			taskClineSettings,
			taskHasExplicitClineSettings = false,
			onClineSettingsSaved,
			onTaskClineSettingsChanged,
			onSendMessage,
			onCancelTurn,
			onResumeTurn,
			onLoadMessages,
			incomingMessages,
			incomingMessage,
			onCommit,
			onOpenPr,
			isCommitLoading = false,
			isOpenPrLoading = false,
			onMoveToTrash,
			isMoveToTrashLoading = false,
			onCancelAutomaticAction,
			cancelAutomaticActionLabel,
			showMoveToTrash = false,
			readOnly = false,
		},
		ref,
	): ReactElement {
		const {
			draft,
			setDraft,
			messages,
			error,
			isTranscriptUnavailable,
			isSending,
			canSend,
			canCancel,
			canResumeTurn,
			isResuming,
			showReviewActions,
			showAgentProgressIndicator,
			showActionFooter,
			handleSendText,
			handleSendDraft,
			handleCancelTurn,
			handleResumeTurn,
		} = useClineChatPanelController({
			taskId,
			workspaceId,
			summary,
			taskColumnId,
			onSendMessage,
			onCancelTurn,
			onResumeTurn,
			onLoadMessages,
			incomingMessages,
			incomingMessage,
			onCommit,
			onOpenPr,
			onMoveToTrash,
			onCancelAutomaticAction,
			cancelAutomaticActionLabel,
			showMoveToTrash,
			readOnly,
		});
		// TODO: Persist per-task mode immediately when toggled so page refresh restores unsent mode changes.
		const modeByTaskIdRef = useRef<Map<string, RuntimeTaskSessionMode>>(new Map());
		const [composerError, setComposerError] = useState<string | null>(null);
		const [isSavingModel, setIsSavingModel] = useState(false);
		const isCreditLimitNoticeVisible = summary?.latestHookActivity?.notificationType === "credit_limit";
		const [mode, setMode] = useState<RuntimeTaskSessionMode>(() => {
			const persistedMode = modeByTaskIdRef.current.get(taskId);
			return persistedMode ?? summary?.mode ?? defaultMode;
		});
		const [draftImages, setDraftImages] = useState<TaskImage[]>([]);
		const virtuosoRef = useRef<VirtuosoHandle | null>(null);
		// Virtuoso renders the footer inside the scroller, so scrolling to the last item
		// with `align: "end"` is what lands on the true bottom (it adds the footer height).
		const scrollToBottom = useCallback((behavior: ChatScrollBehavior) => {
			virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior });
		}, []);
		const {
			pinned: isScrollPinned,
			isAtBottom,
			attachScroller,
			handleAtBottomStateChange,
			handleTotalListHeightChanged,
			handleScrollToBottom,
		} = useChatScrollPin({
			taskId,
			isStreaming: showAgentProgressIndicator,
			scrollToBottom,
		});
		const clineSettings = useRuntimeSettingsClineController({
			open: true,
			workspaceId,
			selectedAgentId: "cline",
			config: runtimeConfig,
			taskClineSettings,
		});

		const modelPickerOptions = useMemo(
			() => buildClineAgentModelPickerOptions(clineSettings.providerId, clineSettings.providerModels),
			[clineSettings.providerId, clineSettings.providerModels],
		);
		const modelOptions = modelPickerOptions.options;

		const selectedModel = useMemo(
			() => clineSettings.providerModels.find((model) => model.id === clineSettings.modelId) ?? null,
			[clineSettings.modelId, clineSettings.providerModels],
		);
		const reasoningEnabledModelIds = useMemo(
			() => getClineReasoningEnabledModelIds(clineSettings.providerModels),
			[clineSettings.providerModels],
		);

		const selectedModelButtonText = useMemo(
			() =>
				buildClineSelectedModelButtonText({
					modelOptions,
					selectedModelId: clineSettings.modelId,
					reasoningEffort: clineSettings.reasoningEffort,
					showReasoningEffort: clineSettings.selectedModelSupportsReasoningEffort,
					isModelLoading: clineSettings.isLoadingProviderModels,
					isModelSaving: isSavingModel,
				}),
			[
				clineSettings.isLoadingProviderModels,
				clineSettings.modelId,
				clineSettings.reasoningEffort,
				clineSettings.selectedModelSupportsReasoningEffort,
				isSavingModel,
				modelOptions,
			],
		);

		const panelError = composerError ?? error;
		const attachmentWarningMessage =
			draftImages.length > 0 && selectedModel?.supportsVision === false
				? "The selected Cline model may not accept image input. Choose a vision-capable model to use these images."
				: null;

		useEffect(() => {
			setComposerError(null);
		}, [taskId]);

		useEffect(() => {
			const persistedMode = modeByTaskIdRef.current.get(taskId);
			const nextMode = persistedMode ?? summary?.mode ?? defaultMode;
			modeByTaskIdRef.current.set(taskId, nextMode);
			setMode(nextMode);
			setDraftImages([]);
		}, [defaultMode, summary?.mode, taskId]);

		const handleModeChange = useCallback(
			(nextMode: RuntimeTaskSessionMode) => {
				modeByTaskIdRef.current.set(taskId, nextMode);
				setMode(nextMode);
			},
			[taskId],
		);

		type PersistClineModelSettingsOverrides = {
			modelId?: string;
			reasoningEffort?: RuntimeClineReasoningEffort | "";
		};

		const persistClineModelSettings = useCallback(
			async (overrides?: PersistClineModelSettingsOverrides): Promise<boolean> => {
				if (!workspaceId) {
					setComposerError("Select a workspace before choosing a Cline model.");
					return false;
				}
				if (clineSettings.providerId.trim().length === 0) {
					setComposerError("Choose a Cline provider in Settings before selecting a model.");
					return false;
				}
				setComposerError(null);
				setIsSavingModel(true);
				try {
					const nextModelId = overrides?.modelId ?? clineSettings.modelId;
					const nextReasoningEffort =
						overrides && "reasoningEffort" in overrides
							? overrides.reasoningEffort || ""
							: clineSettings.reasoningEffort;
					if (taskHasExplicitClineSettings) {
						onTaskClineSettingsChanged?.({
							providerId: clineSettings.providerId,
							modelId: nextModelId,
							reasoningEffort: nextReasoningEffort,
						});
						return true;
					}
					const result = await clineSettings.saveProviderSettings({
						modelId: nextModelId,
						reasoningEffort: nextReasoningEffort || null,
					});
					if (!result.ok) {
						setComposerError(result.message ?? "Could not save Cline model settings.");
						return false;
					}
					onClineSettingsSaved?.();
					return true;
				} finally {
					setIsSavingModel(false);
				}
			},
			[clineSettings, onClineSettingsSaved, onTaskClineSettingsChanged, taskHasExplicitClineSettings, workspaceId],
		);

		const handleSelectModel = useCallback(
			(nextModelId: string) => {
				if (nextModelId.trim() === clineSettings.modelId.trim()) {
					return;
				}
				clineSettings.setModelId(nextModelId);
				void persistClineModelSettings({ modelId: nextModelId });
			},
			[clineSettings.modelId, clineSettings.setModelId, persistClineModelSettings],
		);

		const handleSelectReasoningEffort = useCallback(
			(nextReasoningEffort: RuntimeClineReasoningEffort | "") => {
				if (nextReasoningEffort === clineSettings.reasoningEffort) {
					return;
				}
				clineSettings.setReasoningEffort(nextReasoningEffort);
				void persistClineModelSettings({ reasoningEffort: nextReasoningEffort });
			},
			[clineSettings.reasoningEffort, clineSettings.setReasoningEffort, persistClineModelSettings],
		);

		const handleAppendToDraft = useCallback(
			(text: string) => {
				const trimmed = text.trim();
				if (trimmed.length === 0) {
					return;
				}
				if (draft.trim().length === 0) {
					setDraft(trimmed);
					return;
				}
				setDraft(`${draft.trimEnd()}\n\n${trimmed}`);
			},
			[draft, setDraft],
		);

		const handleSendComposerText = useCallback(
			async (text: string): Promise<void> => {
				if (isSavingModel) {
					return;
				}
				if (clineSettings.hasUnsavedChanges) {
					const saved = await persistClineModelSettings();
					if (!saved) {
						return;
					}
				}
				await handleSendText(text, mode);
			},
			[clineSettings.hasUnsavedChanges, handleSendText, isSavingModel, mode, persistClineModelSettings],
		);

		useImperativeHandle(
			ref,
			() => ({
				appendToDraft: handleAppendToDraft,
				sendText: handleSendComposerText,
			}),
			[handleAppendToDraft, handleSendComposerText],
		);

		const handleComposerSend = useCallback(async () => {
			if (isSavingModel) {
				return;
			}
			if (clineSettings.hasUnsavedChanges) {
				const saved = await persistClineModelSettings();
				if (!saved) {
					return;
				}
			}
			const sent = await handleSendDraft(mode, draftImages);
			if (sent) {
				setDraftImages([]);
			}
		}, [
			clineSettings.hasUnsavedChanges,
			draftImages,
			handleSendDraft,
			isSavingModel,
			mode,
			persistClineModelSettings,
		]);

		// Memoised so the memoised footer does not re-render on every streamed delta.
		const footerContext = useMemo<ChatFooterContext>(
			() => ({ showAgentProgressIndicator, isCreditLimitNoticeVisible }),
			[isCreditLimitNoticeVisible, showAgentProgressIndicator],
		);

		return (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				{readOnly && messages.length === 0 && !isSending ? (
					<p className="m-0 flex-1 px-1 py-6 text-center text-xs text-text-tertiary">
						{isTranscriptUnavailable
							? "This task's transcript is no longer available. Finished transcripts are deleted by the retention window in Settings, or by Clear finished task history."
							: "No session transcript was recorded for this task."}
					</p>
				) : (
					<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
						<Virtuoso
							ref={virtuosoRef}
							key={taskId}
							className="min-h-0 min-w-0 flex-1"
							style={{ height: "100%" }}
							data={messages}
							initialTopMostItemIndex={messages.length > 0 ? messages.length - 1 : 0}
							computeItemKey={(_, message) => message.id}
							itemContent={(_, message) => (
								<div className={CLINE_CHAT_TRANSCRIPT_ROW_CLASS}>
									<ClineChatMessageItem message={message} isScrollPinned={isScrollPinned} />
								</div>
							)}
							followOutput={
								// The pin alone drives following. Virtuoso's `isAtBottom` argument must
								// stay out of this decision - see `resolveChatFollowOutput`.
								() => resolveChatFollowOutput(isScrollPinned)
							}
							atBottomThreshold={CHAT_SCROLL_PIN_EPSILON_PX}
							atBottomStateChange={handleAtBottomStateChange}
							totalListHeightChanged={handleTotalListHeightChanged}
							scrollerRef={attachScroller}
							context={footerContext}
							components={{ Footer: ChatFooter }}
						/>
						<div
							data-testid="chat-scroll-to-bottom"
							aria-hidden={isAtBottom}
							className={cn(
								"pointer-events-none absolute inset-x-0 bottom-0 flex justify-end p-2 transition-opacity duration-200 motion-reduce:transition-none",
								isAtBottom ? "opacity-0" : "opacity-100",
							)}
						>
							<Tooltip side="top" content="Scroll to bottom">
								<Button
									variant="default"
									size="sm"
									className="pointer-events-auto h-7 w-7 rounded-full p-0 shadow-lg"
									aria-label="Scroll to bottom"
									icon={<ArrowDown size={14} />}
									tabIndex={isAtBottom ? -1 : 0}
									onClick={handleScrollToBottom}
								/>
							</Tooltip>
						</div>
					</div>
				)}
				{panelError ? (
					<div className="border-t border-status-red/30 bg-status-red/10 px-2 py-2 text-xs text-status-red">
						{panelError}
					</div>
				) : null}
				{canResumeTurn ? (
					<div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 px-3 py-2 text-xs text-status-orange">
						<span className="min-w-0">This turn stopped before it finished.</span>
						<Button
							variant="primary"
							size="sm"
							icon={isResuming ? <Spinner size={12} /> : <Play size={14} />}
							disabled={isResuming}
							onClick={handleResumeTurn}
						>
							Resume turn
						</Button>
					</div>
				) : null}
				{readOnly ? (
					<div className="border-t border-border bg-surface-1 px-3 py-2 text-xs text-text-secondary">
						This task is done, so this transcript is read-only. Restore the task to continue the session.
					</div>
				) : (
					<div className="px-2 py-3">
						<ClineChatComposer
							taskId={taskId}
							draft={draft}
							onDraftChange={setDraft}
							images={draftImages}
							onImagesChange={setDraftImages}
							placeholder={
								canCancel ? "Queue a message — the agent reads it when this turn finishes" : composerPlaceholder
							}
							mode={mode}
							onModeChange={handleModeChange}
							showModeToggle={showComposerModeToggle}
							canSend={canSend}
							canCancel={canCancel}
							onSend={handleComposerSend}
							onCancel={handleCancelTurn}
							modelOptions={modelOptions}
							recommendedModelIds={modelPickerOptions.recommendedModelIds}
							pinSelectedModelToTop={modelPickerOptions.shouldPinSelectedModelToTop}
							selectedModelId={clineSettings.modelId}
							selectedModelButtonText={selectedModelButtonText}
							onSelectModel={handleSelectModel}
							reasoningEnabledModelIds={reasoningEnabledModelIds}
							selectedReasoningEffort={clineSettings.reasoningEffort}
							onSelectReasoningEffort={handleSelectReasoningEffort}
							isModelLoading={clineSettings.isLoadingProviderModels}
							isModelSaving={isSavingModel}
							modelPickerDisabled={isSavingModel || clineSettings.providerId.trim().length === 0}
							isSending={isSavingModel || isSending}
							warningMessage={summary?.warningMessage ?? null}
							attachmentWarningMessage={attachmentWarningMessage}
							workspaceId={workspaceId}
						/>
					</div>
				)}
				{showActionFooter ? (
					<div className="flex flex-col gap-2 px-3 pb-3">
						{showReviewActions ? (
							<div className="flex gap-2">
								<Button
									variant="primary"
									size="sm"
									fill
									disabled={isCommitLoading || isOpenPrLoading}
									onClick={onCommit}
								>
									{isCommitLoading ? "..." : "Commit"}
								</Button>
								<Button
									variant="primary"
									size="sm"
									fill
									disabled={isCommitLoading || isOpenPrLoading}
									onClick={onOpenPr}
								>
									{isOpenPrLoading ? "..." : "Open PR"}
								</Button>
							</div>
						) : null}
						{cancelAutomaticActionLabel && onCancelAutomaticAction ? (
							<Button variant="default" fill onClick={onCancelAutomaticAction}>
								{cancelAutomaticActionLabel}
							</Button>
						) : null}
						<Button variant="danger" fill disabled={isMoveToTrashLoading} onClick={onMoveToTrash}>
							{isMoveToTrashLoading ? <Spinner size={14} /> : "Move Card To Done"}
						</Button>
					</div>
				) : null}
			</div>
		);
	},
);

ClineAgentChatPanel.displayName = "ClineAgentChatPanel";

// Translates raw SDK session events into Kanban summary and message mutations.
// Keep protocol-specific parsing here so the runtime and repository can stay
// focused on lifecycle, storage, and task-facing orchestration.
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	appendAssistantChunk,
	appendReasoningChunk,
	type ClineTaskMessage,
	type ClineTaskSessionEntry,
	canReturnToRunning,
	clearActiveTurnState,
	createAssistantMessage,
	createMessage,
	createReasoningMessage,
	deliverNextQueuedUserMessage,
	finishToolCallMessage,
	isClineUserAttentionTool,
	isCreditLimitError,
	latestAssistantMessageMatches,
	now,
	setOrCreateAssistantMessage,
	setOrCreateReasoningMessage,
	startToolCallMessage,
	updateSummary,
} from "./cline-session-state";
import { applyClineUsageAgentEvent, type ClineSdkUsageAgentEvent } from "./cline-session-usage";
import { summarizeClineRecoverableError } from "./cline-retry-notice";
import { formatClineToolCallLabel, getClineToolCallDisplay } from "./cline-tool-call-display";
import type { ClineSdkAgentEvent, ClineSdkSessionEvent } from "./sdk-runtime-boundary";

function normalizePreviewText(value: string | null | undefined): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.replace(/\s+/g, " ").trim();
	return normalized || null;
}

function toPreviewText(value: string | null | undefined, maxLength = 160): string | null {
	const normalized = normalizePreviewText(value);
	if (!normalized) {
		return null;
	}
	return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1).trimEnd()}…` : normalized;
}

export interface ApplyClineSessionEventInput {
	event: unknown;
	taskId: string;
	entry: ClineTaskSessionEntry;
	pendingTurnCancelTaskIds: Set<string>;
	isClineProvider: boolean;
	emitSummary: (summary: RuntimeTaskSessionSummary) => void;
	emitMessage: (taskId: string, message: ClineTaskMessage) => void;
	/**
	 * Fires after the task's accumulated usage changed. The caller owns the emit
	 * cadence: usage events arrive once per model request, so broadcasting a
	 * summary for each one would re-render the board at request rate.
	 */
	onUsageUpdated: (taskId: string) => void;
}

type ClineSdkChunkEvent = Extract<ClineSdkSessionEvent, { type: "chunk" }>;
type ClineSdkHookEvent = Extract<ClineSdkSessionEvent, { type: "hook" }>;
type ClineSdkEndedEvent = Extract<ClineSdkSessionEvent, { type: "ended" }>;
type ClineSdkStatusEvent = Extract<ClineSdkSessionEvent, { type: "status" }>;
type RawClineSdkAgentEvent = ClineSdkAgentEvent | (Record<string, unknown> & { type: string });

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function readAgentEvent(event: unknown): RawClineSdkAgentEvent | null {
	const record = asRecord(event);
	if (!record || record.type !== "agent_event") {
		return null;
	}
	const payload = asRecord(record.payload);
	if (!payload) {
		return null;
	}
	const agentEvent = asRecord(payload.event);
	if (!agentEvent || typeof agentEvent.type !== "string") {
		return null;
	}
	return agentEvent as unknown as RawClineSdkAgentEvent;
}

function readChunkEvent(event: unknown): ClineSdkChunkEvent | null {
	const record = asRecord(event);
	if (!record || record.type !== "chunk") {
		return null;
	}
	const payload = asRecord(record.payload);
	if (!payload || typeof payload.sessionId !== "string" || typeof payload.chunk !== "string") {
		return null;
	}
	if (payload.stream !== "stdout" && payload.stream !== "stderr" && payload.stream !== "agent") {
		return null;
	}
	return { type: "chunk", payload: payload as unknown as ClineSdkChunkEvent["payload"] };
}

function readHookEvent(event: unknown): ClineSdkHookEvent | null {
	const record = asRecord(event);
	if (!record || record.type !== "hook") {
		return null;
	}
	const payload = asRecord(record.payload);
	if (!payload || typeof payload.sessionId !== "string") {
		return null;
	}
	return { type: "hook", payload: payload as unknown as ClineSdkHookEvent["payload"] };
}

function readEndedEvent(event: unknown): ClineSdkEndedEvent | null {
	const record = asRecord(event);
	if (!record || record.type !== "ended") {
		return null;
	}
	const payload = asRecord(record.payload);
	if (!payload || typeof payload.sessionId !== "string" || typeof payload.reason !== "string") {
		return null;
	}
	return { type: "ended", payload: payload as unknown as ClineSdkEndedEvent["payload"] };
}

function readStatusEvent(event: unknown): ClineSdkStatusEvent | null {
	const record = asRecord(event);
	if (!record || record.type !== "status") {
		return null;
	}
	const payload = asRecord(record.payload);
	if (!payload || typeof payload.sessionId !== "string" || typeof payload.status !== "string") {
		return null;
	}
	return { type: "status", payload: payload as ClineSdkStatusEvent["payload"] };
}
// The SDK only reports a queued prompt as submitted once the previous turn has
// finished and the queue drains. That is the signal that a "pending" user
// message in the transcript has actually been read by the agent.
function readPendingPromptSubmittedEvent(event: unknown): { sessionId: string; id: string } | null {
	const record = asRecord(event);
	if (!record || record.type !== "pending_prompt_submitted") {
		return null;
	}
	const payload = asRecord(record.payload);
	if (!payload || typeof payload.sessionId !== "string" || typeof payload.id !== "string") {
		return null;
	}
	return { sessionId: payload.sessionId, id: payload.id };
}
function getRetainedClineToolActivity(entry: ClineTaskSessionEntry): {
	toolName: string | null;
	toolInputSummary: string | null;
} {
	const latestHookActivity = entry.summary.latestHookActivity;
	if (!latestHookActivity || latestHookActivity.source !== "cline-sdk" || !latestHookActivity.toolName) {
		return {
			toolName: null,
			toolInputSummary: null,
		};
	}

	return {
		toolName: latestHookActivity.toolName,
		toolInputSummary: latestHookActivity.toolInputSummary ?? null,
	};
}

const AUTO_COMPACTION_REASON = "auto_compaction";
const AUTO_COMPACTION_NOTICE_TEXT = "Compacting conversation context";

function readTokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

/**
 * The SDK's own status notice message is a machine-ish label
 * ("auto-compacting"). Render a readable line instead and, when the SDK reports
 * them, keep the trigger and budget token counts so the line explains why
 * compaction fired.
 *
 * @cline/core 0.2.x reports the denominator as `maxInputTokens` (the model's
 * input budget, which is what `thresholdRatio` is applied to) instead of the raw
 * context window.
 */
function formatAutoCompactionNoticeMessage(metadata: unknown): string {
	const record = asRecord(metadata);
	const triggerTokens = readTokenCount(record?.triggerTokens);
	const maxInputTokens = readTokenCount(record?.maxInputTokens);
	if (triggerTokens !== null && maxInputTokens !== null) {
		return `${AUTO_COMPACTION_NOTICE_TEXT} (threshold ${triggerTokens} of ${maxInputTokens} input tokens).`;
	}
	return `${AUTO_COMPACTION_NOTICE_TEXT}.`;
}

/**
 * A compaction notice is a "start" notice unless the SDK labels it with a
 * terminal phase (`completed` / `skipped`). Older payloads carry no phase at
 * all, and those are the start notice.
 */
function isAutoCompactionStartNotice(metadata: unknown): boolean {
	const phase = asRecord(metadata)?.phase;
	return phase === undefined || phase === null || phase === "started";
}

/**
 * The SDK emits its status notice from `prepareTurn`, so a request retried
 * within the same compaction can report the same compaction twice. Collapse
 * those into one transcript line by checking that nothing landed after it.
 */
function hasPendingAutoCompactionNotice(entry: ClineTaskSessionEntry): boolean {
	const lastMessage = entry.messages.at(-1);
	return lastMessage?.role === "status" && lastMessage.meta?.reason === AUTO_COMPACTION_REASON;
}

function extractAgentErrorMessage(error: unknown): string | null {
	if (typeof error === "string") {
		const normalized = error.trim();
		return normalized.length > 0 ? normalized : null;
	}
	if (error instanceof Error) {
		const normalized = error.message.trim();
		return normalized.length > 0 ? normalized : null;
	}
	if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
		const normalized = error.message.trim();
		return normalized.length > 0 ? normalized : null;
	}
	return null;
}

function emitAssistantTextSummary(input: ApplyClineSessionEventInput, text: string | null): void {
	const fullPreviewText = normalizePreviewText(text);
	const previewText = toPreviewText(fullPreviewText);
	const retainedToolActivity = getRetainedClineToolActivity(input.entry);
	emitSummary(input, {
		state: "running",
		lastOutputAt: now(),
		lastHookAt: now(),
		latestHookActivity: {
			activityText: previewText ?? "Agent active",
			toolName: retainedToolActivity.toolName,
			toolInputSummary: retainedToolActivity.toolInputSummary,
			finalMessage: fullPreviewText,
			hookEventName: "assistant_delta",
			notificationType: null,
			source: "cline-sdk",
		},
	});
}

function readMessagePartText(message: unknown, partType: "text" | "reasoning"): string | null {
	const messageRecord = asRecord(message);
	const content = messageRecord?.content;
	if (!Array.isArray(content)) {
		return null;
	}
	const text = content
		.map((part) => {
			const partRecord = asRecord(part);
			if (!partRecord || partRecord.type !== partType || typeof partRecord.text !== "string") {
				return "";
			}
			return partRecord.text;
		})
		.join("");
	return text.length > 0 ? text : null;
}

function readToolResult(message: unknown): { output: unknown; error: string | null } {
	const messageRecord = asRecord(message);
	const content = messageRecord?.content;
	if (!Array.isArray(content)) {
		return { output: undefined, error: null };
	}
	const result = content.map((part) => asRecord(part)).find((part) => part?.type === "tool-result");
	if (!result) {
		return { output: undefined, error: null };
	}
	const isError = result.isError === true;
	const output = result.output;
	return {
		output,
		error: isError ? (extractAgentErrorMessage(output) ?? "Tool execution failed") : null,
	};
}

export function extractClineSessionId(event: unknown): string | null {
	const record = asRecord(event);
	if (!record) {
		return null;
	}
	const payload = asRecord(record.payload);
	return payload && typeof payload.sessionId === "string" ? payload.sessionId : null;
}

// Translate raw SDK events into Kanban summary and chat mutations so the session service can stay focused on host ownership.
export function applyClineSessionEvent(input: ApplyClineSessionEventInput): void {
	const { entry, event, taskId } = input;
	const agentEvent = readAgentEvent(event);
	const chunkEvent = readChunkEvent(event);
	const hookEvent = readHookEvent(event);
	const endedEvent = readEndedEvent(event);
	const statusEvent = readStatusEvent(event);

	if (readPendingPromptSubmittedEvent(event)) {
		const deliveredMessage = deliverNextQueuedUserMessage(entry);
		if (deliveredMessage) {
			input.emitMessage(taskId, deliveredMessage);
			// The drained prompt starts a fresh turn immediately; without this the
			// board would sit on the previous turn's `awaiting_review` until the
			// first streamed token arrives.
			emitSummary(input, {
				state: "running",
				reviewReason: null,
				lastOutputAt: now(),
				lastHookAt: now(),
				latestHookActivity: {
					activityText: "Agent active",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "turn_start",
					notificationType: null,
					source: "cline-sdk",
				},
			});
		}
		return;
	}

	if (agentEvent?.type === "usage") {
		applyUsageAgentEvent(input, agentEvent);
		return;
	}

	if (agentEvent?.type === "error") {
		const errorMessage = "error" in agentEvent ? extractAgentErrorMessage(agentEvent.error) : null;
		const eventRecord = asRecord(agentEvent);
		const rawMessage = typeof eventRecord?.message === "string" ? eventRecord.message.trim() || null : null;
		const creditLimitSource = errorMessage ?? rawMessage;
		const sdkRecoverable = typeof agentEvent.recoverable === "boolean" ? agentEvent.recoverable : false;
		const creditLimitError = input.isClineProvider && isCreditLimitError(creditLimitSource);
		const recoverable = sdkRecoverable && !creditLimitError;
		const retainedToolActivity = getRetainedClineToolActivity(entry);
		if (!recoverable) {
			clearActiveTurnState(entry);
		}
		// The SDK's recoverable errors carry internal diagnostics (for example a
		// serialised tool-failure payload), so summarize them for display instead
		// of dumping the raw string into the transcript.
		const retrySummary = errorMessage ? summarizeClineRecoverableError(errorMessage) : null;
		if (recoverable && retrySummary) {
			const retryMsg = createMessage(taskId, "system", `Retrying: ${retrySummary}`);
			entry.messages.push(retryMsg);
			input.emitMessage(taskId, retryMsg);
		}
		emitSummary(input, {
			...(recoverable
				? {}
				: {
						state: "awaiting_review",
						reviewReason: "error",
						warningMessage: creditLimitError ? null : (errorMessage ?? "Unknown agent error"),
					}),
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: recoverable
					? `Retrying after error: ${retrySummary ?? "Unknown agent error"}`
					: `Agent error: ${errorMessage ?? "Unknown agent error"}`,
				toolName: retainedToolActivity.toolName,
				toolInputSummary: retainedToolActivity.toolInputSummary,
				finalMessage: recoverable ? null : (errorMessage ?? "Unknown agent error"),
				hookEventName: "agent_error",
				notificationType: creditLimitError ? "credit_limit" : null,
				source: "cline-sdk",
			},
		});
		return;
	}

	if (agentEvent?.type === "run-failed") {
		if (input.pendingTurnCancelTaskIds.has(taskId)) {
			emitTurnCanceled(input);
			return;
		}
		const errorMessage = "error" in agentEvent ? extractAgentErrorMessage(agentEvent.error) : null;
		const retainedToolActivity = getRetainedClineToolActivity(entry);
		clearActiveTurnState(entry);
		emitSummary(input, {
			state: "awaiting_review",
			reviewReason: "error",
			warningMessage: errorMessage ?? "Unknown agent error",
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: `Agent error: ${errorMessage ?? "Unknown agent error"}`,
				toolName: retainedToolActivity.toolName,
				toolInputSummary: retainedToolActivity.toolInputSummary,
				finalMessage: errorMessage ?? "Unknown agent error",
				hookEventName: "agent_error",
				notificationType: input.isClineProvider && isCreditLimitError(errorMessage) ? "credit_limit" : null,
				source: "cline-sdk",
			},
		});
		return;
	}

	if (agentEvent?.type === "assistant-text-delta") {
		const accumulated = typeof agentEvent.accumulatedText === "string" ? agentEvent.accumulatedText : null;
		const text = typeof agentEvent.text === "string" ? agentEvent.text : null;
		if (typeof accumulated === "string") {
			const message =
				setOrCreateAssistantMessage(entry, taskId, accumulated) ??
				createAssistantMessage(entry, taskId, accumulated);
			input.emitMessage(taskId, message);
		} else if (typeof text === "string" && text.length > 0) {
			input.emitMessage(taskId, appendAssistantChunk(entry, taskId, text));
		}
		emitAssistantTextSummary(input, accumulated ?? text);
		return;
	}

	if (agentEvent?.type === "content_start" && agentEvent.contentType === "text") {
		const accumulated = typeof agentEvent.accumulated === "string" ? agentEvent.accumulated : null;
		const text = typeof agentEvent.text === "string" ? agentEvent.text : null;
		if (typeof accumulated === "string") {
			const message =
				setOrCreateAssistantMessage(entry, taskId, accumulated) ??
				createAssistantMessage(entry, taskId, accumulated);
			input.emitMessage(taskId, message);
		} else if (typeof text === "string" && text.length > 0) {
			input.emitMessage(taskId, appendAssistantChunk(entry, taskId, text));
		}
		emitAssistantTextSummary(input, accumulated ?? text);
		return;
	}

	if (agentEvent?.type === "notice") {
		const message = typeof agentEvent.message === "string" ? agentEvent.message.trim() : "";
		const noticeReason: string | null = typeof agentEvent.reason === "string" ? agentEvent.reason : null;
		const noticeType = typeof agentEvent.noticeType === "string" ? agentEvent.noticeType : null;
		if (
			input.isClineProvider &&
			isCreditLimitError(message) &&
			(noticeType === "recovery" || noticeReason === "recovery")
		) {
			return;
		}
		const isAutoCompaction = noticeReason === AUTO_COMPACTION_REASON;
		if (isAutoCompaction && hasPendingAutoCompactionNotice(entry)) {
			return;
		}
		// @cline/core 0.2.x reports each compaction as up to three notices that
		// share `reason: "auto_compaction"`: started, then completed or skipped.
		// Only the started notice says anything the reader needs (which
		// threshold fired), so the terminal phases are dropped instead of adding
		// a second and third "Compacting conversation context." line.
		if (isAutoCompaction && !isAutoCompactionStartNotice(asRecord(agentEvent)?.metadata)) {
			return;
		}
		// A compaction notice is purely informational: it must never move the
		// summary into an error/review state while the turn keeps running.
		const displayMessage = isAutoCompaction
			? formatAutoCompactionNoticeMessage(asRecord(agentEvent)?.metadata)
			: message;
		if (displayMessage) {
			const displayRole = typeof agentEvent.displayRole === "string" ? agentEvent.displayRole : "system";
			// Compaction is always surfaced as status, never as a system notice.
			const effectiveDisplayRole = isAutoCompaction || displayRole === "status" ? "status" : "system";
			const noticeMessage = createMessage(taskId, effectiveDisplayRole, displayMessage);
			noticeMessage.meta = {
				hookEventName: "agent_notice",
				messageKind: noticeType,
				displayRole: effectiveDisplayRole,
				reason: noticeReason,
			};
			entry.messages.push(noticeMessage);
			input.emitMessage(taskId, noticeMessage);
		}
		return;
	}

	if (agentEvent?.type === "run-finished") {
		const result = asRecord(agentEvent.result);
		const finalText = typeof result?.outputText === "string" ? result.outputText.trim() : "";
		if (finalText) {
			const message = setOrCreateAssistantMessage(entry, taskId, finalText);
			if (message) {
				input.emitMessage(taskId, message);
			} else if (!latestAssistantMessageMatches(entry, finalText)) {
				const assistantMessage = createMessage(taskId, "assistant", finalText);
				entry.messages.push(assistantMessage);
				input.emitMessage(taskId, assistantMessage);
			}
		}

		const status = typeof result?.status === "string" ? result.status : "completed";
		if (status === "aborted" && input.pendingTurnCancelTaskIds.has(taskId)) {
			emitTurnCanceled(input);
			return;
		}

		const previousHookActivity = entry.summary.latestHookActivity;
		const summaryPatch: Partial<RuntimeTaskSessionSummary> = {
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: finalText ? `Final: ${finalText}` : (previousHookActivity?.activityText ?? null),
				toolName: previousHookActivity?.toolName ?? null,
				toolInputSummary: previousHookActivity?.toolInputSummary ?? null,
				finalMessage: finalText || (previousHookActivity?.finalMessage ?? null),
				hookEventName: "agent_end",
				notificationType: previousHookActivity?.notificationType ?? null,
				source: "cline-sdk",
			},
		};
		if (status === "aborted") {
			summaryPatch.state = "interrupted";
			summaryPatch.reviewReason = "interrupted";
		} else if (status === "failed") {
			summaryPatch.state = "awaiting_review";
			summaryPatch.reviewReason = "error";
		} else {
			summaryPatch.state = "awaiting_review";
			summaryPatch.reviewReason = "hook";
		}

		clearActiveTurnState(entry);
		emitSummary(input, summaryPatch);
		return;
	}

	if (agentEvent?.type === "done") {
		const finalText = typeof agentEvent.text === "string" ? agentEvent.text.trim() : "";
		if (finalText) {
			const message = setOrCreateAssistantMessage(entry, taskId, finalText);
			if (message) {
				input.emitMessage(taskId, message);
			} else if (!latestAssistantMessageMatches(entry, finalText)) {
				const assistantMessage = createMessage(taskId, "assistant", finalText);
				entry.messages.push(assistantMessage);
				input.emitMessage(taskId, assistantMessage);
			}
		}

		const doneReason = typeof agentEvent.reason === "string" ? agentEvent.reason : "completed";
		if (doneReason === "aborted" && input.pendingTurnCancelTaskIds.has(taskId)) {
			emitTurnCanceled(input);
			return;
		}

		const previousHookActivity = entry.summary.latestHookActivity;
		const summaryPatch: Partial<RuntimeTaskSessionSummary> = {
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: finalText ? `Final: ${finalText}` : (previousHookActivity?.activityText ?? null),
				toolName: previousHookActivity?.toolName ?? null,
				toolInputSummary: previousHookActivity?.toolInputSummary ?? null,
				finalMessage: finalText || (previousHookActivity?.finalMessage ?? null),
				hookEventName: "agent_end",
				notificationType: previousHookActivity?.notificationType ?? null,
				source: "cline-sdk",
			},
		};
		if (doneReason === "aborted") {
			summaryPatch.state = "interrupted";
			summaryPatch.reviewReason = "interrupted";
		} else if (doneReason === "error") {
			summaryPatch.state = "awaiting_review";
			summaryPatch.reviewReason = "error";
		} else {
			summaryPatch.state = "awaiting_review";
			summaryPatch.reviewReason = "hook";
		}

		clearActiveTurnState(entry);
		emitSummary(input, summaryPatch);
		return;
	}

	if (agentEvent?.type === "assistant-reasoning-delta") {
		const reasoning = typeof agentEvent.text === "string" ? agentEvent.text : null;
		if (reasoning && reasoning.length > 0) {
			input.emitMessage(taskId, appendReasoningChunk(entry, taskId, reasoning));
			emitSummary(input, {
				state: "running",
				lastOutputAt: now(),
			});
		}
		return;
	}

	if (agentEvent?.type === "assistant-message") {
		const text = readMessagePartText(agentEvent.message, "text");
		if (text) {
			const message =
				setOrCreateAssistantMessage(entry, taskId, text) ?? createAssistantMessage(entry, taskId, text);
			input.emitMessage(taskId, message);
			entry.activeAssistantMessageId = null;
			emitAssistantTextSummary(input, text);
			return;
		}

		const reasoning = readMessagePartText(agentEvent.message, "reasoning");
		if (reasoning) {
			const message =
				setOrCreateReasoningMessage(entry, taskId, reasoning) ??
				createReasoningMessage(entry, taskId, reasoning, "reasoning_end");
			input.emitMessage(taskId, message);
			entry.activeReasoningMessageId = null;
			emitSummary(input, {
				lastOutputAt: now(),
			});
		}
		return;
	}

	if (agentEvent?.type === "content_start" && agentEvent.contentType === "reasoning") {
		const reasoning = typeof agentEvent.reasoning === "string" ? agentEvent.reasoning : null;
		if (reasoning && reasoning.length > 0) {
			input.emitMessage(taskId, appendReasoningChunk(entry, taskId, reasoning));
			emitSummary(input, {
				state: "running",
				lastOutputAt: now(),
			});
		}
		return;
	}

	if (agentEvent?.type === "content_end" && agentEvent.contentType === "reasoning") {
		const reasoning = typeof agentEvent.reasoning === "string" ? agentEvent.reasoning : null;
		if (reasoning) {
			const message =
				setOrCreateReasoningMessage(entry, taskId, reasoning) ??
				createReasoningMessage(entry, taskId, reasoning, "reasoning_end");
			input.emitMessage(taskId, message);
		}
		entry.activeReasoningMessageId = null;
		emitSummary(input, {
			lastOutputAt: now(),
		});
		return;
	}

	if (agentEvent?.type === "tool-started") {
		const toolCall = asRecord(agentEvent.toolCall);
		const toolName = typeof toolCall?.toolName === "string" ? toolCall.toolName : null;
		const toolCallId = typeof toolCall?.toolCallId === "string" ? toolCall.toolCallId : null;
		const toolInput = toolCall?.input;
		const toolDisplay = getClineToolCallDisplay(toolName, toolInput);
		const isUserAttentionTool = isClineUserAttentionTool(toolName);
		input.emitMessage(
			taskId,
			startToolCallMessage(entry, taskId, {
				toolName,
				toolCallId,
				input: toolInput,
			}),
		);
		const summaryPatch: Partial<RuntimeTaskSessionSummary> = {
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: `Using ${formatClineToolCallLabel(toolDisplay.toolName, toolDisplay.inputSummary)}`,
				toolName: toolDisplay.toolName,
				toolInputSummary: toolDisplay.inputSummary,
				finalMessage: null,
				hookEventName: "tool_call",
				notificationType: isUserAttentionTool ? "user_attention" : null,
				source: "cline-sdk",
			},
		};
		if (isUserAttentionTool && (entry.summary.state === "running" || entry.summary.state === "idle")) {
			summaryPatch.state = "awaiting_review";
			summaryPatch.reviewReason = "hook";
		} else if (!isUserAttentionTool && canReturnToRunning(entry.summary.reviewReason)) {
			summaryPatch.state = "running";
			summaryPatch.reviewReason = null;
		}
		emitSummary(input, summaryPatch);
		return;
	}

	if (agentEvent?.type === "tool-finished") {
		const toolCall = asRecord(agentEvent.toolCall);
		const toolName = typeof toolCall?.toolName === "string" ? toolCall.toolName : null;
		const toolCallId = typeof toolCall?.toolCallId === "string" ? toolCall.toolCallId : null;
		const { output: toolOutput, error: toolError } = readToolResult(agentEvent.message);
		const toolInput = toolCallId ? entry.toolInputByToolCallId.get(toolCallId) : undefined;
		const toolDisplay = getClineToolCallDisplay(toolName, toolInput);
		const isUserAttentionTool = isClineUserAttentionTool(toolName);
		input.emitMessage(
			taskId,
			finishToolCallMessage(entry, taskId, {
				toolName,
				toolCallId,
				output: toolOutput,
				error: toolError,
				durationMs: null,
			}),
		);
		const summaryPatch: Partial<RuntimeTaskSessionSummary> = {
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: `${toolError ? "Failed" : "Completed"} ${formatClineToolCallLabel(toolDisplay.toolName, toolDisplay.inputSummary)}`,
				toolName: toolDisplay.toolName,
				toolInputSummary: toolDisplay.inputSummary,
				finalMessage: null,
				hookEventName: "tool_result",
				notificationType: null,
				source: "cline-sdk",
			},
		};
		if (isUserAttentionTool && canReturnToRunning(entry.summary.reviewReason)) {
			summaryPatch.state = "running";
			summaryPatch.reviewReason = null;
		}
		emitSummary(input, summaryPatch);
		return;
	}

	if (agentEvent?.type === "content_start" && agentEvent.contentType === "tool") {
		const toolName = typeof agentEvent.toolName === "string" ? agentEvent.toolName : null;
		const toolCallId = typeof agentEvent.toolCallId === "string" ? agentEvent.toolCallId : null;
		const toolInput = agentEvent.input;
		const toolDisplay = getClineToolCallDisplay(toolName, toolInput);
		const isUserAttentionTool = isClineUserAttentionTool(toolName);
		input.emitMessage(
			taskId,
			startToolCallMessage(entry, taskId, {
				toolName,
				toolCallId,
				input: toolInput,
			}),
		);
		const summaryPatch: Partial<RuntimeTaskSessionSummary> = {
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: `Using ${formatClineToolCallLabel(toolDisplay.toolName, toolDisplay.inputSummary)}`,
				toolName: toolDisplay.toolName,
				toolInputSummary: toolDisplay.inputSummary,
				finalMessage: null,
				hookEventName: "tool_call",
				notificationType: isUserAttentionTool ? "user_attention" : null,
				source: "cline-sdk",
			},
		};
		if (isUserAttentionTool && (entry.summary.state === "running" || entry.summary.state === "idle")) {
			summaryPatch.state = "awaiting_review";
			summaryPatch.reviewReason = "hook";
		} else if (!isUserAttentionTool && canReturnToRunning(entry.summary.reviewReason)) {
			summaryPatch.state = "running";
			summaryPatch.reviewReason = null;
		}
		emitSummary(input, summaryPatch);
		return;
	}

	if (agentEvent?.type === "content_end" && agentEvent.contentType === "tool") {
		const toolName = typeof agentEvent.toolName === "string" ? agentEvent.toolName : null;
		const toolCallId = typeof agentEvent.toolCallId === "string" ? agentEvent.toolCallId : null;
		const toolOutput = agentEvent.output;
		const toolError = typeof agentEvent.error === "string" ? agentEvent.error : null;
		const durationMs = typeof agentEvent.durationMs === "number" ? agentEvent.durationMs : null;
		const toolInput = toolCallId ? entry.toolInputByToolCallId.get(toolCallId) : undefined;
		const toolDisplay = getClineToolCallDisplay(toolName, toolInput);
		const isUserAttentionTool = isClineUserAttentionTool(toolName);
		input.emitMessage(
			taskId,
			finishToolCallMessage(entry, taskId, {
				toolName,
				toolCallId,
				output: toolOutput,
				error: toolError,
				durationMs,
			}),
		);
		const summaryPatch: Partial<RuntimeTaskSessionSummary> = {
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: `${toolError ? "Failed" : "Completed"} ${formatClineToolCallLabel(toolDisplay.toolName, toolDisplay.inputSummary)}`,
				toolName: toolDisplay.toolName,
				toolInputSummary: toolDisplay.inputSummary,
				finalMessage: null,
				hookEventName: "tool_result",
				notificationType: null,
				source: "cline-sdk",
			},
		};
		if (isUserAttentionTool && canReturnToRunning(entry.summary.reviewReason)) {
			summaryPatch.state = "running";
			summaryPatch.reviewReason = null;
		}
		emitSummary(input, summaryPatch);
		return;
	}

	if (agentEvent?.type === "content_end" && agentEvent.contentType === "text") {
		const text = typeof agentEvent.text === "string" ? agentEvent.text : null;
		if (text) {
			const message =
				setOrCreateAssistantMessage(entry, taskId, text) ?? createAssistantMessage(entry, taskId, text);
			input.emitMessage(taskId, message);
			emitAssistantTextSummary(input, text);
		} else {
			emitSummary(input, {
				lastOutputAt: now(),
			});
		}
		entry.activeAssistantMessageId = null;
		return;
	}

	if (chunkEvent?.payload.stream === "agent") {
		const chunk = chunkEvent.payload.chunk;
		if (chunk.length === 0 || isLikelySerializedAgentEventChunk(chunk)) {
			return;
		}
		input.emitMessage(taskId, appendAssistantChunk(entry, taskId, chunk));
		const fullPreviewText = normalizePreviewText(chunk);
		const previewText = toPreviewText(fullPreviewText);
		const retainedToolActivity = getRetainedClineToolActivity(entry);
		emitSummary(input, {
			state: "running",
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: previewText ?? "Agent active",
				toolName: retainedToolActivity.toolName,
				toolInputSummary: retainedToolActivity.toolInputSummary,
				finalMessage: fullPreviewText,
				hookEventName: "assistant_delta",
				notificationType: null,
				source: "cline-sdk",
			},
		});
		return;
	}

	if (hookEvent) {
		const hookEventName =
			typeof hookEvent.payload.hookEventName === "string" ? hookEvent.payload.hookEventName : null;
		const toolName = typeof hookEvent.payload.toolName === "string" ? hookEvent.payload.toolName : null;
		const activityText = hookEventName && toolName ? `${hookEventName}: ${toolName}` : hookEventName;
		emitSummary(input, {
			lastHookAt: now(),
			latestHookActivity: {
				activityText,
				toolName,
				toolInputSummary: null,
				finalMessage: null,
				hookEventName,
				notificationType: null,
				source: "cline-sdk",
			},
		});
		return;
	}

	if (endedEvent) {
		const interrupted =
			endedEvent.payload.reason.includes("abort") || endedEvent.payload.reason.includes("interrupt");
		if (interrupted && input.pendingTurnCancelTaskIds.has(taskId)) {
			emitTurnCanceled(input);
			return;
		}
		clearActiveTurnState(entry);
		emitSummary(input, {
			state: interrupted ? "interrupted" : "awaiting_review",
			reviewReason: interrupted ? "interrupted" : "exit",
			lastOutputAt: now(),
		});
		return;
	}

	if (statusEvent) {
		if (statusEvent.payload.status !== "running") {
			clearActiveTurnState(entry);
		}
		emitSummary(input, {
			state:
				statusEvent.payload.status === "running" &&
				!(entry.summary.state === "awaiting_review" && canReturnToRunning(entry.summary.reviewReason))
					? "running"
					: entry.summary.state,
			lastOutputAt: now(),
		});
	}
}

function emitSummary(input: ApplyClineSessionEventInput, patch: Partial<RuntimeTaskSessionSummary>): void {
	input.emitSummary(updateSummary(input.entry, patch));
}

/**
 * Fold one SDK `usage` agent event into the task summary.
 *
 * The summary is updated eagerly (it is cheap, in-memory state) and the caller
 * decides when to broadcast it, because a usage event fires per model request.
 * Nothing here resolves the model's context window: that is seeded once at
 * session start from the SDK model catalog.
 */
function applyUsageAgentEvent(input: ApplyClineSessionEventInput, event: RawClineSdkAgentEvent): void {
	const record = asRecord(event);
	if (!record) {
		return;
	}
	const usageEvent: ClineSdkUsageAgentEvent = {
		inputTokens: typeof record.inputTokens === "number" ? record.inputTokens : undefined,
		outputTokens: typeof record.outputTokens === "number" ? record.outputTokens : undefined,
		cacheReadTokens: typeof record.cacheReadTokens === "number" ? record.cacheReadTokens : undefined,
		cacheWriteTokens: typeof record.cacheWriteTokens === "number" ? record.cacheWriteTokens : undefined,
		cost: typeof record.cost === "number" ? record.cost : undefined,
	};
	const usage = applyClineUsageAgentEvent(input.entry.summary.usage, usageEvent);
	updateSummary(input.entry, { usage });
	input.onUsageUpdated(input.taskId);
}

function emitTurnCanceled(input: ApplyClineSessionEventInput): void {
	input.pendingTurnCancelTaskIds.delete(input.taskId);
	clearActiveTurnState(input.entry);
	emitSummary(input, {
		state: "idle",
		reviewReason: null,
		lastOutputAt: now(),
		lastHookAt: now(),
		latestHookActivity: {
			activityText: "Turn canceled",
			toolName: null,
			toolInputSummary: null,
			finalMessage: null,
			hookEventName: "turn_canceled",
			notificationType: null,
			source: "cline-sdk",
		},
	});
}

function isLikelySerializedAgentEventChunk(chunk: string): boolean {
	const trimmed = chunk.trim();
	if (!trimmed) {
		return false;
	}
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) {
		return false;
	}
	try {
		const parsed = JSON.parse(trimmed);
		return Boolean(parsed && typeof parsed === "object" && "type" in parsed);
	} catch {
		return false;
	}
}

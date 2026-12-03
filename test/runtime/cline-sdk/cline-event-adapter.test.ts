import { describe, expect, it } from "vitest";
import { applyClineSessionEvent } from "../../../src/cline-sdk/cline-event-adapter";
import {
	type ClineTaskMessage,
	type ClineTaskSessionEntry,
	createDefaultSummary,
} from "../../../src/cline-sdk/cline-session-state";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";

function createEntry(taskId: string): ClineTaskSessionEntry {
	return {
		summary: createDefaultSummary(taskId),
		messages: [],
		activeAssistantMessageId: null,
		activeReasoningMessageId: null,
		toolMessageIdByToolCallId: new Map<string, string>(),
		toolInputByToolCallId: new Map<string, unknown>(),
	};
}

function applyEvent(input: {
	taskId?: string;
	entry?: ClineTaskSessionEntry;
	event: unknown;
	pendingTurnCancelTaskIds?: Set<string>;
	isClineProvider?: boolean;
}) {
	const taskId = input.taskId ?? "task-1";
	const entry = input.entry ?? createEntry(taskId);
	const summaries: RuntimeTaskSessionSummary[] = [];
	const messages: ClineTaskMessage[] = [];
	const pendingTurnCancelTaskIds = input.pendingTurnCancelTaskIds ?? new Set<string>();
	const usageUpdates: string[] = [];

	applyClineSessionEvent({
		event: input.event,
		taskId,
		entry,
		pendingTurnCancelTaskIds,
		isClineProvider: input.isClineProvider ?? true,
		emitSummary: (summary) => {
			summaries.push(summary);
		},
		emitMessage: (_taskId, message) => {
			messages.push(message);
		},
		onUsageUpdated: (updatedTaskId) => {
			usageUpdates.push(updatedTaskId);
		},
	});

	return {
		entry,
		summaries,
		messages,
		pendingTurnCancelTaskIds,
		usageUpdates,
	};
}

function usageAgentEvent(usage: {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	cost?: number;
}) {
	return {
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: {
				type: "usage",
				...usage,
			},
		},
	};
}

function runtimeSnapshot(iteration = 1) {
	return {
		agentId: "agent-1",
		status: "running",
		iteration,
		messages: [],
		pendingToolCalls: [],
		usage: {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
	};
}

describe("applyClineSessionEvent", () => {
	it("streams assistant text deltas into the active assistant message", () => {
		const entry = createEntry("task-1");

		const firstPass = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Hello",
						accumulated: "Hello",
					},
				},
			},
		});

		const secondPass = applyEvent({
			entry,
			event: {
				type: "chunk",
				payload: {
					sessionId: "session-1",
					stream: "agent",
					chunk: " world",
				},
			},
		});

		expect(firstPass.messages).toHaveLength(1);
		expect(secondPass.messages).toHaveLength(1);
		expect(entry.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
		expect(entry.messages[0]?.content).toBe("Hello world");
		expect(secondPass.summaries.at(-1)?.state).toBe("running");
		expect(secondPass.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("assistant_delta");
		expect(secondPass.summaries.at(-1)?.latestHookActivity?.finalMessage).toBe("world");
	});

	it("handles runtime-native assistant, tool, and finished agent events", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "assistant-text-delta",
						snapshot: runtimeSnapshot(),
						iteration: 1,
						text: "Hello",
						accumulatedText: "Hello",
					},
				},
			},
		});

		applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "tool-started",
						snapshot: runtimeSnapshot(),
						iteration: 1,
						toolCall: {
							type: "tool-call",
							toolCallId: "tool-1",
							toolName: "Read",
							input: { file_path: "src/index.ts" },
						},
					},
				},
			},
		});

		applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "tool-finished",
						snapshot: runtimeSnapshot(),
						iteration: 1,
						toolCall: {
							type: "tool-call",
							toolCallId: "tool-1",
							toolName: "Read",
							input: { file_path: "src/index.ts" },
						},
						message: {
							id: "msg-tool-1",
							role: "tool",
							content: [
								{
									type: "tool-result",
									toolCallId: "tool-1",
									toolName: "Read",
									output: { ok: true },
								},
							],
							createdAt: 1,
						},
					},
				},
			},
		});

		const finished = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "run-finished",
						snapshot: runtimeSnapshot(),
						result: {
							agentId: "agent-1",
							runId: "run-1",
							status: "completed",
							iterations: 1,
							outputText: "Done.",
							messages: [],
							usage: {
								inputTokens: 0,
								outputTokens: 0,
								cacheReadTokens: 0,
								cacheWriteTokens: 0,
							},
						},
					},
				},
			},
		});

		expect(entry.messages.map((message) => message.role)).toEqual(["assistant", "tool"]);
		expect(entry.messages[0]?.content).toBe("Done.");
		expect(entry.messages[1]?.meta?.hookEventName).toBe("tool_call_end");
		expect(finished.entry.summary.state).toBe("awaiting_review");
		expect(finished.entry.summary.latestHookActivity?.finalMessage).toBe("Done.");
	});

	it("keeps the full streamed assistant message in summary metadata", () => {
		const entry = createEntry("task-1");
		const longText = `${"Detailed handoff sentence ".repeat(12)}tail`;

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "text",
						text: longText,
						accumulated: longText,
					},
				},
			},
		});

		const latestHookActivity = result.summaries.at(-1)?.latestHookActivity;
		expect(latestHookActivity?.finalMessage).toBe(longText.trim());
		expect(latestHookActivity?.activityText?.length ?? 0).toBeLessThan(latestHookActivity?.finalMessage?.length ?? 0);
		expect(latestHookActivity?.activityText).toContain("…");
	});

	it("shows full assistant text received only at content_end", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "text",
						text: "Here is the complete response.",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("assistant");
		expect(result.messages[0]?.content).toBe("Here is the complete response.");
		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("assistant_delta");
		expect(result.entry.summary.latestHookActivity?.activityText).toBe("Here is the complete response.");
		expect(result.entry.summary.latestHookActivity?.finalMessage).toBe("Here is the complete response.");
	});

	it("transitions into and back out of awaiting review around user-attention tools", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const toolStart = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "ask_followup_question",
						input: { question: "Need approval?" },
					},
				},
			},
		});

		expect(toolStart.entry.summary.state).toBe("awaiting_review");
		expect(toolStart.entry.summary.reviewReason).toBe("hook");
		expect(toolStart.messages[0]?.role).toBe("tool");
		expect(toolStart.summaries.at(-1)?.latestHookActivity?.activityText).toBe(
			"Using ask_followup_question(Need approval?)",
		);
		expect(toolStart.summaries.at(-1)?.latestHookActivity?.toolInputSummary).toBe("Need approval?");

		const toolEnd = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "ask_followup_question",
						output: { ok: true },
					},
				},
			},
		});

		expect(toolEnd.entry.summary.state).toBe("running");
		expect(toolEnd.entry.summary.reviewReason).toBeNull();
		expect(toolEnd.messages[0]?.meta?.hookEventName).toBe("tool_call_end");
		expect(toolEnd.summaries.at(-1)?.latestHookActivity?.activityText).toBe(
			"Completed ask_followup_question(Need approval?)",
		);
	});

	it("retains the last tool label while assistant text streams after a tool call", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "Read",
						input: { file_path: "src/index.ts" },
					},
				},
			},
		});

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Looking at the file now",
						accumulated: "Looking at the file now",
					},
				},
			},
		});

		expect(result.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("assistant_delta");
		expect(result.summaries.at(-1)?.latestHookActivity?.toolName).toBe("Read");
		expect(result.summaries.at(-1)?.latestHookActivity?.toolInputSummary).toBe("src/index.ts");
	});

	it("summarizes read_files tool calls from the SDK files payload", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "read_files",
						input: {
							files: [{ path: "src/index.ts", start_line: 3, end_line: 8 }, { path: "src/app.ts" }],
						},
					},
				},
			},
		});

		expect(result.summaries.at(-1)?.latestHookActivity?.activityText).toBe(
			"Using read_files(src/index.ts:3-8, src/app.ts)",
		);
		expect(result.summaries.at(-1)?.latestHookActivity?.toolInputSummary).toBe("src/index.ts:3-8, src/app.ts");
	});

	it("converts aborted done events with pending cancel state back to idle", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		const pendingTurnCancelTaskIds = new Set<string>(["task-1"]);

		const result = applyEvent({
			entry,
			pendingTurnCancelTaskIds,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "aborted",
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("idle");
		expect(result.entry.summary.reviewReason).toBeNull();
		expect(result.pendingTurnCancelTaskIds.has("task-1")).toBe(false);
		expect(result.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("turn_canceled");
	});

	it("converts run-failed events with pending cancel state back to idle", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		const pendingTurnCancelTaskIds = new Set<string>(["task-1"]);

		const result = applyEvent({
			entry,
			pendingTurnCancelTaskIds,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "run-failed",
						snapshot: runtimeSnapshot(),
						error: new Error("This operation was aborted"),
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("idle");
		expect(result.entry.summary.reviewReason).toBeNull();
		expect(result.pendingTurnCancelTaskIds.has("task-1")).toBe(false);
		expect(result.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("turn_canceled");
	});

	it("moves completed done events into awaiting review with the final message attached", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "completed",
						text: "Done. Added the comment.",
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("hook");
		expect(result.entry.summary.latestHookActivity?.finalMessage).toBe("Done. Added the comment.");
		expect(result.messages[0]?.role).toBe("assistant");
		expect(result.messages[0]?.content).toBe("Done. Added the comment.");
	});

	it("keeps the previous preview when done events have no final text", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		entry.summary.latestHookActivity = {
			activityText: "Reviewing the final diff",
			toolName: "Read",
			toolInputSummary: "src/index.ts",
			finalMessage: "Reviewing the final diff",
			hookEventName: "assistant_delta",
			notificationType: null,
			source: "cline-sdk",
		};

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "completed",
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("hook");
		expect(result.entry.summary.latestHookActivity?.activityText).toBe("Reviewing the final diff");
		expect(result.entry.summary.latestHookActivity?.toolName).toBe("Read");
		expect(result.entry.summary.latestHookActivity?.toolInputSummary).toBe("src/index.ts");
		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("agent_end");
	});

	it("keeps awaiting-review sessions in review when a stale running status event arrives", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "awaiting_review";
		entry.summary.reviewReason = "attention";

		const result = applyEvent({
			entry,
			event: {
				type: "status",
				payload: {
					sessionId: "session-1",
					status: "running",
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("attention");
		expect(result.summaries.at(-1)?.state).toBe("awaiting_review");
	});

	it("surfaces recoverable agent errors in the summary without failing the task", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error('Missing API key for provider "cline".'),
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("running");
		expect(result.entry.summary.reviewReason).toBeNull();
		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("agent_error");
		expect(result.entry.summary.latestHookActivity?.activityText).toContain("Retrying after error");
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
		expect(result.messages[0]?.content).toContain("Retrying:");
		expect(result.messages[0]?.content).toContain("Missing API key");
	});

	it("summarizes malformed tool-argument diagnostics from the SDK mistake tracker", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		// Verbatim recoverable error from task 05762 (deepseek-flash emitted invalid
		// JSON escapes for a search_codebase query).
		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error(
							`1 tool call(s) failed: [search_codebase] {"error":"Tool call search_codebase emitted invalid JSON arguments: Tool call arguments could not be parsed as JSON. Ensure the outer tool payload is valid JSON and escape embedded quotes/newlines inside string fields."}`,
						),
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("running");
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
		expect(result.messages[0]?.content).toBe("Retrying: malformed tool arguments for search_codebase");
		expect(result.messages[0]?.content).not.toContain('{"error"');
		expect(result.entry.summary.latestHookActivity?.activityText).toBe(
			"Retrying after error: malformed tool arguments for search_codebase",
		);
	});

	it("sets credit_limit notificationType and suppresses warningMessage for insufficient-balance errors from SDK", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("402 Insufficient balance. Your Cline Credits balance is $0.00"),
						recoverable: false,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("error");
		expect(result.entry.summary.warningMessage).toBeNull();
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
		expect(result.messages).toHaveLength(0);
	});

	it("preserves credit-limit metadata when a later done event closes the turn", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "awaiting_review";
		entry.summary.reviewReason = "error";
		entry.summary.latestHookActivity = {
			activityText: "Agent error: 402 Insufficient balance",
			toolName: null,
			toolInputSummary: null,
			finalMessage: "402 Insufficient balance. Your Cline Credits balance is $0.00",
			hookEventName: "agent_error",
			notificationType: "credit_limit",
			source: "cline-sdk",
		};

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "aborted",
					},
				},
			},
		});

		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("agent_end");
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
	});

	it("forces credit-limit errors to non-recoverable even when SDK marks them recoverable", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("402 Insufficient balance. Your Cline Credits balance is $0.00"),
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("error");
		expect(result.entry.summary.warningMessage).toBeNull();
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
		expect(result.messages).toHaveLength(0);
	});

	it("suppresses recovery notices containing credit-limit text", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "notice",
						message:
							"The previous turn failed with 402 Insufficient balance. Retry and continue from the latest state",
						displayRole: "system",
						reason: "recovery",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(0);
		expect(result.summaries).toHaveLength(0);
	});

	it("renders an auto-compaction notice as one status message without touching the summary", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		const noticeEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "notice",
					noticeType: "status",
					displayRole: "status",
					message: "auto-compacting",
					reason: "auto_compaction",
					metadata: {
						kind: "auto_compaction",
						reason: "auto_compaction",
						phase: "started",
						iteration: 3,
						triggerTokens: 190_000,
						maxInputTokens: 200_000,
					},
				},
			},
		};

		const result = applyEvent({ entry, event: noticeEvent });

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("status");
		expect(result.messages[0]?.content).toBe(
			"Compacting conversation context (threshold 190000 of 200000 input tokens).",
		);
		expect(result.messages[0]?.meta?.reason).toBe("auto_compaction");
		expect(result.messages[0]?.meta?.displayRole).toBe("status");
		// A compaction notice is informational: it must not emit a summary patch,
		// which is what would flip the card into error/review state.
		expect(result.summaries).toHaveLength(0);
		expect(result.entry.summary.state).toBe("running");
		expect(result.entry.summary.reviewReason).toBeNull();

		// The SDK re-emits the notice when the same request is retried; that is
		// still one compaction and must stay one transcript line.
		const duplicate = applyEvent({ entry, event: noticeEvent });
		expect(duplicate.messages).toHaveLength(0);
		expect(entry.messages).toHaveLength(1);

		// 0.2.x also reports the compaction's terminal phases as notices with the
		// same reason. They add nothing the reader needs, so they are dropped
		// rather than appending a second "Compacting conversation context." line.
		for (const phase of ["completed", "skipped"] as const) {
			const terminal = applyEvent({
				entry,
				event: {
					type: "agent_event",
					payload: {
						sessionId: "session-1",
						event: {
							type: "notice",
							noticeType: "status",
							displayRole: "status",
							message: `auto-compaction-${phase}`,
							reason: "auto_compaction",
							metadata: { kind: "auto_compaction", reason: "auto_compaction", phase, iteration: 3 },
						},
					},
				},
			});
			expect(terminal.messages).toHaveLength(0);
		}
		expect(entry.messages).toHaveLength(1);
	});

	it("passes through credit-limit notices when reason is absent", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "notice",
						message: "402 Insufficient balance. Your Cline Credits balance is $0.00",
						displayRole: "system",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
	});

	it("passes through non-recovery notices even when they contain credit-limit text", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "notice",
						message: "402 Insufficient balance. Your Cline Credits balance is $0.00",
						displayRole: "system",
						reason: "info",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
	});

	it("detects credit-limit from agentEvent.message when error is absent", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: undefined,
						message: "402 Insufficient balance for this request",
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
		expect(result.entry.summary.warningMessage).toBeNull();
	});

	it("does not detect credit-limit errors for non-Cline providers", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			isClineProvider: false,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("402 Insufficient balance. Your Cline Credits balance is $0.00"),
						recoverable: false,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.latestHookActivity?.notificationType).toBeNull();
		expect(result.entry.summary.warningMessage).toBe("402 Insufficient balance. Your Cline Credits balance is $0.00");
	});

	it("keeps unrecoverable agent errors resumable", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		entry.activeAssistantMessageId = "assistant-1";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("Unauthorized"),
						recoverable: false,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("error");
		expect(result.entry.summary.warningMessage).toBe("Unauthorized");
		expect(result.entry.summary.latestHookActivity?.finalMessage).toBe("Unauthorized");
		expect(result.entry.activeAssistantMessageId).toBeNull();
	});
});

describe("applyClineSessionEvent pending prompts", () => {
	function createQueuedEntry(): ClineTaskSessionEntry {
		const entry = createEntry("task-1");
		entry.summary.state = "awaiting_review";
		entry.messages.push(
			{
				id: "queued-1",
				role: "user",
				content: "One more thing",
				createdAt: 1,
				meta: { deliveryState: "pending" },
			},
			{
				id: "queued-2",
				role: "user",
				content: "And another",
				createdAt: 2,
				meta: { deliveryState: "pending" },
			},
		);
		return entry;
	}

	it("delivers the oldest queued prompt when the SDK submits a pending prompt", () => {
		const entry = createQueuedEntry();

		const result = applyEvent({
			entry,
			event: {
				type: "pending_prompt_submitted",
				payload: {
					sessionId: "session-1",
					id: "pending_1",
					prompt: "One more thing",
					delivery: "queue",
					attachmentCount: 0,
				},
			},
		});

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.id).toBe("queued-1");
		expect(result.messages[0]?.meta?.deliveryState).toBeNull();
		expect(entry.messages[1]?.meta?.deliveryState).toBe("pending");
		// Draining the queue starts the next turn, so the board must not stay in review.
		expect(result.summaries.at(-1)?.state).toBe("running");
		expect(result.summaries.at(-1)?.reviewReason).toBeNull();
	});

	it("ignores pending prompt submissions when nothing is queued", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "awaiting_review";

		const result = applyEvent({
			entry,
			event: {
				type: "pending_prompt_submitted",
				payload: {
					sessionId: "session-1",
					id: "pending_1",
					prompt: "Stale",
					delivery: "queue",
					attachmentCount: 0,
				},
			},
		});

		expect(result.messages).toHaveLength(0);
		expect(result.summaries).toHaveLength(0);
	});
});

describe("applyClineSessionEvent usage", () => {
	it("accumulates per-request SDK usage onto the session summary", () => {
		const entry = createEntry("task-1");
		entry.summary.usage = {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0,
			contextTokens: null,
			contextWindowTokens: 200_000,
		};

		applyEvent({
			entry,
			event: usageAgentEvent({
				inputTokens: 12_000,
				outputTokens: 800,
				cacheReadTokens: 4_000,
				cacheWriteTokens: 500,
				cost: 0.0125,
			}),
		});
		const second = applyEvent({
			entry,
			event: usageAgentEvent({ inputTokens: 15_000, outputTokens: 200, cacheReadTokens: 8_000, cost: 0.02 }),
		});

		expect(entry.summary.usage).toEqual({
			inputTokens: 27_000,
			outputTokens: 1_000,
			cacheReadTokens: 12_000,
			cacheWriteTokens: 500,
			totalCost: 0.0325,
			// Context size is the latest request's prompt, not the running total.
			contextTokens: 15_000,
			contextWindowTokens: 200_000,
		});
		// Usage is not a review transition, so it must not emit a state summary:
		// the caller decides the cadence through `onUsageUpdated`.
		expect(second.summaries).toHaveLength(0);
		expect(second.usageUpdates).toEqual(["task-1"]);
	});

	it("keeps the previous context size when a request reports no input tokens", () => {
		const entry = createEntry("task-1");
		applyEvent({ entry, event: usageAgentEvent({ inputTokens: 9_000, outputTokens: 100 }) });
		applyEvent({ entry, event: usageAgentEvent({ inputTokens: 0, outputTokens: 250 }) });

		expect(entry.summary.usage?.contextTokens).toBe(9_000);
		expect(entry.summary.usage?.outputTokens).toBe(350);
	});

	it("works without a pre-seeded usage record and leaves the window unknown", () => {
		const entry = createEntry("task-1");

		applyEvent({ entry, event: usageAgentEvent({ inputTokens: 500, outputTokens: 20 }) });

		expect(entry.summary.usage).toEqual({
			inputTokens: 500,
			outputTokens: 20,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0,
			contextTokens: 500,
			contextWindowTokens: null,
		});
	});

	it("ignores negative deltas instead of subtracting tokens", () => {
		const entry = createEntry("task-1");
		applyEvent({ entry, event: usageAgentEvent({ inputTokens: 1_000, outputTokens: 100 }) });
		applyEvent({ entry, event: usageAgentEvent({ inputTokens: -4_000, outputTokens: 50 }) });

		expect(entry.summary.usage?.inputTokens).toBe(1_000);
		expect(entry.summary.usage?.outputTokens).toBe(150);
	});
});

import * as Collapsible from "@radix-ui/react-collapsible";
import { Brain, ChevronDown, ChevronRight, XCircle } from "lucide-react";
import React, { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import {
	formatToolInputForDisplay,
	getToolDisplay,
	parseToolMessageContent,
	parseToolOutput,
} from "@/components/detail-panels/cline-chat-message-utils";
import { ClineMarkdownContent } from "@/components/detail-panels/cline-markdown-content";
import { InlineCodeText } from "@/components/detail-panels/inline-code-text";
import { TaskImageStrip } from "@/components/task-image-strip";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { ClineChatMessage } from "@/hooks/use-cline-chat-session";

function ToolMessageBlock({ message }: { message: ClineChatMessage }): ReactElement {
	const parsed = useMemo(() => parseToolMessageContent(message.content), [message.content]);
	const isRunning = message.meta?.hookEventName === "tool_call_start";
	const hasError = Boolean(parsed.error);
	const [expanded, setExpanded] = useState(false);

	const toolDisplay = useMemo(() => getToolDisplay(parsed.toolName, parsed.input), [parsed.toolName, parsed.input]);
	const toolOutput = useMemo(() => (parsed.output ? parseToolOutput(parsed.output) : null), [parsed.output]);
	const fullInput = useMemo(
		() => formatToolInputForDisplay(parsed.toolName, parsed.input),
		[parsed.toolName, parsed.input],
	);
	const hasExpandableContent = Boolean(parsed.output || parsed.error || fullInput);

	return (
		<div className="w-full">
			<button
				type="button"
				onClick={hasExpandableContent ? () => setExpanded((e) => !e) : undefined}
				className={cn(
					"group flex w-full items-center gap-1.5 rounded px-1.5 py-0 text-left text-sm",
					hasExpandableContent && "cursor-pointer",
				)}
			>
				{isRunning ? (
					<Spinner size={14} className="shrink-0" />
				) : hasError ? (
					<XCircle size={14} className="shrink-0 text-status-red" />
				) : null}
				<span
					className={cn(
						"shrink-0 font-semibold group-hover:text-text-primary",
						expanded ? "text-text-primary" : "text-text-secondary",
					)}
				>
					{toolDisplay.toolName}
				</span>
				{toolDisplay.inputSummary ? (
					<span
						className={cn(
							"min-w-0 truncate group-hover:text-text-secondary",
							expanded ? "text-text-secondary" : "text-text-tertiary",
						)}
					>
						{toolDisplay.inputSummary}
					</span>
				) : null}
				{hasExpandableContent ? (
					<span
						className={cn(
							"shrink-0 group-hover:text-text-secondary",
							expanded ? "text-text-secondary" : "text-text-tertiary",
						)}
					>
						{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
					</span>
				) : null}
			</button>

			{expanded ? (
				<div className="mt-1 space-y-1.5 pr-1.5 pl-[24px] pb-1">
					{/* Full tool input (e.g. complete run_commands commands) */}
					{fullInput ? (
						<div>
							<div className="mb-0.5 text-xs text-text-tertiary">Command</div>
							<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
								{fullInput}
							</pre>
						</div>
					) : null}

					{/* Parsed ToolOperationResult output */}
					{toolOutput ? (
						toolOutput.results.map((result, i) => (
							<div key={i}>
								{toolOutput.results.length > 1 ? (
									<div className="mb-0.5 truncate text-xs text-text-tertiary">{result.query}</div>
								) : null}
								{result.error ? (
									<pre className="max-h-60 overflow-auto rounded bg-status-red/5 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-status-red">
										{result.error}
									</pre>
								) : null}
								{result.content ? (
									<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
										{result.content}
									</pre>
								) : null}
							</div>
						))
					) : parsed.output ? (
						/* Fallback for non-ToolOperationResult output (skills, ask_question, MCP tools) */
						<div>
							<div className="mb-0.5 text-xs text-text-tertiary">Output</div>
							<pre className="max-h-60 overflow-auto rounded bg-surface-0 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-text-primary">
								{parsed.output}
							</pre>
						</div>
					) : null}

					{/* Tool-level error (SDK crash/timeout, separate from per-result errors) */}
					{parsed.error ? (
						<div>
							<div className="mb-0.5 text-xs text-status-red">Error</div>
							<pre className="max-h-60 overflow-auto rounded bg-status-red/5 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap break-all text-status-red">
								{parsed.error}
							</pre>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function ReasoningMessageBlock({
	message,
	isScrollPinned,
}: {
	message: ClineChatMessage;
	isScrollPinned: boolean;
}): ReactElement {
	const isStreaming = message.meta?.hookEventName === "reasoning_delta";
	const [expanded, setExpanded] = useState(isStreaming);
	const [autoCollapsePending, setAutoCollapsePending] = useState(false);
	const wasStreamingRef = useRef(isStreaming);

	useEffect(() => {
		const wasStreaming = wasStreamingRef.current;
		wasStreamingRef.current = isStreaming;
		if (!wasStreaming || isStreaming) {
			return;
		}
		// A collapsed block removes height above the viewport, so a reader who
		// scrolled up to read this reasoning would be yanked onto older messages.
		// Defer the collapse until they follow the transcript again.
		if (isScrollPinned) {
			setExpanded(false);
			return;
		}
		setAutoCollapsePending(true);
	}, [isScrollPinned, isStreaming]);

	useEffect(() => {
		if (!autoCollapsePending || !isScrollPinned) {
			return;
		}
		setAutoCollapsePending(false);
		setExpanded(false);
	}, [autoCollapsePending, isScrollPinned]);

	const handleOpenChange = (nextExpanded: boolean) => {
		// A manual toggle always wins, including over a deferred auto-collapse.
		setAutoCollapsePending(false);
		setExpanded(nextExpanded);
	};

	return (
		<Collapsible.Root open={expanded} onOpenChange={handleOpenChange} className="w-full">
			<Collapsible.Trigger asChild>
				<button
					type="button"
					className="group flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-0 text-left text-sm"
				>
					<Brain size={14} className="shrink-0 text-text-tertiary" />
					<span
						className={cn(
							"shrink-0 font-semibold group-hover:text-text-secondary",
							expanded ? "text-text-secondary" : "text-text-tertiary",
						)}
					>
						Reasoning
					</span>
					<span
						className={cn(
							"shrink-0 group-hover:text-text-tertiary",
							expanded ? "text-text-tertiary" : "text-text-tertiary/60",
						)}
					>
						{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
					</span>
				</button>
			</Collapsible.Trigger>
			<Collapsible.Content className="overflow-hidden data-[state=closed]:animate-[kb-collapsible-up_150ms_ease-out] data-[state=open]:animate-[kb-collapsible-down_150ms_ease-out] motion-reduce:animate-none!">
				{/* Reasoning streams in per delta, so it gets inline-code chips rather than a markdown parse. */}
				<div className="mt-1 w-full px-1.5 text-sm italic whitespace-pre-wrap break-words text-text-tertiary">
					<InlineCodeText content={message.content} />
				</div>
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

export const ClineChatMessageItem = React.memo(function ClineChatMessageItem({
	message,
	isScrollPinned,
}: {
	message: ClineChatMessage;
	/** Whether the transcript is following new output (see `chat-scroll-pin`). */
	isScrollPinned: boolean;
}): ReactElement {
	if (message.role === "tool") {
		return <ToolMessageBlock message={message} />;
	}
	if (message.role === "reasoning") {
		return <ReasoningMessageBlock message={message} isScrollPinned={isScrollPinned} />;
	}
	if (message.role === "user") {
		const hasText = message.content.trim().length > 0;
		const hasImages = Boolean(message.images && message.images.length > 0);
		const deliveryState = message.meta?.deliveryState ?? null;
		const isPending = deliveryState === "pending";
		const isCanceled = deliveryState === "canceled";
		// A block-level box that shrinks to its content: `w-fit` keeps a short message tight,
		// `max-w-[85%]` still caps and wraps a long one, and `ml-auto` right-aligns it without
		// needing the transcript row to become a flex container.
		return (
			<div
				className={cn(
					"ml-auto w-fit max-w-[85%] rounded-md border px-3 py-2 text-sm text-text-primary transition-opacity duration-300",
					isPending && "border-border bg-surface-3/50 opacity-50",
					isCanceled && "border-border bg-surface-2 opacity-60",
					!isPending && !isCanceled && "border-accent/20 bg-accent/10",
				)}
			>
				{isPending ? (
					<div className="mb-1 text-xs text-text-tertiary">
						Queued · the agent reads this when the current turn finishes
					</div>
				) : null}
				{isCanceled ? (
					<div className="mb-1 text-xs text-text-tertiary">Not sent · stopped before the agent read this</div>
				) : null}
				{hasText ? (
					<div className={cn("min-w-0", isCanceled && "line-through decoration-1")}>
						<ClineMarkdownContent content={message.content} />
					</div>
				) : null}
				{hasImages ? (
					<TaskImageStrip images={message.images ?? []} className={hasText ? "mt-2" : undefined} />
				) : null}
			</div>
		);
	}
	if (message.role === "assistant") {
		const normalizedAssistantContent = message.content.replace(/^\n+/, "");
		return (
			<div className="min-w-0 w-full px-1.5 text-sm text-text-primary">
				<ClineMarkdownContent content={normalizedAssistantContent} />
			</div>
		);
	}
	const label = message.role === "status" ? "Status" : "System";
	// Same shrink-to-content rule as the user bubble: status notices are usually one line.
	return (
		<div className="w-fit max-w-[85%] rounded-md border border-border bg-surface-3/70 px-3 py-2 text-sm whitespace-pre-wrap break-all text-text-secondary">
			<div className="mb-1 text-xs uppercase tracking-wide text-text-tertiary">{label}</div>
			<InlineCodeText content={message.content} />
		</div>
	);
});

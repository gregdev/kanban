import { memo, type ReactElement, type ReactNode, useMemo } from "react";
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { INLINE_CODE_CLASS_NAME } from "@/components/detail-panels/inline-code-text";
import { extractMarkdownCodeBlock, type MarkdownNode } from "@/components/detail-panels/markdown-code-block";
import { highlightFencedCode } from "@/components/detail-panels/markdown-code-highlight";
import { cn } from "@/components/ui/cn";
import { useThrottledValue } from "@/hooks/use-throttled-value";

function toCodeString(children: ReactNode): string {
	const value = String(children ?? "");
	return value.endsWith("\n") ? value.slice(0, -1) : value;
}

/**
 * react-markdown hands every custom component the hast `node` it came from.
 * Spreading the component props straight onto a DOM element would print it as
 * `node="[object Object]"`, so it is dropped at every renderer.
 */
function withoutNode<T extends { node?: unknown }>(props: T): Omit<T, "node"> {
	const { node: _node, ...rest } = props;
	return rest;
}

const CODE_BLOCK_CLASS_NAME =
	"kb-markdown-code my-0.5 overflow-x-auto rounded-md border border-border bg-surface-1 px-2 py-1.5 text-xs leading-5 text-text-primary";

/**
 * Builds the contents of a code block's `<pre>`.
 *
 * The `pre` renderer owns the block, so this is the only place that styles and
 * highlights one. `children` is react-markdown's own rendering of the block and is
 * only used when the hast node is unavailable (it normally always is), because the
 * raw source plus the fence language is what Prism needs.
 */
function renderCodeBlockContent(pre: MarkdownNode | undefined, children: ReactNode): ReactNode {
	if (!pre) {
		return children;
	}
	const block = extractMarkdownCodeBlock(pre);
	const highlighted = block.language ? highlightFencedCode(block.code, block.language) : null;
	if (highlighted) {
		return (
			<code
				className={cn("font-mono", `language-${highlighted.language}`)}
				dangerouslySetInnerHTML={{ __html: highlighted.html }}
			/>
		);
	}
	return <code className={cn("font-mono", block.className)}>{block.code}</code>;
}

const markdownComponents: Components = {
	h1: ({ className, ...props }) => (
		<h1 className={cn("mt-3 text-base font-semibold text-text-primary", className)} {...withoutNode(props)} />
	),
	h2: ({ className, ...props }) => (
		<h2 className={cn("mt-3 text-base font-semibold text-text-primary", className)} {...withoutNode(props)} />
	),
	h3: ({ className, ...props }) => (
		<h3 className={cn("mt-2 text-sm font-semibold text-text-primary", className)} {...withoutNode(props)} />
	),
	p: ({ className, ...props }) => (
		<p
			className={cn("leading-snug whitespace-pre-wrap wrap-break-word text-sm text-text-primary", className)}
			{...withoutNode(props)}
		/>
	),
	ul: ({ className, ...props }) => (
		<ul className={cn("list-disc pl-5 leading-snug text-sm text-text-primary", className)} {...withoutNode(props)} />
	),
	ol: ({ className, ...props }) => (
		<ol
			className={cn("list-decimal pl-5 leading-snug text-sm text-text-primary", className)}
			{...withoutNode(props)}
		/>
	),
	li: ({ className, ...props }) => (
		<li className={cn("leading-snug wrap-break-word text-sm text-text-primary", className)} {...withoutNode(props)} />
	),
	// A table cannot shrink below its cells' min-content width, so wide tables (and
	// any cell holding a long unbreakable token) escape the transcript column and
	// get clipped. Wrap them in a scroller so the overflow stays reachable.
	table: ({ className, ...props }) => (
		<div className="kb-markdown-table">
			<table className={cn("w-full border-collapse text-sm text-text-primary", className)} {...withoutNode(props)} />
		</div>
	),
	th: ({ className, ...props }) => (
		<th
			className={cn(
				"border border-border bg-surface-1 px-2 py-1 text-left font-semibold whitespace-nowrap",
				className,
			)}
			{...withoutNode(props)}
		/>
	),
	td: ({ className, ...props }) => (
		<td className={cn("border border-border px-2 py-1 align-top", className)} {...withoutNode(props)} />
	),
	a: ({ className, ...props }) => (
		<a
			className={cn("text-accent-2 underline", className)}
			target="_blank"
			rel="noreferrer"
			{...withoutNode(props)}
		/>
	),
	blockquote: ({ className, ...props }) => (
		<blockquote
			className={cn(
				"border-l-2 border-border-bright pl-3 text-sm leading-snug wrap-break-word text-text-secondary",
				className,
			)}
			{...withoutNode(props)}
		/>
	),
	hr: ({ className, ...props }) => <hr className={cn("border-border", className)} {...withoutNode(props)} />,
	// remark-rehype always wraps a fenced or indented code block in `pre > code`.
	// Owning the `pre` here is what keeps exactly one `<pre>` per block: letting
	// react-markdown's default `pre` wrap a renderer-returned `<pre>` nested the
	// scroll container one level too deep, so the outer element reported
	// `overflow: visible` while the inner one scrolled. It also owns block
	// detection, because an unlabelled fence or an indented block has no
	// `language-` class and is indistinguishable from inline code at the `code`.
	pre: ({ node, className, children }) => (
		<pre className={cn(CODE_BLOCK_CLASS_NAME, className)}>{renderCodeBlockContent(node, children)}</pre>
	),
	// Inline code only: a block's styling and highlighting belong to `pre`, which
	// does not render the children it passes down.
	code: ({ className, children }) => {
		const code = toCodeString(children);
		const isInline = !className || !className.includes("language-");
		if (isInline) {
			return <code className={cn(INLINE_CODE_CLASS_NAME, className)}>{code}</code>;
		}
		// Only a `code` without a `pre` parent can reach this, so it stays a bare
		// `code` instead of nesting a second `<pre>`.
		return <code className={cn("font-mono", className)}>{code}</code>;
	},
};

// Module-level so the array identity stays stable across renders.
const remarkPlugins = [remarkGfm];

/** Parses and highlights one version of the message text. */
function renderMarkdownContent(content: string): ReactElement {
	if (!content.trim()) {
		return <span className="text-text-secondary" />;
	}
	return (
		<div className="kb-markdown min-w-0">
			<ReactMarkdown remarkPlugins={remarkPlugins} components={markdownComponents}>
				{content}
			</ReactMarkdown>
		</div>
	);
}

/**
 * How often streamed assistant text is re-parsed while it is still arriving.
 *
 * The transcript hands us the whole accumulated message text again on every
 * delta, and each version has to be parsed by remark-gfm and re-highlighted by
 * Prism on the main thread. At delta rates that is dozens of full-message
 * parses per second for one running turn, which is what used to make typing in
 * the composer stutter.
 *
 * Why a throttle and not `useDeferredValue`: a deferred value only lets React
 * interrupt *between* components, while the parse itself runs to completion
 * inside a single component render. A delta arriving mid-parse therefore still
 * pays for a full parse of the text it supersedes, so deferring does not bound
 * the work. Throttling coalesces the deltas before the parse, which does.
 *
 * The throttle is unconditional rather than gated on "a turn is in flight"
 * because a transcript message carries no streaming marker: `appendAssistantChunk`
 * rewrites `content` on the same message id and a finished message is
 * indistinguishable from a partial one. Instead `useThrottledValue` commits a
 * lone update immediately and always flushes the newest value on its trailing
 * edge, so a settled message renders its exact text with no delay while a
 * running turn costs at most one parse per interval.
 */
export const CLINE_MARKDOWN_CONTENT_THROTTLE_MS = 100;

export interface ClineMarkdownContentProps {
	content: string;
}

/**
 * Only `content` feeds the parse, and a markdown parse plus Prism highlighting is
 * the most expensive render in the transcript, so a message whose text has not
 * changed must not re-render just because a *different* message streamed, or
 * because the transcript re-rendered for an unrelated reason (scroll pin, bubble
 * state). Any new prop that reaches the output has to be compared here.
 */
function areMarkdownContentPropsEqual(previous: ClineMarkdownContentProps, next: ClineMarkdownContentProps): boolean {
	return previous.content === next.content;
}

export const ClineMarkdownContent = memo(function ClineMarkdownContent({
	content,
}: ClineMarkdownContentProps): ReactElement {
	const throttledContent = useThrottledValue(content, CLINE_MARKDOWN_CONTENT_THROTTLE_MS);
	// Memoising the rendered tree on the throttled text is what makes the
	// throttle cheap: a delta inside the interval still re-renders this component
	// (its `content` prop changed), but React sees the identical element object and
	// skips the subtree, so no markdown parse or Prism highlight happens for it.
	return useMemo(() => renderMarkdownContent(throttledContent), [throttledContent]);
}, areMarkdownContentPropsEqual);

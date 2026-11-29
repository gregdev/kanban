import type { ReactElement, ReactNode } from "react";
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { INLINE_CODE_CLASS_NAME } from "@/components/detail-panels/inline-code-text";
import { extractLanguageTag, highlightFencedCode } from "@/components/detail-panels/markdown-code-highlight";
import { cn } from "@/components/ui/cn";

function toCodeString(children: ReactNode): string {
	const value = String(children ?? "");
	return value.endsWith("\n") ? value.slice(0, -1) : value;
}

const markdownComponents: Components = {
	h1: ({ className, ...props }) => (
		<h1 className={cn("mt-3 text-base font-semibold text-text-primary", className)} {...props} />
	),
	h2: ({ className, ...props }) => (
		<h2 className={cn("mt-3 text-base font-semibold text-text-primary", className)} {...props} />
	),
	h3: ({ className, ...props }) => (
		<h3 className={cn("mt-2 text-sm font-semibold text-text-primary", className)} {...props} />
	),
	p: ({ className, ...props }) => (
		<p
			className={cn("leading-snug whitespace-pre-wrap wrap-break-word text-sm text-text-primary", className)}
			{...props}
		/>
	),
	ul: ({ className, ...props }) => (
		<ul className={cn("list-disc pl-5 leading-snug text-sm text-text-primary", className)} {...props} />
	),
	ol: ({ className, ...props }) => (
		<ol className={cn("list-decimal pl-5 leading-snug text-sm text-text-primary", className)} {...props} />
	),
	li: ({ className, ...props }) => (
		<li className={cn("leading-snug wrap-break-word text-sm text-text-primary", className)} {...props} />
	),
	// A table cannot shrink below its cells' min-content width, so wide tables (and
	// any cell holding a long unbreakable token) escape the transcript column and
	// get clipped. Wrap them in a scroller so the overflow stays reachable.
	table: ({ className, ...props }) => (
		<div className="kb-markdown-table">
			<table className={cn("w-full border-collapse text-sm text-text-primary", className)} {...props} />
		</div>
	),
	th: ({ className, ...props }) => (
		<th
			className={cn(
				"border border-border bg-surface-1 px-2 py-1 text-left font-semibold whitespace-nowrap",
				className,
			)}
			{...props}
		/>
	),
	td: ({ className, ...props }) => (
		<td className={cn("border border-border px-2 py-1 align-top", className)} {...props} />
	),
	a: ({ className, ...props }) => (
		<a className={cn("text-accent-2 underline", className)} target="_blank" rel="noreferrer" {...props} />
	),
	blockquote: ({ className, ...props }) => (
		<blockquote
			className={cn(
				"border-l-2 border-border-bright pl-3 text-sm leading-snug wrap-break-word text-text-secondary",
				className,
			)}
			{...props}
		/>
	),
	hr: ({ className, ...props }) => <hr className={cn("border-border", className)} {...props} />,
	code: ({ className, children, ...props }) => {
		const code = toCodeString(children);
		const isInline = !className || !className.includes("language-");
		if (isInline) {
			return (
				<code className={cn(INLINE_CODE_CLASS_NAME, className)} {...props}>
					{code}
				</code>
			);
		}

		const requestedLanguage = extractLanguageTag(className);
		const highlighted = requestedLanguage ? highlightFencedCode(code, requestedLanguage) : null;

		if (highlighted) {
			return (
				<pre className="kb-markdown-code my-0.5 overflow-x-auto rounded-md border border-border bg-surface-1 px-2 py-1.5 text-xs leading-5 text-text-primary">
					<code
						className={cn("font-mono", `language-${highlighted.language}`)}
						dangerouslySetInnerHTML={{ __html: highlighted.html }}
					/>
				</pre>
			);
		}

		return (
			<pre className="kb-markdown-code my-0.5 overflow-x-auto rounded-md border border-border bg-surface-1 px-2 py-1.5 text-xs leading-5 text-text-primary">
				<code className={cn("font-mono", className)}>{code}</code>
			</pre>
		);
	},
};

export function ClineMarkdownContent({ content }: { content: string }): ReactElement {
	if (!content.trim()) {
		return <span className="text-text-secondary" />;
	}
	return (
		<div className="kb-markdown min-w-0">
			<ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
				{content}
			</ReactMarkdown>
		</div>
	);
}

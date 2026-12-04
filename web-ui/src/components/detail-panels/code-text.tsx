import { Fragment, memo, useMemo, type ReactElement } from "react";

import { splitCodeText } from "@/components/detail-panels/code-text-segments";
import { highlightFencedCode } from "@/components/detail-panels/markdown-code-highlight";
import { cn } from "@/components/ui/cn";

/**
 * Chip styling for inline code. Shared with the markdown renderer so a code span
 * looks identical whether it came from a markdown parse or a streamed delta.
 */
export const INLINE_CODE_CLASS_NAME =
	"rounded bg-surface-2 px-1 py-0.5 font-mono text-xs whitespace-pre-wrap break-all text-text-primary";

/**
 * `<pre>` styling for a fenced code block, shared with the markdown renderer.
 *
 * `kb-markdown-code` is also what opts the block into the Prism token palette in
 * `globals.css` (`:is(.kb-diff-text, .kb-markdown-code)`), and `whitespace-pre`
 * is stated explicitly because a streamed surface wraps its surrounding prose.
 */
export const CODE_BLOCK_CLASS_NAME =
	"kb-markdown-code my-0.5 overflow-x-auto rounded-md border border-border bg-surface-1 px-2 py-1.5 text-xs leading-5 whitespace-pre text-text-primary";

/**
 * A fenced block inside streamed text.
 *
 * Memoised on primitives because the parent re-renders on every delta: a block
 * whose own source has not changed must not pay for another Prism pass.
 * Highlighting waits for the closing delimiter, so a block streams as plain
 * monospace and gets its colours once, when it is complete.
 */
const CodeTextField = memo(function CodeTextField({
	language,
	code,
	closed,
}: {
	language: string | null;
	code: string;
	closed: boolean;
}): ReactElement {
	const highlighted = useMemo(
		() => (closed && language ? highlightFencedCode(code, language) : null),
		[closed, code, language],
	);
	return (
		// `not-italic` keeps the block upright inside italic reasoning text, and
		// `break-normal` cancels any `break-all`/`break-words` inherited from it.
		<pre className={cn(CODE_BLOCK_CLASS_NAME, "not-italic break-normal")}>
			{highlighted ? (
				<code
					className={cn("font-mono", `language-${highlighted.language}`)}
					dangerouslySetInnerHTML={{ __html: highlighted.html }}
				/>
			) : (
				<code className="font-mono">{code}</code>
			)}
		</pre>
	);
});

/**
 * Renders code spans and fenced code blocks in otherwise plain text, without a
 * markdown parse. Text outside a code construct is rendered verbatim, so
 * surrounding layout (for example `whitespace-pre-wrap`) keeps working.
 */
export function CodeText({ content }: { content: string }): ReactElement {
	const segments = useMemo(() => splitCodeText(content), [content]);

	return (
		<>
			{segments.map((segment, index) => {
				if (segment.type === "inlineCode") {
					// `not-italic` keeps the chip upright inside italic reasoning text.
					return (
						<code key={index} className={cn(INLINE_CODE_CLASS_NAME, "not-italic text-text-secondary!")}>
							{segment.value}
						</code>
					);
				}
				if (segment.type === "fence") {
					return (
						<CodeTextField key={index} language={segment.language} code={segment.code} closed={segment.closed} />
					);
				}
				return <Fragment key={index}>{segment.value}</Fragment>;
			})}
		</>
	);
}

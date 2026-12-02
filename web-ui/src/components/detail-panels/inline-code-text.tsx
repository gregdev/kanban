import { Fragment, useMemo, type ReactElement } from "react";

import { splitInlineCode } from "@/components/detail-panels/inline-code-spans";
import { cn } from "@/components/ui/cn";

/**
 * Chip styling for inline code. Shared with the markdown renderer so a code span
 * looks identical whether it came from a markdown parse or a streamed delta.
 */
export const INLINE_CODE_CLASS_NAME =
	"rounded bg-surface-2 px-1 py-0.5 font-mono text-xs whitespace-pre-wrap break-all text-text-primary";

/**
 * Renders inline-code spans in otherwise plain text, without a markdown parse.
 * Text outside a span is rendered verbatim, so surrounding layout (for example
 * `whitespace-pre-wrap`) keeps working.
 */
export function InlineCodeText({ content }: { content: string }): ReactElement {
	const segments = useMemo(() => splitInlineCode(content), [content]);

	return (
		<>
			{segments.map((segment, index) =>
				segment.type === "code" ? (
					// `not-italic` keeps the chip upright inside italic reasoning text.
					<code key={index} className={cn(INLINE_CODE_CLASS_NAME, "not-italic text-text-secondary!")}>
						{segment.value}
					</code>
				) : (
					<Fragment key={index}>{segment.value}</Fragment>
				),
			)}
		</>
	);
}

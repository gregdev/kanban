import type { ExtraProps } from "react-markdown";

import { extractLanguageTag } from "@/components/detail-panels/markdown-code-highlight";

/**
 * The hast element react-markdown hands a custom component.
 *
 * Derived from the renderer's own type instead of importing `hast`: `@types/hast`
 * is a dependency of react-markdown, not of `web-ui`, so it does not resolve from
 * this project.
 */
export type MarkdownNode = NonNullable<ExtraProps["node"]>;

export interface MarkdownCodeBlock {
	/** Lowercased fence tag, or `null` for an unlabelled fence / an indented block. */
	language: string | null;
	/** The raw `class` of the inner `code` element (`language-…`), when there is one. */
	className: string | undefined;
	/** The block's source text, without the trailing newline hast adds. */
	code: string;
}

const CODE_TAG_NAME = "code";

function readClassName(properties: MarkdownNode["properties"]): string | undefined {
	const value = properties.className;
	if (Array.isArray(value)) {
		return value.map(String).join(" ");
	}
	return typeof value === "string" ? value : undefined;
}

function readTextContent(node: MarkdownNode): string {
	let text = "";
	for (const child of node.children) {
		if (child.type === "text") {
			text += child.value;
		} else if (child.type === "element") {
			text += readTextContent(child);
		}
	}
	return text;
}

function stripTrailingNewline(text: string): string {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/**
 * Reads a fenced or indented code block off the `pre` node remark-rehype built.
 *
 * Block detection has to happen at the `pre`, not at the `code` element: an
 * unlabelled fence (```) and an indented block are rendered as `pre > code` with
 * no `language-` class, so from inside the `code` renderer they look exactly like
 * an inline code span. The `pre` is the only element that is always a block.
 */
export function extractMarkdownCodeBlock(pre: MarkdownNode | undefined): MarkdownCodeBlock {
	const codeElement = pre?.children.find(
		(child): child is MarkdownNode => child.type === "element" && child.tagName === CODE_TAG_NAME,
	);
	const className = codeElement ? readClassName(codeElement.properties) : undefined;
	return {
		language: extractLanguageTag(className),
		className,
		code: stripTrailingNewline(codeElement ? readTextContent(codeElement) : ""),
	};
}

/**
 * Reads the `<link>` tags out of `web-ui/index.html` for the PWA tests.
 *
 * The inline-SVG icon embeds `>` characters inside its data URI, so this is a
 * deliberately simple tag scan: only fully quoted attributes are collected,
 * which is exactly what the file-based icon and manifest links use.
 */
export type LinkTagAttributes = Record<string, string>;

const LINK_TAG_PATTERN = /<link\b[^>]*>/g;
const ATTRIBUTE_PATTERN = /([a-zA-Z-]+)=["']([^"']*)["']/g;

export function readLinkTagAttributes(indexHtml: string): LinkTagAttributes[] {
	return (indexHtml.match(LINK_TAG_PATTERN) ?? []).map((tag) => {
		const attributes: LinkTagAttributes = {};
		for (const match of tag.matchAll(ATTRIBUTE_PATTERN)) {
			const [, name, value] = match;
			if (name !== undefined && value !== undefined) {
				attributes[name.toLowerCase()] = value;
			}
		}
		return attributes;
	});
}

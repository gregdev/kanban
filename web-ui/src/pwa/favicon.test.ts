import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFaviconIco } from "../../../scripts/make-favicon.mjs";

const WEB_UI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PUBLIC_DIR = resolve(WEB_UI_ROOT, "public");
const INDEX_HTML_PATH = resolve(WEB_UI_ROOT, "index.html");
const FAVICON_PATH = resolve(PUBLIC_DIR, "favicon.ico");
const SOURCE_ICON_PATH = resolve(PUBLIC_DIR, "assets", "icon-192.png");

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR_CHUNK = 0x49484452;
// ICO directory: reserved(2) + type(2) + count(2), then 16 bytes per entry.
const ICONDIR_SIZE = 6;
const ICONDIRENTRY_SIZE = 16;
const ICON_TYPE_ICON = 1;

const LINK_TAG_PATTERN = /<link\b[^>]*>/g;
const ATTRIBUTE_PATTERN = /([a-zA-Z-]+)=["']([^"']*)["']/g;

interface IcoEntry {
	width: number;
	height: number;
	bytesInRes: number;
	imageOffset: number;
}

interface PngDimensions {
	width: number;
	height: number;
}

interface IconLink {
	href: string;
	type?: string;
	sizes?: string;
}

function readIconLinks(indexHtml: string): IconLink[] {
	// The inline-SVG icon embeds `>` characters inside its data URI, so this
	// simple tag scan only yields fully quoted links (the file-based icons).
	return (indexHtml.match(LINK_TAG_PATTERN) ?? [])
		.map((tag) => {
			const attributes: Record<string, string> = {};
			for (const match of tag.matchAll(ATTRIBUTE_PATTERN)) {
				const [, name, value] = match;
				if (name !== undefined && value !== undefined) {
					attributes[name.toLowerCase()] = value;
				}
			}
			return attributes;
		})
		.filter((attributes) => attributes.rel === "icon" && attributes.href !== undefined)
		.map((attributes) => ({ href: attributes.href ?? "", type: attributes.type, sizes: attributes.sizes }));
}

/** Reads the intrinsic PNG size out of the IHDR chunk, offset by the caller. */
function readPngDimensions(bytes: Uint8Array, baseOffset: number, label: string): PngDimensions {
	for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
		expect(bytes[baseOffset + index], `${label} has the PNG signature at byte ${baseOffset + index}`).toBe(
			PNG_SIGNATURE[index],
		);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	expect(view.getUint32(baseOffset + 12), `${label} starts with an IHDR chunk`).toBe(PNG_IHDR_CHUNK);
	return {
		width: view.getUint32(baseOffset + 16),
		height: view.getUint32(baseOffset + 20),
	};
}

function readIcoEntry(bytes: Uint8Array): IcoEntry {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const entryOffset = ICONDIR_SIZE;
	return {
		// A 0 dimension byte stands for 256px in the ICO format.
		width: bytes[entryOffset] ?? 0,
		height: bytes[entryOffset + 1] ?? 0,
		bytesInRes: view.getUint32(entryOffset + 8, true),
		imageOffset: view.getUint32(entryOffset + 12, true),
	};
}

function resolvePublicAsset(href: string): string {
	return resolve(PUBLIC_DIR, href.replace(/^\/+/, ""));
}

describe("favicon", () => {
	it("ships a real icon file under web-ui/public", () => {
		expect(existsSync(FAVICON_PATH), "web-ui/public/favicon.ico exists").toBe(true);
		expect(readFileSync(FAVICON_PATH).byteLength).toBeGreaterThan(ICONDIR_SIZE + ICONDIRENTRY_SIZE);
	});

	it("is an ICO container holding at least one image", () => {
		const bytes = new Uint8Array(readFileSync(FAVICON_PATH));
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		expect(view.getUint16(0, true), "ICONDIR reserved field is 0").toBe(0);
		expect(view.getUint16(2, true), "ICONDIR type is 1 (icon)").toBe(ICON_TYPE_ICON);
		expect(view.getUint16(4, true), "the ICO holds at least one image").toBeGreaterThanOrEqual(1);
	});

	it("declares the artwork size and stores it as a PNG payload", () => {
		const bytes = new Uint8Array(readFileSync(FAVICON_PATH));
		const artwork = readPngDimensions(new Uint8Array(readFileSync(SOURCE_ICON_PATH)), 0, "icon-192.png");
		const entry = readIcoEntry(bytes);

		expect(entry.width, "entry width matches the artwork").toBe(artwork.width);
		expect(entry.height, "entry height matches the artwork").toBe(artwork.height);
		expect(entry.imageOffset, "payload starts after the directory entry").toBe(ICONDIR_SIZE + ICONDIRENTRY_SIZE);
		expect(entry.imageOffset + entry.bytesInRes, "payload length covers the rest of the file").toBe(bytes.byteLength);

		const payload = readPngDimensions(bytes, entry.imageOffset, "favicon.ico payload");
		expect(payload.width, "IHDR width matches the declared entry width").toBe(entry.width);
		expect(payload.height, "IHDR height matches the declared entry height").toBe(entry.height);
	});

	it("is exactly what the committed artwork regenerates", () => {
		// Guards both directions: the committed ICO is current, and re-running
		// `pnpm run assets:favicon` reproduces byte-identical output (idempotent).
		const expected = buildFaviconIco(readFileSync(SOURCE_ICON_PATH), "icon-192.png");
		expect(readFileSync(FAVICON_PATH).equals(expected), "favicon.ico matches scripts/make-favicon.mjs").toBe(true);
	});

	it("keeps the inline SVG icon and adds real file icons", () => {
		const indexHtml = readFileSync(INDEX_HTML_PATH, "utf8");

		expect(indexHtml, "index.html keeps the inline SVG icon").toMatch(
			/<link\b[\s\S]*?rel=["']icon["'][\s\S]*?href=["']data:image\/svg\+xml/,
		);
		expect((indexHtml.match(/\brel=["']icon["']/g) ?? []).length, "three icon links are declared").toBe(3);

		const iconLinks = readIconLinks(indexHtml);
		const icoLink = iconLinks.find((link) => link.href === "/favicon.ico");
		expect(icoLink, "index.html links /favicon.ico").toBeDefined();
		expect(icoLink?.sizes, "/favicon.ico is marked sizes=any").toBe("any");

		const pngLink = iconLinks.find((link) => link.href === "/assets/icon-192.png");
		expect(pngLink, "index.html links the PNG icon").toBeDefined();
		expect(pngLink?.type, "the PNG icon declares its type").toBe("image/png");
		expect(pngLink?.sizes, "the PNG icon declares its size").toBe("192x192");
		expect(indexHtml).toContain('rel="manifest"');
	});

	it("points every icon link at an asset that ships under web-ui/public", () => {
		const fileLinks = readIconLinks(readFileSync(INDEX_HTML_PATH, "utf8")).filter(
			(link) => !link.href.startsWith("data:"),
		);
		expect(fileLinks.length).toBeGreaterThan(0);
		for (const link of fileLinks) {
			const filePath = resolvePublicAsset(link.href);
			expect(relative(PUBLIC_DIR, filePath).startsWith(".."), `${link.href} lives under web-ui/public`).toBe(false);
			expect(existsSync(filePath), `${link.href} exists on disk`).toBe(true);
		}
	});
});

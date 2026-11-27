/**
 * Generates `web-ui/public/favicon.ico` from the app artwork.
 *
 * The ICO holds a single PNG-compressed entry (the ICO format allows PNG
 * payloads), so no image dependency is needed - browsers downscale the 192x192
 * artwork themselves. Swap the app icon artwork and re-run this script
 * (`pnpm run assets:favicon`) so the favicon follows the mark.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_PATH = resolve(REPO_ROOT, "web-ui/public/assets/icon-192.png");
const OUTPUT_PATH = resolve(REPO_ROOT, "web-ui/public/favicon.ico");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_CHUNK = "IHDR";
// ICONDIR: reserved(2) + type(2) + count(2); ICONDIRENTRY: 16 bytes.
const ICONDIR_SIZE = 6;
const ICONDIRENTRY_SIZE = 16;
const ICON_TYPE_ICON = 1;
const ICO_BITS_PER_PIXEL = 32;
// A 0 dimension byte means 256px in the ICO directory.
const ICO_MAX_DIRECTORY_DIMENSION = 256;

/**
 * Reads the intrinsic size from a PNG's IHDR chunk so the ICO directory entry
 * declares the real dimensions instead of a hard-coded guess.
 */
export function readPngSize(png, label = "PNG") {
	const minimumLength = 24;
	if (png.length < minimumLength) {
		throw new Error(`${label} is too small to contain a PNG header.`);
	}
	if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		throw new Error(`${label} is not a PNG file (bad signature).`);
	}
	if (png.toString("latin1", 12, 16) !== PNG_IHDR_CHUNK) {
		throw new Error(`${label} does not start with an IHDR chunk.`);
	}
	return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/**
 * Wraps one PNG payload in a 1-entry ICO container. Kept pure (and exported)
 * so tests can prove the committed `favicon.ico` is exactly what this script
 * produces from the current artwork.
 */
export function buildFaviconIco(png, label = "icon") {
	const { width, height } = readPngSize(png, label);

	const header = Buffer.alloc(ICONDIR_SIZE);
	header.writeUInt16LE(0, 0); // reserved
	header.writeUInt16LE(ICON_TYPE_ICON, 2); // type: icon
	header.writeUInt16LE(1, 4); // image count

	const entry = Buffer.alloc(ICONDIRENTRY_SIZE);
	entry.writeUInt8(width >= ICO_MAX_DIRECTORY_DIMENSION ? 0 : width, 0);
	entry.writeUInt8(height >= ICO_MAX_DIRECTORY_DIMENSION ? 0 : height, 1);
	entry.writeUInt8(0, 2); // palette size: 0 (not paletted)
	entry.writeUInt8(0, 3); // reserved
	entry.writeUInt16LE(1, 4); // colour planes
	entry.writeUInt16LE(ICO_BITS_PER_PIXEL, 6); // bits per pixel
	entry.writeUInt32LE(png.length, 8); // payload size
	entry.writeUInt32LE(ICONDIR_SIZE + ICONDIRENTRY_SIZE, 12); // payload offset

	return Buffer.concat([header, entry, png]);
}

function writeFavicon() {
	const png = readFileSync(SOURCE_PATH);
	const ico = buildFaviconIco(png, relative(REPO_ROOT, SOURCE_PATH));
	const outputLabel = relative(REPO_ROOT, OUTPUT_PATH);

	// Idempotent: leave an identical committed file untouched so repeated runs
	// (and `git status`) stay quiet.
	if (existsSync(OUTPUT_PATH) && readFileSync(OUTPUT_PATH).equals(ico)) {
		console.log(`make-favicon: ${outputLabel} is up to date (${ico.length} bytes)`);
		return;
	}

	mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
	writeFileSync(OUTPUT_PATH, ico);
	const { width, height } = readPngSize(png);
	console.log(`make-favicon: wrote ${outputLabel} (${width}x${height}, ${ico.length} bytes)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	writeFavicon();
}

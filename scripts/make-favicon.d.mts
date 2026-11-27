/**
 * Types for `scripts/make-favicon.mjs`, which generates
 * `web-ui/public/favicon.ico` from the app artwork. Kept next to the script so
 * TypeScript tests can import the pure builder without `allowJs`.
 */

/** Intrinsic width/height read from a PNG's IHDR chunk. */
export interface PngSize {
	width: number;
	height: number;
}

/** Reads the intrinsic size from a PNG's IHDR chunk. Throws when `png` is not a PNG. */
export declare function readPngSize(png: Uint8Array, label?: string): PngSize;

/** Wraps one PNG payload in a single-entry ICO container. */
export declare function buildFaviconIco(png: Uint8Array, label?: string): Buffer;

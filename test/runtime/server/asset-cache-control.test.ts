import { describe, expect, it } from "vitest";
import {
	IMMUTABLE_ASSET_CACHE_CONTROL,
	NO_STORE_ASSET_CACHE_CONTROL,
	REVALIDATE_ASSET_CACHE_CONTROL,
	isHashedAssetPath,
	resolveAssetCacheControl,
} from "../../../src/server/assets";

/**
 * Immutable caching is only safe because the file name changes with the
 * content, so the whole policy hinges on recognising a Vite content hash - and
 * on *not* recognising the public files that are copied verbatim next to them.
 */
describe("isHashedAssetPath", () => {
	it("recognises Vite hashed chunks and their source maps", () => {
		// Real names from a build: the hash is 8 base64url characters and may
		// itself contain a dash, which rules out matching the last segment.
		expect(isHashedAssetPath("/assets/index-BZqxkw-r.js")).toBe(true);
		expect(isHashedAssetPath("/assets/xterm-vendor-B-J8IR7b.js")).toBe(true);
		expect(isHashedAssetPath("/assets/index-CNFuKX3I.css")).toBe(true);
		expect(isHashedAssetPath("/assets/index-BZqxkw-r.js.map")).toBe(true);
	});

	it("does not treat verbatim public assets as content-hashed", () => {
		// `icon-maskable-512.png` looks hash-shaped (`-maskable-512`), and caching
		// it for a year would pin a stale app icon, so the public assets kept
		// their human names on purpose.
		expect(isHashedAssetPath("/assets/icon-maskable-512.png")).toBe(false);
		expect(isHashedAssetPath("/assets/icon-192.png")).toBe(false);
		expect(isHashedAssetPath("/assets/screenshots/board.png")).toBe(false);
	});

	it("only applies under /assets/", () => {
		expect(isHashedAssetPath("/index-BZqxkw-r.js")).toBe(false);
		expect(isHashedAssetPath("/manifest.json")).toBe(false);
	});
});

describe("resolveAssetCacheControl", () => {
	it("caches content-hashed assets for a year", () => {
		expect(resolveAssetCacheControl("/assets/index-BZqxkw-r.js")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
		expect(IMMUTABLE_ASSET_CACHE_CONTROL).toBe("public, max-age=31536000, immutable");
		expect(resolveAssetCacheControl("/assets/index-CNFuKX3I.css")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
	});

	it("keeps index.html out of every cache", () => {
		// The entry document names the current bundles, so a deploy (and a
		// passcode change) has to be noticed on the next load, not a year later.
		expect(resolveAssetCacheControl("/index.html")).toBe(NO_STORE_ASSET_CACHE_CONTROL);
		expect(NO_STORE_ASSET_CACHE_CONTROL).toBe("no-store");
	});

	it("revalidates the manifest and the service worker", () => {
		// A cached Access login page must never stand in for the manifest, and a
		// pinned sw.js would freeze the offline fallback page.
		expect(resolveAssetCacheControl("/manifest.json")).toBe(REVALIDATE_ASSET_CACHE_CONTROL);
		expect(resolveAssetCacheControl("/sw.js")).toBe(REVALIDATE_ASSET_CACHE_CONTROL);
		expect(REVALIDATE_ASSET_CACHE_CONTROL).toBe("no-cache");
	});

	it("keeps renamed public assets and unknown files out of the cache", () => {
		expect(resolveAssetCacheControl("/assets/icon-maskable-512.png")).toBe(NO_STORE_ASSET_CACHE_CONTROL);
		expect(resolveAssetCacheControl("/favicon.ico")).toBe(NO_STORE_ASSET_CACHE_CONTROL);
		// An SPA route is answered with index.html, so it inherits that policy.
		expect(resolveAssetCacheControl("/some/deep/route")).toBe(NO_STORE_ASSET_CACHE_CONTROL);
	});
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAsset } from "../../../src/server/assets";
import { createTempDir } from "../../utilities/temp-dir";

const INDEX_HTML = '<!doctype html><html><body><div id="root"></div></body></html>';
const MANIFEST_JSON = '{"name":"Kanban","start_url":"/","icons":[]}';
const BOARD_JSON = '{"version":1}';
const HASHED_SCRIPT = "export const boot = () => 1;\n";

/** A minimal stand-in for a built web-ui directory. */
function createWebUiFixture(): { path: string; cleanup: () => void } {
	const fixture = createTempDir("kanban-assets-");
	mkdirSync(join(fixture.path, "assets"), { recursive: true });
	writeFileSync(join(fixture.path, "index.html"), INDEX_HTML);
	writeFileSync(join(fixture.path, "manifest.json"), MANIFEST_JSON);
	writeFileSync(join(fixture.path, "board.json"), BOARD_JSON);
	writeFileSync(join(fixture.path, "sw.js"), "self.skipWaiting();\n");
	writeFileSync(join(fixture.path, "assets", "index-BZqxkw-r.js"), HASHED_SCRIPT);
	writeFileSync(join(fixture.path, "assets", "icon-192.png"), Buffer.alloc(64, 0x89));
	return fixture;
}

describe("readAsset", () => {
	it("serves the web app manifest with the manifest media type", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			const asset = await readAsset(root, "/manifest.json");

			// W3C Web App Manifest media type, not the generic application/json the
			// other .json assets keep.
			expect(asset.contentType).toBe("application/manifest+json; charset=utf-8");
			expect(asset.content.toString("utf8")).toBe(MANIFEST_JSON);
		} finally {
			cleanup();
		}
	});

	it("keeps every other JSON response on application/json", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			const asset = await readAsset(root, "/board.json");

			expect(asset.contentType).toBe("application/json; charset=utf-8");
		} finally {
			cleanup();
		}
	});

	it("marks the manifest no-cache so a cached Access login page cannot stand in", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			// Behind a Cloudflare Access tunnel the manifest request is answered
			// with a login page when no session exists. A cached copy of that HTML
			// would keep install from ever being offered, so it must revalidate.
			expect((await readAsset(root, "/manifest.json")).cacheControl).toBe("no-cache");
		} finally {
			cleanup();
		}
	});

	it("marks every other asset no-store", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			expect((await readAsset(root, "/board.json")).cacheControl).toBe("no-store");
			expect((await readAsset(root, "/index.html")).cacheControl).toBe("no-store");
		} finally {
			cleanup();
		}
	});

	it("falls back to index.html for an extensionless path", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			const asset = await readAsset(root, "/some/deep/route");

			expect(asset.contentType).toBe("text/html; charset=utf-8");
			expect(asset.cacheControl).toBe("no-store");
			expect(asset.content.toString("utf8")).toBe(INDEX_HTML);
		} finally {
			cleanup();
		}
	});

	it("rejects a missing asset that has an extension", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			await expect(readAsset(root, "/missing.json")).rejects.toThrow();
		} finally {
			cleanup();
		}
	});

	it("caches a content-hashed asset for a year and leaves the other build files alone", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			const hashed = await readAsset(root, "/assets/index-BZqxkw-r.js");
			expect(hashed.content.toString("utf8")).toBe(HASHED_SCRIPT);
			expect(hashed.cacheControl).toBe("public, max-age=31536000, immutable");

			// A public asset copied verbatim next to the hashed chunks keeps its
			// human name, so it must not inherit the immutable policy.
			expect((await readAsset(root, "/assets/icon-192.png")).cacheControl).toBe("no-store");
			// The service worker is the PWA update channel and must revalidate.
			expect((await readAsset(root, "/sw.js")).cacheControl).toBe("no-cache");
		} finally {
			cleanup();
		}
	});

	it("reports the file the payload came from, so compression can be cached by mtime", async () => {
		const { path: root, cleanup } = createWebUiFixture();

		try {
			const asset = await readAsset(root, "/assets/index-BZqxkw-r.js");

			expect(asset.filePath).toBe(join(root, "assets", "index-BZqxkw-r.js"));
			expect(asset.mtimeMs).toBeGreaterThan(0);
		} finally {
			cleanup();
		}
	});
});

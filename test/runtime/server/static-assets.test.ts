import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { clearAssetCompressionCache } from "../../../src/server/asset-compression-cache";
import { createStaticAssetResponse } from "../../../src/server/static-assets";
import { createTempDir } from "../../utilities/temp-dir";

const INDEX_HTML = '<!doctype html><html><body><div id="root"></div></body></html>';
const MANIFEST_JSON = '{"name":"Kanban","start_url":"/","icons":[]}';
const SCRIPT = [
	"// A payload big enough to be worth compressing, with enough repetition",
	"// that gzip and brotli both beat the raw bytes by a wide margin.",
	...Array.from({ length: 120 }, (_, index) => `export const generatedValue${index} = ${index} * 2;`),
].join("\n");
const HASHED_SCRIPT_PATH = "/assets/index-BZqxkw-r.js";

function createBuiltWebUiFixture(): { path: string; cleanup: () => void } {
	const fixture = createTempDir("kanban-static-assets-");
	mkdirSync(join(fixture.path, "assets"), { recursive: true });
	writeFileSync(join(fixture.path, "index.html"), INDEX_HTML);
	writeFileSync(join(fixture.path, "manifest.json"), MANIFEST_JSON);
	writeFileSync(join(fixture.path, "sw.js"), "self.addEventListener('install', () => {});\n");
	writeFileSync(join(fixture.path, "assets", "index-BZqxkw-r.js"), SCRIPT);
	// A public asset copied verbatim next to the hashed chunks: already
	// compressed, so it must never be re-encoded.
	writeFileSync(join(fixture.path, "assets", "icon-192.png"), Buffer.alloc(4096, 0x89));
	// Too small for the encoding to pay for itself.
	writeFileSync(join(fixture.path, "assets", "tiny-abcdefgh.js"), "export const tiny = 1;\n");
	return fixture;
}

describe("createStaticAssetResponse", () => {
	it("gzips a text asset for a gzip client and keeps the original bytes intact", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const response = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip, deflate",
			});

			expect(response.statusCode).toBe(200);
			expect(response.headers["Content-Encoding"]).toBe("gzip");
			// Every asset response varies by encoding, or a shared cache could
			// hand a gzip body to a brotli-only client.
			expect(response.headers.Vary).toBe("Accept-Encoding");
			expect(response.headers["Cache-Control"]).toBe("public, max-age=31536000, immutable");
			expect(response.headers["Content-Type"]).toBe("text/javascript; charset=utf-8");
			expect(response.headers["Content-Length"]).toBe(String(response.body.length));
			expect(gunzipSync(response.body).toString("utf8")).toBe(SCRIPT);
		} finally {
			cleanup();
		}
	});

	it("prefers brotli when the client accepts it", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const response = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip, deflate, br",
			});

			expect(response.headers["Content-Encoding"]).toBe("br");
			expect(brotliDecompressSync(response.body).toString("utf8")).toBe(SCRIPT);
		} finally {
			cleanup();
		}
	});

	it("serves the stored bytes when the client accepts no encoding we can produce", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const withoutHeader = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: undefined,
			});
			const identityOnly = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "identity",
			});

			for (const response of [withoutHeader, identityOnly]) {
				expect(response.headers["Content-Encoding"]).toBeUndefined();
				expect(response.headers.Vary).toBe("Accept-Encoding");
				expect(response.body.toString("utf8")).toBe(SCRIPT);
			}
		} finally {
			cleanup();
		}
	});

	it("never re-encodes an already-compressed payload", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const response = await createStaticAssetResponse({
				webUiDir,
				requestPathname: "/assets/icon-192.png",
				acceptEncoding: "br, gzip",
			});

			expect(response.headers["Content-Encoding"]).toBeUndefined();
			expect(response.headers["Content-Type"]).toBe("image/png");
			expect(response.body.length).toBe(4096);
		} finally {
			cleanup();
		}
	});

	it("leaves payloads below the compression threshold alone", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const response = await createStaticAssetResponse({
				webUiDir,
				requestPathname: "/assets/tiny-abcdefgh.js",
				acceptEncoding: "br, gzip",
			});

			expect(response.headers["Content-Encoding"]).toBeUndefined();
			expect(response.body.toString("utf8")).toBe("export const tiny = 1;\n");
		} finally {
			cleanup();
		}
	});

	it("compresses a file once and reuses the cached bytes", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const first = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip",
			});
			const second = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip",
			});

			// The same buffer instance means the second request never touched zlib.
			expect(second.body).toBe(first.body);
		} finally {
			cleanup();
		}
	});

	it("recompresses after the file changes", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const filePath = join(webUiDir, "assets", "index-BZqxkw-r.js");
			const first = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip",
			});

			// Same length, different bytes, and a strictly newer mtime so the
			// cache key cannot collide even on a coarse filesystem clock.
			const rewritten = SCRIPT.replace("generatedValue1 = 2", "generatedValue1 = 3");
			expect(rewritten).toHaveLength(SCRIPT.length);
			writeFileSync(filePath, rewritten);
			const future = new Date(Date.now() + 5_000);
			utimesSync(filePath, future, future);

			const second = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip",
			});

			expect(second.body).not.toBe(first.body);
			expect(gunzipSync(second.body).toString("utf8")).toBe(rewritten);
		} finally {
			cleanup();
		}
	});

	it("applies the cache policy of the file actually served", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const index = await createStaticAssetResponse({
				webUiDir,
				requestPathname: "/",
				acceptEncoding: "gzip",
			});
			const deepRoute = await createStaticAssetResponse({
				webUiDir,
				requestPathname: "/some/deep/route",
				acceptEncoding: "gzip",
			});
			const manifest = await createStaticAssetResponse({
				webUiDir,
				requestPathname: "/manifest.json",
				acceptEncoding: "gzip",
			});

			expect(index.headers["Cache-Control"]).toBe("no-store");
			// The SPA fallback serves index.html, so it inherits no-store rather
			// than whatever the requested URL looked like.
			expect(deepRoute.headers["Cache-Control"]).toBe("no-store");
			expect(deepRoute.body.toString("utf8")).toBe(INDEX_HTML);
			expect(manifest.headers["Cache-Control"]).toBe("no-cache");
		} finally {
			cleanup();
		}
	});

	it("drops cached payloads on request", async () => {
		const { path: webUiDir, cleanup } = createBuiltWebUiFixture();

		try {
			const first = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip",
			});
			clearAssetCompressionCache();
			const second = await createStaticAssetResponse({
				webUiDir,
				requestPathname: HASHED_SCRIPT_PATH,
				acceptEncoding: "gzip",
			});

			expect(second.body).not.toBe(first.body);
			expect(second.body.equals(first.body)).toBe(true);
		} finally {
			clearAssetCompressionCache();
			cleanup();
		}
	});
});

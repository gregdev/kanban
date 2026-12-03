import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server, request as httpRequest } from "node:http";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { normalizeRequestPath } from "../../src/server/assets";
import { createStaticAssetResponse } from "../../src/server/static-assets";
import { createTempDir } from "../utilities/temp-dir";

const HASHED_BUNDLE_PATH = "/assets/index-BZqxkw-r.js";
const INDEX_HTML = '<!doctype html><html><body><div id="root"></div></body></html>';
const BUNDLE_SOURCE = [
	"// Stand-in for a built bundle: big enough that the encoding is worth it and",
	"// repetitive enough that both gzip and brotli shrink it dramatically.",
	...Array.from({ length: 200 }, (_, index) => `export const rendered${index} = ${index} * 3;`),
].join("\n");

interface AssetHttpResponse {
	statusCode: number;
	headers: IncomingHttpHeaders;
	body: Buffer;
}

/**
 * A real socket, real files and real zlib. Only the two lines that write the
 * response are reconstructed here; everything else is the production path
 * (`createStaticAssetResponse`, which `runtime-server.ts` calls and then
 * writes out verbatim).
 */
function startAssetServer(webUiDir: string): Promise<{ server: Server; origin: string }> {
	const server = createServer(async (request, response) => {
		try {
			const served = await createStaticAssetResponse({
				webUiDir,
				requestPathname: normalizeRequestPath(new URL(request.url ?? "/", "http://localhost").pathname),
				acceptEncoding: request.headers["accept-encoding"],
			});
			response.writeHead(served.statusCode, served.headers);
			response.end(served.body);
		} catch {
			response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			response.end("Not Found");
		}
	});
	return new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectListen);
			const address = server.address();
			if (!address || typeof address === "string") {
				rejectListen(new Error("Could not determine the test asset server port."));
				return;
			}
			resolveListen({ server, origin: `http://127.0.0.1:${address.port}` });
		});
	});
}

function fetchAsset(
	origin: string,
	pathname: string,
	requestHeaders: Record<string, string>,
): Promise<AssetHttpResponse> {
	return new Promise((resolveRequest, rejectRequest) => {
		// `node:http` rather than `fetch`: undici transparently decompresses and
		// strips `Content-Encoding`, which is exactly what these assertions are
		// about.
		const request = httpRequest(`${origin}${pathname}`, { headers: requestHeaders }, (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("end", () =>
				resolveRequest({
					statusCode: response.statusCode ?? 0,
					headers: response.headers,
					body: Buffer.concat(chunks),
				}),
			);
		});
		request.on("error", rejectRequest);
		request.end();
	});
}

describe("static web assets over HTTP", () => {
	let fixture: { path: string; cleanup: () => void };
	let server: Server;
	let origin: string;

	beforeAll(async () => {
		fixture = createTempDir("kanban-static-assets-http-");
		mkdirSync(join(fixture.path, "assets"), { recursive: true });
		writeFileSync(join(fixture.path, "index.html"), INDEX_HTML);
		writeFileSync(join(fixture.path, "manifest.json"), '{"name":"Kanban","start_url":"/"}');
		writeFileSync(join(fixture.path, "sw.js"), "self.addEventListener('install', () => {});\n");
		writeFileSync(join(fixture.path, "assets", "index-BZqxkw-r.js"), BUNDLE_SOURCE);
		writeFileSync(join(fixture.path, "assets", "icon-192.png"), Buffer.alloc(2048, 0x89));
		const started = await startAssetServer(fixture.path);
		server = started.server;
		origin = started.origin;
	});

	afterAll(async () => {
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		fixture.cleanup();
	});

	it("serves a content-hashed bundle immutably on every request", async () => {
		const first = await fetchAsset(origin, HASHED_BUNDLE_PATH, { "accept-encoding": "gzip" });
		const second = await fetchAsset(origin, HASHED_BUNDLE_PATH, { "accept-encoding": "gzip" });

		expect(first.statusCode).toBe(200);
		for (const response of [first, second]) {
			// A reload must not re-download the bundle: the file name already
			// changes whenever its bytes do.
			expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
			expect(response.headers.vary).toBe("Accept-Encoding");
		}
		expect(second.body.equals(first.body)).toBe(true);
	});

	it("gives a gzip-capable client a body that decompresses to the original bytes", async () => {
		const response = await fetchAsset(origin, HASHED_BUNDLE_PATH, { "accept-encoding": "gzip, deflate" });

		expect(response.headers["content-encoding"]).toBe("gzip");
		expect(response.headers["content-type"]).toBe("text/javascript; charset=utf-8");
		expect(Number(response.headers["content-length"])).toBe(response.body.length);
		// The point of the whole change: far fewer bytes on the wire.
		expect(response.body.length).toBeLessThan(BUNDLE_SOURCE.length / 2);
		expect(gunzipSync(response.body).toString("utf8")).toBe(BUNDLE_SOURCE);
	});

	it("gives a brotli-capable client a brotli body", async () => {
		const response = await fetchAsset(origin, HASHED_BUNDLE_PATH, { "accept-encoding": "br, gzip" });

		expect(response.headers["content-encoding"]).toBe("br");
		expect(brotliDecompressSync(response.body).toString("utf8")).toBe(BUNDLE_SOURCE);
	});

	it("keeps index.html uncached and the already-compressed icons unencoded", async () => {
		const index = await fetchAsset(origin, "/", { "accept-encoding": "br, gzip" });
		const icon = await fetchAsset(origin, "/assets/icon-192.png", { "accept-encoding": "br, gzip" });
		const manifest = await fetchAsset(origin, "/manifest.json", { "accept-encoding": "br, gzip" });

		// index.html is the map from a deploy (or a passcode change) to the
		// current bundles, so it must never be served from a cache. It is also
		// small enough to sit below the compression threshold.
		expect(index.headers["cache-control"]).toBe("no-store");
		expect(index.headers["content-encoding"]).toBeUndefined();
		expect(index.body.toString("utf8")).toBe(INDEX_HTML);

		// PNGs are already compressed: re-encoding them only costs CPU.
		expect(icon.headers["cache-control"]).toBe("no-store");
		expect(icon.headers["content-encoding"]).toBeUndefined();
		expect(icon.body.length).toBe(2048);

		expect(manifest.headers["cache-control"]).toBe("no-cache");
		expect(manifest.body.toString("utf8")).toBe('{"name":"Kanban","start_url":"/"}');
	});
});

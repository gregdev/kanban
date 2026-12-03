import { describe, expect, it } from "vitest";
import { isCompressibleAssetPath, negotiateAssetEncoding } from "../../../src/server/asset-encoding";

describe("negotiateAssetEncoding", () => {
	it("serves identity when the client sent no Accept-Encoding", () => {
		expect(negotiateAssetEncoding({ acceptEncoding: undefined, compressible: true })).toBe("identity");
		expect(negotiateAssetEncoding({ acceptEncoding: "", compressible: true })).toBe("identity");
	});

	it("honours a single supported encoding", () => {
		expect(negotiateAssetEncoding({ acceptEncoding: "gzip", compressible: true })).toBe("gzip");
		expect(negotiateAssetEncoding({ acceptEncoding: "br", compressible: true })).toBe("br");
	});

	it("prefers brotli when the client accepts both", () => {
		expect(negotiateAssetEncoding({ acceptEncoding: "gzip, deflate, br", compressible: true })).toBe("br");
		expect(negotiateAssetEncoding({ acceptEncoding: "br;q=0.9, gzip;q=1", compressible: true })).toBe("br");
	});

	it("respects q-values over the preference order", () => {
		// Explicit refusal of brotli must fall through to gzip, not to identity.
		expect(negotiateAssetEncoding({ acceptEncoding: "br;q=0, gzip", compressible: true })).toBe("gzip");
		expect(negotiateAssetEncoding({ acceptEncoding: "br;q=0.2, gzip;q=0.9", compressible: true })).toBe("br");
		expect(negotiateAssetEncoding({ acceptEncoding: "gzip;q=0, br;q=0", compressible: true })).toBe("identity");
	});

	it("treats * as accepting the unlisted encodings", () => {
		expect(negotiateAssetEncoding({ acceptEncoding: "*", compressible: true })).toBe("br");
		expect(negotiateAssetEncoding({ acceptEncoding: "*;q=0.1", compressible: true })).toBe("br");
	});

	it("falls back to identity for encodings the runtime cannot produce", () => {
		expect(negotiateAssetEncoding({ acceptEncoding: "deflate", compressible: true })).toBe("identity");
		expect(negotiateAssetEncoding({ acceptEncoding: "identity", compressible: true })).toBe("identity");
	});

	it("never compresses a payload the caller marked incompressible", () => {
		// Already-compressed containers (png/jpg/ico) and bodies outside the size
		// bounds take this path even when the client asked for brotli.
		expect(negotiateAssetEncoding({ acceptEncoding: "br, gzip", compressible: false })).toBe("identity");
	});

	it("only uses encodings the caller can produce", () => {
		expect(
			negotiateAssetEncoding({
				acceptEncoding: "br, gzip",
				compressible: true,
				availableEncodings: ["gzip"],
			}),
		).toBe("gzip");
		expect(
			negotiateAssetEncoding({
				acceptEncoding: "br, gzip",
				compressible: true,
				availableEncodings: [],
			}),
		).toBe("identity");
	});
});

describe("isCompressibleAssetPath", () => {
	it("compresses text payloads", () => {
		for (const path of [
			"/assets/index-BZqxkw-r.js",
			"/assets/index-CNFuKX3I.css",
			"/index.html",
			"/manifest.json",
			"/assets/index-BZqxkw-r.js.map",
			"/assets/logo-abcdefgh.svg",
			"/notes.txt",
		]) {
			expect(isCompressibleAssetPath(path)).toBe(true);
		}
	});

	it("never compresses already-compressed payloads", () => {
		for (const path of [
			"/favicon.ico",
			"/assets/icon-192.png",
			"/assets/screenshots/board.png",
			"/a.jpg",
			"/f.woff2",
		]) {
			expect(isCompressibleAssetPath(path)).toBe(false);
		}
	});

	it("ignores extension case", () => {
		expect(isCompressibleAssetPath("/ASSETS/INDEX-ABCDEFGH.JS")).toBe(true);
		expect(isCompressibleAssetPath("/ICON.PNG")).toBe(false);
	});
});

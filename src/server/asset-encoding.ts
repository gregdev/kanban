import { extname } from "node:path";

/**
 * Content-encoding negotiation for the static web UI assets.
 *
 * Deliberately pure (no filesystem, no zlib): the decision table - which
 * encoding a client gets for which file - is the part that is easy to get
 * subtly wrong, so it is unit tested directly.
 */

/** Content encodings a static asset response can use. */
export type AssetContentEncoding = "br" | "gzip" | "identity";

/** The encodings that transform the bytes; `identity` means "as stored". */
export type CompressedAssetEncoding = Exclude<AssetContentEncoding, "identity">;

/** Compressed variants the runtime can produce, best ratio first. */
const SUPPORTED_ENCODINGS: readonly CompressedAssetEncoding[] = ["br", "gzip"];

/**
 * Extensions that compress well. Everything else (`png`, `jpg`, `ico`, `gif`,
 * `woff2`) is already a compressed container: gzipping it burns CPU per file
 * for a rounding error of savings and can even grow the payload.
 */
const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
	".html",
	".htm",
	".js",
	".mjs",
	".cjs",
	".css",
	".json",
	".map",
	".svg",
	".txt",
	".xml",
	".webmanifest",
]);

/**
 * Below this size the framing overhead eats most of the saving, and the extra
 * encoding is not worth a separate compressed body.
 */
export const MIN_COMPRESSIBLE_ASSET_BYTES = 1024;

/**
 * Above this size a compressed copy is not worth pinning in memory for the
 * lifetime of the process (source maps are the only payloads that get here).
 */
export const MAX_COMPRESSIBLE_ASSET_BYTES = 8 * 1024 * 1024;

export function isCompressibleAssetPath(filePath: string): boolean {
	return COMPRESSIBLE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export interface AssetEncodingRequest {
	/** Raw `Accept-Encoding` request header, `undefined` when the client sent none. */
	acceptEncoding: string | undefined;
	/** False for already-compressed payloads and for bodies outside the size bounds. */
	compressible: boolean;
	/** Encodings this runtime can produce, best first. Defaults to brotli, then gzip. */
	availableEncodings?: readonly CompressedAssetEncoding[];
}

/**
 * Picks the encoding for a response. `identity` is always an acceptable
 * fallback, so a client that sends no header (or refuses every encoding we
 * support) simply gets the stored bytes.
 */
export function negotiateAssetEncoding(request: AssetEncodingRequest): AssetContentEncoding {
	if (!request.compressible) {
		return "identity";
	}
	const accepted = parseAcceptEncoding(request.acceptEncoding);
	if (accepted.size === 0) {
		return "identity";
	}
	for (const encoding of request.availableEncodings ?? SUPPORTED_ENCODINGS) {
		if (qualityFor(encoding, accepted) > 0) {
			return encoding;
		}
	}
	return "identity";
}

/**
 * Parses `Accept-Encoding` into token -> quality. A token without a `q`
 * parameter accepts at full quality; `q=0` explicitly refuses it.
 */
function parseAcceptEncoding(headerValue: string | undefined): Map<string, number> {
	const accepted = new Map<string, number>();
	if (!headerValue) {
		return accepted;
	}
	for (const part of headerValue.split(",")) {
		const [rawToken, ...rawParameters] = part.split(";");
		const token = rawToken?.trim().toLowerCase();
		if (!token) {
			continue;
		}
		accepted.set(token, parseQuality(rawParameters));
	}
	return accepted;
}

function parseQuality(parameters: readonly string[]): number {
	for (const parameter of parameters) {
		const [rawName, rawValue] = parameter.split("=");
		if (rawName?.trim().toLowerCase() !== "q") {
			continue;
		}
		const parsed = Number.parseFloat(rawValue?.trim() ?? "");
		if (!Number.isFinite(parsed)) {
			return 1;
		}
		return Math.min(Math.max(parsed, 0), 1);
	}
	return 1;
}

/** An explicit token wins; otherwise `*` covers every unlisted encoding. */
function qualityFor(encoding: string, accepted: ReadonlyMap<string, number>): number {
	return accepted.get(encoding) ?? accepted.get("*") ?? 0;
}

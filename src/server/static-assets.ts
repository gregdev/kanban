import { getCompressedAssetBytes } from "./asset-compression-cache";
import {
	isCompressibleAssetPath,
	MAX_COMPRESSIBLE_ASSET_BYTES,
	MIN_COMPRESSIBLE_ASSET_BYTES,
	negotiateAssetEncoding,
} from "./asset-encoding";
import { readAsset } from "./assets";

/**
 * Serving of the built web UI.
 *
 * Two costs dominated a reload over a tunnel: 3.7 MB of uncompressed bundles
 * on every load, and a `Cache-Control: no-store` on files whose names already
 * encode their content. This module answers both - the cache policy lives in
 * `assets.ts` next to the MIME types, the negotiation in `asset-encoding.ts`,
 * and the compressed copies in `asset-compression-cache.ts`.
 */

/**
 * The body of an asset response depends on the request's `Accept-Encoding`, so
 * every asset response advertises it. Without this a shared cache (or a
 * browser's own cache key) would hand a brotli body to a client that asked for
 * gzip.
 */
export const ASSET_VARY_HEADER = "Accept-Encoding";

export interface StaticAssetResponse {
	statusCode: number;
	headers: Record<string, string>;
	body: Buffer;
}

export interface StaticAssetRequest {
	/** Directory the web UI was built into. */
	webUiDir: string;
	/** Normalized request pathname, see `normalizeRequestPath`. */
	requestPathname: string;
	/** Raw `Accept-Encoding` request header. */
	acceptEncoding: string | undefined;
}

/** Reads one web UI asset and shapes the complete HTTP response for it. */
export async function createStaticAssetResponse(request: StaticAssetRequest): Promise<StaticAssetResponse> {
	const asset = await readAsset(request.webUiDir, request.requestPathname);
	const compressible =
		isCompressibleAssetPath(asset.filePath) &&
		asset.content.length >= MIN_COMPRESSIBLE_ASSET_BYTES &&
		asset.content.length <= MAX_COMPRESSIBLE_ASSET_BYTES;
	const encoding = negotiateAssetEncoding({ acceptEncoding: request.acceptEncoding, compressible });
	const body =
		encoding === "identity"
			? asset.content
			: await getCompressedAssetBytes({
					filePath: asset.filePath,
					mtimeMs: asset.mtimeMs,
					encoding,
					content: asset.content,
				});

	const headers: Record<string, string> = {
		"Content-Type": asset.contentType,
		"Cache-Control": asset.cacheControl,
		Vary: ASSET_VARY_HEADER,
		"Content-Length": String(body.length),
	};
	if (encoding !== "identity") {
		headers["Content-Encoding"] = encoding;
	}
	return { statusCode: 200, headers, body };
}

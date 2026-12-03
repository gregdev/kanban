import { constants, brotliCompress, type BrotliOptions, gzip, type ZlibOptions } from "node:zlib";

import type { CompressedAssetEncoding } from "./asset-encoding";

/**
 * Compressed copies of served assets.
 *
 * Assets are immutable per file name and source maps/bundles are megabytes, so
 * a page load would otherwise compress the same 3.7 MB on every request. The
 * cache is keyed by file path *and* mtime, so a rebuilt file (the dev server
 * serves `web-ui/dist` in place) is recompressed instead of served stale.
 *
 * Entries hold the in-flight promise, which also collapses a burst of
 * concurrent requests for the same asset into a single compression job.
 */

/** Six files in two encodings fit comfortably; the cap only bounds a leak. */
const MAX_CACHE_ENTRIES = 16;

/**
 * Brotli quality. Quality 11 is ~10x slower than 5 for a few percent, and the
 * first request after a runtime restart would wait for it; 5 already beats
 * gzip by a wide margin on JS.
 */
const BROTLI_QUALITY = 5;

/** gzip level 9: this runs once per file per process, not per request. */
const GZIP_LEVEL = 9;

const compressedAssetBytesCache = new Map<string, Promise<Buffer>>();

export interface CompressedAssetRequest {
	filePath: string;
	/** Modification time from `stat`, part of the cache key. */
	mtimeMs: number;
	encoding: CompressedAssetEncoding;
	/** Raw file bytes to compress. */
	content: Buffer;
}

export function getCompressedAssetBytes(request: CompressedAssetRequest): Promise<Buffer> {
	const key = [request.encoding, request.filePath, request.mtimeMs, request.content.length].join("\u0000");
	const cached = compressedAssetBytesCache.get(key);
	if (cached) {
		return cached;
	}

	const pending = compress(request.content, request.encoding).catch((error: unknown) => {
		// A failed compression must not be cached: the next request should retry
		// instead of failing forever.
		compressedAssetBytesCache.delete(key);
		throw error;
	});
	compressedAssetBytesCache.set(key, pending);
	evictOldestEntries();
	return pending;
}

/** Test hook: drops every cached compressed payload. */
export function clearAssetCompressionCache(): void {
	compressedAssetBytesCache.clear();
}

function evictOldestEntries(): void {
	// `Map` iterates in insertion order, so this is FIFO. Re-requesting an
	// existing key does not refresh its position, which is fine for a handful
	// of build artifacts.
	while (compressedAssetBytesCache.size > MAX_CACHE_ENTRIES) {
		const oldestKey = compressedAssetBytesCache.keys().next().value;
		if (oldestKey === undefined) {
			return;
		}
		compressedAssetBytesCache.delete(oldestKey);
	}
}

function compress(content: Buffer, encoding: CompressedAssetEncoding): Promise<Buffer> {
	// The async zlib entry points run on the libuv threadpool, so a 3 MB bundle
	// does not block the runtime's event loop (and every open websocket) while
	// it compresses.
	if (encoding === "br") {
		const options: BrotliOptions = {
			params: {
				[constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
				[constants.BROTLI_PARAM_SIZE_HINT]: content.length,
			},
		};
		return new Promise<Buffer>((resolveCompress, rejectCompress) => {
			brotliCompress(content, options, (error, compressed) => {
				if (error) {
					rejectCompress(error);
					return;
				}
				resolveCompress(compressed);
			});
		});
	}

	const options: ZlibOptions = { level: GZIP_LEVEL };
	return new Promise<Buffer>((resolveCompress, rejectCompress) => {
		gzip(content, options, (error, compressed) => {
			if (error) {
				rejectCompress(error);
				return;
			}
			resolveCompress(compressed);
		});
	});
}

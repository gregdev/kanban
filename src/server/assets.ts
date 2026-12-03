import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST_FILE_NAME = "manifest.json";
const SERVICE_WORKER_FILE_NAME = "sw.js";

// Web App Manifests have their own media type. Browsers accept
// `application/json` in practice, but the spec-defined type keeps devtools and
// installability audits happy, and it makes an Access login page (served as
// text/html) obviously wrong instead of merely unparsable.
const MANIFEST_CONTENT_TYPE = "application/manifest+json; charset=utf-8";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};

export interface RuntimeAsset {
	content: Buffer;
	contentType: string;
	/** Value for the `Cache-Control` response header. */
	cacheControl: string;
	/** Absolute path the payload was read from; the compression cache key. */
	filePath: string;
	/** Modification time, so a rebuilt file is recompressed instead of reused. */
	mtimeMs: number;
}

export function getWebUiDir(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	// Bundled output (dist/cli.js): web-ui is at dist/web-ui
	const bundledPath = resolve(here, "web-ui");
	// tsc output (dist/server/assets.js): web-ui is at dist/../web-ui → dist/web-ui
	const packagedBuildPath = resolve(here, "../web-ui");
	const repoBuildPath = resolve(here, "../../web-ui/dist");
	const repoSourcePath = resolve(here, "../../web-ui");
	const hasAssets = (dir: string) => existsSync(join(dir, "index.html")) && existsSync(join(dir, "assets"));
	if (hasAssets(bundledPath)) {
		return bundledPath;
	}
	if (hasAssets(packagedBuildPath)) {
		return packagedBuildPath;
	}
	if (hasAssets(repoBuildPath)) {
		return repoBuildPath;
	}
	return repoSourcePath;
}

function shouldFallbackToIndexHtml(pathname: string): boolean {
	return !extname(pathname);
}

export function normalizeRequestPath(urlPathname: string): string {
	const trimmed = urlPathname === "/" ? "/index.html" : urlPathname;
	return decodeURIComponent(trimmed.split("?")[0] ?? trimmed);
}

function resolveAssetPath(rootDir: string, urlPathname: string): string {
	const normalizedRequest = normalize(urlPathname).replace(/^(\.\.(\/|\\|$))+/, "");
	const absolutePath = resolve(rootDir, `.${normalizedRequest}`);
	const normalizedRoot = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
	if (!absolutePath.startsWith(normalizedRoot)) {
		return resolve(rootDir, "index.html");
	}
	return absolutePath;
}

function isWebAppManifest(filePath: string): boolean {
	return basename(filePath) === MANIFEST_FILE_NAME;
}

function resolveContentType(filePath: string): string {
	if (isWebAppManifest(filePath)) {
		return MANIFEST_CONTENT_TYPE;
	}
	const extension = extname(filePath).toLowerCase();
	return MIME_TYPES[extension] ?? "application/octet-stream";
}

/** Content-hashed build output: the name changes whenever the bytes do. */
export const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** Revalidate before every reuse; never blindly serve a stored copy. */
export const REVALIDATE_ASSET_CACHE_CONTROL = "no-cache";

/** Never store. */
export const NO_STORE_ASSET_CACHE_CONTROL = "no-store";

/**
 * Vite names emitted chunks and assets `<name>-<hash>.<ext>` with an 8
 * character base64url hash. The `{8}` is deliberate, not a shortcut: a looser
 * `{8,}` also matches public files that were copied verbatim, such as
 * `icon-maskable-512.png`, and caching those for a year would pin an outdated
 * app icon. `index-BZqxkw-r.js` shows why the hash cannot be matched as "the
 * last dash-separated segment" - the hash itself contains a dash.
 */
const CONTENT_HASHED_ASSET_PATTERN = /-[A-Za-z0-9_-]{8}\.[^/]+$/;

/** Whether `assetPath` is a content-hashed file under `/assets/`. */
export function isHashedAssetPath(assetPath: string): boolean {
	return assetPath.startsWith("/assets/") && CONTENT_HASHED_ASSET_PATTERN.test(assetPath);
}

/**
 * Cache policy per asset class, keyed by the root-relative path actually served
 * (so an SPA fallback to `index.html` is never cached by its request URL).
 *
 * - content-hashed files under `/assets/*` are immutable for a year: a reload
 *   re-downloads nothing, while a deploy changes the file names the new
 *   `index.html` references.
 * - `index.html` stays `no-store`: it is the map from a deploy (or a passcode
 *   change) to the current bundles, so it must be re-fetched on every load.
 * - the manifest and the service worker are `no-cache` (revalidate, never
 *   blind reuse). A cached Access login page would keep the browser from
 *   offering install, and a pinned `sw.js` would freeze the offline fallback
 *   page. The runtime sends no validators, so a revalidation is a full fetch.
 * - everything else stays `no-store`.
 */
export function resolveAssetCacheControl(assetPath: string): string {
	if (isHashedAssetPath(assetPath)) {
		return IMMUTABLE_ASSET_CACHE_CONTROL;
	}
	const fileName = basename(assetPath);
	if (fileName === MANIFEST_FILE_NAME || fileName === SERVICE_WORKER_FILE_NAME) {
		return REVALIDATE_ASSET_CACHE_CONTROL;
	}
	return NO_STORE_ASSET_CACHE_CONTROL;
}

function toRootRelativeAssetPath(rootDir: string, filePath: string): string {
	return `/${relative(rootDir, filePath).split(sep).join("/")}`;
}

async function buildAsset(rootDir: string, filePath: string): Promise<RuntimeAsset> {
	const [stats, content] = await Promise.all([stat(filePath), readFile(filePath)]);
	return {
		content,
		contentType: resolveContentType(filePath),
		cacheControl: resolveAssetCacheControl(toRootRelativeAssetPath(rootDir, filePath)),
		filePath,
		mtimeMs: stats.mtimeMs,
	};
}

export async function readAsset(rootDir: string, requestPathname: string): Promise<RuntimeAsset> {
	let resolvedPath = resolveAssetPath(rootDir, requestPathname);

	try {
		return await buildAsset(rootDir, resolvedPath);
	} catch (error) {
		if (!shouldFallbackToIndexHtml(requestPathname)) {
			throw error;
		}
		resolvedPath = resolve(rootDir, "index.html");
		return await buildAsset(rootDir, resolvedPath);
	}
}

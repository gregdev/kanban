import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST_FILE_NAME = "manifest.json";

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

/**
 * The manifest must never be replayed from a browser cache. Behind a
 * Cloudflare Access tunnel an unauthenticated request for it is answered with
 * an Access login page, and a cached copy of that HTML would keep the browser
 * from offering install even after the session exists. `no-cache` forces a
 * revalidation on every load, and the runtime sends no validators, so every
 * revalidation is a full fetch. Everything else keeps `no-store`.
 */
function resolveCacheControl(filePath: string): string {
	return isWebAppManifest(filePath) ? "no-cache" : "no-store";
}

function buildAsset(filePath: string, content: Buffer): RuntimeAsset {
	return {
		content,
		contentType: resolveContentType(filePath),
		cacheControl: resolveCacheControl(filePath),
	};
}

export async function readAsset(rootDir: string, requestPathname: string): Promise<RuntimeAsset> {
	let resolvedPath = resolveAssetPath(rootDir, requestPathname);

	try {
		return buildAsset(resolvedPath, await readFile(resolvedPath));
	} catch (error) {
		if (!shouldFallbackToIndexHtml(requestPathname)) {
			throw error;
		}
		resolvedPath = resolve(rootDir, "index.html");
		return buildAsset(resolvedPath, await readFile(resolvedPath));
	}
}

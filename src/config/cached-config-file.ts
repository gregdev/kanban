// Synchronous, mtime-cached read of the global runtime config file.
//
// Two hot paths need config values without going async: agent detection
// (`command-discovery`, `pty-session`) and the request gate in
// `src/server/middleware.ts`, which runs before every asset, API call and
// WebSocket upgrade. Re-parsing the file per request would be wasteful, so the
// parse is cached and only redone when the file's mtime/size changes - which is
// also what makes a hand edit to `~/.cline/kanban/config.json` take effect
// without a runtime restart.
import { readFileSync, statSync } from "node:fs";

interface CachedConfigFile {
	configPath: string;
	mtimeMs: number;
	size: number;
	value: Record<string, unknown> | null;
}

let cachedConfigFile: CachedConfigFile | null = null;

/**
 * The parsed global config object, or `null` when the file is missing or not a
 * JSON object. Callers own narrowing of individual keys.
 */
export function readCachedConfigFile(configPath: string): Record<string, unknown> | null {
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(configPath);
	} catch {
		cachedConfigFile = null;
		return null;
	}

	if (
		cachedConfigFile &&
		cachedConfigFile.configPath === configPath &&
		cachedConfigFile.mtimeMs === stats.mtimeMs &&
		cachedConfigFile.size === stats.size
	) {
		return cachedConfigFile.value;
	}

	let value: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
		value =
			parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		value = null;
	}
	cachedConfigFile = { configPath, mtimeMs: stats.mtimeMs, size: stats.size, value };
	return value;
}

/** Drop the cached parse so the next read reflects a just-written file. */
export function clearCachedConfigFile(): void {
	cachedConfigFile = null;
}

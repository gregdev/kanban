// Extra Host/Origin entries the runtime accepts, from configuration.
//
// The request gate in `src/server/middleware.ts` is synchronous, so this resolves
// its value through the shared mtime-cached config read: one `statSync` per gate
// evaluation, no async hop, and a hand edit takes effect on the next request.
//
// Sources, merged and deduped:
//   - `KANBAN_ALLOWED_HOSTS` (comma-separated, host / host:port / *.suffix /
//     scheme://host)
//   - `allowedHosts` in the global runtime config (`~/.cline/kanban/config.json`)
//
// Nothing configured means "nothing extra": the runtime then accepts only its own
// bind endpoint, which is the historical behaviour.
import {
	ALLOWED_HOSTS_ENV_VAR,
	dedupeAllowedHostRules,
	parseAllowedHostRules,
	type AllowedHostRule,
} from "../core/allowed-hosts";
import { readCachedConfigFile } from "./cached-config-file";
import { getRuntimeGlobalConfigPath } from "./runtime-paths";

// A malformed entry is a deployment mistake whose only other symptom is an
// opaque 403, so surface it once instead of on every request.
const warnedInvalidEntries = new Set<string>();

function warnInvalidEntry(entry: string): void {
	if (warnedInvalidEntries.has(entry)) {
		return;
	}
	warnedInvalidEntries.add(entry);
	// `process.stderr.write` (not `console.warn`) lands on the stream the
	// runtime journal captures, which is what the other `[kanban]` startup
	// warnings use.
	process.stderr.write(
		`[kanban] Ignoring invalid ${ALLOWED_HOSTS_ENV_VAR}/allowedHosts entry "${entry}": expected a host, host:port, *.suffix, or scheme://host.\n`,
	);
}

/** Test seam: forget which invalid entries were already reported. */
export function clearInvalidAllowedHostEntryWarnings(): void {
	warnedInvalidEntries.clear();
}

export interface ReadConfiguredAllowedHostRulesOptions {
	env?: NodeJS.ProcessEnv;
	configPath?: string;
}

/**
 * The configured allow-list entries (env var first, then the config file). An
 * empty array means the user opted into nothing beyond the built-in endpoints.
 */
export function readConfiguredAllowedHostRules(options: ReadConfiguredAllowedHostRulesOptions = {}): AllowedHostRule[] {
	const env = options.env ?? process.env;
	const configPath = options.configPath ?? getRuntimeGlobalConfigPath();
	const fromEnv = parseAllowedHostRules(env[ALLOWED_HOSTS_ENV_VAR], { onInvalidEntry: warnInvalidEntry });
	const fromConfigFile = parseAllowedHostRules(readCachedConfigFile(configPath)?.allowedHosts, {
		onInvalidEntry: warnInvalidEntry,
	});
	return dedupeAllowedHostRules([...fromEnv, ...fromConfigFile]);
}

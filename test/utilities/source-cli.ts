import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const requireFromHere = createRequire(import.meta.url);

/**
 * Bundle written by `test/utilities/integration-global-setup.ts`.
 *
 * Integration tests spawn the real CLI. Running it through tsx re-transforms the
 * entire runtime graph in every child process (~10s per boot here, and a lot of
 * CPU when the suite runs in parallel). Loading the prebuilt bundle is a plain
 * module load (~1.5s), so each scenario costs far less.
 *
 * The path must stay two directories below the repo root: `getWebUiDir()`
 * (`src/server/assets.ts`) resolves the web UI from `../../web-ui` relative to
 * the bundle, and the packaged layout it uses in production never applies to a
 * test build. It also must not live under `dist/`: `prepublishOnly` runs
 * `build` and then `check` (which runs the integration suite), so a bundle in
 * `dist/` would be published.
 */
export const INTEGRATION_CLI_BUNDLE_PATH = resolve(process.cwd(), ".test-artifacts/cli/cli.js");

/**
 * Node arguments that run the Kanban CLI from this checkout.
 *
 * Returns `[bundlePath]`, or the tsx source fallback when the bundle is missing
 * (for example a single test file run outside the integration global setup).
 */
export function resolveSourceCliSpawnPrefix(): string[] {
	if (existsSync(INTEGRATION_CLI_BUNDLE_PATH)) {
		return [INTEGRATION_CLI_BUNDLE_PATH];
	}
	const tsxLoader = pathToFileURL(requireFromHere.resolve("tsx")).href;
	return ["--import", tsxLoader, resolve(process.cwd(), "src/cli.ts")];
}

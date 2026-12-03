import { fileURLToPath } from "node:url";

/**
 * Runtime externals. `node-pty` is a native addon with a compiled binding
 * and a spawn-helper binary that must live on disk, so it can't be bundled.
 * Everything else esbuild can inline.
 *
 * `@cline/core/services/feature-flags/posthog` is the one SDK subpath that must
 * stay out of the bundle: it statically imports `posthog-node`, which upstream
 * declares as an *optional* peer (only used for remote feature flags when
 * `TELEMETRY_SERVICE_API_KEY` is set). Inlining it would turn a missing optional
 * peer into a top-level import in `dist/cli.js`, i.e. a hard startup failure for
 * everyone. Kept external, the SDK's own `await import(...)` stays dynamic and
 * its `catch` degrades to "flag off" when the package is absent.
 */
export const external = ["node-pty", "@cline/core/services/feature-flags/posthog"];

/** Bake OTEL telemetry env vars into the bundle at build time. */
export const define = {
	"process.env.NODE_ENV": '"production"',
	"process.env.OTEL_TELEMETRY_ENABLED": JSON.stringify(process.env.OTEL_TELEMETRY_ENABLED ?? ""),
	"process.env.OTEL_EXPORTER_OTLP_ENDPOINT": JSON.stringify(process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? ""),
	"process.env.OTEL_METRICS_EXPORTER": JSON.stringify(process.env.OTEL_METRICS_EXPORTER ?? ""),
	"process.env.OTEL_LOGS_EXPORTER": JSON.stringify(process.env.OTEL_LOGS_EXPORTER ?? ""),
	"process.env.OTEL_EXPORTER_OTLP_PROTOCOL": JSON.stringify(process.env.OTEL_EXPORTER_OTLP_PROTOCOL ?? ""),
	"process.env.OTEL_METRIC_EXPORT_INTERVAL": JSON.stringify(process.env.OTEL_METRIC_EXPORT_INTERVAL ?? ""),
	"process.env.OTEL_EXPORTER_OTLP_HEADERS": JSON.stringify(process.env.OTEL_EXPORTER_OTLP_HEADERS ?? ""),
};

/**
 * Bundled CJS dependencies call require() on Node built-ins (process, fs, etc.).
 * ESM output needs a real require() function for those calls to work.
 */
const cjsShimBanner = [
	'import { createRequire as __kanban_createRequire } from "node:module";',
	"const require = __kanban_createRequire(import.meta.url);",
].join("\n");

const cliEntryPoint = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const indexEntryPoint = fileURLToPath(new URL("../src/index.ts", import.meta.url));

/** Shared esbuild options for both entry points. */
const shared = {
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	external,
	define,
	sourcemap: true,
	packages: "bundle",
	banner: { js: cjsShimBanner },
};

/**
 * Options for the `kanban` CLI bundle. Also used by the integration-test
 * global setup, which builds the same graph once per run so subprocess boots
 * do not re-transform TypeScript through tsx (see `test/utilities/source-cli.ts`).
 *
 * @param {string} outfile
 * @param {import("esbuild").BuildOptions} [overrides]
 * @returns {import("esbuild").BuildOptions}
 */
export function createCliBuildOptions(outfile, overrides = {}) {
	return {
		...shared,
		...overrides,
		entryPoints: [cliEntryPoint],
		outfile,
		banner: { js: `#!/usr/bin/env node\n${cjsShimBanner}` },
	};
}

/**
 * @param {string} outfile
 * @returns {import("esbuild").BuildOptions}
 */
export function createIndexBuildOptions(outfile) {
	return {
		...shared,
		entryPoints: [indexEntryPoint],
		outfile,
	};
}

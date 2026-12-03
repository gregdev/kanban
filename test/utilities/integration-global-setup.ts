import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import * as esbuild from "esbuild";

import { createCliBuildOptions } from "../../scripts/esbuild-options.mjs";
import { INTEGRATION_CLI_BUNDLE_PATH } from "./source-cli";

/** Inputs whose mtime decides whether the cached CLI bundle is stale. */
const BUNDLE_INPUTS = ["src", "package.json", "pnpm-lock.yaml", "scripts/esbuild-options.mjs"];

function newestMtimeMs(target: string): number {
	const stats = statSync(target);
	if (!stats.isDirectory()) {
		return stats.mtimeMs;
	}
	let newest = stats.mtimeMs;
	for (const entry of readdirSync(target, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) {
			continue;
		}
		newest = Math.max(newest, statSync(join(entry.parentPath, entry.name)).mtimeMs);
	}
	return newest;
}

function isBundleFresh(): boolean {
	try {
		const bundleMtime = statSync(INTEGRATION_CLI_BUNDLE_PATH).mtimeMs;
		return BUNDLE_INPUTS.every((input) => newestMtimeMs(resolve(process.cwd(), input)) <= bundleMtime);
	} catch {
		return false;
	}
}

/**
 * Only prepare the bundle when this run can include `test/integration`. The
 * fast path (`test:fast`) must not pay a build it will never use.
 */
function isIntegrationRun(): boolean {
	const pathFilters = process.argv
		.slice(2)
		.filter((argument) => !argument.startsWith("-"))
		.filter((argument) => argument.startsWith("test/") || argument.startsWith("./test/"));
	if (pathFilters.length === 0) {
		return true;
	}
	const integrationRoot = resolve(process.cwd(), "test/integration");
	return pathFilters.some((filter) => resolve(process.cwd(), filter).startsWith(integrationRoot));
}

/**
 * Bundles the CLI once per run so integration scenarios spawn a plain module
 * load instead of re-transforming the TypeScript graph through tsx (~10s per
 * boot). Skipped entirely when the cached bundle is newer than every input.
 */
export default async function setup(): Promise<void> {
	if (!isIntegrationRun() || isBundleFresh()) {
		return;
	}
	await esbuild.build(
		createCliBuildOptions(INTEGRATION_CLI_BUNDLE_PATH, {
			sourcemap: false,
			logLevel: "warning",
		}),
	);
}

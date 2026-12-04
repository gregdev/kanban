/**
 * Builds the shippable artefacts: the CLI bundle (`<out>/cli.js`), the library
 * export (`<out>/index.js`) and the packaged web UI (`<out>/web-ui`).
 *
 * `pnpm run build` is this script with the default output directory (`dist`).
 * The steps live here (and nowhere else) because `scripts/rebuild.mjs` runs the
 * same pipeline into a staging directory and swaps it in at the end: a running
 * runtime serves `dist/web-ui` off disk, so a build that wipes `dist` in place
 * 404s every browser reload for the whole build.
 *
 * Usage:
 *   node scripts/build.mjs [--out-dir <dir>]
 *   node scripts/build.mjs --help
 *
 * The Sentry sourcemap upload only runs for the default release output
 * directory, so a local rebuild never publishes artefacts.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

import { createCliBuildOptions, createIndexBuildOptions } from "./esbuild-options.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT_DIR = join(REPO_ROOT, "dist");
const WEB_UI_BUILD_DIR = join(REPO_ROOT, "web-ui", "dist");
const isWindows = process.platform === "win32";
const pnpmBinary = isWindows ? "pnpm.cmd" : "pnpm";

function printUsage() {
	console.log("Usage: node scripts/build.mjs [--out-dir <dir>]");
	console.log("");
	console.log("  --out-dir <dir>  Where to write cli.js, index.js and web-ui/ (default: dist)");
	console.log("  --help           Show this message");
}

function parseArgs(argv) {
	let outDir = DEFAULT_OUT_DIR;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--out-dir") {
			const value = argv[index + 1];
			if (!value) {
				throw new Error("--out-dir needs a value.");
			}
			// Absolute values (what scripts/rebuild.mjs passes) win; relative ones are
			// anchored at the repo root so the script behaves the same from any cwd.
			outDir = resolve(REPO_ROOT, value);
			index += 1;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			printUsage();
			process.exit(0);
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	return { outDir };
}

function runStep(label, command, args) {
	const result = spawnSync(command, args, {
		cwd: REPO_ROOT,
		stdio: "inherit",
		// pnpm is a .cmd shim on Windows; Node only resolves it through a shell.
		shell: isWindows,
	});
	if (result.error) {
		throw new Error(`${label} could not start: ${result.error.message}`);
	}
	if (result.status !== 0) {
		throw new Error(`${label} exited with code ${result.status ?? "unknown"}`);
	}
}

/**
 * Copies `web-ui/dist` into `<out>/web-ui` the way the old
 * `shx cp -r web-ui/dist/* dist/web-ui` did: top-level entries only, dotfiles
 * skipped, so the packaged layout stays byte-identical.
 */
function copyWebUi(sourceDir, destinationDir) {
	if (!existsSync(join(sourceDir, "index.html"))) {
		throw new Error(`the web build produced no index.html in ${sourceDir}`);
	}
	mkdirSync(destinationDir, { recursive: true });
	for (const entry of readdirSync(sourceDir)) {
		if (entry.startsWith(".")) {
			continue;
		}
		cpSync(join(sourceDir, entry), join(destinationDir, entry), { recursive: true });
	}
}

function makeCliExecutable(cliPath) {
	try {
		chmodSync(cliPath, 0o755);
	} catch (error) {
		// Windows has no executable bit; a permission error there is not a build failure.
		if (!isWindows) {
			throw error;
		}
	}
}

async function main() {
	const { outDir } = parseArgs(process.argv.slice(2));
	console.log(`esbuild: output directory ${relative(REPO_ROOT, outDir) || "."}`);

	// Mirrors `pnpm run clean`, scoped to this build's output directory.
	rmSync(outDir, { recursive: true, force: true });
	rmSync(join(REPO_ROOT, "coverage"), { recursive: true, force: true });

	console.log("web-ui: building (pnpm run web:build)");
	runStep("web build", pnpmBinary, ["run", "web:build"]);

	await Promise.all([
		// CLI binary
		esbuild.build(createCliBuildOptions(join(outDir, "cli.js"))),
		// Library export
		esbuild.build(createIndexBuildOptions(join(outDir, "index.js"))),
	]);
	console.log("esbuild: bundled cli.js and index.js");

	copyWebUi(WEB_UI_BUILD_DIR, join(outDir, "web-ui"));

	// The shipping layout must answer xterm's DECRQM mode queries (see the
	// verifier's header): minifier regressions are invisible to unit tests.
	runStep("xterm bundle verification", process.execPath, [
		join(REPO_ROOT, "scripts/verify-web-xterm-bundle.mjs"),
		"--dir",
		join(outDir, "web-ui/assets"),
	]);

	if (outDir === DEFAULT_OUT_DIR) {
		runStep("Sentry sourcemap upload", process.execPath, [join(REPO_ROOT, "scripts/upload-sentry-sourcemaps.mjs")]);
	} else {
		console.log("sentry: skipping the sourcemap upload (not the release output directory)");
	}

	makeCliExecutable(join(outDir, "cli.js"));
	console.log(`build: wrote ${relative(REPO_ROOT, outDir) || "."} (cli.js, index.js, web-ui/)`);
}

try {
	await main();
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`build: ${message}`);
	process.exitCode = 1;
}

#!/usr/bin/env node

/**
 * Guard against the xterm/DECRQM minification bug in the built web bundle.
 *
 * Background: esbuild's minifier mis-compiles xterm 6's `requestMode` helper, so
 * the emitted chunk reads an identifier that no longer exists
 * (`(...)(void 0||(n={}))`). Nothing throws at import time - the failure only
 * happens when a full-screen TUI queries a terminal mode (`ESC [ ? 2026 $ p`,
 * which OpenCode does during startup), which throws `ReferenceError` inside
 * xterm's parser and kills the terminal mid-stream. A blank TUI is the only
 * symptom, and the unit suite cannot see it because it tests source, not the
 * built chunk.
 *
 * This script imports the emitted xterm chunk, finds the bundled `Terminal`
 * export, writes one DECRQM query into it and requires the correct DECRPM reply
 * (`ESC [ ? 2026 ; 2 $ y` = mode 2026 permanently reset). Any minifier that
 * corrupts `requestMode` fails here instead of in the user's terminal.
 *
 * Usage:
 *   node scripts/verify-web-xterm-bundle.mjs [--dir <assets dir>]
 *
 * The default directory is `dist/web-ui/assets` (what `pnpm run build` ships)
 * falling back to `web-ui/dist/assets` (raw `pnpm run web:build` output).
 *
 * Exit codes:
 *   0  the bundled parser answered the DECRQM query correctly
 *   1  the bundle is corrupted, unreadable, or no xterm chunk was found
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..");
const CANDIDATE_ASSET_DIRS = [resolve(repoRoot, "dist/web-ui/assets"), resolve(repoRoot, "web-ui/dist/assets")];
const XTERM_CHUNK_PREFIX = "xterm-vendor";
const DECRQM_QUERY = "\x1b[?2026$p";
const DECRQM_REPLY = "\x1b[?2026;2$y";
/** The parser gets one macrotask to drain xterm's internal write buffer. */
const WRITE_SETTLE_MS = 150;
const SETTLE_TIMEOUT_MS = 2_000;

function parseArgs(argv) {
	let dir = null;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--dir") {
			dir = argv[index + 1] ?? null;
			index += 1;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			console.log("Usage: node scripts/verify-web-xterm-bundle.mjs [--dir <assets dir>]");
			process.exit(0);
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	return { dir: dir ? resolve(dir) : null };
}

/**
 * Newest `xterm-vendor*.js` across every candidate directory: a full
 * `pnpm run build` verifies the shipped copy in `dist/web-ui`, while a bare
 * `pnpm run web:build` verifies `web-ui/dist`. Picking the newest also avoids
 * re-checking a chunk left behind by an earlier build.
 */
function findXtermChunk(dirs) {
	const chunks = [];
	for (const dir of dirs) {
		if (!existsSync(dir)) {
			continue;
		}
		for (const file of readdirSync(dir)) {
			if (!file.startsWith(XTERM_CHUNK_PREFIX) || !file.endsWith(".js")) {
				continue;
			}
			const path = resolve(dir, file);
			chunks.push({ path, mtimeMs: statSync(path).mtimeMs });
		}
	}
	chunks.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return chunks[0]?.path ?? null;
}

/**
 * The chunk is minified, so `Terminal` is exported under a mangled name. Pick the
 * one export that looks like an xterm terminal instead of hard-coding a name.
 */
function findTerminalExport(moduleNamespace) {
	const candidates = Object.entries(moduleNamespace).filter(
		([, value]) => typeof value === "function" && value.prototype && typeof value.prototype.write === "function",
	);
	if (candidates.length !== 1) {
		throw new Error(`expected exactly one Terminal-like export, found ${candidates.length}`);
	}
	return candidates[0][1];
}

function describeError(error) {
	if (!(error instanceof Error)) {
		return String(error);
	}
	// Stack frames of a minified chunk point at a single multi-hundred-KB line, so
	// only the message is useful.
	return `${error.name}: ${error.message}`;
}

async function probeChunk(chunkPath) {
	let failure = null;
	// xterm parses inside its own write buffer (a timer), so a corrupted
	// `requestMode` surfaces as an uncaught exception rather than a rejected call.
	process.on("uncaughtException", (error) => {
		failure ??= error;
	});

	const moduleNamespace = await import(pathToFileURL(chunkPath).href);
	const Terminal = findTerminalExport(moduleNamespace);
	const terminal = new Terminal();
	let reply = "";
	terminal.onData((data) => {
		reply += data;
	});
	try {
		terminal.write(DECRQM_QUERY);
	} catch (error) {
		failure ??= error;
	}
	const deadline = Date.now() + SETTLE_TIMEOUT_MS;
	while (Date.now() < deadline && !failure && reply !== DECRQM_REPLY) {
		await new Promise((resolveSleep) => setTimeout(resolveSleep, WRITE_SETTLE_MS));
	}
	terminal.dispose();
	return { failure, reply };
}

async function main() {
	const { dir } = parseArgs(process.argv.slice(2));
	const searchDirs = dir ? [dir] : CANDIDATE_ASSET_DIRS;
	const chunkPath = findXtermChunk(searchDirs);
	if (!chunkPath) {
		console.error(
			`verify-web-xterm-bundle: no ${XTERM_CHUNK_PREFIX}*.js chunk in ${searchDirs.join(" or ")}. ` +
				"Build the web-ui first (pnpm run web:build).",
		);
		process.exit(1);
	}

	let result;
	try {
		result = await probeChunk(chunkPath);
	} catch (error) {
		console.error(`verify-web-xterm-bundle: could not exercise ${chunkPath}: ${describeError(error)}`);
		process.exit(1);
	}

	if (result.failure) {
		console.error(
			`verify-web-xterm-bundle: ${chunkPath} threw while parsing a DECRQM query: ${describeError(result.failure)}`,
		);
		console.error(
			"This is the xterm minification bug: the terminal parser dies on mode queries, so full-screen TUIs render blank.",
		);
		process.exit(1);
	}
	if (result.reply !== DECRQM_REPLY) {
		console.error(
			`verify-web-xterm-bundle: ${chunkPath} answered a DECRQM query with ${JSON.stringify(result.reply)}, expected ${JSON.stringify(DECRQM_REPLY)}.`,
		);
		process.exit(1);
	}

	console.log(`verify-web-xterm-bundle: ${chunkPath} answers DECRQM mode queries correctly.`);
}

await main();

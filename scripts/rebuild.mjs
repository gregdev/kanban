#!/usr/bin/env node

/**
 * Rebuilds what a *running* Kanban instance serves, then optionally restarts it.
 *
 * Why this exists: `pnpm run build` starts by wiping `dist` (`shx rm -rf dist`)
 * while the runtime serves the web UI off `dist/web-ui` from disk, so every
 * browser reload during the build 404s. This script builds the same pipeline
 * into `.rebuild/staging-<pid>`, verifies the artefacts, and only then swaps the
 * directory into `dist/` (old build out, new build in, one rename each), so a
 * reload mid-build still gets the previous UI.
 *
 * Machine-specific details are parameters, never baked in:
 *   --restart-cmd <cmd> / KANBAN_RESTART_CMD   how the service is restarted
 *   --health-url <url>  / KANBAN_HEALTH_URL    what is polled afterwards
 *   --health-timeout <seconds>                 how long to poll (default 60)
 *   --no-restart                               build + verify only
 *
 * The default health URL is the runtime's own default endpoint
 * (`http://127.0.0.1:3484/`), honouring KANBAN_RUNTIME_HOST / KANBAN_RUNTIME_PORT
 * so it follows the runtime's configuration instead of a deployment's port
 * (see src/core/runtime-endpoint.ts).
 *
 * Usage:
 *   pnpm run rebuild --no-restart
 *   KANBAN_RESTART_CMD="sudo systemctl restart kanban.service" pnpm run rebuild
 *   pnpm run rebuild --restart-cmd "…" --health-url http://127.0.0.1:3485/
 *
 * Exit codes: 0 ok, 1 build/artefact/restart/health failure, 2 usage error.
 *
 * The pure parts below (argument parsing, artefact verification, the health poll
 * loop, the directory swap) are exported so unit tests can exercise them
 * directly; the build itself only runs from the CLI entry at the bottom.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STAGING_ROOT_NAME = ".rebuild";
const isWindows = process.platform === "win32";
const pnpmBinary = isWindows ? "pnpm.cmd" : "pnpm";

/** Mirrors `DEFAULT_KANBAN_RUNTIME_HOST` in src/core/runtime-endpoint.ts. */
export const DEFAULT_RUNTIME_HOST = "127.0.0.1";
/** Mirrors `DEFAULT_KANBAN_RUNTIME_PORT` in src/core/runtime-endpoint.ts. */
export const DEFAULT_RUNTIME_PORT = 3484;
export const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
export const DEFAULT_HEALTH_INTERVAL_MS = 1_000;
/** Artefacts a successful build must leave behind, relative to the output root. */
export const REQUIRED_ARTIFACTS = Object.freeze(["cli.js", "web-ui/index.html"]);

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

function nonEmptyString(value) {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function formatDuration(milliseconds) {
	return milliseconds >= 1_000 ? `${(milliseconds / 1_000).toFixed(1)}s` : `${milliseconds}ms`;
}

/**
 * The runtime's own default endpoint, not a deployment's. A machine that binds
 * somewhere else already exports KANBAN_RUNTIME_PORT for the runtime itself.
 */
export function resolveDefaultHealthUrl(env = process.env) {
	const host = nonEmptyString(env.KANBAN_RUNTIME_HOST) ?? DEFAULT_RUNTIME_HOST;
	const rawPort = nonEmptyString(env.KANBAN_RUNTIME_PORT) ?? String(DEFAULT_RUNTIME_PORT);
	const port = Number.parseInt(rawPort, 10);
	if (!Number.isFinite(port) || port < 1 || port > 65_535) {
		throw new Error(`Invalid KANBAN_RUNTIME_PORT value "${rawPort}". Expected an integer from 1-65535.`);
	}
	return `http://${host}:${port}/`;
}

function parseHealthTimeoutSeconds(raw) {
	const seconds = Number.parseFloat(raw);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error(`--health-timeout expects a positive number of seconds, got "${raw}".`);
	}
	return Math.round(seconds * 1_000);
}

function assertHttpUrl(raw) {
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid health URL "${raw}". Expected something like http://127.0.0.1:3484/.`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Invalid health URL "${raw}": only http: and https: can be polled.`);
	}
	return raw;
}

function requireFlagValue(value, flag) {
	const trimmed = nonEmptyString(value);
	if (!trimmed) {
		throw new Error(`${flag} needs a value.`);
	}
	return trimmed;
}

/**
 * Parses the CLI, with flag > environment > default precedence for every
 * machine-specific value. Throws on anything ambiguous instead of guessing.
 *
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{help: boolean, restart: boolean, restartCommand: string | null, healthUrl: string, healthTimeoutMs: number}}
 */
export function parseRebuildArgs(argv, env = process.env) {
	const options = {
		help: false,
		restart: true,
		restartCommand: nonEmptyString(env.KANBAN_RESTART_CMD),
		healthUrl: nonEmptyString(env.KANBAN_HEALTH_URL) ?? resolveDefaultHealthUrl(env),
		healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") {
			options.help = true;
			continue;
		}
		if (arg === "--no-restart") {
			options.restart = false;
			continue;
		}
		if (arg === "--") {
			// Conventional end-of-options marker: `pnpm run rebuild -- --no-restart`
			// reaches the script with the separator still attached.
			continue;
		}
		if (arg === "--restart-cmd") {
			options.restartCommand = requireFlagValue(argv[index + 1], "--restart-cmd");
			index += 1;
			continue;
		}
		if (arg === "--health-url") {
			options.healthUrl = requireFlagValue(argv[index + 1], "--health-url");
			index += 1;
			continue;
		}
		if (arg === "--health-timeout") {
			options.healthTimeoutMs = parseHealthTimeoutSeconds(requireFlagValue(argv[index + 1], "--health-timeout"));
			index += 1;
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}

	if (!options.help) {
		assertHttpUrl(options.healthUrl);
	}
	return options;
}

function isRegularFile(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * The artefacts a reload needs. Checks for *files* (not directories or broken
 * links), so a half-written staging tree cannot be swapped into place.
 *
 * @param {string} outputDir
 * @returns {string[]} missing artefact paths, relative to `outputDir`
 */
export function findMissingArtifacts(outputDir) {
	return REQUIRED_ARTIFACTS.filter((artifact) => !isRegularFile(join(outputDir, ...artifact.split("/"))));
}

/**
 * Any answer that is not a server error proves the runtime is listening. A
 * passcode-protected runtime still answers 401/403, while a proxy with no
 * backend answers 502/503/504.
 *
 * @param {number} status
 */
export function isHealthResponseOk(status) {
	return typeof status === "number" && status >= 200 && status < 500;
}

function defaultSleep(milliseconds) {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
}

/**
 * Polls `url` until it answers or the budget runs out.
 *
 * @param {{url: string, timeoutMs?: number, intervalMs?: number, fetchImpl?: (url: string) => Promise<{status: number}>, now?: () => number, sleep?: (ms: number) => Promise<void>, log?: (message: string) => void}} options
 * @returns {Promise<{ok: boolean, attempts: number, lastStatus: number | null, lastError: string | null, elapsedMs: number}>}
 */
export async function pollHealth(options) {
	const {
		url,
		timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
		intervalMs = DEFAULT_HEALTH_INTERVAL_MS,
		fetchImpl = globalThis.fetch,
		now = Date.now,
		sleep = defaultSleep,
		log = () => {},
	} = options;
	if (typeof fetchImpl !== "function") {
		throw new Error("pollHealth needs a fetch implementation.");
	}

	const startedAt = now();
	let attempts = 0;
	let lastStatus = null;
	let lastError = null;

	for (;;) {
		attempts += 1;
		try {
			const response = await fetchImpl(url);
			lastStatus = typeof response?.status === "number" ? response.status : null;
			lastError = null;
			if (lastStatus !== null && isHealthResponseOk(lastStatus)) {
				return { ok: true, attempts, lastStatus, lastError, elapsedMs: now() - startedAt };
			}
			log(`${url} answered HTTP ${lastStatus ?? "?"}; still waiting`);
		} catch (error) {
			lastStatus = null;
			lastError = describeError(error);
			log(`${url} is not answering yet (${lastError})`);
		}

		const elapsedMs = now() - startedAt;
		// Always makes at least one attempt, and never sleeps past the budget.
		if (elapsedMs >= timeoutMs || elapsedMs + intervalMs > timeoutMs) {
			return { ok: false, attempts, lastStatus, lastError, elapsedMs };
		}
		await sleep(intervalMs);
	}
}

function pathExists(target) {
	try {
		lstatSync(target);
		return true;
	} catch {
		return false;
	}
}

/**
 * Deletes a path without ever following a symlink: `dist` in a task worktree can
 * be a link into another checkout, and removing its target would destroy a build
 * this process does not own.
 */
function removePath(target) {
	let stats;
	try {
		stats = lstatSync(target);
	} catch {
		return;
	}
	if (stats.isSymbolicLink()) {
		if (isWindows) {
			// A Windows directory symlink/junction cannot be unlinked; `rm` still
			// removes only the link itself, never the target.
			rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
			return;
		}
		unlinkSync(target);
		return;
	}
	rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Moves the finished build into place: previous build out, staging in, previous
 * build deleted. The two renames are the whole swap - no build work happens
 * between them - so the served path is only ever the old build or the new one.
 *
 * Renaming a directory fails on Windows while a process holds one of its files
 * open; the caller turns that into an actionable message and the previous build
 * is put back.
 *
 * @param {{stagingDir: string, distDir: string, previousDir: string, log?: (message: string) => void}} options
 */
export function swapBuildIntoPlace(options) {
	const { stagingDir, distDir, previousDir, log = () => {} } = options;
	if (!pathExists(stagingDir)) {
		throw new Error(`staging directory ${stagingDir} is missing.`);
	}
	mkdirSync(dirname(previousDir), { recursive: true });

	const hadPrevious = pathExists(distDir);
	if (hadPrevious) {
		renameSync(distDir, previousDir);
		log(`moved the previous build aside (${relative(dirname(distDir), previousDir)})`);
	}
	try {
		renameSync(stagingDir, distDir);
	} catch (error) {
		if (hadPrevious) {
			renameSync(previousDir, distDir);
			log("restored the previous build after the swap failed");
		}
		throw error;
	}
	if (hadPrevious) {
		removePath(previousDir);
	}
}

function log(message = "") {
	console.log(`rebuild: ${message}`);
}

function warn(message) {
	console.warn(`rebuild: warning: ${message}`);
}

function printFailureGuidance(lines) {
	console.error("");
	console.error("rebuild: what to run next");
	for (const line of lines) {
		console.error(`rebuild:   - ${line}`);
	}
	console.error("");
}

function printUsage() {
	console.log(`Usage: pnpm run rebuild [options]

Builds into ${STAGING_ROOT_NAME}/ and swaps the result into dist/ at the end, so a
running instance keeps serving its previous UI until the new build is complete.

Options:
  --no-restart              Build and verify only (no restart, no health check)
  --restart-cmd <command>   Service restart command (env: KANBAN_RESTART_CMD)
  --health-url <url>        URL polled after the restart (env: KANBAN_HEALTH_URL;
                            default: the runtime's own endpoint, i.e.
                            http://${DEFAULT_RUNTIME_HOST}:${DEFAULT_RUNTIME_PORT}/ with
                            KANBAN_RUNTIME_HOST / KANBAN_RUNTIME_PORT honoured)
  --health-timeout <sec>    How long to poll for the health URL (default: 60)
  --help                    Show this message

Examples:
  pnpm run rebuild --no-restart
  KANBAN_RESTART_CMD="sudo systemctl restart kanban.service" pnpm run rebuild
  pnpm run rebuild --restart-cmd "systemctl --user restart kanban" \\
    --health-url http://127.0.0.1:3485/

Exit codes: 0 ok, 1 build/artefact/restart/health failure, 2 usage error.`);
}

function readRepoInfo(repoRoot) {
	const manifestPath = join(repoRoot, "package.json");
	if (!existsSync(manifestPath)) {
		throw new Error(`no package.json in ${repoRoot}; this script must live in a Kanban checkout.`);
	}
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new Error(`${manifestPath} is not valid JSON: ${describeError(error)}`);
	}
	if (manifest?.name !== "kanban") {
		throw new Error(`refusing to build ${repoRoot}: package.json is "${manifest?.name}", not "kanban".`);
	}
	return { hasLockfile: existsSync(join(repoRoot, "pnpm-lock.yaml")) };
}

function readPnpmVersion(repoRoot) {
	const result = spawnSync(pnpmBinary, ["--version"], { cwd: repoRoot, encoding: "utf8", shell: isWindows });
	if (result.error || result.status !== 0) {
		return null;
	}
	return result.stdout.trim() || null;
}

function readGitState(repoRoot) {
	const sha = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
	const status = spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
	const changedPaths =
		status.status === 0
			? status.stdout
					.split("\n")
					.map((line) => line.trim())
					.filter((line) => line.length > 0).length
			: null;
	return { sha: sha.status === 0 ? sha.stdout.trim() || null : null, changedPaths };
}

/**
 * A worktree mirrors git-ignored paths as symlinks into another checkout, and a
 * build writes through them. Loud enough to be noticed, not fatal: the build is
 * still correct for this checkout.
 */
function warnAboutExternalSymlink(repoRoot, relativePath) {
	const target = join(repoRoot, ...relativePath.split("/"));
	let stats;
	try {
		stats = lstatSync(target);
	} catch {
		return;
	}
	if (!stats.isSymbolicLink()) {
		return;
	}
	let linkText = null;
	try {
		linkText = readlinkSync(target);
	} catch {
		// Unreadable link text is not worth failing a rebuild over.
	}
	const resolvedTarget = linkText ? resolve(dirname(target), linkText) : null;
	const pathFromRoot = resolvedTarget === null ? null : relative(repoRoot, resolvedTarget);
	const escapesCheckout =
		pathFromRoot !== null &&
		(pathFromRoot === "" || pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot));
	if (escapesCheckout) {
		warn(`${relativePath} is a symlink to ${resolvedTarget}; the build writes through it, not into this checkout.`);
		return;
	}
	log(`note: ${relativePath} is a symlink to ${resolvedTarget ?? "an unreadable target"}`);
}

async function runCli(argv = process.argv.slice(2)) {
	let options;
	try {
		options = parseRebuildArgs(argv);
	} catch (error) {
		console.error(`rebuild: ${describeError(error)}`);
		console.error("rebuild: run `pnpm run rebuild --help` for usage.");
		return 2;
	}
	if (options.help) {
		printUsage();
		return 0;
	}

	const repoRoot = REPO_ROOT;
	const distDir = join(repoRoot, "dist");
	const stagingDir = join(repoRoot, STAGING_ROOT_NAME, `staging-${process.pid}`);
	const previousDir = join(repoRoot, STAGING_ROOT_NAME, `previous-${process.pid}`);
	const totalSteps = options.restart ? 6 : 4;
	let step = 0;
	const beginStep = (label) => {
		step += 1;
		console.log("");
		log(`[${step}/${totalSteps}] ${label}`);
	};

	beginStep("preflight");
	let repo;
	try {
		repo = readRepoInfo(repoRoot);
	} catch (error) {
		console.error(`rebuild: ${describeError(error)}`);
		return 2;
	}
	const pnpmVersion = readPnpmVersion(repoRoot);
	if (!pnpmVersion) {
		console.error(`rebuild: ${pnpmBinary} is not on PATH; install pnpm 12 (corepack enable) and retry.`);
		return 2;
	}
	const git = readGitState(repoRoot);
	log(`repo     ${repoRoot}`);
	log(`commit   ${git.sha ?? "unknown (git rev-parse failed)"}`);
	log(`pnpm     ${pnpmVersion}`);
	if (git.changedPaths) {
		warn(`working tree is dirty (${git.changedPaths} changed path(s)); the build includes uncommitted changes.`);
	}
	if (!repo.hasLockfile) {
		warn("no pnpm-lock.yaml found; this is not a pnpm-managed checkout.");
	}
	warnAboutExternalSymlink(repoRoot, "dist");
	warnAboutExternalSymlink(repoRoot, "web-ui/dist");
	log(`build    node scripts/build.mjs --out-dir ${relative(repoRoot, stagingDir)}`);
	log(`serving  ${relative(repoRoot, distDir)}/web-ui stays live until the swap`);

	beginStep(`build -> ${relative(repoRoot, stagingDir)}`);
	rmSync(stagingDir, { recursive: true, force: true });
	mkdirSync(stagingDir, { recursive: true });
	const build = spawnSync(process.execPath, [join(repoRoot, "scripts", "build.mjs"), "--out-dir", stagingDir], {
		cwd: repoRoot,
		stdio: "inherit",
	});
	if (build.status !== 0) {
		printFailureGuidance([
			`the build failed (exit ${build.status ?? "unknown"}); ${relative(repoRoot, distDir)}/ was not touched, so the running UI is unchanged.`,
			"re-run the build on its own to see the raw output: pnpm run build",
			`the failed staging output is kept for inspection: ${stagingDir}`,
		]);
		return 1;
	}

	beginStep("verify build artefacts");
	const missingArtifacts = findMissingArtifacts(stagingDir);
	if (missingArtifacts.length > 0) {
		console.error(`rebuild: missing after the build: ${missingArtifacts.join(", ")}`);
		printFailureGuidance([
			`${relative(repoRoot, distDir)}/ was not touched, so the running UI is unchanged.`,
			`inspect the staging output: ls -la ${stagingDir}`,
			"re-run: pnpm run rebuild --no-restart",
		]);
		return 1;
	}
	log(`found ${REQUIRED_ARTIFACTS.join(", ")}`);

	beginStep(`swap into ${relative(repoRoot, distDir)}/`);
	try {
		swapBuildIntoPlace({ stagingDir, distDir, previousDir, log });
	} catch (error) {
		console.error(`rebuild: could not move the new build into place: ${describeError(error)}`);
		printFailureGuidance([
			"the previous build is restored when the swap fails, so the running UI keeps serving it.",
			`the new build is kept at: ${stagingDir}`,
			"on Windows the runtime can hold files open inside dist/; stop it, then run: pnpm run rebuild --no-restart",
			`or swap by hand: rm -rf ${distDir} && mv ${stagingDir} ${distDir}`,
		]);
		return 1;
	}
	log("swapped; the next page load gets the new build");

	if (options.restart) {
		beginStep("restart the service");
		if (!options.restartCommand) {
			console.error("rebuild: no restart command configured.");
			printFailureGuidance([
				'pass one: pnpm run rebuild --restart-cmd "sudo systemctl restart kanban.service"',
				'or export it: KANBAN_RESTART_CMD="sudo systemctl restart kanban.service" pnpm run rebuild',
				"or build without restarting: pnpm run rebuild --no-restart",
				`the build is already in ${relative(repoRoot, distDir)}/; a restarted service will serve it.`,
			]);
			return 2;
		}
		log(`running: ${options.restartCommand}`);
		const restart = spawnSync(options.restartCommand, { cwd: repoRoot, stdio: "inherit", shell: true });
		if (restart.error || restart.status !== 0) {
			const reason = restart.error ? describeError(restart.error) : `exit ${restart.status ?? "unknown"}`;
			console.error(`rebuild: restart command failed (${reason}).`);
			printFailureGuidance([
				"the service may still be running the previous build.",
				`run it by hand to see the error: ${options.restartCommand}`,
				"check the service logs: journalctl -u kanban -n 50 --no-pager",
			]);
			return 1;
		}

		beginStep(`health check ${options.healthUrl}`);
		log(`polling for up to ${formatDuration(options.healthTimeoutMs)}`);
		const health = await pollHealth({
			url: options.healthUrl,
			timeoutMs: options.healthTimeoutMs,
			log: (message) => log(`waiting: ${message}`),
		});
		if (!health.ok) {
			console.error(
				`rebuild: ${options.healthUrl} did not answer within ${formatDuration(options.healthTimeoutMs)} ` +
					`(${health.attempts} attempt(s)).`,
			);
			printFailureGuidance([
				`the new build is already in ${relative(repoRoot, distDir)}/; a working service will serve it on reload.`,
				"check the service logs: journalctl -u kanban -n 50 --no-pager",
				`check the endpoint by hand: curl -i ${options.healthUrl}`,
				"allow more time: pnpm run rebuild --health-timeout 120",
				"point the check somewhere else: pnpm run rebuild --health-url http://<host>:<port>/",
			]);
			return 1;
		}
		log(`up after ${health.attempts} attempt(s) in ${formatDuration(health.elapsedMs)} (HTTP ${health.lastStatus})`);
	}

	console.log("");
	log("done");
	log(`  commit   ${git.sha ?? "unknown"}`);
	log(`  built    ${distDir}`);
	log(
		options.restart
			? `  service  restarted, healthy at ${options.healthUrl}`
			: "  service  not restarted (--no-restart)",
	);
	return 0;
}

const cliEntryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (cliEntryUrl && import.meta.url === cliEntryUrl) {
	runCli()
		.then((exitCode) => {
			process.exitCode = exitCode;
		})
		.catch((error) => {
			console.error(`rebuild: ${describeError(error)}`);
			process.exitCode = 1;
		});
}

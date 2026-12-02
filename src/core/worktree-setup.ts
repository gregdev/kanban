// Canonical shape for the per-project worktree setup command.
//
// Task worktrees are prepared in `src/workspace/task-worktree.ts`. Until this
// module existed the only preparation was "mirror git-ignored paths as
// symlinks", which cannot express cargo fetch / poetry install / bundle install
// / codegen / copying secret files, and which is actively wrong for dependency
// directories once a fresh install is the goal (installing through the
// `node_modules` symlink is what corrupted the main checkout's links).
//
// So a project can now name one command that runs once per worktree creation.
// This module owns the shape, defaults, normalization and the pure predicates
// that both the runtime and the web UI share. It must stay browser-safe (zod
// only, no `node:` imports) because the settings dialog imports it.
import { z } from "zod";

/** Default budget for one setup command; local installs on big repos take minutes. */
export const DEFAULT_WORKTREE_SETUP_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_WORKTREE_SETUP_TIMEOUT_MS = 1_000;
export const MAX_WORKTREE_SETUP_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Dependency directories that must NOT be pre-symlinked into a new worktree
 * when a setup command is configured. Installing through a symlink is the exact
 * corruption this feature exists to prevent, so these paths (and any nested
 * `node_modules`) stay untouched and the command creates them for real.
 */
export const DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS: readonly string[] = ["node_modules", "web-ui/node_modules"];

/**
 * Built-in default for pnpm workspaces: no configuration needed, and the
 * worktree gets its own `node_modules` instead of sharing the checkout's.
 *
 * `--offline` is deliberate: the shared store is already warm from the
 * checkout's own install, so a worktree install is a link-and-hardlink pass and
 * never reaches the network. A cold store makes it fail, which is exactly when
 * Kanban falls back to mirroring the checkout's dependency directories instead
 * of failing the task start (see `fallbackToDependencyMirror` in
 * `src/workspace/task-worktree-setup.ts`).
 */
export const DEFAULT_PNPM_WORKTREE_SETUP_COMMAND = "pnpm install --frozen-lockfile --offline";

/**
 * Kanban's own install guard (`scripts/guard-worktree-install.mjs`) refuses
 * installs from inside a task worktree unless this is set. Only Kanban's
 * built-in pnpm default sets it, so a hand-written command never inherits it.
 *
 * Kanban sets this because *it* is the caller and it creates a private tree in
 * the worktree; it must never rely on the guard to police its own invocation.
 * The guard exists for the other direction: a human or an agent that runs
 * `pnpm install` inside a worktree by hand is still blocked (the guard reads
 * this flag from the environment, so it is not inherited by hand-run shells).
 */
export const KANBAN_WORKTREE_INSTALL_ENV = "KANBAN_ALLOW_WORKTREE_INSTALL";

/** Environment contract for the setup command. */
export const KANBAN_WORKTREE_SETUP_TASK_ID_ENV = "KANBAN_TASK_ID";
export const KANBAN_WORKTREE_SETUP_WORKTREE_PATH_ENV = "KANBAN_WORKTREE_PATH";
export const KANBAN_WORKTREE_SETUP_REPO_PATH_ENV = "KANBAN_REPO_PATH";
export const KANBAN_WORKTREE_SETUP_BASE_REF_ENV = "KANBAN_BASE_REF";

export const runtimeWorktreeSetupSchema = z.object({
	/** Shell command line, run non-interactively (`bash -c`) in the new worktree. */
	command: z.string(),
	timeoutMs: z.number().int().positive().optional(),
	continueOnError: z.boolean().optional(),
	/**
	 * Extra repo-relative paths that must not be pre-symlinked before the
	 * command runs (on top of the built-in dependency directories).
	 */
	skipMirrorPaths: z.array(z.string()).optional(),
});
export type RuntimeWorktreeSetup = z.infer<typeof runtimeWorktreeSetupSchema>;

function normalizeRelativePath(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const segments = value
		.trim()
		.replaceAll("\\", "/")
		.replace(/\/+/g, "/")
		.replace(/^\.\//, "")
		.replace(/\/+$/g, "")
		.split("/")
		.filter((segment) => segment.length > 0);
	// Repo-relative paths only: `..`/absolute entries would point outside the
	// repository and never match a mirrored ignored path anyway.
	if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
		return null;
	}
	return segments.join("/");
}

function normalizeSkipMirrorPaths(value: unknown): string[] {
	const normalized: string[] = [];
	const seen = new Set<string>();
	const candidates = [...DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS, ...(Array.isArray(value) ? value : [])];
	for (const candidate of candidates) {
		const path = normalizeRelativePath(candidate);
		if (!path || seen.has(path)) {
			continue;
		}
		seen.add(path);
		normalized.push(path);
	}
	return normalized;
}

export function resolveWorktreeSetupTimeoutMs(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_WORKTREE_SETUP_TIMEOUT_MS;
	}
	return Math.min(MAX_WORKTREE_SETUP_TIMEOUT_MS, Math.max(MIN_WORKTREE_SETUP_TIMEOUT_MS, Math.round(value)));
}

/**
 * `null` means "no setup command": exactly the pre-existing mirroring-only
 * behaviour. A blank command is treated as absent rather than as a command that
 * would fail at task start.
 */
export function normalizeRuntimeWorktreeSetup(value: unknown): RuntimeWorktreeSetup | null {
	if (!value || typeof value !== "object") {
		return null;
	}
	const record = value as Record<string, unknown>;
	const command = typeof record.command === "string" ? record.command.trim() : "";
	if (command.length === 0) {
		return null;
	}
	return {
		command,
		timeoutMs: resolveWorktreeSetupTimeoutMs(record.timeoutMs),
		continueOnError: record.continueOnError === true,
		skipMirrorPaths: normalizeSkipMirrorPaths(record.skipMirrorPaths),
	};
}

export function areRuntimeWorktreeSetupsEqual(
	left: RuntimeWorktreeSetup | null,
	right: RuntimeWorktreeSetup | null,
): boolean {
	if (left === null || right === null) {
		return left === right;
	}
	const normalizedLeft = normalizeRuntimeWorktreeSetup(left);
	const normalizedRight = normalizeRuntimeWorktreeSetup(right);
	if (normalizedLeft === null || normalizedRight === null) {
		return normalizedLeft === normalizedRight;
	}
	return (
		normalizedLeft.command === normalizedRight.command &&
		normalizedLeft.timeoutMs === normalizedRight.timeoutMs &&
		normalizedLeft.continueOnError === normalizedRight.continueOnError &&
		normalizedLeft.skipMirrorPaths?.join("\n") === normalizedRight.skipMirrorPaths?.join("\n")
	);
}

/**
 * True for paths that a setup command is expected to create itself: any path
 * containing a `node_modules` segment, plus the configured skip list.
 *
 * Kept as one predicate so the mirroring step, the tests and any future
 * consumer cannot disagree about what counts as a dependency directory.
 */
export function isWorktreeSetupDependencyMirrorPath(relativePath: string, skipMirrorPaths: readonly string[]): boolean {
	const path = normalizeRelativePath(relativePath);
	if (!path) {
		return false;
	}
	if (path.split("/").includes("node_modules")) {
		return true;
	}
	for (const skipPath of skipMirrorPaths) {
		const normalizedSkipPath = normalizeRelativePath(skipPath);
		if (!normalizedSkipPath) {
			continue;
		}
		// `git ls-files --directory` collapses a fully untracked directory to
		// its root (`web-ui/` rather than `web-ui/node_modules/`), so a skip
		// path nested below the candidate also disqualifies the whole subtree.
		if (
			path === normalizedSkipPath ||
			path.startsWith(`${normalizedSkipPath}/`) ||
			normalizedSkipPath.startsWith(`${path}/`)
		) {
			return true;
		}
	}
	return false;
}

/** Human-readable duration for logs and failure messages. */
export function formatWorktreeSetupDurationMs(durationMs: number): string {
	const clamped = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
	if (clamped < 1_000) {
		return `${Math.round(clamped)}ms`;
	}
	if (clamped < 60_000) {
		return `${(clamped / 1_000).toFixed(1)}s`;
	}
	const totalSeconds = Math.round(clamped / 1_000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

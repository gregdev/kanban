// Tracked, hand-authored project policy for Kanban (`kanban.project.json`).
//
// Two project-scoped settings are genuinely shared *policy*: the new-task
// defaults and the worktree setup command. Everything else a project config
// used to hold is local state - shortcuts are per-user conveniences, and
// webhook endpoints are per-instance credentials that live in the global
// config.
//
// The runtime never writes this file. A team commits it by hand, which is what
// keeps the working tree clean: the app's own writes go to the gitignored
// `.cline/kanban/config.json`, which overlays this policy.
//
// Browser-safe (zod-only core imports): the settings dialog shares the same
// shapes and precedence rule as the runtime.
import { normalizeRuntimeTaskDefaults, type RuntimeTaskDefaults } from "./task-defaults";
import { normalizeRuntimeWorktreeSetup, type RuntimeWorktreeSetup } from "./worktree-setup";

/** File name, resolved at the repository root (not inside `.cline/`). */
export const PROJECT_POLICY_FILENAME = "kanban.project.json";

/**
 * Which file an effective project-scoped setting came from. `local` is the
 * runtime-written, gitignored project config; `policy` is the tracked file.
 */
export type RuntimeConfigSettingSource = "local" | "policy";

/** The policy file's payload. Only these two keys are shared policy. */
export interface RuntimeProjectPolicy {
	taskDefaults: RuntimeTaskDefaults | null;
	worktreeSetup: RuntimeWorktreeSetup | null;
}

const EMPTY_PROJECT_POLICY: RuntimeProjectPolicy = {
	taskDefaults: null,
	worktreeSetup: null,
};

/**
 * Parse a policy file payload. Unknown keys are ignored and values that cannot
 * be normalized are dropped, so a hand-edited file can never crash a settings
 * read - the same tolerance the local config gets.
 */
export function normalizeRuntimeProjectPolicy(value: unknown): RuntimeProjectPolicy {
	if (!value || typeof value !== "object") {
		return { ...EMPTY_PROJECT_POLICY };
	}
	const raw = value as Record<string, unknown>;
	return {
		taskDefaults: raw.taskDefaults == null ? null : normalizeRuntimeTaskDefaults(raw.taskDefaults),
		worktreeSetup: normalizeRuntimeWorktreeSetup(raw.worktreeSetup),
	};
}

export interface ResolvedProjectSetting<T> {
	value: T | null;
	source: RuntimeConfigSettingSource | null;
}

/**
 * The policy file provides the shared value; the local runtime file overlays it.
 *
 * A missing policy file, and a policy that does not set the key, are the same
 * thing - so a repository without `kanban.project.json` behaves exactly like
 * one that predates the split.
 */
export function resolveProjectSettingOverlay<T>(input: {
	local: T | null | undefined;
	policy: T | null | undefined;
}): ResolvedProjectSetting<T> {
	if (input.local != null) {
		return { value: input.local, source: "local" };
	}
	if (input.policy != null) {
		return { value: input.policy, source: "policy" };
	}
	return { value: null, source: null };
}

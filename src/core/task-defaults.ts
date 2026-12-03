// Canonical shape for the per-project new-task defaults.
//
// These preferences describe how a *project* creates tasks, so they belong in
// project-scoped config instead of per-browser localStorage, which silently
// disagreed between browsers and machines. The tracked policy file
// (`kanban.project.json`) carries the shared value; the gitignored local config
// (`.cline/kanban/config.json`) overlays it per machine. This module keeps the
// shape, defaults, normalization, and the base-ref resolution that both the CLI
// and the web UI share.
import { z } from "zod";

export const runtimeTaskDefaultsAutoReviewModeSchema = z.enum(["commit", "pr"]);
export type RuntimeTaskDefaultsAutoReviewMode = z.infer<typeof runtimeTaskDefaultsAutoReviewModeSchema>;

/**
 * Which of the two "create and start" buttons the new-task dialog makes
 * primary. These are the values the legacy
 * `kanban.task-create-primary-start-action` key used, so the one-time
 * migration can carry a stored choice over verbatim.
 */
export const runtimeTaskDefaultsPrimaryStartActionSchema = z.enum(["start", "start_and_open"]);
export type RuntimeTaskDefaultsPrimaryStartAction = z.infer<typeof runtimeTaskDefaultsPrimaryStartActionSchema>;

export const runtimeTaskDefaultsSchema = z.object({
	autoReviewEnabled: z.boolean(),
	autoReviewMode: runtimeTaskDefaultsAutoReviewModeSchema,
	startInPlanMode: z.boolean(),
	primaryStartAction: runtimeTaskDefaultsPrimaryStartActionSchema,
	/** Base branch/ref for new tasks. `null` follows the repository. */
	defaultBaseRef: z.string().nullable(),
});
export type RuntimeTaskDefaults = z.infer<typeof runtimeTaskDefaultsSchema>;

export const DEFAULT_RUNTIME_TASK_DEFAULTS: RuntimeTaskDefaults = {
	autoReviewEnabled: false,
	autoReviewMode: "commit",
	startInPlanMode: false,
	primaryStartAction: "start",
	defaultBaseRef: null,
};

/** Trim a configured ref and treat blank input as "not configured". */
export function normalizeTaskDefaultBaseRef(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalize a stored/persisted task-defaults object. Invalid fields fall back
 * to the supplied base (defaults for a file read, the current value for an
 * update), so a partial object never silently flips unrelated settings.
 */
export function normalizeRuntimeTaskDefaults(
	value: unknown,
	fallback: RuntimeTaskDefaults = DEFAULT_RUNTIME_TASK_DEFAULTS,
): RuntimeTaskDefaults {
	if (!value || typeof value !== "object") {
		return { ...fallback };
	}
	const record = value as Record<string, unknown>;
	return {
		autoReviewEnabled:
			typeof record.autoReviewEnabled === "boolean" ? record.autoReviewEnabled : fallback.autoReviewEnabled,
		autoReviewMode:
			record.autoReviewMode === "commit" || record.autoReviewMode === "pr"
				? record.autoReviewMode
				: fallback.autoReviewMode,
		startInPlanMode: typeof record.startInPlanMode === "boolean" ? record.startInPlanMode : fallback.startInPlanMode,
		primaryStartAction:
			record.primaryStartAction === "start" || record.primaryStartAction === "start_and_open"
				? record.primaryStartAction
				: fallback.primaryStartAction,
		defaultBaseRef: Object.hasOwn(record, "defaultBaseRef")
			? normalizeTaskDefaultBaseRef(record.defaultBaseRef)
			: fallback.defaultBaseRef,
	};
}

/** `null` means the project has no stored defaults yet (fall back to defaults). */
export function areRuntimeTaskDefaultsEqual(
	left: RuntimeTaskDefaults | null,
	right: RuntimeTaskDefaults | null,
): boolean {
	if (left === null || right === null) {
		return left === right;
	}
	return (
		left.autoReviewEnabled === right.autoReviewEnabled &&
		left.autoReviewMode === right.autoReviewMode &&
		left.startInPlanMode === right.startInPlanMode &&
		left.primaryStartAction === right.primaryStartAction &&
		left.defaultBaseRef === right.defaultBaseRef
	);
}

export interface ResolveTaskBaseRefInput {
	/** Explicit request (`--base-ref`, or the card's own value). Always wins. */
	requestedBaseRef?: string | null;
	/** Project-level `taskDefaults.defaultBaseRef`. */
	configuredBaseRef?: string | null;
	/**
	 * Refs that still exist. A configured ref missing from this list was deleted
	 * or never fetched, so it is skipped instead of breaking task creation.
	 */
	availableBaseRefs?: readonly string[];
	currentBranch?: string | null;
	defaultBranch?: string | null;
}

function findFirstNonEmptyRef(refs: readonly string[] | undefined): string | null {
	for (const ref of refs ?? []) {
		const normalized = normalizeTaskDefaultBaseRef(ref);
		if (normalized) {
			return normalized;
		}
	}
	return null;
}

/**
 * Order: explicit request, configured project default (only while the ref still
 * exists), current branch, default branch, then the first known branch.
 */
export function resolveTaskBaseRef(input: ResolveTaskBaseRefInput): string {
	const requested = normalizeTaskDefaultBaseRef(input.requestedBaseRef);
	if (requested) {
		return requested;
	}
	const configured = normalizeTaskDefaultBaseRef(input.configuredBaseRef);
	if (configured) {
		const availableRefs = (input.availableBaseRefs ?? [])
			.map((ref) => normalizeTaskDefaultBaseRef(ref))
			.filter((ref): ref is string => ref !== null);
		if (availableRefs.includes(configured)) {
			return configured;
		}
	}
	return (
		normalizeTaskDefaultBaseRef(input.currentBranch) ??
		normalizeTaskDefaultBaseRef(input.defaultBranch) ??
		findFirstNonEmptyRef(input.availableBaseRefs) ??
		""
	);
}

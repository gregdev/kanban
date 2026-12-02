// One-time bridge from the per-browser new-task defaults to the project config.
//
// These keys used to be the only home for "how new tasks are created", which
// meant two browsers on two machines silently disagreed about the same
// project. They are now read exactly once per project (see
// `useTaskDefaults`) and then left in place, read-only, so downgrading to an
// older build still finds the user's last choice.
import {
	DEFAULT_RUNTIME_TASK_DEFAULTS,
	normalizeRuntimeTaskDefaults,
	type RuntimeTaskDefaults,
} from "@runtime-task-defaults";

import { normalizeStoredTaskAutoReviewMode, TASK_DEFAULTS_LEGACY_STORAGE_KEYS } from "@/hooks/app-utils";
import { readLocalStorageItem } from "@/storage/local-storage-store";

function normalizeLegacyPlanMode(value: string | null): boolean {
	// `useBooleanLocalStorageValue` serialized real booleans as "true"/"false".
	return value === "true";
}

function normalizeLegacyPrimaryStartAction(value: string | null): RuntimeTaskDefaults["primaryStartAction"] {
	if (value === "start" || value === "start_and_open") {
		return value;
	}
	return DEFAULT_RUNTIME_TASK_DEFAULTS.primaryStartAction;
}

/**
 * Read the legacy localStorage defaults, or `null` when this browser has never
 * stored any of them (nothing worth migrating).
 */
export function readLegacyTaskDefaults(): RuntimeTaskDefaults | null {
	const stored = TASK_DEFAULTS_LEGACY_STORAGE_KEYS.map((key) => readLocalStorageItem(key));
	if (stored.every((value) => value === null)) {
		return null;
	}
	const [startInPlanMode, autoReviewEnabled, autoReviewMode, primaryStartAction] = stored;
	return normalizeRuntimeTaskDefaults({
		...DEFAULT_RUNTIME_TASK_DEFAULTS,
		startInPlanMode: normalizeLegacyPlanMode(startInPlanMode ?? null),
		autoReviewEnabled: normalizeLegacyPlanMode(autoReviewEnabled ?? null),
		autoReviewMode:
			normalizeStoredTaskAutoReviewMode(autoReviewMode ?? "") ?? DEFAULT_RUNTIME_TASK_DEFAULTS.autoReviewMode,
		primaryStartAction: normalizeLegacyPrimaryStartAction(primaryStartAction ?? null),
		// The base ref was never a per-browser preference.
		defaultBaseRef: null,
	});
}

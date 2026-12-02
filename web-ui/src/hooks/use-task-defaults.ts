// Effective new-task defaults for the current project.
//
// The project config is the source of truth. This hook only adds the one-time
// migration: when a project has no stored `taskDefaults` yet, the legacy
// per-browser localStorage values are written into the project config so every
// browser and machine agrees from then on.
import { DEFAULT_RUNTIME_TASK_DEFAULTS, type RuntimeTaskDefaults } from "@runtime-task-defaults";
import { useEffect, useRef, useState } from "react";

import { saveRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { readLegacyTaskDefaults } from "@/storage/legacy-task-defaults";

interface UseTaskDefaultsInput {
	workspaceId: string | null;
	config: RuntimeConfigResponse | null;
	/** Refetches the project config so the saved defaults become authoritative. */
	refreshConfig: () => void;
}

export function useTaskDefaults({ workspaceId, config, refreshConfig }: UseTaskDefaultsInput): RuntimeTaskDefaults {
	// Holds the migrated values until the refreshed config carries them, so the
	// new-task card does not flash the hardcoded defaults in between.
	const [migratedDefaults, setMigratedDefaults] = useState<RuntimeTaskDefaults | null>(null);
	const attemptedWorkspaceIdsRef = useRef<Set<string>>(new Set());

	const configuredTaskDefaults = config?.taskDefaults ?? null;

	useEffect(() => {
		if (!workspaceId || !config || configuredTaskDefaults !== null) {
			return;
		}
		if (attemptedWorkspaceIdsRef.current.has(workspaceId)) {
			return;
		}
		// Mark first: a config refresh that still reports `null` must not seed twice.
		attemptedWorkspaceIdsRef.current.add(workspaceId);
		const legacyDefaults = readLegacyTaskDefaults();
		if (!legacyDefaults) {
			return;
		}
		setMigratedDefaults(legacyDefaults);
		void saveRuntimeConfig(workspaceId, { taskDefaults: legacyDefaults })
			.then(() => {
				refreshConfig();
			})
			.catch(() => {
				// Keep the migrated values as this session's fallback; the legacy keys
				// are intentionally still on disk, so a later session retries.
			});
	}, [config, configuredTaskDefaults, refreshConfig, workspaceId]);

	return configuredTaskDefaults ?? migratedDefaults ?? DEFAULT_RUNTIME_TASK_DEFAULTS;
}

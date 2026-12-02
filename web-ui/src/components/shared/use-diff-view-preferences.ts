import { useSyncExternalStore } from "react";

import {
	type DiffViewPreferences,
	getDiffViewPreferences,
	subscribeDiffViewPreferences,
} from "@/components/shared/diff-view-preferences";

export function useDiffViewPreferences(): DiffViewPreferences {
	return useSyncExternalStore(subscribeDiffViewPreferences, getDiffViewPreferences, getDiffViewPreferences);
}

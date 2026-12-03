import { LocalStorageKey } from "@/storage/local-storage-store";
import { useRawLocalStorageValue } from "@/utils/react-use";

export type DiffViewMode = "unified" | "split";

/**
 * Narrow screens start in unified mode because two diff columns do not fit on
 * a phone. It is only a default: the reader's own choice wins and persists,
 * which is why this is a stored preference instead of a hard-coded mode.
 */
export const DEFAULT_NARROW_DIFF_VIEW_MODE: DiffViewMode = "unified";

export function normalizeDiffViewMode(value: string): DiffViewMode | null {
	return value === "unified" || value === "split" ? value : null;
}

export function useNarrowDiffViewMode(): [DiffViewMode, (mode: DiffViewMode) => void] {
	const [viewMode, setViewMode] = useRawLocalStorageValue<DiffViewMode>(
		LocalStorageKey.DiffViewMode,
		DEFAULT_NARROW_DIFF_VIEW_MODE,
		normalizeDiffViewMode,
	);
	return [viewMode, setViewMode];
}

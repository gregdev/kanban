// Diff viewer view preferences.
//
// How much unchanged context a reviewer wants around a hunk is a *browser*
// preference, not a machine setting: a laptop with a tall window and a phone
// legitimately differ, exactly like terminal typography. It therefore lives in
// localStorage behind this small subscribable store instead of the global
// runtime config, which follows the `terminal-typography` pattern.
import { clampBetween } from "@/resize/resize-persistence";
import {
	loadResizePreference,
	persistResizePreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import { LocalStorageKey, readLocalStorageItem, removeLocalStorageItem } from "@/storage/local-storage-store";

export interface DiffViewPreferences {
	/** Unchanged lines kept visible on each side of a change. */
	contextRadius: number;
}

export const DIFF_CONTEXT_RADIUS_MIN = 1;
export const DIFF_CONTEXT_RADIUS_MAX = 20;
export const DIFF_CONTEXT_RADIUS_STEP = 1;

// The radius the diff viewer has always used. Keep it identical so a browser
// that never opens Settings renders diffs exactly as before.
export const DEFAULT_DIFF_VIEW_PREFERENCES: DiffViewPreferences = {
	contextRadius: 3,
};

export function normalizeDiffContextRadius(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius;
	}
	return Math.round(clampBetween(value, DIFF_CONTEXT_RADIUS_MIN, DIFF_CONTEXT_RADIUS_MAX));
}

const DIFF_CONTEXT_RADIUS_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.DiffContextRadius,
	defaultValue: DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius,
	normalize: normalizeDiffContextRadius,
};

export type DiffViewPreferencesListener = (preferences: DiffViewPreferences) => void;
const preferencesListeners = new Set<DiffViewPreferencesListener>();

// `getSnapshot` has to be referentially stable between changes, so the resolved
// value is cached against the raw stored string. Writing through the setters (or
// another tab's `storage` event) is what changes that snapshot.
let cachedStorageSnapshot: string | null = null;
let cachedPreferences: DiffViewPreferences = DEFAULT_DIFF_VIEW_PREFERENCES;
let storageSyncInstalled = false;

function readStorageSnapshot(): string {
	return readLocalStorageItem(LocalStorageKey.DiffContextRadius) ?? "";
}

/** Resolve the stored preference, with clamping applied to whatever is on disk. */
export function createDiffViewPreferences(): DiffViewPreferences {
	return {
		contextRadius: normalizeDiffContextRadius(loadResizePreference(DIFF_CONTEXT_RADIUS_PREFERENCE)),
	};
}

export function getDiffViewPreferences(): DiffViewPreferences {
	const storageSnapshot = readStorageSnapshot();
	if (storageSnapshot === cachedStorageSnapshot) {
		return cachedPreferences;
	}
	cachedStorageSnapshot = storageSnapshot;
	cachedPreferences = createDiffViewPreferences();
	return cachedPreferences;
}

export function isDefaultDiffViewPreferences(preferences: DiffViewPreferences): boolean {
	return preferences.contextRadius === DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius;
}

function notifyPreferencesListeners(): void {
	const preferences = getDiffViewPreferences();
	for (const listener of preferencesListeners) {
		listener(preferences);
	}
}

function installStorageSyncListener(): void {
	if (storageSyncInstalled || typeof window === "undefined") {
		return;
	}
	storageSyncInstalled = true;
	window.addEventListener("storage", (event) => {
		if (event.key !== null && event.key !== LocalStorageKey.DiffContextRadius) {
			return;
		}
		notifyPreferencesListeners();
	});
}

export function subscribeDiffViewPreferences(listener: DiffViewPreferencesListener): () => void {
	installStorageSyncListener();
	preferencesListeners.add(listener);
	return () => {
		preferencesListeners.delete(listener);
	};
}

function commitDiffViewPreferences(next: DiffViewPreferences): DiffViewPreferences {
	const normalized: DiffViewPreferences = {
		contextRadius: normalizeDiffContextRadius(next.contextRadius),
	};
	const current = getDiffViewPreferences();
	if (normalized.contextRadius === current.contextRadius) {
		return current;
	}
	persistResizePreference(DIFF_CONTEXT_RADIUS_PREFERENCE, normalized.contextRadius);
	cachedPreferences = normalized;
	cachedStorageSnapshot = readStorageSnapshot();
	notifyPreferencesListeners();
	return normalized;
}

export function setDiffContextRadius(contextRadius: number): number {
	return commitDiffViewPreferences({ ...getDiffViewPreferences(), contextRadius }).contextRadius;
}

export function resetDiffViewPreferences(): DiffViewPreferences {
	removeLocalStorageItem(LocalStorageKey.DiffContextRadius);
	cachedStorageSnapshot = readStorageSnapshot();
	cachedPreferences = DEFAULT_DIFF_VIEW_PREFERENCES;
	notifyPreferencesListeners();
	return cachedPreferences;
}

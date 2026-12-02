import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	createDiffViewPreferences,
	DEFAULT_DIFF_VIEW_PREFERENCES,
	DIFF_CONTEXT_RADIUS_MAX,
	DIFF_CONTEXT_RADIUS_MIN,
	getDiffViewPreferences,
	isDefaultDiffViewPreferences,
	normalizeDiffContextRadius,
	resetDiffViewPreferences,
	setDiffContextRadius,
	subscribeDiffViewPreferences,
} from "@/components/shared/diff-view-preferences";
import { LocalStorageKey } from "@/storage/local-storage-store";

describe("diff view preferences", () => {
	beforeEach(() => {
		localStorage.clear();
		resetDiffViewPreferences();
	});

	it("defaults to the context radius the viewer has always used", () => {
		expect(DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius).toBe(3);
		expect(createDiffViewPreferences()).toEqual({ contextRadius: 3 });
		expect(getDiffViewPreferences()).toEqual(DEFAULT_DIFF_VIEW_PREFERENCES);
		expect(isDefaultDiffViewPreferences(getDiffViewPreferences())).toBe(true);
	});

	it("persists the context radius and resolves it again from storage", () => {
		expect(setDiffContextRadius(8)).toBe(8);
		expect(localStorage.getItem(LocalStorageKey.DiffContextRadius)).toBe("8");
		expect(createDiffViewPreferences()).toEqual({ contextRadius: 8 });
		expect(getDiffViewPreferences()).toEqual({ contextRadius: 8 });
		expect(isDefaultDiffViewPreferences(getDiffViewPreferences())).toBe(false);
	});

	it("clamps and rounds writes to the supported range", () => {
		expect(setDiffContextRadius(0)).toBe(DIFF_CONTEXT_RADIUS_MIN);
		expect(setDiffContextRadius(-12)).toBe(DIFF_CONTEXT_RADIUS_MIN);
		expect(setDiffContextRadius(DIFF_CONTEXT_RADIUS_MAX + 50)).toBe(DIFF_CONTEXT_RADIUS_MAX);
		expect(setDiffContextRadius(8.4)).toBe(8);
		expect(setDiffContextRadius(8.6)).toBe(9);
	});

	it("ignores non-finite writes", () => {
		expect(setDiffContextRadius(Number.NaN)).toBe(DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius);
		expect(setDiffContextRadius(Number.POSITIVE_INFINITY)).toBe(DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius);
		expect(localStorage.getItem(LocalStorageKey.DiffContextRadius)).toBeNull();
	});

	it("normalizes invalid or out-of-range stored values", () => {
		localStorage.setItem(LocalStorageKey.DiffContextRadius, "not-a-number");
		expect(createDiffViewPreferences()).toEqual(DEFAULT_DIFF_VIEW_PREFERENCES);

		localStorage.setItem(LocalStorageKey.DiffContextRadius, "999");
		expect(createDiffViewPreferences()).toEqual({ contextRadius: DIFF_CONTEXT_RADIUS_MAX });

		localStorage.setItem(LocalStorageKey.DiffContextRadius, "");
		expect(createDiffViewPreferences()).toEqual(DEFAULT_DIFF_VIEW_PREFERENCES);
	});

	it("normalizes a radius directly", () => {
		expect(normalizeDiffContextRadius(6)).toBe(6);
		expect(normalizeDiffContextRadius(0)).toBe(DIFF_CONTEXT_RADIUS_MIN);
		expect(normalizeDiffContextRadius(1_000)).toBe(DIFF_CONTEXT_RADIUS_MAX);
		expect(normalizeDiffContextRadius(Number.NaN)).toBe(DEFAULT_DIFF_VIEW_PREFERENCES.contextRadius);
	});

	it("notifies subscribers once per real change and resets to the default", () => {
		const listener = vi.fn();
		const unsubscribe = subscribeDiffViewPreferences(listener);

		setDiffContextRadius(12);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveBeenLastCalledWith({ contextRadius: 12 });

		setDiffContextRadius(12);
		expect(listener).toHaveBeenCalledTimes(1);

		resetDiffViewPreferences();
		expect(listener).toHaveBeenCalledTimes(2);
		expect(getDiffViewPreferences()).toEqual(DEFAULT_DIFF_VIEW_PREFERENCES);
		expect(localStorage.getItem(LocalStorageKey.DiffContextRadius)).toBeNull();

		unsubscribe();
		setDiffContextRadius(5);
		expect(listener).toHaveBeenCalledTimes(2);
	});
});

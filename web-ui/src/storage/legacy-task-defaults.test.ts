import { beforeEach, describe, expect, it } from "vitest";

import { readLegacyTaskDefaults } from "@/storage/legacy-task-defaults";
import { LocalStorageKey } from "@/storage/local-storage-store";

describe("readLegacyTaskDefaults", () => {
	beforeEach(() => {
		localStorage.clear();
	});

	it("returns null when this browser never stored a new-task default", () => {
		expect(readLegacyTaskDefaults()).toBeNull();
	});

	it("migrates the stored localStorage values verbatim", () => {
		localStorage.setItem(LocalStorageKey.TaskStartInPlanMode, "true");
		localStorage.setItem(LocalStorageKey.TaskAutoReviewEnabled, "true");
		localStorage.setItem(LocalStorageKey.TaskAutoReviewMode, "pr");
		localStorage.setItem(LocalStorageKey.TaskCreatePrimaryStartAction, "start_and_open");

		expect(readLegacyTaskDefaults()).toEqual({
			autoReviewEnabled: true,
			autoReviewMode: "pr",
			startInPlanMode: true,
			primaryStartAction: "start_and_open",
			defaultBaseRef: null,
		});
	});

	it("fills missing and unparseable keys with the defaults", () => {
		localStorage.setItem(LocalStorageKey.TaskAutoReviewMode, "move_to_trash");
		localStorage.setItem(LocalStorageKey.TaskCreatePrimaryStartAction, "create");

		expect(readLegacyTaskDefaults()).toEqual({
			autoReviewEnabled: false,
			autoReviewMode: "commit",
			startInPlanMode: false,
			primaryStartAction: "start",
			defaultBaseRef: null,
		});
	});
});

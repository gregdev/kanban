import { describe, expect, it } from "vitest";

import {
	areRuntimeTaskDefaultsEqual,
	DEFAULT_RUNTIME_TASK_DEFAULTS,
	normalizeRuntimeTaskDefaults,
	resolveTaskBaseRef,
} from "../../../src/core/task-defaults";

describe("task defaults", () => {
	it("falls back to the defaults for missing or invalid fields", () => {
		expect(normalizeRuntimeTaskDefaults(undefined)).toEqual(DEFAULT_RUNTIME_TASK_DEFAULTS);
		expect(normalizeRuntimeTaskDefaults("nope")).toEqual(DEFAULT_RUNTIME_TASK_DEFAULTS);
		expect(
			normalizeRuntimeTaskDefaults({
				autoReviewEnabled: "yes",
				autoReviewMode: "move_to_trash",
				startInPlanMode: 1,
				primaryStartAction: "create",
				defaultBaseRef: 42,
			}),
		).toEqual(DEFAULT_RUNTIME_TASK_DEFAULTS);
	});

	it("keeps stored values and trims the base ref", () => {
		expect(
			normalizeRuntimeTaskDefaults({
				autoReviewEnabled: true,
				autoReviewMode: "pr",
				startInPlanMode: true,
				primaryStartAction: "start_and_open",
				defaultBaseRef: "  release  ",
			}),
		).toEqual({
			autoReviewEnabled: true,
			autoReviewMode: "pr",
			startInPlanMode: true,
			primaryStartAction: "start_and_open",
			defaultBaseRef: "release",
		});
	});

	it("treats a blank base ref as not configured", () => {
		expect(normalizeRuntimeTaskDefaults({ defaultBaseRef: "   " }).defaultBaseRef).toBeNull();
		expect(normalizeRuntimeTaskDefaults({ defaultBaseRef: "" }).defaultBaseRef).toBeNull();
	});

	it("compares configured and unconfigured defaults distinctly", () => {
		expect(areRuntimeTaskDefaultsEqual(null, null)).toBe(true);
		expect(areRuntimeTaskDefaultsEqual(DEFAULT_RUNTIME_TASK_DEFAULTS, null)).toBe(false);
		expect(areRuntimeTaskDefaultsEqual(null, { ...DEFAULT_RUNTIME_TASK_DEFAULTS })).toBe(false);
		expect(areRuntimeTaskDefaultsEqual(DEFAULT_RUNTIME_TASK_DEFAULTS, { ...DEFAULT_RUNTIME_TASK_DEFAULTS })).toBe(
			true,
		);
		expect(
			areRuntimeTaskDefaultsEqual(DEFAULT_RUNTIME_TASK_DEFAULTS, {
				...DEFAULT_RUNTIME_TASK_DEFAULTS,
				defaultBaseRef: "release",
			}),
		).toBe(false);
	});
});

describe("resolveTaskBaseRef", () => {
	const git = {
		availableBaseRefs: ["main", "release", "feature/x"],
		currentBranch: "feature/x",
		defaultBranch: "main",
	};

	it("prefers an explicit request over everything else", () => {
		expect(resolveTaskBaseRef({ ...git, requestedBaseRef: "release", configuredBaseRef: "release" })).toBe("release");
		expect(resolveTaskBaseRef({ ...git, requestedBaseRef: "  ", configuredBaseRef: "release" })).toBe("release");
	});

	it("uses the configured default while that ref still exists", () => {
		expect(resolveTaskBaseRef({ ...git, configuredBaseRef: "release" })).toBe("release");
		expect(resolveTaskBaseRef({ ...git, configuredBaseRef: " release " })).toBe("release");
	});

	it("ignores a configured default whose branch is gone", () => {
		// A deleted branch must not break task creation.
		expect(resolveTaskBaseRef({ ...git, configuredBaseRef: "deleted-branch" })).toBe("feature/x");
	});

	it("falls back to the current branch, then the default branch, then the first ref", () => {
		expect(resolveTaskBaseRef({ availableBaseRefs: ["main"], currentBranch: "topic", defaultBranch: "main" })).toBe(
			"topic",
		);
		expect(resolveTaskBaseRef({ availableBaseRefs: ["main"], currentBranch: null, defaultBranch: "main" })).toBe(
			"main",
		);
		expect(
			resolveTaskBaseRef({ availableBaseRefs: ["trunk", "main"], currentBranch: null, defaultBranch: null }),
		).toBe("trunk");
		expect(resolveTaskBaseRef({})).toBe("");
	});
});

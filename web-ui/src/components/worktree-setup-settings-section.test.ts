import { describe, expect, it } from "vitest";

import {
	areWorktreeSetupDraftsEqual,
	buildWorktreeSetupFromDraft,
	createWorktreeSetupSettingsDraft,
} from "@/components/worktree-setup-settings-section";
import type { RuntimeConfigResponse } from "@/runtime/types";

function createConfig(worktreeSetup: RuntimeConfigResponse["worktreeSetup"]): RuntimeConfigResponse {
	return { worktreeSetup } as RuntimeConfigResponse;
}

describe("createWorktreeSetupSettingsDraft", () => {
	it("falls back to an empty draft when no command is configured", () => {
		expect(createWorktreeSetupSettingsDraft(null)).toEqual({
			command: "",
			timeoutSeconds: "",
			continueOnError: false,
			skipMirrorPaths: "",
		});
		expect(createWorktreeSetupSettingsDraft(createConfig(null)).command).toBe("");
	});

	it("hides the built-in dependency skip paths from the extra-paths field", () => {
		const draft = createWorktreeSetupSettingsDraft(
			createConfig({
				command: "cargo fetch",
				timeoutMs: 90_000,
				continueOnError: true,
				skipMirrorPaths: ["node_modules", "web-ui/node_modules", "target"],
			}),
		);
		expect(draft).toEqual({
			command: "cargo fetch",
			timeoutSeconds: "90",
			continueOnError: true,
			skipMirrorPaths: "target",
		});
	});
});

describe("buildWorktreeSetupFromDraft", () => {
	it("returns null for a blank command so the project falls back to the pnpm default", () => {
		expect(
			buildWorktreeSetupFromDraft({
				command: "   ",
				timeoutSeconds: "",
				continueOnError: false,
				skipMirrorPaths: "",
			}),
		).toBeNull();
	});

	it("normalizes the command, timeout and extra skip paths", () => {
		expect(
			buildWorktreeSetupFromDraft({
				command: "  poetry install --no-interaction  ",
				timeoutSeconds: "120",
				continueOnError: true,
				skipMirrorPaths: ".venv\n\n target/debug \n",
			}),
		).toEqual({
			command: "poetry install --no-interaction",
			timeoutMs: 120_000,
			continueOnError: true,
			skipMirrorPaths: ["node_modules", "web-ui/node_modules", ".venv", "target/debug"],
		});
	});

	it("keeps the default budget for an empty or invalid timeout", () => {
		const build = (timeoutSeconds: string) =>
			buildWorktreeSetupFromDraft({
				command: "make setup",
				timeoutSeconds,
				continueOnError: false,
				skipMirrorPaths: "",
			});
		for (const draftValue of ["", "0", "not-a-number"]) {
			expect(build(draftValue)?.timeoutMs).toBe(10 * 60 * 1000);
		}
	});
});

describe("areWorktreeSetupDraftsEqual", () => {
	const base = { command: "make setup", timeoutSeconds: "60", continueOnError: false, skipMirrorPaths: "" };

	it("ignores formatting differences that normalize away", () => {
		expect(areWorktreeSetupDraftsEqual(base, { ...base, command: "  make setup " })).toBe(true);
		expect(areWorktreeSetupDraftsEqual(base, { ...base, timeoutSeconds: "60.0" })).toBe(true);
	});

	it("detects real changes", () => {
		expect(areWorktreeSetupDraftsEqual(base, { ...base, command: "make other" })).toBe(false);
		expect(areWorktreeSetupDraftsEqual(base, { ...base, continueOnError: true })).toBe(false);
		expect(areWorktreeSetupDraftsEqual(base, { ...base, skipMirrorPaths: "target" })).toBe(false);
		expect(areWorktreeSetupDraftsEqual(base, { ...base, command: "" })).toBe(false);
	});
});

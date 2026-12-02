import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTaskDefaults } from "@/hooks/use-task-defaults";
import type { RuntimeConfigResponse } from "@/runtime/types";
import type { RuntimeTaskDefaults } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";

const saveRuntimeConfigMock = vi.hoisted(() => vi.fn(async () => ({}) as RuntimeConfigResponse));

vi.mock("@/runtime/runtime-config-query", () => ({
	saveRuntimeConfig: saveRuntimeConfigMock,
}));

const LEGACY_DEFAULTS: RuntimeTaskDefaults = {
	autoReviewEnabled: true,
	autoReviewMode: "pr",
	startInPlanMode: true,
	primaryStartAction: "start_and_open",
	defaultBaseRef: null,
};

function createConfig(taskDefaults: RuntimeConfigResponse["taskDefaults"]): RuntimeConfigResponse {
	return { taskDefaults } as RuntimeConfigResponse;
}

function HookHarness({
	config,
	refreshConfig,
	onSnapshot,
}: {
	config: RuntimeConfigResponse | null;
	refreshConfig: () => void;
	onSnapshot: (defaults: RuntimeTaskDefaults) => void;
}): null {
	onSnapshot(useTaskDefaults({ workspaceId: "project-1", config, refreshConfig }));
	return null;
}

describe("useTaskDefaults", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		localStorage.clear();
		saveRuntimeConfigMock.mockReset();
		saveRuntimeConfigMock.mockResolvedValue({} as RuntimeConfigResponse);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		localStorage.clear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("uses the project config defaults and never migrates over them", async () => {
		localStorage.setItem(LocalStorageKey.TaskStartInPlanMode, "true");
		const configured: RuntimeTaskDefaults = {
			autoReviewEnabled: false,
			autoReviewMode: "commit",
			startInPlanMode: false,
			primaryStartAction: "start",
			defaultBaseRef: "release",
		};
		let latest: RuntimeTaskDefaults | null = null;

		await act(async () => {
			root.render(
				<HookHarness config={createConfig(configured)} refreshConfig={vi.fn()} onSnapshot={(d) => (latest = d)} />,
			);
		});

		expect(latest).toEqual(configured);
		expect(saveRuntimeConfigMock).not.toHaveBeenCalled();
	});

	it("seeds an unconfigured project from localStorage exactly once", async () => {
		localStorage.setItem(LocalStorageKey.TaskStartInPlanMode, "true");
		localStorage.setItem(LocalStorageKey.TaskAutoReviewEnabled, "true");
		localStorage.setItem(LocalStorageKey.TaskAutoReviewMode, "pr");
		localStorage.setItem(LocalStorageKey.TaskCreatePrimaryStartAction, "start_and_open");
		const refreshConfig = vi.fn();
		let latest: RuntimeTaskDefaults | null = null;

		await act(async () => {
			root.render(
				<HookHarness config={createConfig(null)} refreshConfig={refreshConfig} onSnapshot={(d) => (latest = d)} />,
			);
		});

		// The migrated values are visible immediately, before the refresh lands.
		expect(latest).toEqual(LEGACY_DEFAULTS);
		expect(saveRuntimeConfigMock).toHaveBeenCalledTimes(1);
		expect(saveRuntimeConfigMock).toHaveBeenCalledWith("project-1", { taskDefaults: LEGACY_DEFAULTS });
		expect(refreshConfig).toHaveBeenCalledTimes(1);

		// A refetch that still reports "unconfigured" must not seed again.
		await act(async () => {
			root.render(
				<HookHarness config={createConfig(null)} refreshConfig={refreshConfig} onSnapshot={(d) => (latest = d)} />,
			);
		});
		expect(saveRuntimeConfigMock).toHaveBeenCalledTimes(1);
	});

	it("does not write anything when the browser has no legacy values", async () => {
		let latest: RuntimeTaskDefaults | null = null;

		await act(async () => {
			root.render(
				<HookHarness config={createConfig(null)} refreshConfig={vi.fn()} onSnapshot={(d) => (latest = d)} />,
			);
		});

		expect(saveRuntimeConfigMock).not.toHaveBeenCalled();
		expect(latest).toEqual({
			autoReviewEnabled: false,
			autoReviewMode: "commit",
			startInPlanMode: false,
			primaryStartAction: "start",
			defaultBaseRef: null,
		});
	});

	it("waits for the config before deciding to migrate", async () => {
		localStorage.setItem(LocalStorageKey.TaskStartInPlanMode, "true");

		await act(async () => {
			root.render(<HookHarness config={null} refreshConfig={vi.fn()} onSnapshot={() => {}} />);
		});

		expect(saveRuntimeConfigMock).not.toHaveBeenCalled();
	});
});

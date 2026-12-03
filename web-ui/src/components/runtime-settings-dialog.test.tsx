import type { ReactNode } from "react";
import { act, createContext, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RuntimeSettingsDialog } from "@/components/runtime-settings-dialog";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { resetTerminalTypography } from "@/terminal/terminal-typography";

/*
 * Radix Select depends on pointer-capture APIs that jsdom lacks.
 * Replace it with a minimal native <select> so the theme-picker tests
 * can exercise onValueChange without fighting jsdom limitations.
 */
const RadixSelectCtx = createContext<{
	value: string;
	onValueChange: (v: string) => void;
}>({ value: "", onValueChange: () => {} });

vi.mock("@radix-ui/react-select", () => ({
	Root: ({
		value,
		onValueChange,
		children,
	}: {
		value: string;
		onValueChange: (v: string) => void;
		children: ReactNode;
	}) => {
		const open = false;
		return (
			<RadixSelectCtx.Provider value={{ value, onValueChange }}>
				<div data-radix-select-root="" data-state={open ? "open" : "closed"} data-open-setter={String(open)}>
					{typeof children === "function" ? null : children}
				</div>
			</RadixSelectCtx.Provider>
		);
	},
	Trigger: ({ children, ...props }: { children: ReactNode; "aria-label"?: string }) => {
		return (
			<button type="button" {...props} data-radix-select-trigger="">
				{children}
			</button>
		);
	},
	Value: ({ placeholder }: { placeholder?: string }) => {
		const ctx = useContext(RadixSelectCtx);
		return <span>{ctx.value || placeholder}</span>;
	},
	Icon: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	Portal: ({ children }: { children: ReactNode }) => <>{children}</>,
	Content: ({ children }: { children: ReactNode }) => <div data-radix-select-content="">{children}</div>,
	ScrollUpButton: () => null,
	ScrollDownButton: () => null,
	Viewport: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Group: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Label: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Separator: () => <hr />,
	Item: ({ value, children, ...rest }: { value: string; children: ReactNode }) => {
		const ctx = useContext(RadixSelectCtx);
		return (
			<button
				type="button"
				role="option"
				aria-label={value}
				data-radix-select-item=""
				onClick={() => ctx.onValueChange(value)}
				{...rest}
			>
				{children}
			</button>
		);
	},
	ItemText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	ItemIndicator: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

const resetLayoutCustomizationsMock = vi.hoisted(() => vi.fn());
const runtimeConfigSaveMock = vi.hoisted(() => vi.fn(async () => true));
const clineSetupSectionOnSavedRef = vi.hoisted(() => ({
	onSaved: null as null | (() => void),
}));

vi.mock("@runtime-agent-catalog", () => ({
	getRuntimeAgentCatalogEntry: vi.fn((agentId: string) => ({
		id: agentId,
		installUrl: null,
		autonomousArgs: [],
	})),
	getRuntimeLaunchSupportedAgentCatalog: vi.fn(() => [
		{ id: "cline", label: "Cline", binary: "cline" },
		{ id: "claude", label: "Claude Code", binary: "claude" },
	]),
}));

vi.mock("@runtime-shortcuts", () => ({
	areRuntimeProjectShortcutsEqual: vi.fn(() => true),
}));

vi.mock("@/components/shared/cline-setup-section", () => ({
	ClineSetupSection: ({ onSaved }: { onSaved?: () => void }) => {
		clineSetupSectionOnSavedRef.onSaved = onSaved ?? null;
		return null;
	},
}));

vi.mock("@/hooks/use-runtime-settings-cline-controller", () => ({
	useRuntimeSettingsClineController: () => ({
		currentProviderSettings: {
			providerId: "anthropic",
			modelId: "claude-3-7-sonnet",
			baseUrl: null,
			reasoningEffort: null,
			apiKeyConfigured: true,
			oauthProvider: null,
			oauthAccessTokenConfigured: false,
			oauthRefreshTokenConfigured: false,
			oauthAccountId: null,
			oauthExpiresAt: null,
		},
		hasUnsavedChanges: false,
		providerId: "anthropic",
		saveProviderSettings: vi.fn(async () => ({ ok: true })),
	}),
}));

vi.mock("@/hooks/use-runtime-settings-cline-mcp-controller", () => ({
	useRuntimeSettingsClineMcpController: () => ({
		hasUnsavedChanges: false,
		saveMcpSettings: vi.fn(async () => ({ ok: true })),
	}),
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutCustomizations: () => ({
		layoutResetNonce: 0,
		resetLayoutCustomizations: resetLayoutCustomizationsMock,
	}),
}));

vi.mock("@/runtime/use-runtime-config", () => ({
	useRuntimeConfig: (_open: boolean, _workspaceId: string | null, initialConfig?: RuntimeConfigResponse | null) => ({
		config: initialConfig ?? null,
		isLoading: false,
		isSaving: false,
		refresh: vi.fn(),
		save: runtimeConfigSaveMock,
	}),
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	openFileOnHost: vi.fn(async () => undefined),
}));

vi.mock("@/utils/notification-permission", () => ({
	getBrowserNotificationPermission: () => "unsupported",
	requestBrowserNotificationPermission: vi.fn(async () => "unsupported"),
}));

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function findButtonByAriaLabel(container: ParentNode, ariaLabel: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find(
		(button) => button.getAttribute("aria-label") === ariaLabel,
	) ?? null) as HTMLButtonElement | null;
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

const savedClineOauthConfig = {
	selectedAgentId: "cline",
	selectedShortcutLabel: null,
	agentAutonomousModeEnabled: true,
	agentCommandTimeoutSec: 300,
	readyForReviewNotificationsEnabled: false,
	effectiveCommand: "cline",
	detectedCommands: [],
	shortcuts: [],
	commitPromptTemplate: "",
	openPrPromptTemplate: "",
	commitPromptTemplateDefault: "",
	openPrPromptTemplateDefault: "",
	globalConfigPath: null,
	projectConfigPath: null,
	agents: [
		{
			id: "cline",
			label: "Cline",
			binary: "cline",
			command: "cline",
			installed: true,
		},
		{
			id: "claude",
			label: "Claude Code",
			binary: "claude",
			command: "claude",
			installed: true,
		},
	],
	clineProviderSettings: {
		providerId: null,
		modelId: "cline-sonnet",
		baseUrl: null,
		reasoningEffort: null,
		apiKeyConfigured: false,
		oauthProvider: "cline",
		oauthAccessTokenConfigured: true,
		oauthRefreshTokenConfigured: true,
		oauthAccountId: "acc-1",
		oauthExpiresAt: 1_800_000_000_000,
	},
} as unknown as RuntimeConfigResponse;

const savedProjectScopeConfig = {
	...savedClineOauthConfig,
	projectConfigPath: "/tmp/project/.cline/kanban/config.json",
	taskDefaults: {
		autoReviewEnabled: true,
		autoReviewMode: "pr",
		startInPlanMode: true,
		primaryStartAction: "start_and_open",
		defaultBaseRef: "release",
	},
} as unknown as RuntimeConfigResponse;

const savedAdvancedConfig = {
	...savedClineOauthConfig,
	agentPathPrepend: ["/opt/agent-tools/bin"],
	agentEnv: { HTTPS_PROXY: "http://proxy.internal:8080" },
	dependencyHandoffContextEnabled: false,
	clineContextCompaction: {
		enabled: true,
		strategy: "agentic",
		reserveTokens: null,
		preserveRecentTokens: null,
	},
} as unknown as RuntimeConfigResponse;

function findInputByAriaLabel(container: ParentNode, ariaLabel: string): HTMLInputElement | null {
	return (container.querySelector(`input[aria-label="${ariaLabel}"]`) ?? null) as HTMLInputElement | null;
}

function findSwitchByAriaLabel(container: ParentNode, ariaLabel: string): HTMLButtonElement | null {
	return (container.querySelector(`button[role="switch"][aria-label="${ariaLabel}"]`) ??
		null) as HTMLButtonElement | null;
}

describe("RuntimeSettingsDialog", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		resetLayoutCustomizationsMock.mockReset();
		runtimeConfigSaveMock.mockReset();
		runtimeConfigSaveMock.mockResolvedValue(true);
		clineSetupSectionOnSavedRef.onSaved = null;
		window.localStorage.clear();
		resetTerminalTypography();
		document.documentElement.removeAttribute("data-theme");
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
		document.body.innerHTML = "";
		window.localStorage.clear();
		document.documentElement.removeAttribute("data-theme");
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("does not render support actions inside settings", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findButtonByText(document.body, "Send feedback")).toBeNull();
		expect(findButtonByText(document.body, "Report issue")).toBeNull();
	});

	it("calls the layout reset callback when reset layout is clicked", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const resetButton = findButtonByText(document.body, "Reset layout");
		expect(resetButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			resetButton?.click();
		});

		expect(resetLayoutCustomizationsMock).toHaveBeenCalledTimes(1);
	});

	it("renders the terminal typography section and applies changes without marking the dialog dirty", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const fontSizeInput = document.querySelector<HTMLInputElement>("#terminal-font-size");
		expect(fontSizeInput).toBeInstanceOf(HTMLInputElement);
		expect(fontSizeInput?.value).toBe("13");
		expect(document.querySelector("#terminal-line-height")).toBeInstanceOf(HTMLInputElement);
		expect(document.querySelector("#terminal-letter-spacing")).toBeInstanceOf(HTMLInputElement);

		await act(async () => {
			setInputValue(fontSizeInput as HTMLInputElement, "16");
		});

		expect(window.localStorage.getItem(LocalStorageKey.TerminalFontSize)).toBe("16");
		// Typography is a per-browser view preference, so it is not part of the
		// runtime config the Save button persists.
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);
	});

	it("enables save on theme change and reverts preview on cancel", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const saveButton = findButtonByText(document.body, "Save");
		const cancelButton = findButtonByText(document.body, "Cancel");
		const themeSelectTrigger = findButtonByAriaLabel(document.body, "Theme");

		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(cancelButton).toBeInstanceOf(HTMLButtonElement);
		expect(themeSelectTrigger).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(true);
		expect(themeSelectTrigger?.className).toContain("cursor-pointer");
		expect(themeSelectTrigger?.parentElement?.parentElement?.className).toContain("w-1/2");

		// The mock Radix Select renders items as buttons with role="option".
		// Click the Graphite option to trigger onValueChange.
		const graphiteOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
			el.textContent?.includes("Graphite"),
		) as HTMLElement | undefined;
		expect(graphiteOption).toBeTruthy();
		await act(async () => {
			graphiteOption?.click();
		});

		expect(document.documentElement.getAttribute("data-theme")).toBe("graphite");
		expect(saveButton?.disabled).toBe(false);
		expect(window.localStorage.getItem("kanban.theme")).toBeNull();

		await act(async () => {
			cancelButton?.click();
		});

		expect(handleOpenChange).toHaveBeenCalledWith(false);
		expect(window.localStorage.getItem("kanban.theme")).toBeNull();
		expect(document.documentElement.getAttribute("data-theme")).toBeNull();
	});

	it("persists theme selection only after clicking save", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const saveButton = findButtonByText(document.body, "Save");

		expect(saveButton).toBeInstanceOf(HTMLButtonElement);

		// Click the Graphite option to trigger onValueChange.
		const graphiteOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
			el.textContent?.includes("Graphite"),
		) as HTMLElement | undefined;
		expect(graphiteOption).toBeTruthy();
		await act(async () => {
			graphiteOption?.click();
		});

		expect(window.localStorage.getItem("kanban.theme")).toBeNull();

		await act(async () => {
			saveButton?.click();
		});

		expect(handleOpenChange).toHaveBeenCalledWith(false);
		expect(window.localStorage.getItem("kanban.theme")).toBe("graphite");
		expect(document.documentElement.getAttribute("data-theme")).toBe("graphite");
	});

	it("surfaces and saves the native agent command timeout", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const timeoutInput = document.getElementById("runtime-settings-command-timeout") as HTMLInputElement | null;
		expect(timeoutInput).toBeInstanceOf(HTMLInputElement);
		expect(timeoutInput?.value).toBe("300");

		await act(async () => {
			if (timeoutInput) {
				setInputValue(timeoutInput, "900");
			}
		});

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(false);

		await act(async () => {
			saveButton?.click();
		});

		expect(runtimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				agentCommandTimeoutSec: 900,
			}),
		);
	});

	it("surfaces and saves the native agent context compaction toggle", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const compactionSwitch = document.querySelector(
			'button[role="switch"][aria-label="Compact conversation context"]',
		) as HTMLButtonElement | null;
		expect(compactionSwitch).toBeInstanceOf(HTMLButtonElement);
		// The fixture predates the setting, so the runtime default (enabled) applies.
		expect(compactionSwitch?.getAttribute("aria-checked")).toBe("true");

		await act(async () => {
			compactionSwitch?.click();
		});
		expect(compactionSwitch?.getAttribute("aria-checked")).toBe("false");

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton?.disabled).toBe(false);

		await act(async () => {
			saveButton?.click();
		});

		// Token budgets round-trip as their "no override" state, so an untouched
		// budget never materializes as an explicit value.
		expect(runtimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				clineContextCompaction: { enabled: false, reserveTokens: null, preserveRecentTokens: null },
			}),
		);
	});

	it("reflects a disabled persisted context compaction preference", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={
						{
							...savedClineOauthConfig,
							clineContextCompaction: {
								enabled: false,
								strategy: "agentic",
								reserveTokens: null,
								preserveRecentTokens: null,
							},
						} as RuntimeConfigResponse
					}
					onOpenChange={() => {}}
				/>,
			);
		});

		const compactionSwitch = document.querySelector(
			'button[role="switch"][aria-label="Compact conversation context"]',
		) as HTMLButtonElement | null;
		expect(compactionSwitch).toBeInstanceOf(HTMLButtonElement);
		expect(compactionSwitch?.getAttribute("aria-checked")).toBe("false");
	});

	it("forwards cline setup saves to the dialog onSaved callback", async () => {
		const handleSaved = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
					onSaved={handleSaved}
				/>,
			);
		});

		expect(clineSetupSectionOnSavedRef.onSaved).toBeTypeOf("function");

		await act(async () => {
			clineSetupSectionOnSavedRef.onSaved?.();
		});

		expect(handleSaved).toHaveBeenCalledTimes(1);
	});

	it("renders the advanced section and saves PATH additions, masked env values, and the handoff toggle", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedAdvancedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findButtonByText(document.body, "Advanced")).toBeInstanceOf(HTMLButtonElement);
		expect(findInputByAriaLabel(document.body, "PATH entry 1")?.value).toBe("/opt/agent-tools/bin");

		// Env values may be secrets, so they start masked and only reveal on request.
		expect(findInputByAriaLabel(document.body, "Environment variable 1 value")?.type).toBe("password");
		expect(findInputByAriaLabel(document.body, "Environment variable 1 value")?.value).toBe(
			"http://proxy.internal:8080",
		);
		await act(async () => {
			findButtonByAriaLabel(document.body, "Reveal value for environment variable 1")?.click();
		});
		expect(findInputByAriaLabel(document.body, "Environment variable 1 value")?.type).toBe("text");

		const handoffSwitch = findSwitchByAriaLabel(document.body, "Send handoff context to linked tasks");
		expect(handoffSwitch).toBeInstanceOf(HTMLButtonElement);
		expect(handoffSwitch?.getAttribute("aria-checked")).toBe("false");

		await act(async () => {
			findButtonByText(document.body, "Add directory")?.click();
		});
		await act(async () => {
			const addedPathInput = findInputByAriaLabel(document.body, "PATH entry 2");
			if (addedPathInput) {
				setInputValue(addedPathInput, "/usr/local/bin");
			}
		});
		// Reordering must change the order that is persisted, not just the display.
		await act(async () => {
			findButtonByAriaLabel(document.body, "Move PATH entry 2 up")?.click();
		});
		expect(findInputByAriaLabel(document.body, "PATH entry 1")?.value).toBe("/usr/local/bin");

		await act(async () => {
			findButtonByText(document.body, "Add variable")?.click();
		});
		await act(async () => {
			const addedEnvName = findInputByAriaLabel(document.body, "Environment variable 2 name");
			if (addedEnvName) {
				setInputValue(addedEnvName, "NODE_EXTRA_CA_CERTS");
			}
		});
		await act(async () => {
			const addedEnvValue = findInputByAriaLabel(document.body, "Environment variable 2 value");
			if (addedEnvValue) {
				setInputValue(addedEnvValue, "~/ca.pem");
			}
		});

		await act(async () => {
			findSwitchByAriaLabel(document.body, "Send handoff context to linked tasks")?.click();
		});

		const reserveInput = document.getElementById("runtime-settings-compaction-reserve-tokens");
		expect(reserveInput).toBeInstanceOf(HTMLInputElement);
		await act(async () => {
			if (reserveInput) {
				setInputValue(reserveInput as HTMLInputElement, "60000");
			}
		});

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton?.disabled).toBe(false);
		await act(async () => {
			saveButton?.click();
		});

		expect(runtimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				agentPathPrepend: ["/usr/local/bin", "/opt/agent-tools/bin"],
				agentEnv: {
					HTTPS_PROXY: "http://proxy.internal:8080",
					NODE_EXTRA_CA_CERTS: "~/ca.pem",
				},
				dependencyHandoffContextEnabled: true,
				clineContextCompaction: {
					enabled: true,
					reserveTokens: 60000,
					preserveRecentTokens: null,
				},
			}),
		);
	});

	it("renders and saves the project's new-task defaults", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedProjectScopeConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findButtonByText(document.body, "Project")).toBeInstanceOf(HTMLButtonElement);
		const planModeSwitch = findSwitchByAriaLabel(document.body, "Start new tasks in plan mode");
		expect(planModeSwitch?.getAttribute("aria-checked")).toBe("true");
		const baseRefInput = document.getElementById("runtime-settings-task-default-base-ref");
		expect(baseRefInput).toBeInstanceOf(HTMLInputElement);
		expect((baseRefInput as HTMLInputElement).value).toBe("release");

		// Touching a control marks the dialog dirty; nothing is saved before Save.
		await act(async () => {
			planModeSwitch?.click();
		});
		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton?.disabled).toBe(false);
		expect(runtimeConfigSaveMock).not.toHaveBeenCalled();

		await act(async () => {
			saveButton?.click();
		});

		expect(runtimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				taskDefaults: {
					autoReviewEnabled: true,
					autoReviewMode: "pr",
					startInPlanMode: false,
					primaryStartAction: "start_and_open",
					defaultBaseRef: "release",
				},
			}),
		);
	});

	it("does not send task defaults from the global scope", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={null}
					initialConfig={{ ...savedClineOauthConfig, projectConfigPath: null }}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findSwitchByAriaLabel(document.body, "Start new tasks in plan mode")?.disabled).toBe(true);
		expect(document.body.textContent).toContain("Select a project to configure its new-task defaults.");

		// Make the dialog dirty through a global-scope setting instead.
		await act(async () => {
			findSwitchByAriaLabel(document.body, "Send handoff context to linked tasks")?.click();
		});
		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton?.disabled).toBe(false);
		await act(async () => {
			saveButton?.click();
		});

		const saveCalls = runtimeConfigSaveMock.mock.calls as unknown as Array<[Record<string, unknown> | undefined]>;
		const savedPayload = saveCalls[0]?.[0];
		expect(savedPayload).toBeDefined();
		expect(Object.hasOwn(savedPayload ?? {}, "taskDefaults")).toBe(false);
	});

	it("persists a cleared compaction budget as null rather than zero", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={
						{
							...savedAdvancedConfig,
							clineContextCompaction: {
								enabled: true,
								strategy: "agentic",
								reserveTokens: 60_000,
								preserveRecentTokens: 8_000,
							},
						} as RuntimeConfigResponse
					}
					onOpenChange={() => {}}
				/>,
			);
		});

		const reserveInput = document.getElementById("runtime-settings-compaction-reserve-tokens") as HTMLInputElement;
		const preserveInput = document.getElementById(
			"runtime-settings-compaction-preserve-recent-tokens",
		) as HTMLInputElement;
		expect(reserveInput?.value).toBe("60000");
		expect(preserveInput?.value).toBe("8000");
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);

		await act(async () => {
			setInputValue(reserveInput, "");
			setInputValue(preserveInput, "");
		});

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton?.disabled).toBe(false);
		await act(async () => {
			saveButton?.click();
		});

		expect(runtimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				clineContextCompaction: { enabled: true, reserveTokens: null, preserveRecentTokens: null },
			}),
		);
	});

	it("blocks saving duplicate agent env keys", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedAdvancedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await act(async () => {
			findButtonByText(document.body, "Add variable")?.click();
		});
		await act(async () => {
			const duplicateNameInput = findInputByAriaLabel(document.body, "Environment variable 2 name");
			if (duplicateNameInput) {
				setInputValue(duplicateNameInput, "HTTPS_PROXY");
			}
		});

		expect(document.body.textContent).toContain("is defined more than once");

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton?.disabled).toBe(false);
		await act(async () => {
			saveButton?.click();
		});

		expect(runtimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain('Environment variable "HTTPS_PROXY" is defined more than once');
	});

	it("names the file each setting lives in", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={
						{
							...savedProjectScopeConfig,
							projectPolicyConfigPath: "/tmp/project/kanban.project.json",
							taskDefaultsSource: "policy",
							worktreeSetupSource: "local",
							globalConfigPath: "/home/dev/.cline/kanban/config.json",
						} as RuntimeConfigResponse
					}
					onOpenChange={() => {}}
				/>,
			);
		});

		// Local runtime state vs tracked policy are named separately.
		expect(document.body.textContent).toContain("/tmp/project/.cline/kanban/config.json");
		expect(document.body.textContent).toContain("/tmp/project/kanban.project.json");

		// A policy-provided value says so, instead of pretending it is local state.
		const taskDefaultsHint = document.body.querySelector('[data-testid="task-defaults-source-hint"]');
		expect(taskDefaultsHint?.textContent).toContain("shared policy");
		const worktreeSetupHint = document.body.querySelector('[data-testid="worktree-setup-source-hint"]');
		expect(worktreeSetupHint?.textContent).toContain("local override");

		// Webhooks are instance-wide and their secrets are stored in plaintext.
		const webhookWarning = document.body.querySelector('[data-testid="webhook-storage-warning"]');
		expect(webhookWarning?.textContent).toContain("plaintext");
		// `formatPathForDisplay` shortens the home directory, so the global path
		// renders as `~/...` no matter where the test runs.
		expect(document.body.textContent).toContain("~/.cline/kanban/config.json");

		// Shortcuts are local conveniences, never policy.
		const shortcutsHint = document.body.querySelector('[data-testid="shortcuts-storage-hint"]');
		expect(shortcutsHint?.textContent).toContain("local config");
	});
});

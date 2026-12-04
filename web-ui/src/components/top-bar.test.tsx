import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TopBar } from "@/components/top-bar";
import { TooltipProvider } from "@/components/ui/tooltip";

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function createTitlebarAreaRect(): DOMRect {
	return {
		x: 0,
		y: 0,
		width: 1280,
		height: 40,
		top: 0,
		left: 0,
		right: 1280,
		bottom: 40,
		toJSON: () => ({}),
	} as DOMRect;
}

function installWindowControlsOverlay(visible: boolean): void {
	Object.defineProperty(navigator, "windowControlsOverlay", {
		configurable: true,
		value: Object.assign(new EventTarget(), {
			visible,
			getTitlebarAreaRect: () => createTitlebarAreaRect(),
		}),
	});
}

function clearWindowControlsOverlay(): void {
	Reflect.deleteProperty(navigator, "windowControlsOverlay");
}

async function renderTopBar(root: Root): Promise<void> {
	await act(async () => {
		root.render(
			<TopBar
				openTargetOptions={[]}
				selectedOpenTargetId="vscode"
				onSelectOpenTarget={() => {}}
				onOpenWorkspace={() => {}}
				canOpenWorkspace={false}
				isOpeningWorkspace={false}
			/>,
		);
	});
}

describe("TopBar", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		clearWindowControlsOverlay();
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
		clearWindowControlsOverlay();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("opens first-shortcut dialog from Run and saves when command is provided", async () => {
		const onCreateFirstShortcut = vi.fn(async () => ({ ok: true }));
		const onRunShortcut = vi.fn();

		await act(async () => {
			root.render(
				<TopBar
					openTargetOptions={[]}
					selectedOpenTargetId="vscode"
					onSelectOpenTarget={() => {}}
					onOpenWorkspace={() => {}}
					canOpenWorkspace={false}
					isOpeningWorkspace={false}
					shortcuts={[]}
					onRunShortcut={onRunShortcut}
					onCreateFirstShortcut={onCreateFirstShortcut}
				/>,
			);
		});

		const runButton = findButtonByText(container, "Run");
		expect(runButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			runButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runButton?.click();
		});

		expect(document.body.textContent).toContain("Set up your first script shortcut");

		const commandInput = Array.from(document.body.querySelectorAll("input")).find(
			(input) => input.placeholder === "npm run dev",
		) as HTMLInputElement | undefined;
		expect(commandInput).toBeDefined();
		expect(commandInput?.value).toBe("");

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(true);

		await act(async () => {
			if (!commandInput) {
				return;
			}
			setInputValue(commandInput, "pnpm dev");
		});
		expect(saveButton?.disabled).toBe(false);

		await act(async () => {
			saveButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			saveButton?.click();
		});

		expect(onCreateFirstShortcut).toHaveBeenCalledWith({
			label: "Run",
			command: "pnpm dev",
			icon: "play",
		});
		expect(onRunShortcut).not.toHaveBeenCalled();
	});

	it("opens settings when the runtime hint is clicked", async () => {
		const onOpenSettings = vi.fn();

		await act(async () => {
			root.render(
				<TopBar
					openTargetOptions={[]}
					selectedOpenTargetId="vscode"
					onSelectOpenTarget={() => {}}
					onOpenWorkspace={() => {}}
					canOpenWorkspace={false}
					isOpeningWorkspace={false}
					runtimeHint="No agent configured"
					onOpenSettings={onOpenSettings}
				/>,
			);
		});

		const runtimeHintButton = findButtonByText(container, "No agent configured");
		expect(runtimeHintButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			runtimeHintButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runtimeHintButton?.click();
		});

		expect(onOpenSettings).toHaveBeenCalledTimes(1);
	});

	it("opens the Kanban agent from the top bar", async () => {
		const onOpenKanbanAgent = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						onOpenKanbanAgent={onOpenKanbanAgent}
					/>
				</TooltipProvider>,
			);
		});

		const agentButton = container.querySelector('[data-testid="open-kanban-agent-button"]');
		expect(agentButton).toBeInstanceOf(HTMLButtonElement);
		expect(agentButton?.getAttribute("aria-label")).toBe("Open Kanban agent");

		await act(async () => {
			(agentButton as HTMLButtonElement).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			(agentButton as HTMLButtonElement).click();
		});

		expect(onOpenKanbanAgent).toHaveBeenCalledTimes(1);
	});

	describe("window controls overlay marker", () => {
		it("leaves the marker off when the browser has no overlay API", async () => {
			await renderTopBar(root);

			// No attribute means the (display-mode: window-controls-overlay)
			// media query alone decides, which is the pre-existing behaviour on
			// Firefox, Safari and every normal browser tab.
			expect(container.querySelector(".kb-top-bar")?.hasAttribute("data-wco-overlay")).toBe(false);
		});

		it("marks the bar visible while the OS window controls overlay is shown", async () => {
			installWindowControlsOverlay(true);

			await renderTopBar(root);

			// `visible` is what the drag region keys on in globals.css.
			expect(container.querySelector(".kb-top-bar")?.getAttribute("data-wco-overlay")).toBe("visible");
		});

		it("marks the bar hidden when the overlay reports it is no longer shown", async () => {
			installWindowControlsOverlay(false);

			await renderTopBar(root);

			// A drag region must never survive the overlay going away: every
			// control inside it would stop receiving clicks.
			expect(container.querySelector(".kb-top-bar")?.getAttribute("data-wco-overlay")).toBe("hidden");
		});
	});
});

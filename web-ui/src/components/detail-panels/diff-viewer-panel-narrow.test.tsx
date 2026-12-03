import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DiffViewerPanel } from "@/components/detail-panels/diff-viewer-panel";
import type { RuntimeWorkspaceFileChange } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@/utils/react-use";

vi.mock("react-hotkeys-hook", () => ({
	useHotkeys: () => {},
}));

const WORKSPACE_FILES: RuntimeWorkspaceFileChange[] = [
	{
		path: "src/a.ts",
		status: "modified",
		additions: 1,
		deletions: 0,
		oldText: "const a = 1;\n",
		newText: "const a = 2;\n",
	},
	{
		path: "src/b.ts",
		status: "modified",
		additions: 1,
		deletions: 0,
		oldText: "const b = 1;\n",
		newText: "const b = 2;\n",
	},
];

function stubViewport(isNarrow: boolean): void {
	vi.spyOn(window, "matchMedia").mockImplementation(
		(query: string) =>
			({
				matches: isNarrow && query === MOBILE_VIEWPORT_MEDIA_QUERY,
				media: query,
				onchange: null,
				addListener: vi.fn(),
				removeListener: vi.fn(),
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				dispatchEvent: vi.fn(() => false),
			}) as unknown as MediaQueryList,
	);
}

describe("DiffViewerPanel narrow viewport", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		localStorage.clear();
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
		vi.restoreAllMocks();
		localStorage.clear();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderPanel({
		selectedPath,
		onSelectedPathChange = () => {},
		workspaceFiles = WORKSPACE_FILES,
	}: {
		selectedPath: string | null;
		onSelectedPathChange?: (path: string) => void;
		workspaceFiles?: RuntimeWorkspaceFileChange[];
	}): Promise<void> {
		await act(async () => {
			root.render(
				<DiffViewerPanel
					workspaceFiles={workspaceFiles}
					selectedPath={selectedPath}
					onSelectedPathChange={onSelectedPathChange}
					comments={new Map()}
					onCommentsChange={() => {}}
				/>,
			);
		});
	}

	function queryButton(ariaLabel: string): HTMLButtonElement | null {
		return container.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
	}

	it("renders one file with a sticky header on narrow viewports", async () => {
		stubViewport(true);
		await renderPanel({ selectedPath: "src/a.ts" });

		expect(container.querySelectorAll("section")).toHaveLength(1);
		expect(container.querySelector(".kb-diff-mobile-header")).toBeInstanceOf(HTMLDivElement);
		expect(container.textContent).toContain("const a = 2;");
		expect(container.textContent).not.toContain("const b = 2;");
	});

	it("keeps the full list layout on wide viewports", async () => {
		stubViewport(false);
		await renderPanel({ selectedPath: "src/a.ts" });

		expect(container.querySelectorAll("section")).toHaveLength(2);
		expect(container.querySelector(".kb-diff-mobile-header")).toBeNull();
	});

	it("moves between files and disables navigation at the ends", async () => {
		stubViewport(true);
		const onSelectedPathChange = vi.fn();
		await renderPanel({ selectedPath: "src/a.ts", onSelectedPathChange });

		expect(queryButton("Previous file")?.disabled).toBe(true);
		expect(queryButton("Next file")?.disabled).toBe(false);

		await act(async () => {
			queryButton("Next file")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(onSelectedPathChange).toHaveBeenLastCalledWith("src/b.ts");

		await renderPanel({ selectedPath: "src/b.ts", onSelectedPathChange });
		expect(queryButton("Next file")?.disabled).toBe(true);
		expect(queryButton("Previous file")?.disabled).toBe(false);

		await act(async () => {
			queryButton("Previous file")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(onSelectedPathChange).toHaveBeenLastCalledWith("src/a.ts");
	});

	it("resets to the first file when the diff changes underneath the selection", async () => {
		stubViewport(true);
		const onSelectedPathChange = vi.fn();
		await renderPanel({ selectedPath: "src/b.ts", onSelectedPathChange });
		expect(onSelectedPathChange).not.toHaveBeenCalled();

		await renderPanel({
			selectedPath: "src/b.ts",
			onSelectedPathChange,
			workspaceFiles: [{ ...WORKSPACE_FILES[0]! }],
		});

		expect(onSelectedPathChange).toHaveBeenCalledWith("src/a.ts");
		expect(container.textContent).toContain("const a = 2;");
	});

	it("persists a split-view override instead of forcing unified mode", async () => {
		stubViewport(true);
		await renderPanel({ selectedPath: "src/a.ts" });

		expect(container.querySelector(".kb-diff-split-grid-row")).toBeNull();
		expect(localStorage.getItem(LocalStorageKey.DiffViewMode)).toBe("unified");

		const splitToggle = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Split",
		);
		expect(splitToggle).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			splitToggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		expect(localStorage.getItem(LocalStorageKey.DiffViewMode)).toBe("split");
		expect(container.querySelector(".kb-diff-split-grid-row")).toBeInstanceOf(HTMLDivElement);

		await act(async () => {
			root.unmount();
		});
		root = createRoot(container);
		await renderPanel({ selectedPath: "src/a.ts" });

		expect(container.querySelector(".kb-diff-split-grid-row")).toBeInstanceOf(HTMLDivElement);
	});

	it("opens the changed-file list in a bottom sheet and switches files", async () => {
		stubViewport(true);
		const onSelectedPathChange = vi.fn();
		await renderPanel({ selectedPath: "src/a.ts", onSelectedPathChange });

		const fileListButton = queryButton("Show changed files");
		expect(fileListButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			fileListButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog).toBeInstanceOf(HTMLElement);
		const targetRow = Array.from(dialog?.querySelectorAll("button") ?? []).find((button) =>
			button.textContent?.includes("src/b.ts"),
		);
		expect(targetRow).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			targetRow?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		expect(onSelectedPathChange).toHaveBeenLastCalledWith("src/b.ts");
	});
});

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchFinishedTranscriptPreviewMock = vi.fn();
const clearFinishedTaskHistoryMock = vi.fn();

vi.mock("@/runtime/runtime-config-query", () => ({
	fetchFinishedTranscriptPreview: (...args: unknown[]) => fetchFinishedTranscriptPreviewMock(...args),
	clearFinishedTaskHistory: (...args: unknown[]) => clearFinishedTaskHistoryMock(...args),
}));

import { ClearFinishedTaskHistorySection } from "@/components/clear-finished-task-history-section";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderSection(): void {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	act(() => {
		root?.render(<ClearFinishedTaskHistorySection workspaceId="kanban" disabled={false} />);
	});
}

function findButton(label: string): HTMLButtonElement {
	for (const button of document.querySelectorAll("button") ?? []) {
		if (button.textContent?.trim() === label) {
			return button;
		}
	}
	throw new Error(`Expected a button labelled "${label}".`);
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
	});
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	fetchFinishedTranscriptPreviewMock.mockReset();
	clearFinishedTaskHistoryMock.mockReset();
});

afterEach(() => {
	act(() => {
		root?.unmount();
	});
	container?.remove();
	container = null;
	root = null;
});

describe("ClearFinishedTaskHistorySection", () => {
	it("previews the count and only deletes after confirmation", async () => {
		fetchFinishedTranscriptPreviewMock.mockResolvedValue({
			taskCount: 4,
			sessionCount: 6,
			totalBytes: 3 * 1024 * 1024,
		});
		clearFinishedTaskHistoryMock.mockResolvedValue({
			ok: true,
			removedSessionCount: 6,
			removedTaskCount: 4,
			reclaimedBytes: 3 * 1024 * 1024,
		});

		renderSection();
		act(() => {
			findButton("Clear finished task history").click();
		});
		await flush();

		expect(fetchFinishedTranscriptPreviewMock).toHaveBeenCalledTimes(1);
		// The confirmation states the real counts before anything is deleted.
		expect(document.body.textContent).toContain("This deletes 6 transcripts (3.0 MB)");
		expect(document.body.textContent).toContain("4 finished tasks");
		// Nothing is deleted by opening the dialog.
		expect(clearFinishedTaskHistoryMock).not.toHaveBeenCalled();

		act(() => {
			findButton("Clear finished history").click();
		});
		await flush();

		expect(clearFinishedTaskHistoryMock).toHaveBeenCalledTimes(1);
		expect(clearFinishedTaskHistoryMock).toHaveBeenCalledWith("kanban");
	});
});

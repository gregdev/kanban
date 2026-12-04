import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	type TitlebarAreaRect,
	useWindowControlsOverlay,
	type WindowControlsOverlayApi,
	type WindowControlsOverlayState,
} from "@/hooks/use-window-controls-overlay";

function createTitlebarAreaRect({ x, y, width, height }: TitlebarAreaRect): DOMRect {
	return {
		x,
		y,
		width,
		height,
		top: y,
		left: x,
		right: x + width,
		bottom: y + height,
		toJSON: () => ({}),
	} as DOMRect;
}

function createState(visible: boolean, rect: TitlebarAreaRect): WindowControlsOverlayState {
	return { isSupported: true, visible, titlebarAreaRect: rect };
}

/** Minimal stand-in for Chromium's `navigator.windowControlsOverlay`. */
class FakeWindowControlsOverlay extends EventTarget implements WindowControlsOverlayApi {
	visible: boolean;
	private titlebarAreaRect: DOMRect;

	constructor({ visible, rect }: { visible: boolean; rect: TitlebarAreaRect }) {
		super();
		this.visible = visible;
		this.titlebarAreaRect = createTitlebarAreaRect(rect);
	}

	getTitlebarAreaRect(): DOMRect {
		return this.titlebarAreaRect;
	}

	/** Mimics the browser resizing or moving the reserved strip. */
	emitGeometryChange({ visible, rect }: { visible?: boolean; rect?: TitlebarAreaRect } = {}): void {
		if (visible !== undefined) {
			this.visible = visible;
		}
		if (rect) {
			this.titlebarAreaRect = createTitlebarAreaRect(rect);
		}
		this.dispatchEvent(new Event("geometrychange"));
	}
}

function installWindowControlsOverlay(overlay: unknown): void {
	Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay });
}

function clearWindowControlsOverlay(): void {
	Reflect.deleteProperty(navigator, "windowControlsOverlay");
}

function OverlayProbe({ onState }: { onState?: (state: WindowControlsOverlayState) => void }): React.ReactElement {
	const overlay = useWindowControlsOverlay();

	useEffect(() => {
		onState?.(overlay);
	}, [onState, overlay]);

	const rect = overlay.titlebarAreaRect;
	return (
		<div
			data-testid="overlay-probe"
			data-supported={String(overlay.isSupported)}
			data-visible={String(overlay.visible)}
			data-rect={rect ? `${rect.x},${rect.y},${rect.width},${rect.height}` : "none"}
		/>
	);
}

interface ProbeSnapshot {
	readonly supported: boolean;
	readonly visible: boolean;
	readonly rect: string;
}

function readProbe(container: HTMLElement): ProbeSnapshot {
	const probe = container.querySelector('[data-testid="overlay-probe"]');
	if (!probe) {
		throw new Error("Expected the overlay probe to be rendered.");
	}
	return {
		supported: probe.getAttribute("data-supported") === "true",
		visible: probe.getAttribute("data-visible") === "true",
		rect: probe.getAttribute("data-rect") ?? "",
	};
}

describe("useWindowControlsOverlay", () => {
	let container: HTMLDivElement;
	let root: Root | null;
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
		if (root) {
			const mountedRoot = root;
			act(() => {
				mountedRoot.unmount();
			});
			root = null;
		}
		container.remove();
		clearWindowControlsOverlay();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("stays inert on browsers without the API", async () => {
		await act(async () => {
			root?.render(<OverlayProbe />);
		});

		expect(readProbe(container)).toEqual({ supported: false, visible: false, rect: "none" });
	});

	it("treats a partially implemented API object as unsupported", async () => {
		installWindowControlsOverlay({ visible: true });

		await act(async () => {
			root?.render(<OverlayProbe />);
		});

		expect(readProbe(container)).toEqual({ supported: false, visible: false, rect: "none" });
	});

	it("reports the visible flag and the reserved titlebar rect", async () => {
		installWindowControlsOverlay(
			new FakeWindowControlsOverlay({ visible: true, rect: { x: 0, y: 0, width: 1280, height: 40 } }),
		);

		await act(async () => {
			root?.render(<OverlayProbe />);
		});

		expect(readProbe(container)).toEqual({ supported: true, visible: true, rect: "0,0,1280,40" });
	});

	it("follows visibility and geometry changes from the geometrychange event", async () => {
		const overlay = new FakeWindowControlsOverlay({
			visible: true,
			rect: { x: 0, y: 0, width: 1280, height: 40 },
		});
		installWindowControlsOverlay(overlay);

		await act(async () => {
			root?.render(<OverlayProbe />);
		});

		// The cluster grows when the snap-layout affordance shows, which is the
		// case a hardcoded offset would get wrong.
		await act(async () => {
			overlay.emitGeometryChange({ rect: { x: 0, y: 0, width: 620, height: 40 } });
		});
		expect(readProbe(container)).toEqual({ supported: true, visible: true, rect: "0,0,620,40" });

		await act(async () => {
			overlay.emitGeometryChange({ visible: false, rect: { x: 0, y: 0, width: 1280, height: 0 } });
		});
		expect(readProbe(container)).toEqual({ supported: true, visible: false, rect: "0,0,1280,0" });
	});

	it("keeps the same state object when a geometrychange reports identical geometry", async () => {
		const overlay = new FakeWindowControlsOverlay({
			visible: true,
			rect: { x: 0, y: 0, width: 1280, height: 40 },
		});
		installWindowControlsOverlay(overlay);
		const states: WindowControlsOverlayState[] = [];
		const handleState = (state: WindowControlsOverlayState) => {
			states.push(state);
		};

		await act(async () => {
			root?.render(<OverlayProbe onState={handleState} />);
		});
		const committedCount = states.length;
		const firstState = states[states.length - 1];

		await act(async () => {
			overlay.emitGeometryChange({ rect: { x: 0, y: 0, width: 1280, height: 40 } });
		});
		expect(states.length).toBe(committedCount);
		expect(states[states.length - 1]).toBe(firstState);

		await act(async () => {
			overlay.emitGeometryChange({ rect: { x: 0, y: 0, width: 900, height: 40 } });
		});
		expect(states.length).toBe(committedCount + 1);
		expect(states[states.length - 1]).toEqual(createState(true, { x: 0, y: 0, width: 900, height: 40 }));
	});

	it("unsubscribes from geometrychange on unmount", async () => {
		const overlay = new FakeWindowControlsOverlay({
			visible: true,
			rect: { x: 0, y: 0, width: 1280, height: 40 },
		});
		installWindowControlsOverlay(overlay);
		const removeListenerSpy = vi.spyOn(overlay, "removeEventListener");

		await act(async () => {
			root?.render(<OverlayProbe />);
		});
		expect(removeListenerSpy).not.toHaveBeenCalled();

		const mountedRoot = root;
		act(() => {
			mountedRoot?.unmount();
		});
		root = null;

		expect(removeListenerSpy).toHaveBeenCalledWith("geometrychange", expect.any(Function));
	});
});

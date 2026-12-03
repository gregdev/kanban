import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getTerminalTypography,
	TERMINAL_FONT_SIZE_MAX,
	TERMINAL_FONT_SIZE_MIN,
	subscribeTerminalTypography,
} from "@/terminal/terminal-typography";
import { useTerminalPinchZoom } from "@/terminal/use-terminal-pinch-zoom";

function PinchHarness(): React.ReactElement {
	const containerRef = useRef<HTMLDivElement>(null);
	useTerminalPinchZoom(containerRef);
	return <div ref={containerRef} data-testid="pinch-target" />;
}

interface TouchPoint {
	clientX: number;
	clientY: number;
}

function dispatchTouch(element: HTMLElement, type: string, points: TouchPoint[]): Event {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "touches", {
		value: points.map((point, index) => ({
			identifier: index,
			clientX: point.clientX,
			clientY: point.clientY,
			pageX: point.clientX,
			pageY: point.clientY,
			screenX: point.clientX,
			screenY: point.clientY,
			target: element,
		})),
	});
	element.dispatchEvent(event);
	return event;
}

describe("useTerminalPinchZoom", () => {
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
		container.remove();
		localStorage.clear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderHarness(): Promise<HTMLElement> {
		await act(async () => {
			root.render(<PinchHarness />);
		});
		const target = container.querySelector<HTMLElement>("[data-testid='pinch-target']");
		if (!target) {
			throw new Error("Expected the pinch target to be rendered.");
		}
		return target;
	}

	it("claims the gesture with touch-action while mounted", async () => {
		const target = await renderHarness();
		expect(target.style.touchAction).toBe("pan-x pan-y");
	});

	it("writes clamped font sizes into the typography store and notifies its subscribers", async () => {
		const target = await renderHarness();
		const listener = vi.fn();
		const unsubscribe = subscribeTerminalTypography(listener);

		act(() => {
			dispatchTouch(target, "touchstart", [
				{ clientX: 0, clientY: 0 },
				{ clientX: 100, clientY: 0 },
			]);
		});
		act(() => {
			dispatchTouch(target, "touchmove", [
				{ clientX: 0, clientY: 0 },
				{ clientX: 200, clientY: 0 },
			]);
		});

		expect(getTerminalTypography().fontSize).toBe(TERMINAL_FONT_SIZE_MAX);
		expect(listener).toHaveBeenCalled();

		act(() => {
			dispatchTouch(target, "touchend", [{ clientX: 0, clientY: 0 }]);
		});
		act(() => {
			dispatchTouch(target, "touchstart", [
				{ clientX: 0, clientY: 0 },
				{ clientX: 200, clientY: 0 },
			]);
		});
		act(() => {
			dispatchTouch(target, "touchmove", [
				{ clientX: 0, clientY: 0 },
				{ clientX: 10, clientY: 0 },
			]);
		});

		expect(getTerminalTypography().fontSize).toBe(TERMINAL_FONT_SIZE_MIN);
		expect(localStorage.getItem("kanban.terminal-font-size")).toBe(String(TERMINAL_FONT_SIZE_MIN));

		unsubscribe();
	});

	it("leaves one-finger scrolling native", async () => {
		const target = await renderHarness();

		act(() => {
			dispatchTouch(target, "touchstart", [{ clientX: 0, clientY: 0 }]);
		});
		const moveEvents: Event[] = [];
		act(() => {
			moveEvents.push(dispatchTouch(target, "touchmove", [{ clientX: 0, clientY: 80 }]));
		});

		expect(moveEvents[0]?.defaultPrevented).toBe(false);
		expect(getTerminalTypography().fontSize).toBe(13);
	});
});

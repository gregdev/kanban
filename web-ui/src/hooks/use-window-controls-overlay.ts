import { useEffect, useState } from "react";

/**
 * The Window Controls Overlay API is not in `lib.dom` yet, so the shape the
 * page can rely on is declared here. Spec: https://w3c.github.io/window-controls-overlay/
 */
export interface WindowControlsOverlayApi extends EventTarget {
	readonly visible: boolean;
	getTitlebarAreaRect(): DOMRect;
}

/** The rect the browser reserves for page content, in CSS pixels. */
export interface TitlebarAreaRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface WindowControlsOverlayState {
	/** Whether the browser exposes the API at all (Chromium; not Firefox/Safari). */
	readonly isSupported: boolean;
	/** Whether the OS title bar is currently replaced by the overlay. */
	readonly visible: boolean;
	/** `null` when the API is absent, so callers never invent geometry. */
	readonly titlebarAreaRect: TitlebarAreaRect | null;
}

function readTitlebarAreaRect(overlay: WindowControlsOverlayApi): TitlebarAreaRect | null {
	const rect = overlay.getTitlebarAreaRect();
	if (!rect) {
		return null;
	}
	return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/**
 * Reads `navigator.windowControlsOverlay`, feature-detecting every member it
 * uses: an API object without `getTitlebarAreaRect`/event listeners is treated
 * as unsupported rather than crashing the shell.
 */
export function getWindowControlsOverlay(): WindowControlsOverlayApi | null {
	if (typeof navigator === "undefined") {
		return null;
	}
	const candidate = (navigator as Navigator & { windowControlsOverlay?: unknown }).windowControlsOverlay;
	if (!candidate || typeof candidate !== "object") {
		return null;
	}
	const overlay = candidate as Partial<WindowControlsOverlayApi>;
	if (typeof overlay.visible !== "boolean") {
		return null;
	}
	if (typeof overlay.getTitlebarAreaRect !== "function") {
		return null;
	}
	if (typeof overlay.addEventListener !== "function" || typeof overlay.removeEventListener !== "function") {
		return null;
	}
	return candidate as WindowControlsOverlayApi;
}

export function readWindowControlsOverlayState(overlay: WindowControlsOverlayApi | null): WindowControlsOverlayState {
	if (!overlay) {
		return { isSupported: false, visible: false, titlebarAreaRect: null };
	}
	return {
		isSupported: true,
		visible: overlay.visible,
		titlebarAreaRect: readTitlebarAreaRect(overlay),
	};
}

function areOverlayStatesEqual(a: WindowControlsOverlayState, b: WindowControlsOverlayState): boolean {
	if (a.isSupported !== b.isSupported || a.visible !== b.visible) {
		return false;
	}
	const left = a.titlebarAreaRect;
	const right = b.titlebarAreaRect;
	if (!left || !right) {
		return left === right;
	}
	return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

/**
 * Tracks the PWA window-controls-overlay state.
 *
 * The CSS side of this feature is env()-driven, but `display-mode:
 * window-controls-overlay` keeps matching for a moment after the user turns the
 * custom title bar back on, and only the API knows when the overlay is really
 * gone. Callers use `visible` to gate the drag region, so a stale media query
 * cannot leave the top bar swallowing clicks on controls the OS now owns.
 *
 * No-ops on browsers without the API (Firefox, Safari, a normal browser tab).
 */
export function useWindowControlsOverlay(): WindowControlsOverlayState {
	const [state, setState] = useState<WindowControlsOverlayState>(() =>
		readWindowControlsOverlayState(getWindowControlsOverlay()),
	);

	useEffect(() => {
		const overlay = getWindowControlsOverlay();
		if (!overlay) {
			return;
		}
		const commit = () => {
			const nextState = readWindowControlsOverlayState(overlay);
			// `geometrychange` fires on every resize, so keep the previous object
			// when nothing the page consumes actually moved.
			setState((currentState) => (areOverlayStatesEqual(currentState, nextState) ? currentState : nextState));
		};
		// The overlay can appear between the first render and this effect.
		commit();
		overlay.addEventListener("geometrychange", commit);
		return () => overlay.removeEventListener("geometrychange", commit);
	}, []);

	return state;
}

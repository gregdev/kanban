import type { RefObject } from "react";
import { useEffect } from "react";

import { getTerminalTypography, setTerminalFontSize } from "@/terminal/terminal-typography";

interface PinchGestureState {
	active: boolean;
	startDistance: number;
	startFontSize: number;
}

function getTouchDistance(touches: TouchList): number {
	const first = touches[0];
	const second = touches[1];
	if (!first || !second) {
		return 0;
	}
	return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
}

/**
 * Pinch-to-zoom for the terminal surface.
 *
 * The gesture writes into the shared terminal typography store rather than
 * mutating xterm options directly, so a pinch is indistinguishable from the
 * Settings sliders: the same clamping/step normalisation applies, the value
 * persists in localStorage, and `PersistentTerminal` runs its existing
 * options + fit + PTY resize path. Styling `.xterm` from CSS would desync
 * xterm's measured cell size from the PTY grid, which is why this is the only
 * supported way to change terminal text size.
 *
 * `touch-action: pan-x pan-y` is applied to the container because the pinch is
 * the one gesture this surface claims; panning still belongs to the browser
 * (and to xterm's own touch scrolling).
 */
export function useTerminalPinchZoom(containerRef: RefObject<HTMLElement | null>): void {
	useEffect(() => {
		const container = containerRef.current;
		if (!container) {
			return;
		}

		const gesture: PinchGestureState = {
			active: false,
			startDistance: 0,
			startFontSize: 0,
		};

		const handleTouchStart = (event: TouchEvent): void => {
			if (event.touches.length !== 2) {
				gesture.active = false;
				return;
			}
			const distance = getTouchDistance(event.touches);
			if (distance <= 0) {
				return;
			}
			gesture.active = true;
			gesture.startDistance = distance;
			gesture.startFontSize = getTerminalTypography().fontSize;
		};

		const handleTouchMove = (event: TouchEvent): void => {
			if (!gesture.active || event.touches.length !== 2) {
				return;
			}
			const distance = getTouchDistance(event.touches);
			if (gesture.startDistance <= 0 || distance <= 0) {
				return;
			}
			// Claim only the two-finger gesture; one-finger scrolling must stay
			// native, so the listener is non-passive and reaches here only when
			// a pinch actually started.
			event.preventDefault();
			setTerminalFontSize(gesture.startFontSize * (distance / gesture.startDistance));
		};

		const handleTouchEnd = (event: TouchEvent): void => {
			if (event.touches.length < 2) {
				gesture.active = false;
			}
		};

		const previousTouchAction = container.style.touchAction;
		container.style.touchAction = "pan-x pan-y";
		container.addEventListener("touchstart", handleTouchStart, { passive: true });
		container.addEventListener("touchmove", handleTouchMove, { passive: false });
		container.addEventListener("touchend", handleTouchEnd, { passive: true });
		container.addEventListener("touchcancel", handleTouchEnd, { passive: true });

		return () => {
			container.removeEventListener("touchstart", handleTouchStart);
			container.removeEventListener("touchmove", handleTouchMove);
			container.removeEventListener("touchend", handleTouchEnd);
			container.removeEventListener("touchcancel", handleTouchEnd);
			container.style.touchAction = previousTouchAction;
		};
	}, [containerRef]);
}

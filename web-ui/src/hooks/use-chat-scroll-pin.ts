import { useCallback, useEffect, useReducer, useRef, useState } from "react";

import {
	type ChatScrollBehavior,
	createChatScrollPinState,
	isChatScrollDownKey,
	isChatScrollUpKey,
	measureChatScrollDistanceFromBottom,
	reduceChatScrollPin,
	resolveScrollToBottomBehavior,
	shouldReanchorChatToBottom,
} from "@/components/detail-panels/chat-scroll-pin";

export type ChatScrollPin = {
	/** The reader wants to follow new output. Drives Virtuoso's `followOutput`. */
	pinned: boolean;
	/** Geometry only: drives the scroll-to-bottom affordance. */
	isAtBottom: boolean;
	attachScroller: (ref: HTMLElement | Window | null) => void;
	handleAtBottomStateChange: (atBottom: boolean) => void;
	handleTotalListHeightChanged: (totalHeight: number) => void;
	handleScrollToBottom: () => void;
};

export type UseChatScrollPinOptions = {
	taskId: string;
	/** Output is currently streaming, so an explicit jump must not animate. */
	isStreaming: boolean;
	/** Imperative jump supplied by the panel (Virtuoso `scrollToIndex`). */
	scrollToBottom: (behavior: ChatScrollBehavior) => void;
};

/**
 * Owns the chat transcript's scroll-pin state and the user gestures that change
 * it. The decisions live in `chat-scroll-pin.ts`; this hook only wires them to
 * the scroller element and to Virtuoso's measurement callbacks.
 */
export function useChatScrollPin({ taskId, isStreaming, scrollToBottom }: UseChatScrollPinOptions): ChatScrollPin {
	const [state, dispatch] = useReducer(reduceChatScrollPin, taskId, createChatScrollPinState);
	const [isAtBottom, setIsAtBottom] = useState(true);
	const [scroller, setScroller] = useState<HTMLElement | null>(null);
	const previousTotalHeightRef = useRef<number | null>(null);
	const touchStartScrollTopRef = useRef<number | null>(null);

	useEffect(() => {
		previousTotalHeightRef.current = null;
		setIsAtBottom(true);
		dispatch({ type: "task-changed", taskId });
	}, [taskId]);

	const attachScroller = useCallback((ref: HTMLElement | Window | null) => {
		// `useWindowScroll` would hand over the window; this panel always scrolls in place.
		setScroller(ref instanceof HTMLElement ? ref : null);
	}, []);

	useEffect(() => {
		if (!scroller) {
			return;
		}
		const unpin = () => dispatch({ type: "user-scrolled-up" });
		let pendingGeometryFrame: number | null = null;
		// A reader who wheels back down can land inside the epsilon band without
		// crossing Virtuoso's at-bottom threshold, so no `atBottomStateChange` fires
		// and following would stay off while they sit at the bottom. Measure after the
		// browser has applied the scroll instead.
		const reportGeometryAfterScroll = () => {
			if (pendingGeometryFrame !== null) {
				return;
			}
			pendingGeometryFrame = requestAnimationFrame(() => {
				pendingGeometryFrame = null;
				dispatch({
					type: "geometry-changed",
					distanceFromBottom: measureChatScrollDistanceFromBottom(scroller),
				});
			});
		};
		const handleWheel = (event: WheelEvent) => {
			if (event.deltaY < 0) {
				unpin();
				return;
			}
			reportGeometryAfterScroll();
		};
		const handleTouchStart = () => {
			touchStartScrollTopRef.current = scroller.scrollTop;
		};
		const handleTouchMove = () => {
			const startScrollTop = touchStartScrollTopRef.current;
			if (startScrollTop === null) {
				return;
			}
			// A drag that reduces scrollTop is the touch equivalent of a wheel-up.
			if (scroller.scrollTop < startScrollTop) {
				unpin();
				return;
			}
			reportGeometryAfterScroll();
		};
		const handleTouchEnd = () => {
			touchStartScrollTopRef.current = null;
		};
		const handleKeyDown = (event: KeyboardEvent) => {
			if (isChatScrollUpKey(event.key)) {
				unpin();
				return;
			}
			if (isChatScrollDownKey(event.key)) {
				reportGeometryAfterScroll();
			}
		};

		scroller.addEventListener("wheel", handleWheel, { passive: true });
		scroller.addEventListener("touchstart", handleTouchStart, { passive: true });
		scroller.addEventListener("touchmove", handleTouchMove, { passive: true });
		scroller.addEventListener("touchend", handleTouchEnd, { passive: true });
		scroller.addEventListener("touchcancel", handleTouchEnd, { passive: true });
		scroller.addEventListener("keydown", handleKeyDown);
		return () => {
			if (pendingGeometryFrame !== null) {
				cancelAnimationFrame(pendingGeometryFrame);
			}
			scroller.removeEventListener("wheel", handleWheel);
			scroller.removeEventListener("touchstart", handleTouchStart);
			scroller.removeEventListener("touchmove", handleTouchMove);
			scroller.removeEventListener("touchend", handleTouchEnd);
			scroller.removeEventListener("touchcancel", handleTouchEnd);
			scroller.removeEventListener("keydown", handleKeyDown);
		};
	}, [scroller]);

	const handleAtBottomStateChange = useCallback((atBottom: boolean) => {
		setIsAtBottom(atBottom);
		// Virtuoso only reports `true` inside its `atBottomThreshold`, which is the
		// same epsilon the pin machine uses, so this is always a re-pin candidate.
		if (atBottom) {
			dispatch({ type: "geometry-changed", distanceFromBottom: 0 });
		}
	}, []);

	const handleTotalListHeightChanged = useCallback(
		(totalHeight: number) => {
			const previousHeight = previousTotalHeightRef.current;
			previousTotalHeightRef.current = totalHeight;
			// Measure only when the pin makes the answer matter: reading `scrollHeight`
			// forces layout, and this fires on every streamed frame. `null` also means
			// "unknown", which leaves an unmeasured growth alone.
			const distanceFromBottom = state.pinned && scroller ? measureChatScrollDistanceFromBottom(scroller) : null;
			if (
				!shouldReanchorChatToBottom({
					pinned: state.pinned,
					previousHeight,
					nextHeight: totalHeight,
					distanceFromBottom,
				})
			) {
				return;
			}
			scrollToBottom("auto");
		},
		[scrollToBottom, scroller, state.pinned],
	);

	const handleScrollToBottom = useCallback(() => {
		dispatch({ type: "scroll-to-bottom-requested" });
		scrollToBottom(resolveScrollToBottomBehavior(isStreaming));
	}, [isStreaming, scrollToBottom]);

	return {
		pinned: state.pinned,
		isAtBottom,
		attachScroller,
		handleAtBottomStateChange,
		handleTotalListHeightChanged,
		handleScrollToBottom,
	};
}

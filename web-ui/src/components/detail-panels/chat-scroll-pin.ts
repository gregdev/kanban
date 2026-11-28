// Pin state machine for the Cline chat transcript scroller.
//
// "Pinned" means the reader intends to follow new output. It is user intent, not
// geometry: content growth or shrink must never flip it, otherwise a streaming
// turn that reflows the transcript yanks a reader who deliberately scrolled up
// to read. Only an explicit upward gesture unpins, and the pin comes back when
// the reader returns to the bottom (within a small epsilon), on an explicit
// scroll-to-bottom, or when the transcript switches tasks.

/** How close to the bottom counts as "the reader is following again". */
export const CHAT_SCROLL_PIN_EPSILON_PX = 8;

export type ChatScrollPinState = {
	taskId: string;
	pinned: boolean;
};

export type ChatScrollPinEvent =
	| { type: "task-changed"; taskId: string }
	| { type: "user-scrolled-up" }
	| { type: "geometry-changed"; distanceFromBottom: number }
	| { type: "scroll-to-bottom-requested" };

/** What Virtuoso's `followOutput` should do for the current pin + geometry. */
export type ChatFollowOutput = "auto" | "smooth" | false;

/** `scrollToIndex` only accepts these two, although CSS `ScrollBehavior` also has `"instant"`. */
export type ChatScrollBehavior = "auto" | "smooth";

export function createChatScrollPinState(taskId: string): ChatScrollPinState {
	return { taskId, pinned: true };
}

export function isWithinChatScrollPinEpsilon(distanceFromBottom: number): boolean {
	return distanceFromBottom <= CHAT_SCROLL_PIN_EPSILON_PX;
}

/** Keys that scroll the transcript towards older content. */
export function isChatScrollUpKey(key: string): boolean {
	return key === "PageUp" || key === "Home";
}

/** Keys that scroll the transcript towards the newest content. */
export function isChatScrollDownKey(key: string): boolean {
	return key === "PageDown" || key === "End";
}

/** Distance in pixels between the visible bottom edge and the content bottom. */
export function measureChatScrollDistanceFromBottom(scroller: {
	scrollHeight: number;
	clientHeight: number;
	scrollTop: number;
}): number {
	return Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
}

export function reduceChatScrollPin(state: ChatScrollPinState, event: ChatScrollPinEvent): ChatScrollPinState {
	switch (event.type) {
		case "task-changed":
			return event.taskId === state.taskId ? state : createChatScrollPinState(event.taskId);
		case "user-scrolled-up":
			return state.pinned ? { ...state, pinned: false } : state;
		case "geometry-changed":
			// Geometry can only re-pin, and only inside the epsilon band. It can never
			// unpin: a scroll position produced by reflow is not user intent.
			if (state.pinned || !isWithinChatScrollPinEpsilon(event.distanceFromBottom)) {
				return state;
			}
			return { ...state, pinned: true };
		case "scroll-to-bottom-requested":
			return state.pinned ? state : { ...state, pinned: true };
	}
}

/**
 * `followOutput` for the transcript.
 *
 * Always `"auto"` (never `"smooth"`) while following: a smooth animation cannot
 * absorb a stream of appends and fights them instead. Smooth scrolling belongs to
 * the explicit scroll-to-bottom click.
 */
export function resolveChatFollowOutput(pinned: boolean, isAtBottom: boolean): ChatFollowOutput {
	return pinned && isAtBottom ? "auto" : false;
}

/** An explicit jump gets the animation only when no output is streaming into it. */
export function resolveScrollToBottomBehavior(isStreaming: boolean): ChatScrollBehavior {
	return isStreaming ? "auto" : "smooth";
}

/**
 * Whether a total-height change means the reader has to be re-anchored.
 *
 * Only a shrink while pinned qualifies. Growth is handled by `followOutput`, but
 * it never fires for a shrink because the item count does not change: the
 * reasoning block collapsing and the progress footer unmounting both remove
 * height from under the viewport, and the browser clamps `scrollTop` to the new
 * maximum, landing the reader on older messages.
 */
export function shouldReanchorChatToBottom(options: {
	pinned: boolean;
	previousHeight: number | null;
	nextHeight: number;
}): boolean {
	if (!options.pinned || options.previousHeight === null) {
		return false;
	}
	return options.nextHeight < options.previousHeight;
}

// Pin state machine for the Cline chat transcript scroller.
//
// "Pinned" means the reader intends to follow new output. It is user intent, not
// geometry: content growth or shrink must never flip it, otherwise a streaming
// turn that reflows the transcript yanks a reader who deliberately scrolled up
// to read. Only an explicit upward gesture unpins, and the pin comes back when
// the reader returns to the bottom (within a small epsilon), on an explicit
// scroll-to-bottom, or when the transcript switches tasks.
//
// Following is the pin alone (`resolveChatFollowOutput`). Geometry never gates
// it, only repairs it: it can re-pin inside the epsilon band and it can re-anchor
// a pinned reader that a large layout change left behind (`shouldReanchorChatToBottom`).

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

/** What Virtuoso's `followOutput` should do for the current pin. */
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
 *
 * The pin alone decides this. Do NOT reintroduce a Virtuoso geometry argument:
 * `followOutput` is also handed Virtuoso's own `isAtBottom` flag, and ANDing it
 * with the pin puts the two sources of truth back in conflict. A single large
 * height delta (a code block rendering, a markdown re-parse landing) pushes the
 * viewport past the at-bottom epsilon between Virtuoso's measurement and this
 * decision, so following stopped while the pin stayed set - nothing scrolled
 * again, the bottom was never re-reached, and streaming output silently stopped
 * being followed. Geometry belongs in `shouldReanchorChatToBottom` (recovery)
 * and in `reduceChatScrollPin` (re-pinning inside the epsilon band only).
 */
export function resolveChatFollowOutput(pinned: boolean): ChatFollowOutput {
	return pinned ? "auto" : false;
}

/** An explicit jump gets the animation only when no output is streaming into it. */
export function resolveScrollToBottomBehavior(isStreaming: boolean): ChatScrollBehavior {
	return isStreaming ? "auto" : "smooth";
}

/**
 * Whether a total-height change means the reader has to be re-anchored to the bottom.
 *
 * Only while pinned, in two cases:
 *
 * - Shrink. `followOutput` never fires for it because the item count does not
 *   change: the reasoning block collapsing and the progress footer unmounting
 *   both remove height from under the viewport, and the browser clamps
 *   `scrollTop` to the new maximum, landing the reader on older messages.
 * - Growth that outran the follow. `distanceFromBottom` is the measurement taken
 *   after the change, so a single large delta (a wide code block rendering, a
 *   markdown re-parse landing) that pushed the viewport beyond the epsilon band
 *   gets re-anchored instead of leaving the reader stranded mid-transcript with
 *   the pin still set - the state in which nothing scrolls again, the bottom is
 *   never re-reached, and streaming output looks silently unfollowed.
 *
 * `distanceFromBottom` is `null` when it could not be measured (first frame, no
 * scroller attached), which is why an unmeasured growth leaves the viewport alone.
 * Both cases only restore the intent the pin already encodes, so neither can yank
 * a reader who deliberately scrolled up.
 */
export function shouldReanchorChatToBottom(options: {
	pinned: boolean;
	previousHeight: number | null;
	nextHeight: number;
	/** Distance from the bottom measured after the change; `null` when unknown. */
	distanceFromBottom?: number | null;
}): boolean {
	if (!options.pinned || options.previousHeight === null) {
		return false;
	}
	if (options.nextHeight < options.previousHeight) {
		return true;
	}
	if (options.nextHeight === options.previousHeight) {
		return false;
	}
	const distanceFromBottom = options.distanceFromBottom;
	return distanceFromBottom != null && !isWithinChatScrollPinEpsilon(distanceFromBottom);
}

import { describe, expect, it } from "vitest";

import {
	CHAT_SCROLL_PIN_EPSILON_PX,
	createChatScrollPinState,
	isChatScrollDownKey,
	isChatScrollUpKey,
	isWithinChatScrollPinEpsilon,
	measureChatScrollDistanceFromBottom,
	reduceChatScrollPin,
	resolveChatFollowOutput,
	resolveScrollToBottomBehavior,
	shouldReanchorChatToBottom,
} from "@/components/detail-panels/chat-scroll-pin";

describe("chat scroll pin", () => {
	it("starts pinned so a fresh transcript follows output", () => {
		const state = createChatScrollPinState("task-1");
		expect(state).toEqual({ taskId: "task-1", pinned: true });
	});

	it("unpins on an explicit upward gesture", () => {
		const pinned = createChatScrollPinState("task-1");
		const unpinned = reduceChatScrollPin(pinned, { type: "user-scrolled-up" });

		expect(unpinned.pinned).toBe(false);
		// Unpinning twice must not allocate a new state (no re-render churn).
		expect(reduceChatScrollPin(unpinned, { type: "user-scrolled-up" })).toBe(unpinned);
	});

	it("never re-pins on geometry changes outside the epsilon band", () => {
		const unpinned = reduceChatScrollPin(createChatScrollPinState("task-1"), { type: "user-scrolled-up" });

		const afterGrowth = reduceChatScrollPin(unpinned, {
			type: "geometry-changed",
			distanceFromBottom: 400,
		});
		expect(afterGrowth.pinned).toBe(false);

		const justOutside = reduceChatScrollPin(unpinned, {
			type: "geometry-changed",
			distanceFromBottom: CHAT_SCROLL_PIN_EPSILON_PX + 1,
		});
		expect(justOutside.pinned).toBe(false);
	});

	it("re-pins when the reader returns within the epsilon band", () => {
		const unpinned = reduceChatScrollPin(createChatScrollPinState("task-1"), { type: "user-scrolled-up" });

		expect(
			reduceChatScrollPin(unpinned, {
				type: "geometry-changed",
				distanceFromBottom: CHAT_SCROLL_PIN_EPSILON_PX,
			}).pinned,
		).toBe(true);
		expect(isWithinChatScrollPinEpsilon(CHAT_SCROLL_PIN_EPSILON_PX)).toBe(true);
		expect(isWithinChatScrollPinEpsilon(CHAT_SCROLL_PIN_EPSILON_PX + 0.5)).toBe(false);
	});

	it("keeps the pin when content shrinks under a following reader and asks for a re-anchor", () => {
		const pinned = createChatScrollPinState("task-1");
		// Shrinking is geometry: it must never touch the pin by itself...
		expect(reduceChatScrollPin(pinned, { type: "geometry-changed", distanceFromBottom: 0 })).toBe(pinned);
		// ...but it does need the viewport re-anchored to the new bottom.
		expect(shouldReanchorChatToBottom({ pinned: true, previousHeight: 900, nextHeight: 420 })).toBe(true);
	});

	it("does not re-anchor on unmeasured growth, on the first measurement, or while unpinned", () => {
		// No `distanceFromBottom` means the measurement is unknown, so a growth frame
		// has nothing to prove it fell behind with.
		expect(shouldReanchorChatToBottom({ pinned: true, previousHeight: 420, nextHeight: 900 })).toBe(false);
		expect(shouldReanchorChatToBottom({ pinned: true, previousHeight: null, nextHeight: 900 })).toBe(false);
		expect(shouldReanchorChatToBottom({ pinned: true, previousHeight: 900, nextHeight: 900 })).toBe(false);
		expect(shouldReanchorChatToBottom({ pinned: false, previousHeight: 900, nextHeight: 420 })).toBe(false);
	});

	it("re-anchors a pinned reader whose growth outran the follow", () => {
		// A code block landing between two frames can push the viewport far past the
		// epsilon band in one delta; without this the pin stays set but nothing scrolls.
		expect(
			shouldReanchorChatToBottom({
				pinned: true,
				previousHeight: 420,
				nextHeight: 900,
				distanceFromBottom: 480,
			}),
		).toBe(true);
		// Still inside the band: following is already doing the right thing.
		expect(
			shouldReanchorChatToBottom({
				pinned: true,
				previousHeight: 420,
				nextHeight: 900,
				distanceFromBottom: CHAT_SCROLL_PIN_EPSILON_PX,
			}),
		).toBe(false);
		// Growth is never a reason to yank a reader who scrolled up on purpose.
		expect(
			shouldReanchorChatToBottom({
				pinned: false,
				previousHeight: 420,
				nextHeight: 900,
				distanceFromBottom: 480,
			}),
		).toBe(false);
	});

	it("resets to pinned when the transcript switches tasks", () => {
		const unpinned = reduceChatScrollPin(createChatScrollPinState("task-1"), { type: "user-scrolled-up" });
		const nextTask = reduceChatScrollPin(unpinned, { type: "task-changed", taskId: "task-2" });

		expect(nextTask).toEqual({ taskId: "task-2", pinned: true });
		// Re-reporting the same task is a no-op, so a re-render cannot re-pin a reader.
		expect(reduceChatScrollPin(unpinned, { type: "task-changed", taskId: "task-1" })).toBe(unpinned);
	});

	it("re-pins on an explicit scroll-to-bottom", () => {
		const unpinned = reduceChatScrollPin(createChatScrollPinState("task-1"), { type: "user-scrolled-up" });
		expect(reduceChatScrollPin(unpinned, { type: "scroll-to-bottom-requested" }).pinned).toBe(true);

		const pinned = createChatScrollPinState("task-1");
		expect(reduceChatScrollPin(pinned, { type: "scroll-to-bottom-requested" })).toBe(pinned);
	});

	it("follows output whenever the reader is pinned", () => {
		expect(resolveChatFollowOutput(true)).toBe("auto");
		expect(resolveChatFollowOutput(false)).toBe(false);
	});

	it("regression: keeps following while Virtuoso reports not-at-bottom", () => {
		// Reported bug: scroll-to-bottom re-pinned the reader, following worked for a
		// few seconds, then silently stopped mid-stream. The pin was still true; the
		// predicate also demanded Virtuoso's at-bottom flag, which a single large
		// height delta (a code block rendering) had already falsified. Following is
		// the pin alone, so a not-at-bottom measurement must not cancel it.
		const pinned = createChatScrollPinState("task-1");

		expect(resolveChatFollowOutput(pinned.pinned)).toBe("auto");
		// Same pin, but Virtuoso said the viewport was no longer at the bottom.
		expect(reduceChatScrollPin(pinned, { type: "geometry-changed", distanceFromBottom: 480 })).toBe(pinned);
		expect(resolveChatFollowOutput(pinned.pinned)).toBe("auto");
	});

	it("reserves smooth scrolling for explicit jumps while idle", () => {
		expect(resolveScrollToBottomBehavior(true)).toBe("auto");
		expect(resolveScrollToBottomBehavior(false)).toBe("smooth");
	});

	it("recognises the keys that scroll a transcript towards older content", () => {
		expect(isChatScrollUpKey("PageUp")).toBe(true);
		expect(isChatScrollUpKey("Home")).toBe(true);
		expect(isChatScrollUpKey("PageDown")).toBe(false);
		expect(isChatScrollUpKey("End")).toBe(false);
		expect(isChatScrollUpKey("ArrowDown")).toBe(false);
	});

	it("recognises the keys that scroll a transcript towards newer content", () => {
		expect(isChatScrollDownKey("PageDown")).toBe(true);
		expect(isChatScrollDownKey("End")).toBe(true);
		expect(isChatScrollDownKey("PageUp")).toBe(false);
		expect(isChatScrollDownKey("Home")).toBe(false);
	});

	it("measures the distance from the visible bottom edge", () => {
		expect(measureChatScrollDistanceFromBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 })).toBe(0);
		expect(measureChatScrollDistanceFromBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 500 })).toBe(100);
		// Sub-pixel scroll positions and over-scroll must not produce negatives.
		expect(measureChatScrollDistanceFromBottom({ scrollHeight: 1000.5, clientHeight: 400, scrollTop: 600 })).toBe(
			0.5,
		);
		expect(measureChatScrollDistanceFromBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 640 })).toBe(0);
	});
});

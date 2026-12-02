import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveChatFollowOutput } from "@/components/detail-panels/chat-scroll-pin";
import { type ChatScrollPin, useChatScrollPin } from "@/hooks/use-chat-scroll-pin";

type ScrollerMetrics = { scrollHeight: number; clientHeight: number; scrollTop: number };

type TestScroller = {
	element: HTMLDivElement;
	setMetrics: (metrics: Partial<ScrollerMetrics>) => void;
	/** The wheel gesture the pin machine treats as "stop following". */
	scrollUp: () => void;
};

/** jsdom does not lay the transcript out, so its geometry is driven by hand. */
function createScroller(
	initial: ScrollerMetrics = { scrollHeight: 400, clientHeight: 400, scrollTop: 0 },
): TestScroller {
	const element = document.createElement("div");
	const metrics: ScrollerMetrics = { ...initial };
	for (const key of ["scrollHeight", "clientHeight", "scrollTop"] as const) {
		Object.defineProperty(element, key, {
			configurable: true,
			get: () => metrics[key],
			set: (value: number) => {
				metrics[key] = value;
			},
		});
	}
	return {
		element,
		setMetrics: (next) => {
			Object.assign(metrics, next);
		},
		scrollUp: () => {
			element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
		},
	};
}

type PinHarness = {
	pin: () => ChatScrollPin;
	scrollToBottom: ReturnType<typeof vi.fn>;
	attach: (scroller: TestScroller) => void;
};

describe("useChatScrollPin", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
		globals.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		if (previousActEnvironment === undefined) {
			delete globals.IS_REACT_ACT_ENVIRONMENT;
			return;
		}
		globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	function renderPin(options: { taskId?: string; isStreaming?: boolean } = {}): PinHarness {
		const holder: { current: ChatScrollPin | null } = { current: null };
		const scrollToBottom = vi.fn<(behavior: "auto" | "smooth") => void>();
		const taskId = options.taskId ?? "task-1";
		const isStreaming = options.isStreaming ?? true;

		function HookHarness(): null {
			holder.current = useChatScrollPin({ taskId, isStreaming, scrollToBottom });
			return null;
		}

		act(() => {
			root.render(<HookHarness />);
		});

		const pin = (): ChatScrollPin => {
			if (!holder.current) {
				throw new Error("Hook state not available");
			}
			return holder.current;
		};

		return {
			pin,
			scrollToBottom,
			attach: (scroller) => {
				act(() => {
					pin().attachScroller(scroller.element);
				});
			},
		};
	}

	describe("re-anchoring geometry", () => {
		it("re-anchors a following reader when growth outruns the follow", () => {
			const harness = renderPin();
			const scroller = createScroller();
			harness.attach(scroller);

			// The first measurement only establishes the baseline.
			act(() => harness.pin().handleTotalListHeightChanged(400));
			expect(harness.scrollToBottom).not.toHaveBeenCalled();

			// A wide code block renders: the list grows 680px while the viewport stays
			// put, which is the frame that used to strand the reader with the pin set.
			scroller.setMetrics({ scrollHeight: 1080 });
			act(() => harness.pin().handleTotalListHeightChanged(1080));

			expect(harness.scrollToBottom).toHaveBeenCalledWith("auto");
			expect(resolveChatFollowOutput(harness.pin().pinned)).toBe("auto");
		});

		it("still re-anchors when the transcript shrinks under a following reader", () => {
			const harness = renderPin();
			const scroller = createScroller({ scrollHeight: 900, clientHeight: 400, scrollTop: 500 });
			harness.attach(scroller);
			act(() => harness.pin().handleTotalListHeightChanged(900));

			// A collapsed reasoning block or an unmounted progress footer removes height
			// and the browser clamps scrollTop, landing the reader on older messages.
			scroller.setMetrics({ scrollHeight: 420, scrollTop: 20 });
			act(() => harness.pin().handleTotalListHeightChanged(420));

			expect(harness.scrollToBottom).toHaveBeenCalledWith("auto");
		});

		it("leaves an unpinned reader alone when the transcript grows", () => {
			const harness = renderPin();
			const scroller = createScroller();
			harness.attach(scroller);
			act(() => harness.pin().handleTotalListHeightChanged(400));

			act(() => {
				scroller.scrollUp();
			});
			expect(harness.pin().pinned).toBe(false);

			scroller.setMetrics({ scrollHeight: 1080 });
			act(() => harness.pin().handleTotalListHeightChanged(1080));

			expect(harness.scrollToBottom).not.toHaveBeenCalled();
		});
	});

	describe("following intent", () => {
		it("keeps following across many growth frames after the scroll-to-bottom click", () => {
			const harness = renderPin({ isStreaming: true });
			const scroller = createScroller();
			harness.attach(scroller);
			act(() => harness.pin().handleTotalListHeightChanged(400));

			act(() => {
				scroller.scrollUp();
			});
			expect(harness.pin().pinned).toBe(false);

			act(() => harness.pin().handleScrollToBottom());
			// Streaming output: the jump must not animate, or it fights the appends.
			expect(harness.scrollToBottom).toHaveBeenCalledWith("auto");
			const callsAfterClick = harness.scrollToBottom.mock.calls.length;

			let height = 400;
			for (let frame = 0; frame < 30; frame += 1) {
				height += 120;
				// Every frame grows the list past the epsilon band without moving the
				// viewport, which is what streaming output does between paints.
				scroller.setMetrics({ scrollHeight: height });
				act(() => harness.pin().handleTotalListHeightChanged(height));
				expect(resolveChatFollowOutput(harness.pin().pinned)).toBe("auto");
			}

			expect(harness.scrollToBottom.mock.calls.length - callsAfterClick).toBe(30);
		});

		it("stops following after an upward gesture even while output streams", () => {
			const harness = renderPin();
			const scroller = createScroller();
			harness.attach(scroller);
			act(() => harness.pin().handleTotalListHeightChanged(400));
			expect(resolveChatFollowOutput(harness.pin().pinned)).toBe("auto");

			act(() => {
				scroller.scrollUp();
			});

			expect(harness.pin().pinned).toBe(false);
			expect(resolveChatFollowOutput(harness.pin().pinned)).toBe(false);

			let height = 400;
			for (let frame = 0; frame < 10; frame += 1) {
				height += 120;
				scroller.setMetrics({ scrollHeight: height });
				act(() => harness.pin().handleTotalListHeightChanged(height));
			}

			expect(harness.scrollToBottom).not.toHaveBeenCalled();
			expect(harness.pin().pinned).toBe(false);
		});

		it("re-pins when geometry reports the reader is back at the bottom", () => {
			const harness = renderPin();
			harness.attach(createScroller());

			act(() => harness.pin().handleAtBottomStateChange(false));
			expect(harness.pin().isAtBottom).toBe(false);

			act(() => harness.pin().handleAtBottomStateChange(true));
			expect(harness.pin().isAtBottom).toBe(true);
			expect(harness.pin().pinned).toBe(true);
		});
	});
});

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useThrottledValue } from "@/hooks/use-throttled-value";

const INTERVAL_MS = 100;

function ThrottledValueProbe({ value }: { value: string }): ReactElement {
	const throttledValue = useThrottledValue(value, INTERVAL_MS);
	return <span>{throttledValue}</span>;
}

describe("useThrottledValue", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
		globals.IS_REACT_ACT_ENVIRONMENT = true;
		vi.useFakeTimers();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		// Restore after unmounting so the hook's cleanup clears the fake timer
		// rather than a real one that happens to share its id.
		vi.useRealTimers();
		container.remove();
		const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		if (previousActEnvironment === undefined) {
			delete globals.IS_REACT_ACT_ENVIRONMENT;
		} else {
			globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
		}
	});

	function renderValue(value: string): void {
		act(() => {
			root.render(<ThrottledValueProbe value={value} />);
		});
	}

	function renderedValue(): string {
		return container.textContent ?? "";
	}

	function advance(ms: number): void {
		act(() => {
			vi.advanceTimersByTime(ms);
		});
	}

	it("commits a lone change without waiting for the interval", () => {
		renderValue("a");
		renderValue("ab");

		expect(renderedValue()).toBe("ab");
	});

	it("coalesces a burst and lands the newest value on the trailing edge", () => {
		renderValue("a");
		// Leading edge: the first change after mount still commits immediately.
		renderValue("ab");
		expect(renderedValue()).toBe("ab");

		renderValue("abc");
		renderValue("abcd");
		renderValue("abcde");
		expect(renderedValue()).toBe("ab");

		advance(INTERVAL_MS);
		expect(renderedValue()).toBe("abcde");
	});

	it("lands the final content when the burst stops mid-interval", () => {
		renderValue("");
		renderValue("Thinking");
		renderValue("Thinking about");
		advance(INTERVAL_MS / 2);
		renderValue("Thinking about the diff");
		// Nothing new arrives after this, exactly like the end of a turn.
		advance(INTERVAL_MS);

		expect(renderedValue()).toBe("Thinking about the diff");
	});

	it("commits immediately again once the burst has gone quiet", () => {
		renderValue("a");
		renderValue("ab");
		renderValue("abc");
		advance(INTERVAL_MS);
		expect(renderedValue()).toBe("abc");

		advance(INTERVAL_MS);
		renderValue("abcd");
		expect(renderedValue()).toBe("abcd");
	});

	it("drops a pending flush when the value settles back to the committed one", () => {
		renderValue("a");
		renderValue("ab");
		renderValue("abc");
		renderValue("ab");
		advance(INTERVAL_MS);

		expect(renderedValue()).toBe("ab");
	});
});

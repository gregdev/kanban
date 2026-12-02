import { type MutableRefObject, useEffect, useRef, useState } from "react";

function clearPendingTimer(timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>): void {
	if (timerRef.current === null) {
		return;
	}
	clearTimeout(timerRef.current);
	timerRef.current = null;
}

/**
 * Coalesces bursts of `value` into at most one commit per `intervalMs`, and
 * always lands the newest value on the trailing edge.
 *
 * Semantics, chosen for streaming text:
 * - The first change after mount (and any change after a quiet interval)
 *   commits immediately, so a one-off update never waits for the interval.
 * - Changes that arrive inside the interval are folded into a single trailing
 *   commit, so a sustained burst costs at most one render per interval.
 * - That trailing commit carries the newest value the caller passed in, so the
 *   returned value always converges on it once the burst stops.
 *
 * Consumers should render the returned value through something memoised on it
 * (e.g. `useMemo`); otherwise coalescing only reduces DOM writes, not the work
 * inside this component's own render.
 *
 * Deliberately not `react-use`'s `useThrottle`: that hook spends its leading
 * edge on mount, so the first real change after mount is delayed by a full
 * interval, and its trailing timer chain keeps ticking while idle.
 */
export function useThrottledValue<T>(value: T, intervalMs: number): T {
	const [committedValue, setCommittedValue] = useState(value);
	const latestValueRef = useRef(value);
	// `null` until a change commits, so mounting does not consume the leading edge.
	const lastCommitAtRef = useRef<number | null>(null);
	const trailingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		latestValueRef.current = value;
		if (value === committedValue) {
			// Already committed, so a pending flush would be a no-op.
			clearPendingTimer(trailingTimerRef);
			return;
		}
		const now = Date.now();
		const lastCommitAt = lastCommitAtRef.current;
		if (lastCommitAt === null || now - lastCommitAt >= intervalMs) {
			clearPendingTimer(trailingTimerRef);
			lastCommitAtRef.current = now;
			setCommittedValue(value);
			return;
		}
		if (trailingTimerRef.current !== null) {
			// A flush is already booked; it will pick up the newest value itself.
			return;
		}
		trailingTimerRef.current = setTimeout(
			() => {
				trailingTimerRef.current = null;
				lastCommitAtRef.current = Date.now();
				setCommittedValue(latestValueRef.current);
			},
			intervalMs - (now - lastCommitAt),
		);
	}, [committedValue, intervalMs, value]);

	useEffect(() => () => clearPendingTimer(trailingTimerRef), []);

	return committedValue;
}

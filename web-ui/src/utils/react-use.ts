import type { DependencyList, Dispatch, SetStateAction } from "react";
import { useCallback, useRef } from "react";
import {
	useCopyToClipboard as useReactUseCopyToClipboard,
	useDebounce as useReactUseDebounce,
	useEvent as useReactUseEvent,
	useInterval as useReactUseInterval,
	useLatest as useReactUseLatest,
	useLocalStorage as useReactUseLocalStorage,
	useMeasure as useReactUseMeasure,
	useMedia as useReactUseMedia,
	useTitle as useReactUseTitle,
	useUnmount as useReactUseUnmount,
} from "react-use";

type DomEventOptions = boolean | AddEventListenerOptions;
type StateSetter<T> = Dispatch<SetStateAction<T>>;

function getWindowTarget(): Window | null {
	if (typeof window === "undefined") {
		return null;
	}
	return window;
}

function getDocumentTarget(): Document | null {
	if (typeof document === "undefined") {
		return null;
	}
	return document;
}

export function useWindowEvent<K extends keyof WindowEventMap>(
	name: K,
	handler: ((event: WindowEventMap[K]) => void) | null,
	options?: DomEventOptions,
): void {
	useReactUseEvent(name, handler as ((event?: Event) => void) | null, getWindowTarget(), options);
}

export function useDocumentEvent<K extends keyof DocumentEventMap>(
	name: K,
	handler: ((event: DocumentEventMap[K]) => void) | null,
	options?: DomEventOptions,
): void {
	useReactUseEvent(name, handler as ((event?: Event) => void) | null, getDocumentTarget(), options);
}

export function useInterval(callback: () => void, delayMs: number | null): void {
	useReactUseInterval(callback, delayMs);
}

export function useDebouncedEffect(effect: () => void, delayMs: number, deps: DependencyList): void {
	useReactUseDebounce(effect, delayMs, deps);
}

export function useCopyToClipboard() {
	return useReactUseCopyToClipboard();
}

function resolveNextValue<T>(nextValue: SetStateAction<T>, currentValue: T): T {
	if (typeof nextValue === "function") {
		return (nextValue as (previousValue: T) => T)(currentValue);
	}
	return nextValue;
}

export function useBooleanLocalStorageValue(key: string, initialValue: boolean): [boolean, StateSetter<boolean>] {
	const [storedValue, setStoredValue] = useReactUseLocalStorage<boolean>(key, initialValue, {
		raw: false,
		serializer: (value) => String(value),
		deserializer: (value) => value === "true",
	});
	const value = storedValue ?? initialValue;
	const setValue: StateSetter<boolean> = useCallback(
		(nextValue) => {
			setStoredValue((currentValue) => {
				const resolvedCurrent = currentValue ?? initialValue;
				return resolveNextValue(nextValue, resolvedCurrent);
			});
		},
		[initialValue, setStoredValue],
	);
	return [value, setValue];
}

export function useRawLocalStorageValue<T extends string>(
	key: string,
	initialValue: T,
	normalize: (value: string) => T | null,
): [T, StateSetter<T>] {
	const [storedValue, setStoredValue] = useReactUseLocalStorage<string>(key, initialValue, {
		raw: true,
	});
	const value = storedValue ? (normalize(storedValue) ?? initialValue) : initialValue;
	const setValue: StateSetter<T> = useCallback(
		(nextValue) => {
			setStoredValue((currentValue) => {
				const resolvedCurrent = currentValue ? (normalize(currentValue) ?? initialValue) : initialValue;
				return resolveNextValue(nextValue, resolvedCurrent);
			});
		},
		[initialValue, normalize, setStoredValue],
	);
	return [value, setValue];
}

export function useDocumentTitle(title: string): void {
	useReactUseTitle(title);
}

export function useMeasure<T extends Element = Element>() {
	return useReactUseMeasure<T>();
}

export function useUnmount(fn: () => void): void {
	useReactUseUnmount(fn);
}

export function useMedia(query: string, defaultState?: boolean): boolean {
	return useReactUseMedia(query, defaultState);
}

/**
 * The single narrow-viewport breakpoint. Every mobile layout decision (the
 * detail tab bar and the file-at-a-time diff viewer) has to agree on it,
 * otherwise the shell renders one layout while its panels render another.
 */
export const MOBILE_VIEWPORT_MEDIA_QUERY = "(max-width: 768px)";

/**
 * Whether the viewport is narrow enough for the mobile layouts. Media queries
 * live here rather than in their own hook modules so there is one owner for
 * the breakpoints; `useIsMobile` is the screen-width reader built on this.
 */
export function useIsMobileViewport(): boolean {
	return useMedia(MOBILE_VIEWPORT_MEDIA_QUERY, false);
}

/**
 * A ref that always holds the latest committed value. Use it to read current
 * state inside a callback that must not be recreated when that state changes
 * (a board-derived handler, for example), instead of adding it to the
 * callback's dependency list.
 */
export function useLatestRef<T>(value: T): { readonly current: T } {
	return useReactUseLatest(value);
}

/**
 * A callback with a stable identity that always runs the latest render's
 * closure. `useCallback` cannot do this: its identity changes with every
 * dependency, which defeats `React.memo` on the children receiving it. Event
 * handlers are invoked after commit, so the ref always holds the current
 * callback by the time it runs.
 */
export function useStableCallback<T extends (...args: never[]) => unknown>(callback: T): T {
	const callbackRef = useLatestRef(callback);
	const stableRef = useRef<T | null>(null);
	if (stableRef.current === null) {
		// `Parameters`/`ReturnType` erase the generic's rest parameter, so the
		// forwarding function has to be asserted back to the original type.
		stableRef.current = ((...args: Parameters<T>) => callbackRef.current(...args)) as unknown as T;
	}
	return stableRef.current;
}

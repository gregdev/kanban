import { useMedia } from "@/utils/react-use";

const MOBILE_BREAKPOINT = "(max-width: 768px)";
const NO_HOVER_MEDIA_QUERY = "(hover: none)";
const COARSE_PRIMARY_POINTER_MEDIA_QUERY = "(pointer: coarse)";

export function useIsMobile(): boolean {
	return useMedia(MOBILE_BREAKPOINT, false);
}

/**
 * Whether the primary input mechanism can hover, i.e. whether hover-only
 * affordances (controls revealed by `group-hover`) are reachable at all.
 *
 * Width is not enough to answer that: a tablet in landscape and a touch-only
 * laptop can both be wider than the mobile breakpoint while having no pointer
 * to hover with. `(hover: none)` describes the primary pointer; `(pointer:
 * coarse)` also catches stylus-first devices that report hover for the pen but
 * still cannot hover with a finger.
 */
export function useCanHover(): boolean {
	const hasNoHover = useMedia(NO_HOVER_MEDIA_QUERY, false);
	const hasCoarsePrimaryPointer = useMedia(COARSE_PRIMARY_POINTER_MEDIA_QUERY, false);
	return !hasNoHover && !hasCoarsePrimaryPointer;
}

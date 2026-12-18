/**
 * swipeStartGuard - the one rule for where a horizontal swipe may BEGIN.
 *
 * Every horizontal gesture in the app (the side-panel drawers, paging a modal
 * to its previous or next item) must not start where the touch means something
 * else. Gating the START is enough: `useSwipeGestures` ignores a move or an end
 * for a touch it never saw land.
 *
 * A start is refused when:
 *   - the touch belongs to a portal whose events only bubble through the React
 *     tree to this host, without being inside it on screen (a context menu, a
 *     popover, a nested dialog);
 *   - the caller reports the host is covered (`isBlocked`, e.g. a modal);
 *   - it lands on a text field, a resize grip, or anything marked
 *     `data-no-swipe-dismiss` (`SWIPE_START_IGNORED_SELECTOR`);
 *   - it lands in a strip that would scroll that way (`swipeWouldScroll`); the
 *     swipe passes through once the strip is at its end.
 */

import type { TouchHandlers } from './useEdgeSwipeHandlers';
import {
	SWIPE_START_IGNORED_SELECTOR,
	swipeWouldScroll,
	type HorizontalSwipeDirection,
} from '../../utils/touch';

/** True when a touch landing on `e.target` may start a swipe toward `direction`. */
export function canStartHorizontalSwipe(
	e: React.TouchEvent,
	direction: HorizontalSwipeDirection,
	isBlocked?: () => boolean
): boolean {
	const host = e.currentTarget;
	const target = e.target instanceof Element ? e.target : null;
	if (!target || !host.contains(target)) return false;
	if (isBlocked?.()) return false;
	if (target.closest(SWIPE_START_IGNORED_SELECTOR)) return false;
	return !swipeWouldScroll(target, direction, host);
}

/** Wrap `handlers` so the gesture only starts where `canStartHorizontalSwipe` allows. */
export function guardSwipeStart(
	handlers: TouchHandlers,
	direction: HorizontalSwipeDirection,
	isBlocked?: () => boolean
): TouchHandlers {
	return {
		...handlers,
		onTouchStart: (e: React.TouchEvent) => {
			if (!canStartHorizontalSwipe(e, direction, isBlocked)) return;
			handlers.onTouchStart(e);
		},
	};
}

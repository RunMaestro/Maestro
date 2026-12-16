/**
 * useSwipeNavigation - page a surface to its previous or next item with a finger.
 *
 * Any surface with previous / next controls (an image lightbox, a history entry,
 * a table row, a calendar month, a tour step) spreads these handlers on its
 * content so a phone or tablet user can swipe instead of reaching for the small
 * chevrons:
 *
 *   - swipe LEFT  (finger moves left)  -> next
 *   - swipe RIGHT (finger moves right) -> previous
 *
 * the way a photo viewer pages. Omit a callback (or pass undefined at the end
 * of the list) and that direction does nothing.
 *
 * Built from two single-direction `useSwipeGestures` instances so each one can
 * apply the shared start guard (`canStartHorizontalSwipe`) for its own direction: a
 * swipe never begins on a text field, a resize grip, `data-no-swipe-dismiss`
 * content, a portal, or a strip that would scroll that way.
 *
 * Nested surfaces: one swipe pages one surface. The innermost surface that
 * actually pages claims the touch, so a calendar inside a paged modal flips the
 * month, not the modal's item; an inner surface with nothing that way (the end
 * of its list) leaves the swipe to the surface around it.
 *
 * Not gated on a coarse pointer or the web bundle: touch handlers only run for
 * a touch, so a mouse never fires them, and a tablet with a trackpad attached
 * reports a fine pointer while the finger still works.
 */

import { useRef } from 'react';
import { useSwipeGestures } from '../utils/useSwipeGestures';
import type { TouchHandlers } from '../utils/useEdgeSwipeHandlers';
import { canStartHorizontalSwipe } from '../utils/swipeStartGuard';
import { GESTURE_THRESHOLDS } from '../../utils/touch';

export interface UseSwipeNavigationOptions {
	/** Go to the previous item. Undefined when there is none. */
	onPrevious?: () => void;
	/** Go to the next item. Undefined when there is none. */
	onNext?: () => void;
	/** Arm the gesture (default true). */
	enabled?: boolean;
}

/** Native touchend events a nested navigation surface already paged on. */
const pagedTouches = new WeakSet<Event>();

export function useSwipeNavigation({
	onPrevious,
	onNext,
	enabled = true,
}: UseSwipeNavigationOptions): TouchHandlers {
	// Set by whichever callback fires during one touchend, so the event can be
	// marked as spent for the surfaces it bubbles to next.
	const pagedRef = useRef(false);
	const page = (go: (() => void) | undefined) =>
		go &&
		(() => {
			pagedRef.current = true;
			go();
		});

	const nextSwipe = useSwipeGestures({
		onSwipeLeft: page(onNext),
		enabled: enabled && !!onNext,
		maxTime: GESTURE_THRESHOLDS.deliberateSwipeTime,
		trackState: false,
	});
	const previousSwipe = useSwipeGestures({
		onSwipeRight: page(onPrevious),
		enabled: enabled && !!onPrevious,
		maxTime: GESTURE_THRESHOLDS.deliberateSwipeTime,
		trackState: false,
	});

	return {
		onTouchStart: (e) => {
			if (!enabled) return;
			if (onNext && canStartHorizontalSwipe(e, 'left')) nextSwipe.handlers.onTouchStart(e);
			if (onPrevious && canStartHorizontalSwipe(e, 'right')) {
				previousSwipe.handlers.onTouchStart(e);
			}
		},
		onTouchMove: (e) => {
			nextSwipe.handlers.onTouchMove(e);
			previousSwipe.handlers.onTouchMove(e);
		},
		onTouchEnd: (e) => {
			if (pagedTouches.has(e.nativeEvent)) {
				// An inner surface already paged on this touch: stand down.
				nextSwipe.handlers.onTouchCancel(e);
				previousSwipe.handlers.onTouchCancel(e);
				return;
			}
			pagedRef.current = false;
			nextSwipe.handlers.onTouchEnd(e);
			previousSwipe.handlers.onTouchEnd(e);
			if (pagedRef.current) pagedTouches.add(e.nativeEvent);
		},
		onTouchCancel: (e) => {
			nextSwipe.handlers.onTouchCancel(e);
			previousSwipe.handlers.onTouchCancel(e);
		},
	};
}

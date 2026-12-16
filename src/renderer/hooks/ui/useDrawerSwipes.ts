/**
 * useDrawerSwipes - open and close the Left Bar and Right Bar with a finger.
 *
 * Four gestures, the same on a phone, a tablet and a touchscreen laptop:
 *
 *   - swipe in from the LEFT screen edge   -> open the Left Bar
 *   - swipe in from the RIGHT screen edge  -> open the Right Bar
 *   - swipe an open Left Bar to the left   -> close it
 *   - swipe an open Right Bar to the right -> close it
 *
 * This used to be armed only below 768px, where the panels float as drawers.
 * A tablet held sideways (an iPad mini is 1133pt wide) is far above that line,
 * so it got no gesture at all and had only the header buttons. The gesture
 * does not depend on the panels being drawers: above the line they are
 * columns, and the same swipes fold and unfold them.
 *
 * What does change with the layout:
 *
 *   - NARROW (drawers): one drawer at a time. An edge swipe opens a drawer only
 *     while both are closed, and the backdrop closes whichever one is open.
 *   - WIDE (columns): both panels can be open at once, so each side is armed on
 *     its own and each panel closes only itself. One shared "close" gesture was
 *     correct for drawers and wrong here: a swipe right on the Left Bar would
 *     have closed the Right Bar.
 *
 * A gesture never starts from a text field, a resize grip, a strip that would
 * scroll that way, or content that belongs to a portal or sits under a modal.
 *
 * Gated on the web-desktop bundle, NOT on a coarse primary pointer: touch
 * handlers only ever run for a touch, so a pointer query adds nothing except a
 * way to fail on a tablet with a mouse or trackpad attached, where the primary
 * pointer reads as fine and the finger still works. The gestures keep their
 * state in refs (`trackState: false`), because every touch on either panel
 * reaches them and the component that owns this hook is the app root.
 */

import { useCallback } from 'react';
import { useSwipeGestures } from '../utils/useSwipeGestures';
import { useEdgeSwipeHandlers, type TouchHandlers } from '../utils/useEdgeSwipeHandlers';
import { isWebDesktop } from '../../utils/runtimeContext';
import {
	SWIPE_START_IGNORED_SELECTOR,
	swipeWouldScroll,
	type HorizontalSwipeDirection,
} from '../../utils/touch';

export interface UseDrawerSwipesOptions {
	/** Panels are floating drawers (xs / sm), not columns. */
	isNarrowViewport: boolean;
	/** The Left Bar is expanded: not folded to its strip and not hidden. */
	leftOpen: boolean;
	rightOpen: boolean;
	openLeft: () => void;
	closeLeft: () => void;
	openRight: () => void;
	closeRight: () => void;
	/**
	 * Read when a touch lands; true while something covers the app (a modal).
	 * The app shell sees every touch in the React tree, a modal's included.
	 */
	isBlocked?: () => boolean;
	/** Override the runtime gate; defaults to the web-desktop bundle. */
	enabled?: boolean;
}

export interface DrawerSwipeHandlers {
	/** Spread on the app shell root: the edge swipes that OPEN a panel. */
	edge: Partial<TouchHandlers>;
	/** Spread on the Left Bar's host: swipe left to close it. */
	leftPanel: Partial<TouchHandlers>;
	/** Spread on the Right Bar's host: swipe right to close it. */
	rightPanel: Partial<TouchHandlers>;
	/** Spread on the narrow-viewport backdrop: closes whichever drawer is open. */
	backdrop: Partial<TouchHandlers>;
}

const NO_HANDLERS: Partial<TouchHandlers> = {};

/**
 * Longest a panel swipe may take, in ms. The shared default (300ms) is tuned
 * for a flick on a phone; a finger crossing a 384px tablet panel is slower,
 * and a deliberate 150px swipe measured at exactly 300ms was being dropped.
 * The distance floor and the mostly-horizontal test still apply.
 */
export const DRAWER_SWIPE_MAX_TIME_MS = 500;

export function useDrawerSwipes({
	isNarrowViewport,
	leftOpen,
	rightOpen,
	openLeft,
	closeLeft,
	openRight,
	closeRight,
	isBlocked,
	enabled,
}: UseDrawerSwipesOptions): DrawerSwipeHandlers {
	const active = enabled ?? isWebDesktop();
	// A narrow viewport shows one drawer at a time, so an open drawer disarms
	// BOTH edges. In columns each side answers only for itself.
	const leftEdgeArmed = active && !leftOpen && !(isNarrowViewport && rightOpen);
	const rightEdgeArmed = active && !rightOpen && !(isNarrowViewport && leftOpen);

	const openLeftSwipe = useSwipeGestures({
		onSwipeRight: openLeft,
		enabled: leftEdgeArmed,
		maxTime: DRAWER_SWIPE_MAX_TIME_MS,
		trackState: false,
	});
	const openRightSwipe = useSwipeGestures({
		onSwipeLeft: openRight,
		enabled: rightEdgeArmed,
		maxTime: DRAWER_SWIPE_MAX_TIME_MS,
		trackState: false,
	});
	const closeLeftSwipe = useSwipeGestures({
		onSwipeLeft: closeLeft,
		enabled: active && leftOpen,
		maxTime: DRAWER_SWIPE_MAX_TIME_MS,
		trackState: false,
	});
	const closeRightSwipe = useSwipeGestures({
		onSwipeRight: closeRight,
		enabled: active && rightOpen,
		maxTime: DRAWER_SWIPE_MAX_TIME_MS,
		trackState: false,
	});

	/**
	 * Let a gesture begin only where it cannot be mistaken for something else.
	 * Gating the START is enough: `useSwipeGestures` ignores a move or an end
	 * for a touch it never saw land.
	 */
	const gated = useCallback(
		(handlers: TouchHandlers, direction: HorizontalSwipeDirection): TouchHandlers => ({
			...handlers,
			onTouchStart: (e: React.TouchEvent) => {
				const host = e.currentTarget;
				const target = e.target instanceof Element ? e.target : null;
				// A portal's touches bubble through the React tree to this host
				// without being inside it on screen (a context menu, a popover).
				if (!target || !host.contains(target)) return;
				if (isBlocked?.()) return;
				if (target.closest(SWIPE_START_IGNORED_SELECTOR)) return;
				if (swipeWouldScroll(target, direction, host)) return;
				handlers.onTouchStart(e);
			},
		}),
		[isBlocked]
	);

	const edge = useEdgeSwipeHandlers(
		gated(openLeftSwipe.handlers, 'right'),
		gated(openRightSwipe.handlers, 'left'),
		leftEdgeArmed || rightEdgeArmed
	);

	if (!active) {
		return {
			edge: NO_HANDLERS,
			leftPanel: NO_HANDLERS,
			rightPanel: NO_HANDLERS,
			backdrop: NO_HANDLERS,
		};
	}
	return {
		edge,
		leftPanel: leftOpen ? gated(closeLeftSwipe.handlers, 'left') : NO_HANDLERS,
		rightPanel: rightOpen ? gated(closeRightSwipe.handlers, 'right') : NO_HANDLERS,
		// The backdrop is bare: nothing to scroll or type into, and it only
		// exists while exactly one drawer is open.
		backdrop: leftOpen
			? closeLeftSwipe.handlers
			: rightOpen
				? closeRightSwipe.handlers
				: NO_HANDLERS,
	};
}

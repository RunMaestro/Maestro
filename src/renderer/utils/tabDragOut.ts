/**
 * Tear-off detection for tab chips (Tab Windows): a chip dragged away from its
 * tab strip and released where no drop target took it pops out into a tab
 * window, as a tab torn off a browser's strip opens a new window.
 *
 * The rule cannot be "released outside the window": a maximized window on a
 * single display leaves no outside to drop onto. So `dragend` is read instead:
 *
 * - `dropEffect` is `'none'` when nothing took the drop. A chip reorder, a tile
 *   drop onto the main panel, and a text drop into another app all report
 *   another effect, so they never pop out.
 * - The release point must lie off the strip (outside its rectangle, widened by
 *   {@link TAB_TEAR_OFF_MARGIN}), so a reorder dropped between two chips or past
 *   the last one stays a reorder.
 *
 * The client point decides "off the strip", which holds for a release outside
 * the window too (it lies outside the viewport). The screen point is returned
 * for placing the new window.
 */

/** How far (px) beyond the strip's edges a release still counts as on it. */
export const TAB_TEAR_OFF_MARGIN = 24;

/** The `dragend` fields this check reads (a React or DOM drag event). */
export interface TabDragEndSample {
	clientX: number;
	clientY: number;
	screenX: number;
	screenY: number;
	dataTransfer: Pick<DataTransfer, 'dropEffect'> | null;
}

/** The strip's rectangle in client coordinates. */
export type StripRect = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

/**
 * The screen point a chip was torn off to, or null when a drop target took
 * it, or it was released on (or next to) the strip. A release reported at
 * exactly (0, 0) on screen is treated as "no point": some platforms report it
 * for a cancelled drag.
 */
export function tabTearOffPoint(
	e: TabDragEndSample,
	strip: StripRect
): { x: number; y: number } | null {
	if (e.dataTransfer && e.dataTransfer.dropEffect !== 'none') return null;
	const { clientX, clientY, screenX, screenY } = e;
	if (![clientX, clientY, screenX, screenY].every(Number.isFinite)) return null;
	if (screenX === 0 && screenY === 0) return null;
	const onStrip =
		clientX >= strip.left - TAB_TEAR_OFF_MARGIN &&
		clientX <= strip.right + TAB_TEAR_OFF_MARGIN &&
		clientY >= strip.top - TAB_TEAR_OFF_MARGIN &&
		clientY <= strip.bottom + TAB_TEAR_OFF_MARGIN;
	return onStrip ? null : { x: screenX, y: screenY };
}

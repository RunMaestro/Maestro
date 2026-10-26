/**
 * Drag-out detection for tab chips (Tab Windows): a chip released outside its
 * window, where nothing took the drop, pops out into a tab window.
 *
 * `dragend` fires on the source chip wherever the drag ends, with the release
 * point in screen coordinates and the effect the drop target accepted. A drop
 * on another chip, a tiled pane, or the bar reports a `dropEffect` other than
 * `'none'`, so only an unclaimed release counts. The window's own outer
 * bounds come from `window.screenX` / `outerWidth`, so no IPC round trip is
 * needed mid-gesture.
 */

import { isPointOutsideWindowBounds, type WindowBounds } from '../../shared/window-types';

/** The `dragend` fields this check reads (a React or DOM drag event). */
export interface TabDragEndSample {
	screenX: number;
	screenY: number;
	dataTransfer: Pick<DataTransfer, 'dropEffect'> | null;
}

/** The fields of `window` that give its outer bounds on screen. */
export type WindowScreenFrame = Pick<Window, 'screenX' | 'screenY' | 'outerWidth' | 'outerHeight'>;

/**
 * The screen point a chip was dragged out to, or null when the drag ended
 * inside `frame` or a drop target claimed it. A release reported at exactly
 * (0, 0) is treated as "no point": some platforms report it for a cancelled
 * drag.
 */
export function tabDragOutPoint(
	e: TabDragEndSample,
	frame: WindowScreenFrame = window
): { x: number; y: number } | null {
	if (e.dataTransfer && e.dataTransfer.dropEffect !== 'none') return null;
	const point = { x: e.screenX, y: e.screenY };
	if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
	if (point.x === 0 && point.y === 0) return null;
	const bounds: WindowBounds = {
		x: frame.screenX,
		y: frame.screenY,
		width: frame.outerWidth,
		height: frame.outerHeight,
	};
	return isPointOutsideWindowBounds(point, bounds) ? point : null;
}

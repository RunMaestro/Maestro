/**
 * The math of a picture that is zoomed and moved inside a container.
 *
 * `x` and `y` say how far the picture's center is from the container's center, so
 * a fitted picture is `{ zoom: 1, x: 0, y: 0 }` whatever its size.
 */
import type { TouchPoint } from './touch';

export interface PanZoomView {
	zoom: number;
	x: number;
	y: number;
}

interface Size {
	width: number;
	height: number;
}

export const FITTED_VIEW: PanZoomView = { zoom: 1, x: 0, y: 0 };

/** Zoom by `factor` and keep `about` (measured from the container's center) where it is on screen. */
export function zoomViewAbout(
	view: PanZoomView,
	factor: number,
	about: TouchPoint,
	limits: { min: number; max: number }
): PanZoomView {
	const zoom = Math.min(limits.max, Math.max(limits.min, view.zoom * factor));
	const s = zoom / view.zoom;
	return { zoom, x: about.x - s * (about.x - view.x), y: about.y - s * (about.y - view.y) };
}

/**
 * Hold a view so that a picture larger than the container covers it, and a smaller
 * one stays centered. `picture` is the picture's size at zoom 1.
 */
export function clampView(view: PanZoomView, picture: Size, container: Size): PanZoomView {
	const clamp = (offset: number, size: number, room: number) => {
		const reach = (size * view.zoom - room) / 2;
		return reach > 0 ? Math.min(reach, Math.max(-reach, offset)) : 0;
	};
	return {
		zoom: view.zoom,
		x: clamp(view.x, picture.width, container.width),
		y: clamp(view.y, picture.height, container.height),
	};
}

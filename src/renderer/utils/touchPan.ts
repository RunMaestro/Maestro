/**
 * One finger on a surface that draws somebody else's page: a tap, or a pan.
 *
 * The browser cannot scroll such a surface (a streamed page is a picture, and the
 * Design Mode layer only covers one), so the surface has to turn the finger into
 * scroll steps itself. Feed it the surface's pointer events for `touch` pointers.
 */
import { isTapGesture, type TouchPoint } from './touch';

export interface TouchPanPointer {
	pointerId: number;
	isPrimary: boolean;
	clientX: number;
	clientY: number;
}

export interface TouchPanHandlers {
	/**
	 * The finger moved. The deltas are client px in wheel direction: positive
	 * scrolls toward the end, which is the finger moving up or left.
	 */
	onPan: (at: TouchPoint, dx: number, dy: number) => void;
	/** The finger lifted about where it landed. `at` is where it landed. */
	onTap: (at: TouchPoint) => void;
}

export interface TouchPan {
	down: (event: TouchPanPointer) => void;
	move: (event: TouchPanPointer, handlers: Pick<TouchPanHandlers, 'onPan'>) => void;
	up: (event: TouchPanPointer, handlers: Pick<TouchPanHandlers, 'onTap'>) => void;
	/** The system took the touch: neither a tap nor more pan. */
	cancel: () => void;
}

export function createTouchPan(): TouchPan {
	let touch: { id: number; start: TouchPoint; last: TouchPoint; panning: boolean } | null = null;
	const at = (event: TouchPanPointer): TouchPoint => ({ x: event.clientX, y: event.clientY });

	return {
		down: (event) => {
			// A second finger neither starts a gesture nor disturbs the first one's.
			if (!event.isPrimary) return;
			touch = { id: event.pointerId, start: at(event), last: at(event), panning: false };
		},
		move: (event, { onPan }) => {
			if (!touch || touch.id !== event.pointerId) return;
			const point = at(event);
			if (!touch.panning) {
				if (isTapGesture(touch.start, point)) return;
				// The travel that told a pan from a tap is not scrolled, so the page
				// does not jump as the pan begins.
				touch.panning = true;
				touch.last = point;
				return;
			}
			const { last } = touch;
			touch.last = point;
			onPan(point, last.x - point.x, last.y - point.y);
		},
		up: (event, { onTap }) => {
			if (!touch || touch.id !== event.pointerId) return;
			const { start, panning } = touch;
			touch = null;
			if (!panning) onTap(start);
		},
		cancel: () => {
			touch = null;
		},
	};
}

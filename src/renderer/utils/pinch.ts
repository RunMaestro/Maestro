/**
 * Two or more fingers on a surface: how far they spread and where they went.
 *
 * For a surface with `touch-action: none`, where the browser does not zoom by
 * itself. Feed it every `touch` pointer event of the surface. From the second
 * finger until the last one lifts, the touch belongs to the pinch: each call
 * answers true, and the caller keeps the event from whatever handles one finger.
 */
import type { TouchPanPointer } from './touchPan';
import type { TouchPoint } from './touch';

export interface PinchStep {
	/** The point between the fingers, in client px. */
	at: TouchPoint;
	/** How far that point moved, in client px. */
	dx: number;
	dy: number;
	/** How much further apart the fingers are: 1 for no change. */
	factor: number;
}

export interface Pinch {
	down: (event: TouchPanPointer) => boolean;
	move: (event: TouchPanPointer, onPinch: (step: PinchStep) => void) => boolean;
	/** The finger lifted, or the system took it. */
	up: (event: TouchPanPointer) => boolean;
}

export function createPinch(): Pinch {
	const touches = new Map<number, TouchPoint>();
	let pinching = false;

	const measure = () => {
		const points = [...touches.values()];
		const x = points.reduce((sum, point) => sum + point.x, 0) / points.length;
		const y = points.reduce((sum, point) => sum + point.y, 0) / points.length;
		const spread = points.reduce((sum, point) => sum + Math.hypot(point.x - x, point.y - y), 0);
		return { x, y, spread };
	};

	return {
		down: (event) => {
			// A new first finger: whatever is still here lost its lift.
			if (event.isPrimary) {
				touches.clear();
				pinching = false;
			}
			touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
			if (touches.size > 1) pinching = true;
			return pinching;
		},
		move: (event, onPinch) => {
			if (!touches.has(event.pointerId)) return pinching;
			const before = measure();
			touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
			if (!pinching) return false;
			const after = measure();
			onPinch({
				at: { x: after.x, y: after.y },
				dx: after.x - before.x,
				dy: after.y - before.y,
				// One finger left has no spread: it only moves the picture.
				factor: before.spread > 0 && after.spread > 0 ? after.spread / before.spread : 1,
			});
			return true;
		},
		up: (event) => {
			const wasPinching = pinching;
			touches.delete(event.pointerId);
			if (touches.size === 0) pinching = false;
			return wasPinching;
		},
	};
}

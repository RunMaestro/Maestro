import { useEffect, type RefObject } from 'react';
import { followMotionClock } from '../../utils/motionClock';

/**
 * Drive the paused animations of `ref` and its descendants from the shared
 * motion clock while `active`. See `src/renderer/utils/motionClock.ts` for why a
 * decorative loop is moved by a timer instead of left running.
 */
export function useMotionClock(
	ref: RefObject<HTMLElement | SVGElement | null>,
	active: boolean
): void {
	useEffect(() => {
		if (!active || !ref.current) return;
		return followMotionClock(ref.current);
	}, [ref, active]);
}

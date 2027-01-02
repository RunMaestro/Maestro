/**
 * One slow, shared clock for small decorative loops.
 *
 * A running CSS animation wakes the compositor and the GPU process on every
 * vsync, 120 times a second on a ProMotion display, for as long as it runs.
 * `steps()` timing cuts the frames DRAWN but not those wake-ups: measured on the
 * header wand alone (Dec 2026, Electron 42, 120 Hz), a smooth loop cost 8.7% of
 * a core, a stepped loop 5.2%, and the same keyframes moved by this clock 2.5%.
 *
 * So the animation itself never runs. Its CSS declares the keyframes `paused`
 * with `animation-delay: var(--motion-clock, 0s)`, and each tick moves that
 * delay, which seeks the paused animation to the next position. The look stays
 * in the stylesheet, and between ticks nothing in the window is animating.
 *
 * The variable is written on each following element, never on `<html>`: an
 * inherited variable on the root restyles the whole document.
 */

import { MOTION_PAUSED_CLASS } from './motionPause';

/** Five positions a second: twelve across a 2.4s breath. */
export const MOTION_CLOCK_TICK_MS = 200;

export const MOTION_CLOCK_VARIABLE = '--motion-clock';

type ClockedElement = HTMLElement | SVGElement;

const followers = new Set<ClockedElement>();
let timer: ReturnType<typeof setInterval> | null = null;

function shouldHoldStill(): boolean {
	return (
		document.documentElement.classList.contains(MOTION_PAUSED_CLASS) ||
		(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false)
	);
}

function seek(element: ClockedElement): void {
	// Read from the page clock rather than counted, so every follower is in phase
	// and moves in the same frame however late it joined.
	const tick = Math.floor(performance.now() / MOTION_CLOCK_TICK_MS);
	element.style.setProperty(MOTION_CLOCK_VARIABLE, `-${tick * MOTION_CLOCK_TICK_MS}ms`);
}

/**
 * Move `element`'s paused animations, and those of its descendants, with the
 * shared clock. Returns a disposer. The timer runs only while something follows.
 */
export function followMotionClock(element: ClockedElement): () => void {
	followers.add(element);
	seek(element);
	timer ??= setInterval(() => {
		if (!shouldHoldStill()) followers.forEach(seek);
	}, MOTION_CLOCK_TICK_MS);

	return () => {
		followers.delete(element);
		element.style.removeProperty(MOTION_CLOCK_VARIABLE);
		if (followers.size === 0 && timer !== null) {
			clearInterval(timer);
			timer = null;
		}
	};
}

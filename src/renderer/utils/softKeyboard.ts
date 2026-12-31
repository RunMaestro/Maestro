/**
 * Opening a surface with its text field focused and the on-screen keyboard up.
 *
 * iOS shows the keyboard only for a `focus()` that runs synchronously inside
 * the user's tap. A surface opened by that tap mounts its field later (a lazy
 * chunk, an effect, an animation frame), so focusing it then moves the caret
 * and leaves the keyboard down.
 *
 * So the tap focuses a stand-in field, and the surface's own mount focus takes
 * over from it. Measured in iOS Safari: a hand-off BEFORE the keyboard is up
 * cancels it, and focusing the stand-in again does not bring it back. The
 * surface therefore opens when the keyboard has arrived, not in the tap.
 */

import { isWebDesktop } from './runtimeContext';
import { isCoarsePointer } from './touch';

/** Less than this is browser chrome moving, not a keyboard. */
const SOFT_KEYBOARD_MIN_HEIGHT = 50;

export const SOFT_KEYBOARD_HOLDER_ATTR = 'data-soft-keyboard-holder';

/**
 * The longest a surface waits for the keyboard. It usually arrives in about
 * 200 ms; a tablet with a hardware keyboard never shows one.
 */
export const SOFT_KEYBOARD_WAIT_MS = 400;

/** How long the stand-in then waits for the surface's field (a chunk over a slow tunnel). */
export const SOFT_KEYBOARD_HOLD_MS = 5_000;

/** Above this the user has pinch-zoomed, so a short viewport is not a keyboard. */
const PINCH_ZOOM_SCALE = 1.01;

export function isPinchZoomed(viewport: VisualViewport): boolean {
	return (viewport.scale ?? 1) > PINCH_ZOOM_SCALE;
}

/**
 * Pixels the on-screen keyboard covers at the bottom of the page, or 0 when it
 * is down.
 *
 * Measured against `#root` (100dvh, which the keyboard does not change) and NOT
 * `window.innerHeight`: when iOS WebKit pans the page to reveal a focused field
 * it shrinks `innerHeight` to the visible height too, and the order in which
 * the two change differs between events. `offsetTop` stays out of the sum
 * because iOS pans that on input focus while the keyboard is still open.
 */
export function softKeyboardHeight(): number {
	const viewport = typeof window === 'undefined' ? null : window.visualViewport;
	if (!viewport || isPinchZoomed(viewport)) return 0;
	const pageHeight = document.getElementById('root')?.offsetHeight || window.innerHeight;
	const height = pageHeight - viewport.height;
	return height > SOFT_KEYBOARD_MIN_HEIGHT ? height : 0;
}

let dropPending: (() => void) | null = null;

/**
 * Run `open` so the text field of the surface it opens gets the keyboard. Call
 * it synchronously in the tap handler. Without a touch keyboard (the Electron
 * app, a mouse) it runs `open` at once and does nothing else.
 */
export function openWithSoftKeyboard(open: () => void): void {
	if (!isWebDesktop() || !isCoarsePointer()) {
		open();
		return;
	}
	// A second tap replaces the first, it does not open two surfaces.
	dropPending?.();

	const holder = document.createElement('input');
	holder.type = 'text';
	holder.setAttribute(SOFT_KEYBOARD_HOLDER_ATTR, '');
	holder.setAttribute('aria-hidden', 'true');
	holder.autocomplete = 'off';
	holder.tabIndex = -1;
	// Painted (iOS ignores a display:none field) but not seen, at the top so iOS
	// has no reason to scroll, and 16px so it has none to zoom.
	holder.style.cssText =
		'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;pointer-events:none;';
	document.body.appendChild(holder);

	const viewport = window.visualViewport;
	let timer: ReturnType<typeof setTimeout>;
	const stopWaiting = () => {
		clearTimeout(timer);
		viewport?.removeEventListener('resize', onResize);
	};
	const drop = () => {
		stopWaiting();
		if (dropPending === drop) dropPending = null;
		holder.remove();
	};
	const start = () => {
		stopWaiting();
		// Deferred: the blur fires while focus is still on its way to the real field.
		holder.addEventListener('blur', () => setTimeout(drop, 0), { once: true });
		timer = setTimeout(drop, SOFT_KEYBOARD_HOLD_MS);
		open();
	};
	const onResize = () => {
		if (softKeyboardHeight() > 0) start();
	};

	dropPending = drop;
	holder.focus({ preventScroll: true });
	if (softKeyboardHeight() > 0) {
		start();
		return;
	}
	viewport?.addEventListener('resize', onResize);
	timer = setTimeout(start, SOFT_KEYBOARD_WAIT_MS);
}

/**
 * Whether the Left Bar and the Right Bar can both be open as columns.
 *
 * The shell is one flex row: the Left Bar never shrinks, the main panel holds a
 * floor, and the Right Bar shrinks only as far as its content allows. When the
 * three do not fit, nothing yields and the row overflows the (clipped) shell:
 * on an upright iPad Air (820pt) with both panels open the Right Bar ran 152px
 * past the screen edge, taking its Auto Run tab and the end of every file name
 * with it. Measured, not inferred.
 *
 * Nothing in CSS can pick which panel gives way, so the answer is a rule:
 * when both cannot fit, only one is open (`useSidePanelFit`). This is the same
 * mutual exclusion the drawers already have below 768px, extended to any width
 * where the columns do not fit.
 */

import { RIGHT_PANEL_MIN_WIDTH } from '../constants/rightPanel';

/** Narrowest the main panel may be beside the side panels. MainPanel sets it. */
export const MAIN_PANEL_MIN_WIDTH = 400;

export interface SidePanelFitInput {
	/** Live `window.innerWidth`. */
	viewportWidth: number;
	/** The open Left Bar's width. */
	leftWidth: number;
}

/**
 * True when an open Left Bar of `leftWidth`, the main panel at its floor, and
 * the Right Bar at its minimum all fit across the viewport.
 */
export function sidePanelsFit({ viewportWidth, leftWidth }: SidePanelFitInput): boolean {
	return leftWidth + MAIN_PANEL_MIN_WIDTH + RIGHT_PANEL_MIN_WIDTH <= viewportWidth;
}

import type { ModalSize, ModalViewport } from '../../utils/modalSizing';

/** Top rail of the gold frame at its heaviest, px: the size the pieces are cut
    for (1:1 on a 2x screen). The side rails come out 4/3 of this, and the
    frame thins down on a window too small to hang it at full weight. */
export const ABOUT_FRAME_THICKNESS = 48;

/** Air between the frame and the window edge, px. Matches the 4px the fitted
    frame keeps spare (`.gilt-fit` in GiltFrame.css). */
export const ABOUT_FRAME_MARGIN = 4;

/** 680px keeps the four stat tiles and the two-column ticket on one line each. */
export const ABOUT_WIDTH = 680;

/**
 * The About card's size when nothing is saved: the fixed width, and every pixel
 * of height the window leaves once the frame hangs at full weight above and
 * below it, so the hero, achievements, the ticket and the buttons show with as
 * little scrolling as the screen allows. Modal still clamps the result (its
 * viewport cap and the card's minSize), and on a window too short for that
 * minimum the fitted frame thins instead.
 */
export function aboutDefaultSize(viewport: ModalViewport): ModalSize {
	return {
		width: ABOUT_WIDTH,
		height: Math.round(viewport.height - 2 * (ABOUT_FRAME_THICKNESS + ABOUT_FRAME_MARGIN)),
	};
}

/**
 * Geometry measured from the alpha channel of did-you-know-frame.png, valid
 * only for that exact file. If the asset is ever recropped or replaced,
 * re-measure these values from the new alpha channel; never adjust them by eye.
 */
const FRAME_WIDTH_PX = 1280;
const FRAME_HEIGHT_PX = 750;

export const FRAME_ASPECT = FRAME_WIDTH_PX / FRAME_HEIGHT_PX;

/**
 * The frame's opening, in source pixels, as a half-open box [left, right) x
 * [top, bottom): the bounding box of the connected region of pixels with
 * alpha < 255 that holds the center. That includes the anti-aliased rim
 * (alpha 22 to 254), so nothing behind the frame shows through it.
 */
const OPENING_PX = { left: 183, top: 181, right: 1098, bottom: 568 };

/**
 * The card runs this many source pixels under the opaque rim. When the frame is
 * scaled, the browser blends the rim's first opaque pixel with the transparent
 * one beside it, so a card that stops exactly at the opening leaves a seam the
 * backdrop shows through (a light band over a light theme). Every pixel of this
 * ring is opaque (alpha 254 or 255), so the frame still hides the card's edge.
 */
const BLEED_PX = 1;

const percentOf = (px: number, total: number) => (px / total) * 100;

/** Percentages of the full frame image, for an absolutely placed aperture. */
export const APERTURE_INSET = {
	left: percentOf(OPENING_PX.left - BLEED_PX, FRAME_WIDTH_PX),
	top: percentOf(OPENING_PX.top - BLEED_PX, FRAME_HEIGHT_PX),
	right: percentOf(FRAME_WIDTH_PX - OPENING_PX.right - BLEED_PX, FRAME_WIDTH_PX),
	bottom: percentOf(FRAME_HEIGHT_PX - OPENING_PX.bottom - BLEED_PX, FRAME_HEIGHT_PX),
};

/**
 * How About Maestro spends the height its window gives it.
 *
 * The card is as tall as its content, up to a cap (the window less the frame,
 * or the height the user dragged to), and its content is a fixed stack, so any
 * height between that stack and the cap is spare. The spare goes, in order, to
 * the conductor's medallion (it grows from its smallest size to its largest),
 * then to the badge timeline (printed open once it fits). What is left stays
 * off screen: the card stops at its content. A card with nothing to spare gets
 * the smallest medallion and a closed timeline, and scrolls.
 *
 * Pure: the measuring lives in `useAboutLayout`.
 */

/** The medallion (portrait and gold ring) at its smallest and largest, px. */
export const ABOUT_MEDALLION_MIN = 88;
export const ABOUT_MEDALLION_MAX = 168;

/** The medallion grows in these steps, so half of it is always a whole pixel. */
const MEDALLION_STEP = 4;

/** Padding round the stack under the hall, px. The medallion is centered on the
    achievement card's top edge, this far below the hall. */
export const ABOUT_STACK_PADDING = 14;

/** The hall above the medallion, px: the marquee at its smallest (14px type,
    about 148px tall), the version plate, and the air round them. */
export const ABOUT_HERO_STAGE_HEIGHT = 190;

/**
 * Spare height a larger layout must leave over before it is taken, px. A layout
 * is given up only once it no longer fits, so this is the dead band between the
 * two: a line that wraps as a scrollbar comes and goes cannot flip the layout
 * back and forth, and a window dragged across a threshold does not flicker.
 */
export const ABOUT_LAYOUT_SLACK = 24;

export interface AboutLayout {
	/** The medallion's size, px. */
	medallion: number;
	/** Whether the badge timeline is printed open. */
	timelineOpen: boolean;
}

/** The layout of a window with nothing to spare, and of one not measured yet. */
export const ABOUT_COMPACT_LAYOUT: AboutLayout = {
	medallion: ABOUT_MEDALLION_MIN,
	timelineOpen: false,
};

/** How far the medallion reaches up into the hall, px. */
export function aboutHeroOverlap(medallion: number): number {
	return Math.max(0, medallion / 2 - ABOUT_STACK_PADDING);
}

/** The shortest the hall may be for a medallion of this size, px. */
export function aboutHeroMinHeight(medallion: number): number {
	return ABOUT_HERO_STAGE_HEIGHT + aboutHeroOverlap(medallion);
}

export interface AboutLayoutInput {
	/** Height of the scrolling body (the hall and the stack share it), px. 0 = not measured. */
	bodyHeight: number;
	/** How much taller the card, and with it the body, may still grow before it
	    reaches its cap, px. 0 = it is at its cap. */
	bodyRoom?: number;
	/** Height of the stack under the hall as it stands now, px. 0 = not measured. */
	stackHeight: number;
	/** The layout `stackHeight` was measured under. */
	current: AboutLayout;
	/** Height the open timeline adds to the stack, px. 0 = there is no timeline. */
	timelineHeight: number;
}

/** The largest layout that costs no more than `spare`. */
function spend(spare: number, timelineHeight: number): AboutLayout {
	const growth = Math.floor(Math.max(0, spare) / MEDALLION_STEP) * MEDALLION_STEP;
	const medallion = Math.min(ABOUT_MEDALLION_MAX, ABOUT_MEDALLION_MIN + growth);
	const left = spare - (medallion - ABOUT_MEDALLION_MIN);
	return {
		medallion,
		timelineOpen: timelineHeight > 0 && medallion === ABOUT_MEDALLION_MAX && left >= timelineHeight,
	};
}

/**
 * The layout for a measured window. The stack's height is first taken back to
 * what it would be under the compact layout (half the medallion's growth sits
 * in the stack, half in the hall; the open timeline is all in the stack), so the
 * spare, and with it the answer, is the same whichever layout was on screen
 * when the measurement was taken.
 */
export function planAboutLayout({
	bodyHeight,
	bodyRoom = 0,
	stackHeight,
	current,
	timelineHeight,
}: AboutLayoutInput): AboutLayout {
	if (bodyHeight <= 0 || stackHeight <= 0) return current;

	const compactStack =
		stackHeight -
		(current.medallion - ABOUT_MEDALLION_MIN) / 2 -
		(current.timelineOpen ? timelineHeight : 0);
	// Planned against the card at its cap, so a card that fits its content is
	// not mistaken for one with nothing to spare.
	const spare =
		bodyHeight + Math.max(0, bodyRoom) - aboutHeroMinHeight(ABOUT_MEDALLION_MIN) - compactStack;

	const fits = spend(spare, timelineHeight);
	const fitsWithSlack = spend(spare - ABOUT_LAYOUT_SLACK, timelineHeight);

	return {
		// Grow only to what fits with slack; shrink only to what fits.
		medallion: Math.min(fits.medallion, Math.max(fitsWithSlack.medallion, current.medallion)),
		timelineOpen: current.timelineOpen ? fits.timelineOpen : fitsWithSlack.timelineOpen,
	};
}

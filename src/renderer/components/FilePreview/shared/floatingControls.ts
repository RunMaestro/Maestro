/**
 * Room the last lines of a File Preview document need to scroll clear of the
 * round controls floating in the pane's bottom corners (the Table of Contents
 * button sits ~56px off the bottom edge).
 *
 * The clearance belongs at the END OF THE SCROLLED CONTENT, never under the
 * scroller. Text runs under the floating controls while the reader is mid
 * document and only clears them once scrolled to the bottom. The Rich tier
 * scrolls inside FilePreview's content column, so the column carries it as
 * bottom padding. The tiers that own their scroller (Fast markdown, Fast text,
 * Giant, the editor) fill the column edge to edge instead; padding the column
 * there would shrink their scroller and leave a dead band at the bottom of the
 * pane, so each of those carries the clearance inside its own scroller.
 */
export const FLOATING_CONTROLS_CLEARANCE_PX = 96;

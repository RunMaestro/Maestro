/**
 * FittingPillRow - a one-line row of pills that drops whole pills when space is
 * tight, instead of clipping them or letting them paint over their neighbours.
 *
 * The last child is dropped first, so order children most important first. It
 * takes any number of pills and needs no measuring: the row wraps, and it is
 * exactly one line tall with its overflow hidden, so a pill that does not fit
 * lands on a second line nobody sees.
 *
 * The zero-width `::before` does two jobs. It holds the first line at the row's
 * full height, which keeps the pills centered and the second line fully out of
 * view. It also sits ahead of the first pill, so even that one wraps away when
 * it does not fit (a flex item alone on its line would overflow instead). Its
 * negative margin cancels the gap after it.
 *
 * Put the row in the middle track of a `FITTING_PILL_GRID` footer, between two
 * groups of controls. The outer tracks never go below their content, and the
 * middle one takes what is left. With room to spare the outer tracks are equal,
 * so the pills sit on the true center line. As the footer narrows they slide off
 * center first, then drop.
 */

import type { ReactNode } from 'react';

/** Grid classes for a footer of controls | pills | controls. Add your own gap. */
export const FITTING_PILL_GRID =
	'grid grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center';

export function FittingPillRow({ children }: { children: ReactNode }) {
	return (
		<div
			className="flex flex-wrap items-center justify-center gap-1 h-6 min-w-0 overflow-hidden before:content-[''] before:w-0 before:h-6 before:-mr-1"
			data-testid="fitting-pill-row"
		>
			{children}
		</div>
	);
}

export default FittingPillRow;

/**
 * FittingLabel - a button label that never wraps: it shows `label` on one line
 * when that fits, and swaps to the shorter `shortLabel` when it would not.
 *
 * Put it inside a `flex` button as the button's only content (pass the icon
 * through `icon`). It fills the button's width, centers the icon and text, and
 * clips its own overflow, so `useOptionalLabelFits` can compare what the full
 * label wants against what the button has. That measurement follows the font,
 * the theme's font family, and whatever else shares the row, which a width
 * breakpoint cannot (see the hook's notes).
 *
 * `justify-content: safe center` keeps overflow on the trailing side: a plain
 * `center` splits it across both edges, and `scrollWidth` cannot see the half
 * that spills off the leading edge, so the remembered requirement would read
 * low and the restore could flap. Browsers without `safe` ignore the inline
 * value and fall back to the `justify-center` class.
 */

import { useRef, type ReactNode } from 'react';
import { useOptionalLabelFits } from '../../hooks/ui/useOptionalLabelFits';

export interface FittingLabelProps {
	/** The label to show whenever it fits on one line. */
	label: string;
	/** The label to show when `label` would not fit. */
	shortLabel: string;
	/** Leading icon; it never shrinks. */
	icon?: ReactNode;
}

export function FittingLabel({ label, shortLabel, icon }: FittingLabelProps) {
	const rowRef = useRef<HTMLSpanElement>(null);
	const fits = useOptionalLabelFits(rowRef);
	return (
		<span
			ref={rowRef}
			className="flex flex-1 min-w-0 items-center justify-center gap-2 overflow-hidden whitespace-nowrap"
			style={{ justifyContent: 'safe center' }}
			data-label-fits={fits ? 'full' : 'short'}
		>
			{icon && <span className="shrink-0 flex items-center">{icon}</span>}
			<span className="shrink-0">{fits ? label : shortLabel}</span>
		</span>
	);
}

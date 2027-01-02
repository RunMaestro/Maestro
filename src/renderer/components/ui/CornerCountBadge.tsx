/**
 * CornerCountBadge - the round count that rides the top-right corner of an icon.
 *
 * Use it when the icon itself carries the number (the tab bar's magnifier with
 * its open-tab count, the main menu's Draft Messages row). For a count that sits
 * in a line of text, beside a label, use `CountBadge` instead.
 *
 * The parent must be `relative` and hug the icon. Like `CountBadge` it renders
 * at zero: whether a zero is worth showing is the caller's judgement.
 */

import type { Theme } from '../../types';

export interface CornerCountBadgeProps {
	/** The number to display. Shown as `99+` above 99. */
	count: number;
	theme: Theme;
	/** Accessible name carrying the true count, e.g. "26 open tabs". */
	ariaLabel: string;
	/** Number and outline color, for an icon that is not in the accent. */
	color?: string;
	/** Added to the badge's own classes, e.g. a hover effect the parent drives. */
	className?: string;
	'data-testid'?: string;
}

export function CornerCountBadge({
	count,
	theme,
	ariaLabel,
	color = theme.colors.accent,
	className = '',
	'data-testid': testId,
}: CornerCountBadgeProps) {
	return (
		<span
			className={`absolute -top-1 -right-1.5 px-1 rounded-full text-3xs font-medium leading-[13px] min-w-[13px] text-center pointer-events-none ${className}`}
			style={{
				backgroundColor: theme.colors.bgSidebar,
				color,
				border: `1px solid ${color}60`,
			}}
			aria-label={ariaLabel}
			data-testid={testId}
		>
			{count > 99 ? '99+' : count}
		</span>
	);
}

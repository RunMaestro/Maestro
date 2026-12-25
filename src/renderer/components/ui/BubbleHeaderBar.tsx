/**
 * BubbleHeaderBar - the tinted bar across the TOP of a chat bubble that says how
 * the message got there (steered into a running turn, sent by Auto Drive).
 *
 * Full-bleed: its negative margins break out of the bubble's `p-4`, so it sits
 * flush against the bubble's rounded, overflow-hidden top edge.
 */

import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';

/** Height of the bar, in px. */
export const BUBBLE_HEADER_HEIGHT = 28;

export interface BubbleHeaderBarProps {
	theme: Theme;
	icon: LucideIcon;
	label: string;
	/** Hover text: the same fact as the label, in a full sentence. */
	title: string;
	/** Text, icon, and wash color. */
	tint: string;
	/** Status marks after the label. */
	children?: ReactNode;
	'data-testid'?: string;
	'data-steer-state'?: string;
}

export function BubbleHeaderBar({
	theme,
	icon: Icon,
	label,
	title,
	tint,
	children,
	...data
}: BubbleHeaderBarProps): JSX.Element {
	return (
		<div
			className="-mx-4 -mt-4 mb-3 flex items-center gap-1.5 px-3 border-b select-none"
			style={{
				height: BUBBLE_HEADER_HEIGHT,
				backgroundColor: `color-mix(in srgb, ${tint} 14%, transparent)`,
				borderColor: `color-mix(in srgb, ${tint} 30%, ${theme.colors.border})`,
				color: tint,
			}}
			title={title}
			{...data}
		>
			<Icon className="w-3 h-3 shrink-0" aria-hidden />
			<span className="min-w-0 truncate text-2xs font-semibold uppercase tracking-wide">
				{label}
			</span>
			{children}
		</div>
	);
}

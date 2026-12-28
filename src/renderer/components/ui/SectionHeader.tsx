/**
 * SectionHeader - the small uppercase label and rule that opens a run of rows
 * inside one list (the command palette's LIVE / IDLE buckets, the hamburger
 * menu's sections).
 *
 * The label and rule are decoration to a screen reader, because the rows below
 * already say what they are. `trailing` is not: it holds a live control, so it
 * stays in the accessibility tree.
 */

import { memo, type ReactNode } from 'react';

interface SectionHeaderProps {
	label: string;
	color: string;
	/** A control pinned to the right end of the rule. */
	trailing?: ReactNode;
	/** Padding, so the label lines up with the rows of the list it sits in. */
	padding?: string;
}

export const SectionHeader = memo(function SectionHeader({
	label,
	color,
	trailing,
	padding = 'px-4 pt-3 pb-1',
}: SectionHeaderProps) {
	return (
		<div className={`${padding} flex items-center gap-2 select-none`}>
			<span
				className="text-2xs font-bold tracking-[0.15em] whitespace-nowrap"
				style={{ color }}
				aria-hidden="true"
			>
				{label}
			</span>
			<div
				className="flex-1 border-t-2"
				style={{ borderColor: color, opacity: 0.4 }}
				aria-hidden="true"
			/>
			{trailing}
		</div>
	);
});

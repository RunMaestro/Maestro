/**
 * DataSummaryStrip - the one-row summary above a data preview (SQLite,
 * Parquet, JSON/JSONL), so the three read as one family.
 *
 * Layout: an accent icon, the primary count (`DataSummaryCount`, bright
 * `text-xs`), then whatever the viewer adds, ending with its label/value
 * facts (`DataSummaryFacts`). The actions sit at the right.
 *
 * Narrow widths: the left side wraps first, down to a readable minimum. Past
 * that (a phone, a small tile) the actions take a line of their own below it,
 * and wrap there too, so no control is ever pushed out of the pane. The facts take only the room that is left on the first line: a fact
 * that does not fit is dropped whole rather than given a second row, which
 * keeps the strip one row tall at any width. Items the viewer must not lose
 * (an error, a warning) are ordinary children and wrap onto a line of their
 * own.
 */

import type { ReactNode } from 'react';
import type { Theme } from '../../types';

interface DataSummaryStripProps {
	theme: Theme;
	/** The viewer's icon. Sized and tinted here, so pass it without classes. */
	icon: ReactNode;
	/** The left side: the count first, the facts last. Wraps when narrow. */
	children: ReactNode;
	/** At the right, below the left side when narrow: toggles, mode switches, Export. */
	actions?: ReactNode;
	testId?: string;
}

export function DataSummaryStrip({
	theme,
	icon,
	children,
	actions,
	testId,
}: DataSummaryStripProps) {
	return (
		<div
			className="shrink-0 flex flex-wrap items-start justify-end gap-x-3 gap-y-1 px-3 py-1.5"
			style={{ borderBottom: `1px solid ${theme.colors.border}` }}
			data-testid={testId}
		>
			<div className="grow shrink basis-52 min-w-0 min-h-7 flex flex-wrap items-center content-center gap-x-3 gap-y-1">
				<span
					className="shrink-0 flex [&>svg]:w-4 [&>svg]:h-4"
					style={{ color: theme.colors.accent }}
					aria-hidden
				>
					{icon}
				</span>
				{children}
			</div>
			{actions && (
				<div className="min-w-0 max-w-full min-h-7 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 select-none">
					{actions}
				</div>
			)}
		</div>
	);
}

/** The strip's primary count ("3 tables, 2 indexes", "1,204 rows"). */
export function DataSummaryCount({
	theme,
	children,
	testId,
}: {
	theme: Theme;
	children: ReactNode;
	testId?: string;
}) {
	return (
		<span className="text-xs" style={{ color: theme.colors.textMain }} data-testid={testId}>
			{children}
		</span>
	);
}

/** One label/value fact: dim label, bright value ("Pages 10,117"). */
export interface DataSummaryFact {
	/** Stable id; also the test id suffix. */
	key: string;
	label: string;
	value: string;
	/** Tooltip, for what the fact means. */
	title?: string;
}

/**
 * The facts, as the last item of the strip. One line tall with wrapping on,
 * so a fact that does not fit wraps out of sight instead of starting a row.
 * The `before` item, empty but a line tall, lets even the first fact wrap.
 * Basis 0 and the negative margin (the strip's gap, given back as each fact's
 * own margin) keep the box off a row of its own.
 */
export function DataSummaryFacts({
	theme,
	facts,
	testId,
	factTestIdPrefix,
}: {
	theme: Theme;
	facts: readonly DataSummaryFact[];
	testId?: string;
	/** Each fact gets `${factTestIdPrefix}-${fact.key}`. */
	factTestIdPrefix?: string;
}) {
	if (facts.length === 0) return null;
	return (
		<div
			className="flex flex-wrap flex-1 min-w-0 h-5 -ml-3 overflow-hidden before:h-5 before:content-['']"
			data-testid={testId}
		>
			{facts.map((fact) => (
				<span
					key={fact.key}
					className="ml-3 text-xs-plus leading-5 whitespace-nowrap"
					title={fact.title}
					data-testid={factTestIdPrefix ? `${factTestIdPrefix}-${fact.key}` : undefined}
				>
					<span style={{ color: theme.colors.textDim }}>{fact.label} </span>
					<span style={{ color: theme.colors.textMain }}>{fact.value}</span>
				</span>
			))}
		</div>
	);
}

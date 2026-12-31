/**
 * CardParts - the text pieces the Models cards share: a row's title, a warning
 * line, and a list of facts. Every Models card is a stack of titled rows, and
 * each of these has to read the same in all of them.
 */

import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';

import type { Theme } from '../../../../types';

/**
 * The width of a row's picker when a card is a table of same-shaped rows (a
 * task and its source, a Model Map slot and its model), so the pickers of every
 * such card line up. Wide enough for "Housekeeping model: Session provider".
 */
export const SOURCE_COLUMN_CLASS = 'w-72 flex-shrink-0';

interface CardPartProps {
	theme: Theme;
	children: ReactNode;
}

/** The title of one row of a card. */
export function CardRowTitle({ theme, children }: CardPartProps) {
	return (
		<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
			{children}
		</div>
	);
}

/** A warning the user should read before going on. Selectable, since it can name a path or a variable. */
export function CardWarning({ theme, children }: CardPartProps) {
	return (
		<div
			className="flex items-start gap-1.5 text-xs select-text"
			style={{ color: theme.colors.warning }}
		>
			<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
			<span>{children}</span>
		</div>
	);
}

/** One line of a `CardFacts` list. */
export interface CardFact {
	label: string;
	value: ReactNode;
	/** A color for the value, for a fact that is a verdict (ready, unavailable). */
	color?: string;
}

export interface CardFactsProps {
	theme: Theme;
	facts: readonly CardFact[];
	testId?: string;
}

/**
 * What a card knows, as labeled lines: the label dimmed in one column, the
 * value in the next. For a status block, where sentences in a row hide which
 * word is the answer.
 */
export function CardFacts({ theme, facts, testId }: CardFactsProps) {
	return (
		<dl
			className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs select-text"
			data-testid={testId}
		>
			{facts.map((fact) => (
				<div key={fact.label} className="contents">
					<dt className="opacity-70">{fact.label}</dt>
					<dd
						className="min-w-0 break-words"
						style={{ color: fact.color ?? theme.colors.textMain }}
					>
						{fact.value}
					</dd>
				</div>
			))}
		</dl>
	);
}

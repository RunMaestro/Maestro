/**
 * RefusalSideStepCard - the pill that says a message was refused by one model
 * and asked of another.
 *
 * The refused exchange is deleted, from the agent's context as well as the
 * transcript, so this pill is the whole record that it happened and of who
 * wrote the reply below it. The transcript draws it as the header of the
 * message asked again (`utils/refusalSideStepRows.ts`), and as a row of its own
 * only when that message is gone. Driven by `LogEntry.refusalSideStep`, written
 * by `services/refusalSideStep.ts`.
 */

import type React from 'react';
import { CornerDownRight } from 'lucide-react';
import { formatCountNoun } from '../../shared/formatters';
import type { LogEntry, Theme } from '../types';

/** The side-step color: the pair it marks is drawn in the same hue. */
export function refusalSideStepColor(theme: Theme): string {
	return theme.colors.warning;
}

export interface RefusalSideStepCardProps {
	record: LogEntry['refusalSideStep'];
	theme: Theme;
}

export function RefusalSideStepCard({
	record,
	theme,
}: RefusalSideStepCardProps): React.ReactElement | null {
	if (!record) return null;

	const accent = refusalSideStepColor(theme);
	const detail = `${record.fromModel ?? 'The model'} refused this message${
		record.category ? ` (${record.category.replace(/_/g, ' ')})` : ''
	}.`;

	const { excerpt } = record;
	const sent = excerpt
		? ` It got the relevant part: ${formatCountNoun(excerpt.included, 'message')}, ${excerpt.omitted} left out${
				excerpt.redacted ? ', secrets removed' : ''
			}.`
		: '';

	return (
		<div
			className="inline-flex max-w-full items-center gap-2 px-2.5 py-1 rounded-full border text-xs select-none"
			style={{
				backgroundColor: `color-mix(in srgb, ${accent} 10%, transparent)`,
				borderColor: `color-mix(in srgb, ${accent} 35%, ${theme.colors.border})`,
			}}
			title={record.explanation}
			data-testid="refusal-side-step-card"
		>
			<CornerDownRight className="w-3.5 h-3.5 shrink-0" style={{ color: accent }} aria-hidden />
			<span className="shrink-0 font-semibold" style={{ color: accent }}>
				Asked {record.toModel} instead
			</span>
			<span className="min-w-0 truncate" style={{ color: theme.colors.textDim }}>
				{detail}
				{sent}
				{record.tabStays && ' This tab stays on it.'}
			</span>
		</div>
	);
}

export default RefusalSideStepCard;

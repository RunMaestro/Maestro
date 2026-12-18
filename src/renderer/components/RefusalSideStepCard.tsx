/**
 * RefusalSideStepCard - the transcript pill under a message one model refused
 * and Maestro asked another.
 *
 * The refused exchange is deleted, from the agent's context as well as the
 * transcript, so this pill is the whole record that it happened and of who
 * wrote the reply below it. Driven by `LogEntry.refusalSideStep`, written by
 * `services/refusalSideStep.ts`.
 */

import type React from 'react';
import { CornerDownRight } from 'lucide-react';
import type { LogEntry, Theme } from '../types';

export interface RefusalSideStepCardProps {
	log: LogEntry;
	theme: Theme;
}

export function RefusalSideStepCard({
	log,
	theme,
}: RefusalSideStepCardProps): React.ReactElement | null {
	const record = log.refusalSideStep;
	if (!record) return null;

	const accent = theme.colors.accent;
	const detail = `${record.fromModel ?? 'The model'} refused this message${
		record.category ? ` (${record.category.replace(/_/g, ' ')})` : ''
	}.`;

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
			</span>
		</div>
	);
}

export default RefusalSideStepCard;

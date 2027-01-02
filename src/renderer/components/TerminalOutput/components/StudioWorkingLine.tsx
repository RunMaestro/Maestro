import { memo } from 'react';
import type { Theme } from '../../../types';
import { StudioGlyph } from '../../SessionList/StudioStatus';
import { ElapsedTimeDisplay } from '../../ThinkingStatusPill';

interface StudioWorkingLineProps {
	theme: Theme;
	/** "Working" for an agent turn, "Running command" for a shell run. */
	label: string;
	/** The turn is stopped on a question for the user: fermata hold mark, no beat loop. */
	waiting?: boolean;
	/** When the turn started; the line counts up from it. */
	startTime?: number;
}

/**
 * Studio's live progress strip at the end of an active transcript: animated
 * Conductor's Beat while working, warm amber fermata while waiting for you.
 */
export const StudioWorkingLine = memo(function StudioWorkingLine({
	theme,
	label,
	waiting,
	startTime,
}: StudioWorkingLineProps) {
	const tone = waiting ? 'waiting' : 'working';
	return (
		<div
			className="px-3 sm:px-6 py-2 flex items-center gap-2 text-sm"
			data-studio-working
			data-tone={tone}
			role="status"
			aria-live="polite"
		>
			<span data-studio-working-glyph aria-hidden="true">
				<StudioGlyph tone={tone} />
			</span>
			<span style={{ color: theme.colors.textMain }} data-studio-working-label>
				{label}
			</span>
			{startTime ? (
				<ElapsedTimeDisplay startTime={startTime} textColor={theme.colors.textDim} />
			) : null}
		</div>
	);
});

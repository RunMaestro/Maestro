import { memo } from 'react';
import type { Theme } from '../../../types';
import { ElapsedTimeDisplay } from '../../ThinkingStatusPill';

interface StudioWorkingLineProps {
	theme: Theme;
	/** "Working" for an agent turn, "Running command" for a shell run. */
	label: string;
	/** The turn is stopped on a question for the user: a still dot, no spinner. */
	waiting?: boolean;
	/** When the turn started; the line counts up from it. */
	startTime?: number;
}

/**
 * Studio's one place that says the active tab is working: a line at the end of
 * the transcript (spinner, what it is doing, how long), the way the reference
 * apps show progress inline. Stop lives in the composer's Send slot.
 */
export const StudioWorkingLine = memo(function StudioWorkingLine({
	theme,
	label,
	waiting,
	startTime,
}: StudioWorkingLineProps) {
	return (
		<div
			className="px-3 sm:px-6 py-2 flex items-center gap-2 text-sm"
			data-studio-working
			role="status"
			aria-live="polite"
		>
			{waiting ? (
				<span
					data-studio-waiting-dot
					style={{ backgroundColor: theme.colors.warning }}
					aria-hidden="true"
				/>
			) : (
				<span className="shrink-0" data-studio-spinner aria-hidden="true" />
			)}
			<span style={{ color: theme.colors.textMain }} data-studio-working-label>
				{label}
			</span>
			{startTime ? (
				<ElapsedTimeDisplay startTime={startTime} textColor={theme.colors.textDim} />
			) : null}
		</div>
	);
});

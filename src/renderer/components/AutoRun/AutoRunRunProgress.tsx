/**
 * The progress pieces of a running Auto Run, shared by the Auto Run card at the
 * bottom of the Right Bar and the Run Book (the expanded Auto Run view scoped
 * to the run's own documents). One component per piece so each surface can
 * slot its own rows between them (the card puts the playbook STATUS.json block
 * between the overall bar and the document line).
 */

import { memo } from 'react';
import type { BatchRunState, Theme } from '../../types';
import { autoRunProgressPercent } from '../../../shared/autorunProgress';
import { StartTruncatedText } from '../ui/StartTruncatedText';
import { useAutoRunElapsedMs } from '../../hooks/batch/useTimeTracking';
import { AutoRunProgressStats } from './AutoRunProgressStats';

interface AutoRunOverallProgressProps {
	theme: Theme;
	batchState: BatchRunState;
	errorPaused: boolean;
	/**
	 * Whether the Elapsed column ticks. The Right Bar card passes whether the
	 * Right Bar is open; a hidden window stops the tick either way.
	 */
	tickActive?: boolean;
}

/**
 * Progress / Elapsed / Remaining strip plus the overall bar under it. It owns
 * the 1s Elapsed tick, so ticking re-renders only this strip, never the Right
 * Bar or the Run Book around it.
 */
export const AutoRunOverallProgress = memo(function AutoRunOverallProgress({
	theme,
	batchState,
	errorPaused,
	tickActive = true,
}: AutoRunOverallProgressProps) {
	const elapsedMs = useAutoRunElapsedMs(batchState, { active: tickActive });
	const halted = batchState.isStopping || errorPaused;
	return (
		<>
			<AutoRunProgressStats
				theme={theme}
				batchState={batchState}
				elapsedMs={elapsedMs}
				halted={halted}
				errorPaused={errorPaused}
			/>
			{/* Same percent as the strip above it */}
			<div
				className="h-1.5 rounded-full overflow-hidden mb-2"
				style={{ backgroundColor: theme.colors.border }}
			>
				<div
					className="h-full transition-all duration-500 ease-out"
					style={{
						width: `${autoRunProgressPercent(batchState)}%`,
						backgroundColor: halted ? theme.colors.error : theme.colors.warning,
					}}
				/>
			</div>
		</>
	);
});

interface AutoRunDocumentProgressProps {
	theme: Theme;
	batchState: BatchRunState;
}

/**
 * The document the run is on. A single-document run shows its name; a
 * multi-document run shows "Document i/n: name" with that document's own bar.
 */
export const AutoRunDocumentProgress = memo(function AutoRunDocumentProgress({
	theme,
	batchState,
}: AutoRunDocumentProgressProps) {
	const documents = batchState.documents;
	if (!documents || documents.length === 0) return null;

	if (documents.length === 1) {
		return (
			<div>
				<StartTruncatedText
					className="text-xs block"
					style={{ color: theme.colors.textDim }}
					title={`${documents[0]}.md`}
				>
					{documents[0]}.md
				</StartTruncatedText>
			</div>
		);
	}

	const index = batchState.currentDocumentIndex;
	const name = documents[index];
	const docPercent =
		batchState.currentDocTasksTotal > 0
			? (batchState.currentDocTasksCompleted / batchState.currentDocTasksTotal) * 100
			: 0;
	return (
		<div className="flex items-center gap-2 min-w-0">
			<StartTruncatedText
				className="text-xs font-medium"
				style={{ color: theme.colors.textMain }}
				title={`Document ${index + 1}/${documents.length}: ${name}.md`}
			>
				Document {index + 1}/{documents.length}: {name}
			</StartTruncatedText>
			<div
				className="flex-1 h-1 rounded-full overflow-hidden shrink-0"
				style={{ backgroundColor: theme.colors.border, minWidth: '60px' }}
			>
				<div
					className="h-full transition-all duration-300 ease-out"
					style={{ width: `${docPercent}%`, backgroundColor: theme.colors.accent }}
				/>
			</div>
		</div>
	);
});

interface AutoFollowToggleProps {
	theme: Theme;
	checked: boolean;
	onChange: (checked: boolean) => void;
	className?: string;
}

/** The "Follow active task" checkbox: keeps the view on the task being worked. */
export function AutoFollowToggle({ theme, checked, onChange, className }: AutoFollowToggleProps) {
	return (
		<label className={`flex items-center gap-1.5 cursor-pointer shrink-0 ${className ?? ''}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
				className="w-3 h-3 rounded cursor-pointer accent-current"
				style={{ accentColor: theme.colors.accent }}
			/>
			<span className="text-2xs" style={{ color: theme.colors.textDim }}>
				Follow active task
			</span>
		</label>
	);
}

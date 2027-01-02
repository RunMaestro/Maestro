/**
 * The progress pieces of a running Auto Run, shared by the Auto Run card at the
 * bottom of the Right Bar and the Playbook view (the expanded Auto Run view scoped
 * to the run's own documents). One component per piece so each surface can
 * slot its own rows between them (the card puts the playbook STATUS.json block
 * between the overall bar and the document line).
 */

import { memo } from 'react';
import type { BatchRunState, Theme } from '../../types';
import {
	AUTO_RUN_MAX_SEGMENTS,
	autoRunDocumentSegments,
	autoRunProgressPercent,
} from '../../../shared/autorunProgress';
import { useBatchStore } from '../../stores/batchStore';
import { StartTruncatedText } from '../ui/StartTruncatedText';
import { useAutoRunElapsedMs } from '../../hooks/batch/useTimeTracking';
import { AutoRunProgressStats } from './AutoRunProgressStats';
import type { AutoRunProgressLayout } from './AutoRunProgressStats';
import { Checkbox } from '../ui/Checkbox';
import { TurnSettingPills } from '../ui/TurnSettingPills';

interface AutoRunProgressBarProps {
	theme: Theme;
	batchState: BatchRunState;
	halted: boolean;
}

/**
 * The run's one progress bar. A multi-document run is split into a segment per
 * document, as wide as its task count: finished documents in the warning color,
 * the current one in the accent color. A goal run, a single document, or more
 * documents than `AUTO_RUN_MAX_SEGMENTS` draws one plain bar.
 */
function AutoRunProgressBar({ theme, batchState, halted }: AutoRunProgressBarProps) {
	const documentTaskCounts = useBatchStore((s) => s.documentTaskCounts);
	const documentCount = batchState.documents?.length ?? 0;
	const isSegmented =
		!batchState.goalMode && documentCount > 1 && documentCount <= AUTO_RUN_MAX_SEGMENTS;
	const segments = isSegmented
		? autoRunDocumentSegments(batchState, documentTaskCounts)
		: [
				{
					document: '',
					weight: 1,
					percent: autoRunProgressPercent(batchState),
					tasks: null,
					isCurrent: false,
				},
			];

	return (
		<div className="flex gap-0.5 h-1.5" data-testid="autorun-progress-bar">
			{segments.map((segment, index) => (
				<div
					// A run may list the same document twice, so the name is not a key.
					key={index}
					className="min-w-0 rounded-full overflow-hidden"
					style={{ flex: `${segment.weight} 1 0px`, backgroundColor: theme.colors.border }}
					title={
						segment.document
							? `${segment.document}.md${segment.tasks ? ` (${segment.tasks.total} task${segment.tasks.total === 1 ? '' : 's'})` : ''}`
							: undefined
					}
				>
					<div
						className="h-full transition-all duration-500 ease-out"
						style={{
							width: `${segment.percent}%`,
							backgroundColor: halted
								? theme.colors.error
								: segment.isCurrent
									? theme.colors.accent
									: theme.colors.warning,
						}}
					/>
				</div>
			))}
		</div>
	);
}

interface AutoRunOverallProgressProps {
	theme: Theme;
	batchState: BatchRunState;
	errorPaused: boolean;
	layout: AutoRunProgressLayout;
	/**
	 * Whether the Elapsed column ticks. The Right Bar card passes whether the
	 * Right Bar is open; a hidden window stops the tick either way.
	 */
	tickActive?: boolean;
}

/**
 * Progress / Elapsed / Remaining and the run's bar. It owns the 1s Elapsed
 * tick, so ticking re-renders only this strip, never the Right Bar or the
 * Playbook view around it.
 */
export const AutoRunOverallProgress = memo(function AutoRunOverallProgress({
	theme,
	batchState,
	errorPaused,
	layout,
	tickActive = true,
}: AutoRunOverallProgressProps) {
	const elapsedMs = useAutoRunElapsedMs(batchState, { active: tickActive });
	const halted = batchState.isStopping || errorPaused;
	return (
		<AutoRunProgressStats
			theme={theme}
			batchState={batchState}
			elapsedMs={elapsedMs}
			halted={halted}
			errorPaused={errorPaused}
			layout={layout}
			bar={<AutoRunProgressBar theme={theme} batchState={batchState} halted={halted} />}
		/>
	);
});

interface AutoRunDocumentProgressProps {
	theme: Theme;
	batchState: BatchRunState;
}

/**
 * The document the run is on. A single-document run shows its name; a
 * multi-document run shows "Document i/n: name" and that document's task count.
 * Its progress is drawn as its segment of the run's bar, not as a second bar.
 */
export const AutoRunDocumentProgress = memo(function AutoRunDocumentProgress({
	theme,
	batchState,
}: AutoRunDocumentProgressProps) {
	const documentTaskCounts = useBatchStore((s) => s.documentTaskCounts);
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
	const tasks = autoRunDocumentSegments(batchState, documentTaskCounts)[index]?.tasks;
	return (
		<div className="flex items-center gap-2 min-w-0">
			<StartTruncatedText
				className="text-xs font-medium"
				style={{ color: theme.colors.textMain }}
				title={`Document ${index + 1}/${documents.length}: ${name}.md`}
			>
				Document {index + 1}/{documents.length}: {name}
			</StartTruncatedText>
			{tasks && (
				<span
					className="text-xs shrink-0 whitespace-nowrap tabular-nums"
					style={{ color: theme.colors.textDim }}
				>
					{tasks.completed} of {tasks.total} task{tasks.total === 1 ? '' : 's'}
				</span>
			)}
		</div>
	);
});

/**
 * The model and effort the run's latest turn was sent with. They can change at
 * any task (a `MAESTRO:MODEL` hint, the Auto model, an agent edit), so this is
 * the recorded dispatch, not the agent's setting. Draws nothing before the first
 * turn, or for a run whose host does not say.
 */
export function AutoRunTurnPills({ theme, batchState }: AutoRunDocumentProgressProps) {
	const turn = batchState.currentTurn;
	if (!turn) return null;
	return (
		<div className="flex items-center gap-1.5 shrink-0" data-testid="autorun-turn-pills">
			<TurnSettingPills
				theme={theme}
				model={turn.model ?? 'default'}
				effort={turn.effort}
				runOn={turn.runOn}
			/>
		</div>
	);
}

interface AutoFollowToggleProps {
	theme: Theme;
	checked: boolean;
	onChange: (checked: boolean) => void;
	/** Label it "Follow", for a row with no room for the full words. */
	short?: boolean;
}

/** The "Follow active task" checkbox: keeps the view on the task being worked. */
export function AutoFollowToggle({ theme, checked, onChange, short }: AutoFollowToggleProps) {
	return (
		<label
			className="flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
			title={short ? 'Follow active task' : undefined}
		>
			<Checkbox theme={theme} checked={checked} onChange={onChange} size="sm" />
			<span className="text-2xs" style={{ color: theme.colors.textDim }}>
				{short ? 'Follow' : 'Follow active task'}
			</span>
		</label>
	);
}

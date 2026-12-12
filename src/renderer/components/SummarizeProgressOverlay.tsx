/**
 * SummarizeProgressOverlay - Non-blocking progress indicator for context summarization.
 *
 * Thin wrapper over `<ContextProgressOverlay>`.
 */

import { memo } from 'react';
import { Wand2 } from 'lucide-react';
import type { Theme } from '../types';
import type { SummarizeProgress, SummarizeResult } from '../types/contextMerge';
import { ContextProgressOverlay, type ContextProgressStage } from './ContextProgressOverlay';

const STAGES: ContextProgressStage[] = [
	{ id: 'extracting', label: 'Extract context', activeLabel: 'Extracting context...' },
	{ id: 'summarizing', label: 'Summarize with AI', activeLabel: 'Summarizing with AI...' },
	{ id: 'creating', label: 'Create new tab', activeLabel: 'Creating new tab...' },
	{ id: 'complete', label: 'Complete', activeLabel: 'Complete' },
];

export interface SummarizeProgressOverlayProps {
	theme: Theme;
	progress: SummarizeProgress | null;
	result: SummarizeResult | null;
	onCancel: () => void;
	startTime: number;
}

export const SummarizeProgressOverlay = memo(function SummarizeProgressOverlay({
	theme,
	progress,
	result,
	onCancel,
	startTime,
}: SummarizeProgressOverlayProps) {
	const isComplete = progress?.stage === 'complete';
	const errorMessage = result && !result.success && result.error ? result.error : null;

	const titleText = errorMessage
		? 'Summarization Failed'
		: isComplete
			? 'Context Compacted'
			: 'Summarizing Context...';

	const completionSummary =
		isComplete && result && result.success
			? `Reduced context by ${result.reductionPercent}% (~${(result.originalTokens ?? 0).toLocaleString()} → ~${(result.compactedTokens ?? 0).toLocaleString()} tokens)`
			: null;

	return (
		<ContextProgressOverlay
			theme={theme}
			stages={STAGES}
			currentStageId={progress?.stage}
			progressValue={progress?.progress ?? 0}
			isComplete={isComplete}
			errorMessage={errorMessage}
			titleText={titleText}
			icon={Wand2}
			cancelConfirmTitle="Cancel Compaction?"
			cancelDismissLabel="No"
			cancelConfirmLabel="Yes"
			completionSummary={completionSummary}
			onCancel={onCancel}
			startTime={startTime}
		/>
	);
});

export default SummarizeProgressOverlay;

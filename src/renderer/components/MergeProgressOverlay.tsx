/**
 * MergeProgressOverlay - Non-blocking progress indicator for context merge operation.
 *
 * Thin wrapper over `<ContextProgressOverlay>`.
 */

import { memo } from 'react';
import { GitMerge } from 'lucide-react';
import type { Theme } from '../types';
import type { GroomingProgress, MergeResult } from '../types/contextMerge';
import { ContextProgressOverlay, type ContextProgressStage } from './ContextProgressOverlay';

const STAGES: ContextProgressStage[] = [
	{ id: 'collecting', label: 'Collect contexts', activeLabel: 'Collecting contexts...' },
	{ id: 'grooming', label: 'Groom with AI', activeLabel: 'Grooming with AI...' },
	{ id: 'creating', label: 'Add to session', activeLabel: 'Adding to session...' },
	{ id: 'complete', label: 'Complete', activeLabel: 'Complete' },
];

export interface MergeProgressOverlayProps {
	theme: Theme;
	progress: GroomingProgress | null;
	result: MergeResult | null;
	sourceName?: string;
	targetName?: string;
	onCancel: () => void;
	startTime: number;
}

export const MergeProgressOverlay = memo(function MergeProgressOverlay({
	theme,
	progress,
	result,
	sourceName,
	targetName,
	onCancel,
	startTime,
}: MergeProgressOverlayProps) {
	const isComplete = progress?.stage === 'complete';
	const errorMessage = result && !result.success && result.error ? result.error : null;

	const titleText = errorMessage
		? 'Merge Failed'
		: isComplete
			? 'Contexts Merged'
			: sourceName && targetName
				? `Merging "${sourceName}" into "${targetName}"...`
				: 'Merging Contexts...';

	const completionSummary =
		isComplete &&
		result &&
		result.success &&
		result.tokensSaved !== undefined &&
		result.tokensSaved > 0
			? `Saved ~${result.tokensSaved.toLocaleString()} tokens through deduplication`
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
			icon={GitMerge}
			cancelConfirmTitle="Cancel Merge?"
			cancelConfirmDescription="This will abort the merge operation and discard progress."
			cancelDismissLabel="Continue"
			cancelConfirmLabel="Cancel"
			completionSummary={completionSummary}
			onCancel={onCancel}
			startTime={startTime}
		/>
	);
});

export default MergeProgressOverlay;

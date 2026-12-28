/**
 * TransferProgressModal - Modal showing progress during cross-agent context transfer
 *
 * Built on `<Modal>` and the shared progress sub-primitives from
 * `ContextProgressOverlay.tsx`.
 */

import { useState, useMemo, useCallback } from 'react';
import { ArrowRight, Wand2 } from 'lucide-react';
import { ElapsedTimeDisplay } from './ui/ElapsedTimeDisplay';
import { Modal } from './ui/Modal';
import {
	ProgressCancelConfirmOverlay,
	ProgressStatusBadge,
	ProgressBarTrack,
	ProgressStageList,
	type ContextProgressStage,
} from './ContextProgressOverlay';
import type { Theme, ToolType } from '../types';
import type { GroomingProgress } from '../types/contextMerge';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { getAgentDisplayName } from '../services/contextGroomer';

export interface TransferProgressModalProps {
	theme: Theme;
	isOpen: boolean;
	progress: GroomingProgress;
	sourceAgent: ToolType;
	targetAgent: ToolType;
	onCancel: () => void;
	/** Called when the transfer completes successfully and user clicks Done */
	onComplete?: () => void;
}

export function TransferProgressModal({
	theme,
	isOpen,
	progress,
	sourceAgent,
	targetAgent,
	onCancel,
	onComplete,
}: TransferProgressModalProps) {
	const [startTime] = useState(() => Date.now());
	const [showCancelConfirm, setShowCancelConfirm] = useState(false);

	const sourceAgentName = useMemo(() => getAgentDisplayName(sourceAgent), [sourceAgent]);
	const targetAgentName = useMemo(() => getAgentDisplayName(targetAgent), [targetAgent]);

	const stages: ContextProgressStage[] = useMemo(
		() => [
			{ id: 'collecting', label: 'Extract context', activeLabel: 'Extracting context...' },
			{
				id: 'grooming',
				label: 'Groom for target',
				activeLabel: `Grooming for ${targetAgentName}...`,
			},
			{
				id: 'creating',
				label: 'Create session',
				activeLabel: `Creating ${targetAgentName} session...`,
			},
			{ id: 'complete', label: 'Complete', activeLabel: 'Complete' },
		],
		[targetAgentName]
	);

	const isComplete = progress.stage === 'complete';
	const currentStageIndex = useMemo(
		() => stages.findIndex((s) => s.id === progress.stage),
		[stages, progress.stage]
	);

	const handleDoneOrCancel = useCallback(() => {
		if (isComplete) {
			if (onComplete) {
				onComplete();
			} else {
				onCancel();
			}
		} else {
			setShowCancelConfirm(true);
		}
	}, [isComplete, onCancel, onComplete]);

	const handleConfirmCancel = useCallback(() => {
		setShowCancelConfirm(false);
		onCancel();
	}, [onCancel]);

	const handleDismissCancel = useCallback(() => {
		setShowCancelConfirm(false);
	}, []);

	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			title={isComplete ? 'Transfer Complete' : 'Transferring Context...'}
			priority={MODAL_PRIORITIES.TRANSFER_PROGRESS}
			onClose={handleDoneOrCancel}
			showCloseButton={isComplete}
			resizeKey="transfer-progress"
			defaultSize={{ width: 440, height: 520 }}
			minSize={{ width: 340, height: 320 }}
			cardClassName="rounded-xl outline-none"
			contentClassName="p-6 overflow-y-auto flex-1 min-h-0"
			footer={
				<button
					type="button"
					onClick={handleDoneOrCancel}
					className="px-4 py-2 rounded text-sm border transition-colors"
					style={{
						borderColor: isComplete ? theme.colors.accent : theme.colors.border,
						color: isComplete ? theme.colors.accentForeground : theme.colors.textMain,
						backgroundColor: isComplete ? theme.colors.accent : 'transparent',
					}}
				>
					{isComplete ? 'Done' : 'Cancel'}
				</button>
			}
		>
			{/* Cancel Confirmation Overlay */}
			{showCancelConfirm && (
				<ProgressCancelConfirmOverlay
					theme={theme}
					title="Cancel Transfer?"
					description="This will abort the transfer operation and clean up any temporary resources. The original session will remain unchanged."
					dismissLabel="Continue Transfer"
					confirmLabel="Cancel Transfer"
					onDismiss={handleDismissCancel}
					onConfirm={handleConfirmCancel}
					size="modal"
				/>
			)}

			{/* Agent Transfer Indicator */}
			<div className="flex items-center justify-center gap-2 mb-4">
				<span
					className="truncate min-w-0 max-w-full text-xs font-medium px-2 py-1 rounded"
					style={{
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textDim,
					}}
				>
					{sourceAgentName}
				</span>
				<ArrowRight className="w-4 h-4" style={{ color: theme.colors.accent }} />
				<span
					className="truncate min-w-0 max-w-full text-xs font-medium px-2 py-1 rounded"
					style={{
						backgroundColor: `${theme.colors.accent}20`,
						color: theme.colors.accent,
					}}
				>
					{targetAgentName}
				</span>
			</div>

			{/* Spinner or Success Icon */}
			<div className="flex justify-center mb-6">
				<ProgressStatusBadge theme={theme} icon={Wand2} isComplete={isComplete} size="lg" />
			</div>

			{/* Current Status Message */}
			<div className="text-center mb-6">
				<p className="text-sm font-medium mb-1" style={{ color: theme.colors.textMain }}>
					{progress.message || stages[currentStageIndex]?.activeLabel || 'Processing...'}
				</p>
				{!isComplete && (
					<div
						className="flex items-center justify-center gap-2 text-xs"
						style={{ color: theme.colors.textDim }}
					>
						<span>Elapsed:</span>
						<ElapsedTimeDisplay startTime={startTime} textColor={theme.colors.textMain} />
					</div>
				)}
			</div>

			{/* Progress Bar */}
			<div className="mb-6">
				<ProgressBarTrack
					theme={theme}
					progressValue={progress.progress}
					isComplete={isComplete}
					trackColor={theme.colors.bgMain}
					heightClass="h-2"
					showHeader
				/>
			</div>

			{/* Stage Progress */}
			<ProgressStageList
				theme={theme}
				stages={stages}
				currentStageIndex={currentStageIndex}
				layout="vertical"
			/>
		</Modal>
	);
}

export default TransferProgressModal;

/**
 * ContextProgressOverlay - Shared non-blocking progress indicator for inline
 * context operations (context merge and context summarization).
 *
 * Replaces the input area for the active tab with:
 * - Animated icon spinner / completion / error badge
 * - Progress bar with percentage
 * - Stage indicators
 * - Cancel confirmation overlay
 * - Auto-updating elapsed time display
 */

import { useState, memo, useCallback, type ReactNode } from 'react';
import { X, Check, AlertTriangle, type LucideIcon } from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import { Spinner } from './ui/Spinner';
import { ElapsedTimeDisplay } from './ui/ElapsedTimeDisplay';
import type { Theme } from '../types';

export interface ContextProgressStage {
	id: string;
	label: string;
	activeLabel: string;
}

export interface ContextProgressOverlayProps {
	theme: Theme;
	stages: readonly ContextProgressStage[];
	currentStageId?: string;
	progressValue: number;
	isComplete: boolean;
	errorMessage?: string | null;
	titleText: string;
	icon: LucideIcon;
	cancelConfirmTitle: string;
	cancelConfirmDescription?: string;
	cancelDismissLabel: string;
	cancelConfirmLabel: string;
	completionSummary?: ReactNode;
	onCancel: () => void;
	startTime: number;
}

export const ContextProgressOverlay = memo(function ContextProgressOverlay({
	theme,
	stages,
	currentStageId,
	progressValue,
	isComplete,
	errorMessage,
	titleText,
	icon: ActiveIcon,
	cancelConfirmTitle,
	cancelConfirmDescription,
	cancelDismissLabel,
	cancelConfirmLabel,
	completionSummary,
	onCancel,
	startTime,
}: ContextProgressOverlayProps) {
	const [showCancelConfirm, setShowCancelConfirm] = useState(false);

	const handleCancelClick = useCallback(() => {
		if (showCancelConfirm) {
			onCancel();
			setShowCancelConfirm(false);
		} else {
			setShowCancelConfirm(true);
		}
	}, [showCancelConfirm, onCancel]);

	const handleDismissCancel = useCallback(() => {
		setShowCancelConfirm(false);
	}, []);

	const currentStageIndex = currentStageId ? stages.findIndex((s) => s.id === currentStageId) : 0;
	const hasError = Boolean(errorMessage);

	return (
		<div
			className="relative p-4 border-t"
			style={{
				borderColor: theme.colors.border,
				backgroundColor: theme.colors.bgSidebar,
			}}
		>
			<div
				className="rounded-lg border p-4"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: hasError ? theme.colors.error : theme.colors.accent,
				}}
			>
				{/* Cancel Confirmation Overlay */}
				{showCancelConfirm && (
					<div
						className="absolute inset-0 flex items-center justify-center z-10 rounded-lg"
						style={{ backgroundColor: `${theme.colors.bgMain}ee` }}
					>
						<div
							className="p-4 rounded-lg border shadow-lg max-w-xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							<div className="flex items-center gap-2 mb-3">
								<AlertTriangle className="w-4 h-4" style={{ color: theme.colors.warning }} />
								<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
									{cancelConfirmTitle}
								</span>
							</div>
							{cancelConfirmDescription && (
								<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
									{cancelConfirmDescription}
								</p>
							)}
							<div className="flex justify-end gap-2">
								<button
									type="button"
									onClick={handleDismissCancel}
									className="px-2 py-1 rounded text-xs border hover:bg-white/5 transition-colors"
									style={{
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									{cancelDismissLabel}
								</button>
								<button
									type="button"
									onClick={onCancel}
									className="px-2 py-1 rounded text-xs font-medium transition-colors"
									style={{
										backgroundColor: theme.colors.error,
										color: '#fff',
									}}
								>
									{cancelConfirmLabel}
								</button>
							</div>
						</div>
					</div>
				)}

				<div className="flex items-start gap-4">
					{/* Spinner or status icon */}
					<div className="flex-shrink-0">
						{isComplete ? (
							<div
								className="w-8 h-8 rounded-full flex items-center justify-center"
								style={{ backgroundColor: `${theme.colors.success}20` }}
							>
								<Check className="w-4 h-4" style={{ color: theme.colors.success }} />
							</div>
						) : hasError ? (
							<div
								className="w-8 h-8 rounded-full flex items-center justify-center"
								style={{ backgroundColor: `${theme.colors.error}20` }}
							>
								<AlertTriangle className="w-4 h-4" style={{ color: theme.colors.error }} />
							</div>
						) : (
							<div className="relative w-8 h-8">
								<div
									className="w-8 h-8 rounded-full border-2 border-t-transparent animate-spin"
									style={{
										borderColor: theme.colors.border,
										borderTopColor: theme.colors.accent,
									}}
								/>
								<div className="absolute inset-0 flex items-center justify-center">
									<ActiveIcon className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
								</div>
							</div>
						)}
					</div>

					{/* Content */}
					<div className="flex-1 min-w-0">
						{/* Header with status and elapsed time */}
						<div className="flex items-center justify-between mb-2">
							<div className="flex items-center gap-2">
								<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
									{titleText}
								</span>
								{!isComplete && !hasError && (
									<ElapsedTimeDisplay startTime={startTime} textColor={theme.colors.textDim} />
								)}
							</div>
							{!isComplete && (
								<GhostIconButton
									onClick={handleCancelClick}
									title="Cancel"
									color={theme.colors.textDim}
								>
									<X className="w-4 h-4" />
								</GhostIconButton>
							)}
						</div>

						{/* Error message */}
						{hasError && (
							<p className="text-xs mb-2" style={{ color: theme.colors.error }}>
								{errorMessage}
							</p>
						)}

						{/* Progress bar */}
						{!hasError && (
							<div className="mb-2">
								<div
									className="h-1.5 rounded-full overflow-hidden"
									style={{ backgroundColor: theme.colors.bgSidebar }}
								>
									<div
										className="h-full rounded-full transition-all duration-300 ease-out"
										style={{
											width: `${progressValue}%`,
											backgroundColor: isComplete ? theme.colors.success : theme.colors.accent,
										}}
									/>
								</div>
							</div>
						)}

						{/* Stage indicators */}
						{!hasError && (
							<div className="flex items-center gap-3 flex-wrap">
								{stages.map((stage, index) => {
									const isActive = index === currentStageIndex;
									const isCompleted = index < currentStageIndex;

									return (
										<div key={stage.id} className="flex items-center gap-1">
											{isCompleted ? (
												<Check className="w-3 h-3" style={{ color: theme.colors.success }} />
											) : isActive ? (
												<Spinner size={12} color={theme.colors.accent} />
											) : (
												<div
													className="w-3 h-3 rounded-full border"
													style={{ borderColor: theme.colors.border }}
												/>
											)}
											<span
												className="text-2xs"
												style={{
													color: isActive
														? theme.colors.textMain
														: isCompleted
															? theme.colors.success
															: theme.colors.textDim,
													fontWeight: isActive ? 500 : 400,
												}}
											>
												{stage.label}
											</span>
										</div>
									);
								})}
							</div>
						)}

						{/* Completion stats */}
						{completionSummary && (
							<div className="mt-2 text-xs" style={{ color: theme.colors.success }}>
								{completionSummary}
							</div>
						)}
					</div>
				</div>
			</div>
		</div>
	);
});

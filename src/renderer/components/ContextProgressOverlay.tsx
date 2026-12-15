/**
 * ContextProgressOverlay - Shared non-blocking progress indicator for inline
 * context operations (context merge and context summarization), plus reusable
 * progress sub-primitives shared with TransferProgressModal.
 *
 * Sub-primitives exported for modal/inline reuse:
 * - ProgressCancelConfirmOverlay
 * - ProgressStatusBadge
 * - ProgressBarTrack
 * - ProgressStageList
 */

import { useState, memo, useCallback, type ReactNode } from 'react';
import { X, Check, AlertTriangle, type LucideIcon } from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import { Spinner } from './ui/Spinner';
import { ElapsedTimeDisplay } from './ui/ElapsedTimeDisplay';
import type { Theme } from '../types';
import { getStatusForeground } from '../../shared/colorContrast';

export interface ContextProgressStage {
	id: string;
	label: string;
	activeLabel: string;
}

export interface ProgressCancelConfirmOverlayProps {
	theme: Theme;
	title: string;
	description?: string;
	dismissLabel: string;
	confirmLabel: string;
	onDismiss: () => void;
	onConfirm: () => void;
	size?: 'compact' | 'modal';
}

export function ProgressCancelConfirmOverlay({
	theme,
	title,
	description,
	dismissLabel,
	confirmLabel,
	onDismiss,
	onConfirm,
	size = 'compact',
}: ProgressCancelConfirmOverlayProps) {
	const isModal = size === 'modal';
	return (
		<div
			className={`absolute inset-0 flex items-center justify-center z-10 ${isModal ? '' : 'rounded-lg'}`}
			style={{ backgroundColor: `${theme.colors.bgMain}ee` }}
		>
			<div
				className={
					isModal
						? 'p-6 rounded-xl border shadow-xl max-w-sm'
						: 'p-4 rounded-lg border shadow-lg max-w-xs'
				}
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
			>
				<div className={`flex items-center ${isModal ? 'gap-3 mb-4' : 'gap-2 mb-3'}`}>
					<AlertTriangle
						className={isModal ? 'w-5 h-5' : 'w-4 h-4'}
						style={{ color: theme.colors.warning }}
					/>
					<h3
						className={isModal ? 'text-sm font-bold' : 'text-xs font-medium'}
						style={{ color: theme.colors.textMain }}
					>
						{title}
					</h3>
				</div>
				{description && (
					<p
						className={`text-xs ${isModal ? 'mb-4' : 'mb-3'}`}
						style={{ color: theme.colors.textDim }}
					>
						{description}
					</p>
				)}
				<div className="flex justify-end gap-2">
					<button
						type="button"
						onClick={onDismiss}
						className={`${isModal ? 'px-3 py-1.5' : 'px-2 py-1'} rounded text-xs border hover:bg-white/5 transition-colors`}
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						{dismissLabel}
					</button>
					<button
						type="button"
						onClick={onConfirm}
						className={`${isModal ? 'px-3 py-1.5' : 'px-2 py-1'} rounded text-xs font-medium transition-colors`}
						style={{
							backgroundColor: theme.colors.error,
							color: getStatusForeground(theme.colors, 'error'),
						}}
					>
						{confirmLabel}
					</button>
				</div>
			</div>
		</div>
	);
}

export interface ProgressStatusBadgeProps {
	theme: Theme;
	icon: LucideIcon;
	isComplete: boolean;
	hasError?: boolean;
	size?: 'sm' | 'lg';
}

export function ProgressStatusBadge({
	theme,
	icon: ActiveIcon,
	isComplete,
	hasError = false,
	size = 'sm',
}: ProgressStatusBadgeProps) {
	const isLg = size === 'lg';
	const boxClass = isLg ? 'w-12 h-12' : 'w-8 h-8';
	const iconClass = isLg ? 'w-6 h-6' : 'w-4 h-4';

	if (isComplete) {
		return (
			<div
				className={`${boxClass} rounded-full flex items-center justify-center`}
				style={{ backgroundColor: `${theme.colors.success}20` }}
			>
				<Check className={iconClass} style={{ color: theme.colors.success }} />
			</div>
		);
	}

	if (hasError) {
		return (
			<div
				className={`${boxClass} rounded-full flex items-center justify-center`}
				style={{ backgroundColor: `${theme.colors.error}20` }}
			>
				<AlertTriangle className={iconClass} style={{ color: theme.colors.error }} />
			</div>
		);
	}

	return (
		<div className={`relative ${boxClass}`}>
			<div
				className={`${boxClass} rounded-full ${isLg ? 'border-4' : 'border-2'} border-t-transparent animate-spin`}
				style={{
					borderColor: theme.colors.border,
					borderTopColor: theme.colors.accent,
				}}
			/>
			<div className="absolute inset-0 flex items-center justify-center">
				<ActiveIcon
					className={isLg ? 'w-5 h-5' : 'w-3.5 h-3.5'}
					style={{ color: theme.colors.accent }}
				/>
			</div>
		</div>
	);
}

export interface ProgressBarTrackProps {
	theme: Theme;
	progressValue: number;
	isComplete: boolean;
	trackColor: string;
	heightClass?: string;
	showHeader?: boolean;
}

export function ProgressBarTrack({
	theme,
	progressValue,
	isComplete,
	trackColor,
	heightClass = 'h-1.5',
	showHeader = false,
}: ProgressBarTrackProps) {
	return (
		<div>
			{showHeader && (
				<div className="flex justify-between text-xs mb-1">
					<span style={{ color: theme.colors.textDim }}>Progress</span>
					<span style={{ color: theme.colors.textMain }}>{progressValue}%</span>
				</div>
			)}
			<div
				className={`${heightClass} rounded-full overflow-hidden`}
				style={{ backgroundColor: trackColor }}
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
	);
}

export interface ProgressStageListProps {
	theme: Theme;
	stages: readonly ContextProgressStage[];
	currentStageIndex: number;
	layout?: 'inline' | 'vertical';
}

export function ProgressStageList({
	theme,
	stages,
	currentStageIndex,
	layout = 'inline',
}: ProgressStageListProps) {
	const isVertical = layout === 'vertical';
	return (
		<div className={isVertical ? 'space-y-2' : 'flex items-center gap-3 flex-wrap'}>
			{stages.map((stage, index) => {
				const isActive = index === currentStageIndex;
				const isCompleted = index < currentStageIndex;
				const labelColor = isActive
					? theme.colors.textMain
					: isCompleted
						? theme.colors.success
						: theme.colors.textDim;

				return (
					<div
						key={stage.id}
						className={isVertical ? 'flex items-center gap-3' : 'flex items-center gap-1'}
					>
						{isVertical ? (
							<div className="w-6 h-6 flex items-center justify-center shrink-0">
								{isCompleted ? (
									<div
										className="w-5 h-5 rounded-full flex items-center justify-center"
										style={{ backgroundColor: theme.colors.success }}
									>
										<Check
											className="w-3 h-3"
											style={{ color: getStatusForeground(theme.colors, 'success') }}
										/>
									</div>
								) : isActive ? (
									<Spinner size={20} color={theme.colors.accent} />
								) : (
									<div
										className="w-5 h-5 rounded-full border-2"
										style={{ borderColor: theme.colors.border }}
									/>
								)}
							</div>
						) : isCompleted ? (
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
							className={isVertical ? 'text-xs' : 'text-2xs'}
							style={{
								color: labelColor,
								fontWeight: isActive ? 500 : 400,
							}}
						>
							{isVertical && isActive ? stage.activeLabel : stage.label}
						</span>
					</div>
				);
			})}
		</div>
	);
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
					<ProgressCancelConfirmOverlay
						theme={theme}
						title={cancelConfirmTitle}
						description={cancelConfirmDescription}
						dismissLabel={cancelDismissLabel}
						confirmLabel={cancelConfirmLabel}
						onDismiss={handleDismissCancel}
						onConfirm={onCancel}
					/>
				)}

				<div className="flex items-start gap-4">
					{/* Spinner or status icon */}
					<div className="flex-shrink-0">
						<ProgressStatusBadge
							theme={theme}
							icon={ActiveIcon}
							isComplete={isComplete}
							hasError={hasError}
							size="sm"
						/>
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
								<ProgressBarTrack
									theme={theme}
									progressValue={progressValue}
									isComplete={isComplete}
									trackColor={theme.colors.bgSidebar}
								/>
							</div>
						)}

						{/* Stage indicators */}
						{!hasError && (
							<ProgressStageList
								theme={theme}
								stages={stages}
								currentStageIndex={currentStageIndex}
								layout="inline"
							/>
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

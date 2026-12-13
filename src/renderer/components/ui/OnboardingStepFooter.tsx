import type React from 'react';
import type { Theme } from '../../types';
import { ModalBackButton } from './ModalBackButton';

export interface OnboardingStepFooterProps {
	theme: Theme;
	/** Return to the previous onboarding step; omitted when there is no prior step. */
	onBack?: () => void;
	backTestId?: string;
	/** Optional inline text link placed beside the Back control (e.g. "Fine-tune in Settings"). */
	secondaryAction?: {
		label: string;
		onClick: () => void;
	};
	confirmLabel: React.ReactNode;
	onConfirm: () => void;
	confirmRef?: React.Ref<HTMLButtonElement>;
	confirmTestId?: string;
}

/**
 * Shared footer layout for the multi-step onboarding modals:
 * optional Back button + optional Settings link on the left, primary accent
 * confirm button pushed to the right.
 */
export function OnboardingStepFooter({
	theme,
	onBack,
	backTestId,
	secondaryAction,
	confirmLabel,
	onConfirm,
	confirmRef,
	confirmTestId,
}: OnboardingStepFooterProps) {
	return (
		<div className="flex items-center gap-3 w-full">
			{onBack && <ModalBackButton theme={theme} onBack={onBack} testId={backTestId} />}
			{secondaryAction && (
				<button
					type="button"
					onClick={secondaryAction.onClick}
					className="text-xs underline underline-offset-2 hover:opacity-80 transition-opacity"
					style={{ color: theme.colors.textDim }}
				>
					{secondaryAction.label}
				</button>
			)}
			<button
				ref={confirmRef}
				type="button"
				onClick={onConfirm}
				data-testid={confirmTestId}
				className="ml-auto px-3 py-1.5 rounded text-xs font-bold"
				style={{
					backgroundColor: theme.colors.accent,
					color: theme.colors.accentForeground,
				}}
			>
				{confirmLabel}
			</button>
		</div>
	);
}

export default OnboardingStepFooter;

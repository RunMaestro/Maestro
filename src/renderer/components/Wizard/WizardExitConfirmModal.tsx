/**
 * WizardExitConfirmModal.tsx
 *
 * Confirmation modal displayed when user attempts to exit the wizard mid-flow.
 * Shows after step 1 to confirm that the user wants to exit and informs them
 * that their progress will be saved for later resumption.
 */

import { useRef } from 'react';
import { AlertCircle } from 'lucide-react';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { Modal } from '../ui/Modal';
import { Keycap } from '../ui/Keycap';

interface WizardExitConfirmModalProps {
	theme: Theme;
	/** Current step number (1-4) */
	currentStep: number;
	/** Total number of steps */
	totalSteps: number;
	/** Callback when user confirms exit (saves progress and closes wizard) */
	onConfirmExit: () => void;
	/** Callback when user cancels and wants to stay in wizard */
	onCancel: () => void;
	/** Callback when user wants to quit without saving progress */
	onQuitWithoutSaving: () => void;
}

/**
 * WizardExitConfirmModal - Confirmation dialog for exiting wizard mid-flow
 *
 * Informs the user that their progress will be saved and they can resume later.
 * Focuses on "Stay" button by default since staying is typically the safer action.
 */
export function WizardExitConfirmModal({
	theme,
	currentStep,
	totalSteps,
	onConfirmExit,
	onCancel,
	onQuitWithoutSaving,
}: WizardExitConfirmModalProps): JSX.Element {
	const stayButtonRef = useRef<HTMLButtonElement>(null);
	const progressPercent = Math.round(((currentStep - 1) / (totalSteps - 1)) * 100);

	return (
		<Modal
			theme={theme}
			title="Exit Setup Wizard?"
			headerIcon={
				<div className="p-2 rounded-lg" style={{ backgroundColor: `${theme.colors.warning}20` }}>
					<AlertCircle className="w-5 h-5" style={{ color: theme.colors.warning }} />
				</div>
			}
			priority={MODAL_PRIORITIES.WIZARD_EXIT_CONFIRM}
			onClose={onCancel}
			width={480}
			zIndex={10000}
			showCloseButton={false}
			initialFocusRef={stayButtonRef}
			ariaDescribedBy="wizard-exit-description"
		>
			<p
				id="wizard-exit-description"
				className="text-sm leading-relaxed"
				style={{ color: theme.colors.textMain }}
			>
				Are you sure you want to exit the setup wizard?
			</p>
			<p className="text-sm mt-3 leading-relaxed" style={{ color: theme.colors.textDim }}>
				Your progress can be saved, and you can resume where you left off the next time you open
				Maestro.
			</p>

			{/* Progress indicator */}
			<div
				className="mt-4 p-3 rounded-lg border"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
			>
				<div className="flex justify-between items-center mb-2">
					<span className="text-xs font-medium" style={{ color: theme.colors.textDim }}>
						Current Progress
					</span>
					<span className="text-xs font-medium" style={{ color: theme.colors.accent }}>
						Step {currentStep} of {totalSteps}
					</span>
				</div>
				<div
					className="h-2 rounded-full overflow-hidden"
					style={{ backgroundColor: theme.colors.border }}
				>
					<div
						className="h-full rounded-full transition-all duration-300"
						style={{
							width: `${progressPercent}%`,
							backgroundColor: theme.colors.accent,
						}}
					/>
				</div>
			</div>

			{/* Actions */}
			<div className="mt-6 flex justify-center gap-3">
				<button
					onClick={onConfirmExit}
					className="px-4 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
						['--tw-ring-color' as any]: theme.colors.accent,
						['--tw-ring-offset-color' as any]: theme.colors.bgSidebar,
					}}
				>
					Exit & Save Progress
				</button>
				<button
					onClick={onQuitWithoutSaving}
					className="px-4 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
						['--tw-ring-color' as any]: theme.colors.accent,
						['--tw-ring-offset-color' as any]: theme.colors.bgSidebar,
					}}
				>
					Just Quit
				</button>
				<button
					ref={stayButtonRef}
					onClick={onCancel}
					className="px-4 py-2 rounded-lg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-offset-1 transition-colors"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
						['--tw-ring-color' as any]: theme.colors.accent,
						['--tw-ring-offset-color' as any]: theme.colors.bgSidebar,
					}}
				>
					Cancel
				</button>
			</div>

			{/* Keyboard hints */}
			<div
				className="mt-4 text-xs flex items-center justify-center gap-1.5 flex-wrap"
				style={{ color: theme.colors.textDim }}
			>
				<Keycap theme={theme}>Tab</Keycap>
				<span>to switch</span>
				<span>•</span>
				<Keycap theme={theme}>Enter</Keycap>
				<span>to confirm</span>
				<span>•</span>
				<Keycap theme={theme}>Esc</Keycap>
				<span>to cancel</span>
			</div>
		</Modal>
	);
}

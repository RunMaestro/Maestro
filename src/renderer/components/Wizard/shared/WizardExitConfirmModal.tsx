import { useRef, type CSSProperties } from 'react';
import { AlertCircle, AlertTriangle } from 'lucide-react';
import type { Theme } from '../../../types';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import { Modal } from '../../ui/Modal';
import { Keycap } from '../../ui/Keycap';

export type WizardExitConfirmModalProps =
	| {
			variant?: 'onboarding';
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
	| {
			variant: 'inline';
			theme: Theme;
			/**
			 * True when exiting closes the wizard's own tab, discarding the conversation.
			 * False when the wizard ran in place and the conversation is kept in the tab.
			 */
			willCloseTab: boolean;
			/** Called when user confirms exit */
			onConfirm: () => void;
			/** Called when user cancels and wants to stay in wizard */
			onCancel: () => void;
	  };

/**
 * WizardExitConfirmModal - Shared confirmation modal for exiting either the
 * onboarding wizard (with save-progress option) or the inline `/wizard` flow.
 */
export function WizardExitConfirmModal(props: WizardExitConfirmModalProps): JSX.Element {
	const { theme, onCancel } = props;
	const initialFocusRef = useRef<HTMLButtonElement>(null);

	const isInline = props.variant === 'inline';
	const inlineAccent = isInline && props.willCloseTab ? theme.colors.error : theme.colors.accent;
	const ringStyle = {
		'--tw-ring-color': theme.colors.accent,
		'--tw-ring-offset-color': theme.colors.bgSidebar,
	} as CSSProperties;

	return (
		<Modal
			theme={theme}
			title={isInline ? 'Exit Wizard?' : 'Exit Setup Wizard?'}
			headerIcon={
				<div
					className="p-2 rounded-lg"
					style={{
						backgroundColor: `${isInline ? inlineAccent : theme.colors.warning}20`,
					}}
				>
					{isInline ? (
						<AlertTriangle className="w-5 h-5" style={{ color: inlineAccent }} />
					) : (
						<AlertCircle className="w-5 h-5" style={{ color: theme.colors.warning }} />
					)}
				</div>
			}
			priority={
				isInline
					? MODAL_PRIORITIES.INLINE_WIZARD_EXIT_CONFIRM
					: MODAL_PRIORITIES.WIZARD_EXIT_CONFIRM
			}
			onClose={onCancel}
			width={isInline ? 400 : 480}
			zIndex={10000}
			portal={isInline}
			showCloseButton={false}
			initialFocusRef={initialFocusRef}
			ariaDescribedBy="wizard-exit-description"
		>
			{isInline ? (
				<>
					<p
						id="wizard-exit-description"
						className="text-sm leading-relaxed"
						style={{ color: theme.colors.textDim }}
					>
						{props.willCloseTab
							? 'Are you sure you want to exit the wizard and lose your progress? This closes the wizard tab, so the conversation and anything not yet generated will be discarded.'
							: 'Leave wizard mode? The conversation stays in this tab and you can keep chatting. Anything not yet generated will be discarded.'}
					</p>

					{/* Cancel sits first so the destructive button is not under the cursor's
					    resting place, while the confirm button holds initial focus for Enter. */}
					<div className="mt-6 flex justify-end gap-3">
						<button
							onClick={onCancel}
							className="px-4 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 transition-colors outline-none focus:ring-2"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								...ringStyle,
							}}
						>
							Cancel
						</button>
						<button
							ref={initialFocusRef}
							onClick={props.onConfirm}
							className="px-4 py-2 rounded-lg text-sm font-medium outline-none focus:ring-2 focus:ring-offset-1 transition-colors hover:opacity-90"
							style={{
								backgroundColor: inlineAccent,
								color: 'white',
								...ringStyle,
							}}
							data-testid="wizard-exit-confirm-button"
						>
							Yes, Exit
						</button>
					</div>
				</>
			) : (
				<>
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
								Step {props.currentStep} of {props.totalSteps}
							</span>
						</div>
						<div
							className="h-2 rounded-full overflow-hidden"
							style={{ backgroundColor: theme.colors.border }}
						>
							<div
								className="h-full rounded-full transition-all duration-300"
								style={{
									width: `${Math.round(((props.currentStep - 1) / (props.totalSteps - 1)) * 100)}%`,
									backgroundColor: theme.colors.accent,
								}}
							/>
						</div>
					</div>

					<div className="flex-wrap mt-6 flex phone:flex-col justify-center gap-3">
						<button
							onClick={props.onConfirmExit}
							className="px-4 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								...ringStyle,
							}}
						>
							Exit & Save Progress
						</button>
						<button
							onClick={props.onQuitWithoutSaving}
							className="px-4 py-2 rounded-lg border text-sm font-medium hover:bg-white/5 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								...ringStyle,
							}}
						>
							Just Quit
						</button>
						<button
							ref={initialFocusRef}
							onClick={onCancel}
							className="px-4 py-2 rounded-lg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-offset-1 transition-colors"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
								...ringStyle,
							}}
						>
							Cancel
						</button>
					</div>
				</>
			)}

			<div
				data-shortcut-hint=""
				className="mt-4 text-xs flex items-center justify-center gap-1.5 flex-wrap"
				style={{ color: theme.colors.textDim }}
			>
				<Keycap theme={theme}>Tab</Keycap>
				<span>to switch</span>
				<span>•</span>
				<Keycap theme={theme}>Enter</Keycap>
				<span>{isInline ? 'to exit' : 'to confirm'}</span>
				<span>•</span>
				<Keycap theme={theme}>Esc</Keycap>
				<span>{isInline ? 'to stay' : 'to cancel'}</span>
			</div>
		</Modal>
	);
}

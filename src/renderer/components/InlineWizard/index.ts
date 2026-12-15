/**
 * Inline Wizard (`/wizard` command)
 *
 * Components for creating Auto Run Playbook documents from within an existing
 * agent session. Unlike the full-screen Onboarding Wizard, this runs inside a
 * single tab using the existing agent connection.
 *
 * For detailed documentation on user flow, state management, and architecture,
 * see the "Inline Wizard" section in CLAUDE.md.
 */

export { WizardPill } from './WizardPill';
export { WizardConfidenceIndicator } from '../Wizard/shared/WizardConfidenceIndicator';
export { WizardInputPanel } from './WizardInputPanel';
export { WizardModePrompt } from './WizardModePrompt';
export {
	WizardMessageBubble,
	type WizardMessageBubbleProps,
	type WizardMessageBubbleMessage,
} from '../Wizard/shared/WizardMessageBubble';
export { WizardConversationView, type WizardConversationViewProps } from './WizardConversationView';
export { WizardExitConfirmModal } from '../Wizard/shared/WizardExitConfirmModal';
export { DocumentGenerationView, type DocumentGenerationViewProps } from './DocumentGenerationView';
export { AustinFactTypewriter } from '../Wizard/shared/AustinFactTypewriter';

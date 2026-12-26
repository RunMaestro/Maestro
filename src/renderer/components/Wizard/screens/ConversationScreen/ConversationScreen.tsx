import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Users } from 'lucide-react';
import { useWizard } from '../../WizardContext';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { isImeComposing } from '../../../../utils/ime';
import { getInitialQuestion } from '../../services/wizardPrompts';
import { wizardDebugLogger } from '../../services/phaseGenerator';
import { getNextFillerPhrase } from '../../services/fillerPhrases';
import { ScreenReaderAnnouncement } from '../../ScreenReaderAnnouncement';
import { TypingIndicator } from '../../shared/TypingIndicator';
import { PlannerModelBar } from '../../shared/PlannerModelBar';
import { usePlannerModel } from '../../shared/usePlannerModel';
import { WizardConfidenceIndicator } from '../../shared/WizardConfidenceIndicator';
import { WizardMessageBubble } from '../../shared/WizardMessageBubble';
import { ReadyToProceedPanel } from '../../shared/ReadyToProceedPanel';
import { StreamingResponseBubble } from '../../shared/StreamingResponseBubble';
import { ThinkingDisplay } from '../../shared/ThinkingDisplay';
import { useAgentModelEffortOptions } from '../../../../hooks/agent/useAgentModelEffortOptions';
import { useModelEffortMenus } from '../../../InputArea/hooks/useModelEffortMenus';
import { eventMatchesShortcutKeys } from '../../../../utils/shortcutMatch';
import {
	ConversationErrorPanel,
	ConversationInputPanel,
	InitialQuestionBubble,
} from './components';
import {
	useConversationAnnouncements,
	useConversationAttachments,
	useConversationAutoContinue,
	useConversationBootstrap,
	useConversationScrollFocus,
	unansweredOpening,
	useWizardConversationSend,
	useWizardOpeningKind,
} from './hooks';
import { getConversationProviderName } from './utils/providerName';
import type {
	ConversationRefs,
	ConversationScreenProps,
	SendStateSetters,
	ToolExecutionEvent,
} from './types';

export function ConversationScreen({
	theme,
	showThinking,
	setShowThinking,
}: ConversationScreenProps): JSX.Element {
	const {
		state,
		addMessage,
		setConfidenceLevel,
		setIsReadyToProceed,
		setConversationLoading,
		setConversationError,
		setConversationErrorDetails: setDetectedError,
		setPlannerModel,
		setCrewCompatible,
		previousStep,
		nextStep,
	} = useWizard();
	// Kept with the error text, so a screen that is entered again still knows both.
	const detectedError = state.conversationErrorDetails;
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures?.crew === true);

	const [inputValue, setInputValue] = useState('');
	const [conversationStarted, setConversationStarted] = useState(false);
	const [showInitialQuestion, setShowInitialQuestion] = useState(
		state.conversationHistory.length === 0
	);
	const [initialQuestion] = useState(() => getInitialQuestion());
	const [errorRetryCount, setErrorRetryCount] = useState(0);
	const [streamingText, setStreamingText] = useState('');
	const [fillerPhrase, setFillerPhrase] = useState('');
	const [thinkingContent, setThinkingContent] = useState('');
	const [toolExecutions, setToolExecutions] = useState<ToolExecutionEvent[]>([]);

	const containerRef = useRef<HTMLDivElement>(null);
	const messagesEndRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const isSendingRef = useRef(false);
	const autoContinueTriggeredRef = useRef(false);
	const initialQuestionAddedRef = useRef(false);
	const autoSentOpeningRef = useRef(false);
	const showThinkingRef = useRef(showThinking);
	const sendAutoContinueRef = useRef<(() => void) | null>(null);

	useEffect(() => {
		showThinkingRef.current = showThinking;
	}, [showThinking]);

	const conversationRefs = useMemo<ConversationRefs>(
		() => ({
			inputRef,
			isSendingRef,
			initialQuestionAddedRef,
			autoContinueTriggeredRef,
			showThinkingRef,
		}),
		[]
	);

	const sendSetters = useMemo<SendStateSetters>(
		() => ({
			setInputValue,
			setShowInitialQuestion,
			setStreamingText,
			setFillerPhrase,
			setDetectedError,
			setThinkingContent,
			setToolExecutions,
			setErrorRetryCount,
		}),
		[setDetectedError]
	);

	const plannerModel = usePlannerModel({
		selectedAgent: state.selectedAgent,
		plannerModel: state.plannerModel,
		setPlannerModel,
	});

	// Any model the provider offers, for the rest of this run (issue #2346).
	// Discovery is the same one the composer's model pill reads.
	const modelOptions = useAgentModelEffortOptions(state.selectedAgent ?? undefined);
	const modelMenus = useModelEffortMenus();
	const modelShortcutKeys = useSettingsStore((s) => s.shortcuts.openModelEffort?.keys);
	const { setModelMenuOpen } = modelMenus;

	const { selectModel: selectPlannerModel } = plannerModel;
	const handleSelectPlannerModel = useCallback(
		(model: string) => {
			selectPlannerModel(model);
			setModelMenuOpen(false);
		},
		[selectPlannerModel, setModelMenuOpen]
	);

	const conversationAttachments = useConversationAttachments({
		selectedAgent: state.selectedAgent,
		sessionSshRemoteConfig: state.sessionSshRemoteConfig,
	});

	const { announcement, announcementKey, announce } = useConversationAnnouncements({
		isReadyToProceed: state.isReadyToProceed,
		confidenceLevel: state.confidenceLevel,
	});

	useConversationScrollFocus({
		messagesEndRef,
		inputRef,
		conversationHistory: state.conversationHistory,
		isConversationLoading: state.isConversationLoading,
	});

	useConversationBootstrap({
		state,
		conversationStarted,
		setConversationStarted,
		setShowInitialQuestion,
		initialQuestionAddedRef,
		setConversationError,
	});

	const scheduleAutoContinue = useConversationAutoContinue({
		inputValue,
		isConversationLoading: state.isConversationLoading,
		isSendingRef,
		setInputValue,
		sendAutoContinueRef,
	});

	const { handleSendMessage, sendAutoContinue, sendOpeningMessage } = useWizardConversationSend({
		state,
		inputValue,
		stagedAttachments: conversationAttachments.attachments,
		clearStagedAttachments: conversationAttachments.clearAttachments,
		restoreStagedAttachments: conversationAttachments.restoreAttachments,
		isReadingAttachments: conversationAttachments.isReadingAttachments,
		showInitialQuestion,
		initialQuestion,
		refs: conversationRefs,
		setters: sendSetters,
		addMessage,
		setConfidenceLevel,
		setIsReadyToProceed,
		setConversationLoading,
		setConversationError,
		announce,
		scheduleAutoContinue,
	});

	// A layout effect, so the ref holds this render's sender before ANY passive
	// effect runs. The auto-continue effect (declared earlier, in
	// useConversationAutoContinue) fires in the same commit that puts the
	// continuation text in the composer; a passive update here would land after
	// it, hand it the previous render's sender (which still sees an empty
	// composer), and the continuation would sit unsent.
	useLayoutEffect(() => {
		sendAutoContinueRef.current = sendAutoContinue;
	}, [sendAutoContinue]);

	// The agent opens the conversation whenever there is something for it to
	// read: playbooks the user chose to build on, or an existing project in the
	// folder. Only a genuinely empty folder falls through to the canned question
	// (issue #1225 - an established project should not have to be described by
	// hand to an agent that can read it).
	const openingKind = useWizardOpeningKind({
		existingDocsChoice: state.existingDocsChoice,
		directoryPath: state.directoryPath,
		sessionSshRemoteConfig: state.sessionSshRemoteConfig,
		enabled: conversationStarted && state.conversationHistory.length === 0,
	});

	// The "already sent" guard is a REF, and the send is immediate.
	//
	// This used to set a state flag and fire the send from a 100ms `setTimeout`
	// with a `clearTimeout` cleanup. Writing the flag re-rendered, the effect
	// re-ran, and its cleanup cancelled the pending timer before it ever fired -
	// so the opening turn was scheduled and then silently dropped, every time.
	// A ref does not re-render, and with no timer there is nothing to cancel.
	useEffect(() => {
		if (!conversationStarted || !openingKind) return;
		if (autoSentOpeningRef.current) return;
		if (state.conversationHistory.length !== 0) return;

		autoSentOpeningRef.current = true;
		void sendOpeningMessage(openingKind);
	}, [conversationStarted, openingKind, state.conversationHistory.length, sendOpeningMessage]);

	// Only when the opening is the send that failed. After a message of the user's own
	// fails, Retry must not send the opening again behind it.
	const retryableOpening =
		!detectedError || detectedError.canRetry ? unansweredOpening(state.conversationHistory) : null;

	const handleRetry = useCallback(() => {
		setConversationError(null);
		setDetectedError(null);
		if (retryableOpening) {
			void sendOpeningMessage(retryableOpening);
			return;
		}
		inputRef.current?.focus();
	}, [setConversationError, setDetectedError, retryableOpening, sendOpeningMessage]);

	const handleDownloadDebugLogs = useCallback(() => {
		wizardDebugLogger.downloadLogs();
	}, []);

	const handleRequestNewPhrase = useCallback(() => {
		setFillerPhrase(getNextFillerPhrase());
	}, []);

	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (e.key === 'Escape' && !isImeComposing(e)) {
				e.preventDefault();
				previousStep();
				return;
			}
			// The chord that retunes a tab's model and effort elsewhere opens the
			// planner's model dropdown here: the same question, asked of this run.
			if (eventMatchesShortcutKeys(e.nativeEvent, modelShortcutKeys)) {
				e.preventDefault();
				e.stopPropagation();
				setModelMenuOpen((open) => !open);
			}
		},
		[previousStep, modelShortcutKeys, setModelMenuOpen]
	);

	const handleLetsGo = useCallback(() => {
		if (state.isReadyToProceed) {
			nextStep();
		}
	}, [state.isReadyToProceed, nextStep]);

	const providerName = getConversationProviderName(state.selectedAgent);
	const agentName = state.agentName || 'Agent';

	return (
		<div
			ref={containerRef}
			className="flex flex-col flex-1 min-h-0"
			tabIndex={-1}
			onKeyDown={handleKeyDown}
		>
			<ScreenReaderAnnouncement
				message={announcement}
				announceKey={announcementKey}
				politeness="polite"
			/>

			<div
				className="px-6 py-4 border-b"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
			>
				<WizardConfidenceIndicator confidence={state.confidenceLevel} theme={theme} variant="bar" />

				<div className="mt-3 flex flex-wrap items-center justify-between gap-2">
					<PlannerModelBar
						theme={theme}
						selectedAgent={state.selectedAgent}
						effectiveModel={plannerModel.effectiveModel}
						topTierModel={plannerModel.topTierModel}
						isOverridden={plannerModel.isOverridden}
						onUseTopTier={plannerModel.useTopTier}
						onUseAgentDefault={plannerModel.useAgentDefault}
						modelPicker={{
							availableModels: modelOptions.models,
							hiddenModelsNote: modelOptions.hiddenModelsNote,
							onSelectModel: handleSelectPlannerModel,
							onRefreshModels: modelOptions.refreshModels,
							refreshingModels: modelOptions.refreshingModels,
							menus: modelMenus,
							shortcutKeys: modelShortcutKeys,
						}}
					/>
					{crewEnabled && (
						<button
							type="button"
							onClick={() => setCrewCompatible(!state.crewCompatible)}
							aria-pressed={Boolean(state.crewCompatible)}
							className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md border transition-all"
							title={
								state.crewCompatible
									? 'Crew-compatible Auto Run Playbook enabled (click to disable)'
									: 'Build a Crew-compatible Auto Run Playbook using Crew personas'
							}
							style={{
								color: state.crewCompatible ? theme.colors.accent : theme.colors.textDim,
								borderColor: state.crewCompatible
									? `${theme.colors.accent}60`
									: theme.colors.border,
								backgroundColor: state.crewCompatible
									? `${theme.colors.accent}18`
									: theme.colors.bgMain,
							}}
							data-testid="onboarding-wizard-conversation-crew-playbook-toggle"
						>
							<Users className="w-3.5 h-3.5" />
							<span>Crew Playbook</span>
						</button>
					)}
				</div>
			</div>

			<div
				className="flex-1 min-h-0 overflow-y-auto px-6 py-4"
				style={{ backgroundColor: theme.colors.bgMain }}
			>
				{showInitialQuestion && state.conversationHistory.length === 0 && (
					<InitialQuestionBubble
						theme={theme}
						agentName={state.agentName || ''}
						initialQuestion={initialQuestion}
					/>
				)}

				{state.conversationHistory.map((message) => (
					<WizardMessageBubble
						key={message.id}
						message={message}
						theme={theme}
						agentName={agentName}
						providerName={providerName}
					/>
				))}

				{state.isConversationLoading &&
					(streamingText ? (
						<StreamingResponseBubble
							theme={theme}
							agentName={state.agentName || ''}
							streamingText={streamingText}
						/>
					) : showThinking ? (
						<ThinkingDisplay
							theme={theme}
							agentName={agentName}
							thinkingContent={thinkingContent}
							toolExecutions={toolExecutions}
						/>
					) : (
						<TypingIndicator
							theme={theme}
							agentName={agentName}
							fillerPhrase={fillerPhrase}
							onRequestNewPhrase={handleRequestNewPhrase}
						/>
					))}

				{state.conversationError && (
					<ConversationErrorPanel
						theme={theme}
						error={state.conversationError}
						detectedError={detectedError}
						errorRetryCount={errorRetryCount}
						onRetry={handleRetry}
						retryLabel={retryableOpening ? 'Retry' : undefined}
						onGoBack={previousStep}
						onDownloadDebugLogs={handleDownloadDebugLogs}
					/>
				)}

				{state.isReadyToProceed && !state.isConversationLoading && (
					<ReadyToProceedPanel theme={theme} onLetsGo={handleLetsGo} />
				)}

				<div ref={messagesEndRef} />
			</div>

			<ConversationInputPanel
				theme={theme}
				inputRef={inputRef}
				inputValue={inputValue}
				setInputValue={setInputValue}
				isConversationLoading={state.isConversationLoading}
				conversationHistory={state.conversationHistory}
				confidenceLevel={state.confidenceLevel}
				showThinking={showThinking}
				setShowThinking={setShowThinking}
				onSendMessage={handleSendMessage}
				attachments={conversationAttachments.attachments}
				attachmentNotice={conversationAttachments.notice}
				isReadingAttachments={conversationAttachments.isReadingAttachments}
				canAttachImages={conversationAttachments.canAttachImages}
				onAddFiles={conversationAttachments.addFiles}
				onRemoveAttachment={conversationAttachments.removeAttachment}
			/>

			<style>{`
				@keyframes bounce {
					0%, 100% {
						transform: translateY(0);
					}
					50% {
						transform: translateY(-4px);
					}
				}
				.animate-bounce {
					animation: bounce 0.6s infinite;
				}
			`}</style>
		</div>
	);
}

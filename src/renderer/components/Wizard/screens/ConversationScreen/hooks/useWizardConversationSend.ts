import { useCallback, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import {
	conversationManager,
	createAssistantMessage,
	createUserMessage,
	type ConversationCallbacks,
	type SendMessageResult,
} from '../../../services/conversationManager';
import { getNextFillerPhrase } from '../../../services/fillerPhrases';
import { READY_CONFIDENCE_THRESHOLD } from '../../../services/wizardPrompts';
import { logger } from '../../../../../utils/logger';
import { AUTO_CONTINUE_MESSAGE, containsDeferredResponsePhrase } from '../utils/deferredResponse';
import { fetchExistingDocsForWizard } from '../utils/existingDocs';
import { extractStreamingTextFromChunk } from '../utils/streamingChunks';
import { isStructuredThinkingResponse } from '../utils/thinkingFilters';
import type { SendStateSetters, ToolExecutionEvent, WizardConversationState } from '../types';
import { projectNameFromPath } from '../../../shared/projectIdentity';
import { getClaudeTokenSourceFields } from '../../../../../../shared/claudeTokenMode';
import {
	toPromptAttachment,
	type StagedPromptAttachment,
} from '../../../../../utils/promptAttachments';

/**
 * Which opening turn the wizard sends on the user's behalf.
 *
 * `existing-docs` reads playbooks the user chose to build on. `survey` is for a
 * folder that already holds a project: the agent reads it and says what it
 * found, instead of a canned question asking the user to type out a description
 * of code the agent can read for itself (issue #1225). An empty folder gets
 * neither - there is nothing to survey, so the canned question stands.
 */
export type WizardOpeningKind = 'existing-docs' | 'survey';

const OPENING_MESSAGES: Record<WizardOpeningKind, string> = {
	'existing-docs':
		'Please analyze the existing Auto Run documents and provide a synopsis of the current plan.',
	survey:
		"Take a look at what's already in this folder and tell me what you make of it: what the project is, what it is built with, how it is organized, and what any planning documents, specs or task lists already cover. Then ask me only what the files cannot tell you.",
};

/**
 * The opening the history ends with and holds no reply to, or null: the last send was
 * that opening, and it failed (or is still running). Read from the history, so it
 * survives a remount of the screen.
 */
export function unansweredOpening(
	history: WizardConversationState['conversationHistory']
): WizardOpeningKind | null {
	const last = history[history.length - 1];
	if (last?.role !== 'user') return null;
	const kinds = Object.keys(OPENING_MESSAGES) as WizardOpeningKind[];
	return kinds.find((kind) => OPENING_MESSAGES[kind] === last.content) ?? null;
}

interface WizardConversationSendParams {
	state: WizardConversationState;
	inputValue: string;
	/** Files staged in the composer; they go with the next typed message. */
	stagedAttachments: StagedPromptAttachment[];
	clearStagedAttachments: () => void;
	/**
	 * Puts a message's files back in the composer when it never reached the
	 * agent (the spawn failed), so Retry can send them again. They are the
	 * staged copies, image bytes included: the history keeps only their names.
	 */
	restoreStagedAttachments?: (attachments: StagedPromptAttachment[]) => void;
	/** Files are still being read: hold the send so they go with this message. */
	isReadingAttachments?: boolean;
	showInitialQuestion: boolean;
	initialQuestion: string;
	refs: {
		inputRef: MutableRefObject<HTMLTextAreaElement | null>;
		isSendingRef: MutableRefObject<boolean>;
		initialQuestionAddedRef: MutableRefObject<boolean>;
		autoContinueTriggeredRef: MutableRefObject<boolean>;
		showThinkingRef: MutableRefObject<boolean>;
	};
	setters: SendStateSetters;
	addMessage: (message: ReturnType<typeof createUserMessage>) => void;
	setConfidenceLevel: (level: number) => void;
	setIsReadyToProceed: (ready: boolean) => void;
	setConversationLoading: (loading: boolean) => void;
	setConversationError: (error: string | null) => void;
	announce: (message: string) => void;
	scheduleAutoContinue: (message: string) => void;
}

function appendStreamingChunk(
	chunk: string,
	setStreamingText: SendStateSetters['setStreamingText']
): void {
	const text = extractStreamingTextFromChunk(chunk);
	if (text) {
		setStreamingText((prev) => prev + text);
	}
}

function handleThinkingChunk(
	content: string,
	showThinkingRef: MutableRefObject<boolean>,
	setThinkingContent: SendStateSetters['setThinkingContent']
): void {
	if (!showThinkingRef.current || isStructuredThinkingResponse(content)) {
		return;
	}

	setThinkingContent((prev) => prev + content);
}

function handleToolExecution(
	toolEvent: ToolExecutionEvent,
	showThinkingRef: MutableRefObject<boolean>,
	setToolExecutions: SendStateSetters['setToolExecutions']
): void {
	if (showThinkingRef.current) {
		setToolExecutions((prev) => [...prev, toolEvent]);
	}
}

function createSendCallbacks({
	mode,
	agentType,
	setters,
	refs,
	addMessage,
	setConfidenceLevel,
	setIsReadyToProceed,
	setConversationError,
	announce,
	scheduleAutoContinue,
	markErrorHandled,
	isCurrentRequest,
}: {
	mode: 'message' | 'continue';
	agentType: NonNullable<WizardConversationState['selectedAgent']>;
	setters: SendStateSetters;
	refs: WizardConversationSendParams['refs'];
	addMessage: WizardConversationSendParams['addMessage'];
	setConfidenceLevel: (level: number) => void;
	setIsReadyToProceed: (ready: boolean) => void;
	setConversationError: (error: string | null) => void;
	announce: (message: string) => void;
	scheduleAutoContinue: (message: string) => void;
	markErrorHandled?: () => void;
	isCurrentRequest: () => boolean;
}): ConversationCallbacks {
	let grokOutput = '';
	return {
		onSending: () => {
			// Loading state is already set before sending.
		},
		onReceiving: () => {
			// Agent is responding.
		},
		onChunk: (chunk) => {
			if (!isCurrentRequest()) return;
			if (agentType === 'grok') {
				grokOutput += chunk;
				// Replace the projection of this turn: reparsing a split native
				// record must not append text that was already displayed.
				setters.setStreamingText(extractStreamingTextFromChunk(grokOutput, agentType));
				return;
			}
			appendStreamingChunk(chunk, setters.setStreamingText);
		},
		onThinkingChunk: (content) => {
			if (!isCurrentRequest()) return;
			handleThinkingChunk(content, refs.showThinkingRef, setters.setThinkingContent);
		},
		onToolExecution: (toolEvent) => {
			if (!isCurrentRequest()) return;
			handleToolExecution(toolEvent, refs.showThinkingRef, setters.setToolExecutions);
		},
		onComplete: (sendResult) => {
			if (!isCurrentRequest()) return;
			setters.setStreamingText('');
			setters.setThinkingContent('');
			setters.setToolExecutions([]);

			logger.info('[ConversationScreen] onComplete:', undefined, {
				success: sendResult.success,
				hasResponse: !!sendResult.response,
				parseSuccess: sendResult.response?.parseSuccess,
				hasStructured: !!sendResult.response?.structured,
			});

			if (sendResult.success && sendResult.response) {
				addMessage(createAssistantMessage(sendResult.response));

				if (sendResult.response.structured) {
					const newConfidence = sendResult.response.structured.confidence;
					logger.info('[ConversationScreen] Setting confidence to:', undefined, newConfidence);
					setConfidenceLevel(newConfidence);

					const isReady =
						sendResult.response.structured.ready && newConfidence >= READY_CONFIDENCE_THRESHOLD;
					logger.info('[ConversationScreen] isReady:', undefined, [
						isReady,
						'ready flag:',
						sendResult.response.structured.ready,
					]);
					setIsReadyToProceed(isReady);

					if (!isReady) {
						const prefix = mode === 'continue' ? 'Analysis complete' : 'Response received';
						announce(`${prefix}. Project understanding at ${newConfidence}%.`);
					}
				} else {
					logger.info('[ConversationScreen] No structured data in response');
					announce(
						mode === 'continue' ? 'Analysis complete.' : 'Response received from AI assistant.'
					);
				}

				setters.setErrorRetryCount(0);

				if (mode === 'message') {
					const messageContent =
						sendResult.response.structured?.message || sendResult.response.rawText;
					if (
						messageContent &&
						containsDeferredResponsePhrase(messageContent) &&
						!refs.autoContinueTriggeredRef.current
					) {
						logger.info(
							'[ConversationScreen] Detected deferred response phrase, scheduling auto-continue'
						);
						refs.autoContinueTriggeredRef.current = true;
						scheduleAutoContinue(AUTO_CONTINUE_MESSAGE);
					}
				}
			}
		},
		onError: (error) => {
			if (!isCurrentRequest()) return;
			markErrorHandled?.();
			logger.error('Conversation error:', undefined, error);
			setConversationError(error);
			setters.setDetectedError(null);
			announce(`Error: ${error}. Please try again.`);
			setters.setErrorRetryCount((prev) => prev + 1);
		},
	};
}

function applySendFailure(
	result: SendMessageResult,
	setConversationError: (error: string | null) => void,
	setters: SendStateSetters,
	alreadyHandled: boolean
): void {
	// The onError callback carries only the text. What the error is, and whether a retry
	// can help, comes with the result.
	if (!result.success && result.detectedError) {
		setters.setDetectedError(result.detectedError);
	}
	if (alreadyHandled) {
		return;
	}

	if (!result.success && result.error) {
		setConversationError(result.error);
		setters.setErrorRetryCount((prev) => prev + 1);
	}
}

function resetTransientState(setters: SendStateSetters): void {
	setters.setDetectedError(null);
	setters.setStreamingText('');
	setters.setThinkingContent('');
	setters.setToolExecutions([]);
	setters.setFillerPhrase(getNextFillerPhrase());
}

export function useWizardConversationSend({
	state,
	inputValue,
	stagedAttachments,
	clearStagedAttachments,
	restoreStagedAttachments,
	isReadingAttachments = false,
	showInitialQuestion,
	initialQuestion,
	refs,
	setters,
	addMessage,
	setConfidenceLevel,
	setIsReadyToProceed,
	setConversationLoading,
	setConversationError,
	announce,
	scheduleAutoContinue,
}: WizardConversationSendParams): {
	/** The user pressed Send: the typed text goes, with every staged file. */
	handleSendMessage: () => Promise<void>;
	/**
	 * The automatic "please proceed" after a deferred reply. It never takes the
	 * composer's files: those are the user's, staged (or still being read) for
	 * the message THEY send next, so they stay put and do not hold this up.
	 */
	sendAutoContinue: () => Promise<void>;
	sendOpeningMessage: (kind: WizardOpeningKind) => Promise<void>;
} {
	const requestIdRef = useRef(0);
	const interruptedRequestRef = useRef(false);

	// Invalidate pending reads and callbacks as soon as a new selection commits.
	// History/loading updates are intentionally not part of this lifetime.
	useLayoutEffect(() => {
		if (interruptedRequestRef.current) {
			interruptedRequestRef.current = false;
			setConversationError(
				'Conversation settings changed. Send a message to continue with the updated settings.'
			);
		}
		return () => {
			requestIdRef.current += 1;
			if (refs.isSendingRef.current) {
				interruptedRequestRef.current = true;
				refs.isSendingRef.current = false;
				setConversationLoading(false);
				setters.setStreamingText('');
				setters.setThinkingContent('');
				setters.setToolExecutions([]);
				void conversationManager.endConversation();
			}
		};
	}, [
		state.selectedAgent,
		state.directoryPath,
		state.plannerModel,
		state.customPath,
		state.customArgs,
		state.customEnvVars,
		state.existingDocsChoice,
		state.sessionSshRemoteConfig,
		state.enableMaestroP,
		state.maestroPMode,
		state.maestroPPath,
		state.crewCompatible,
		refs,
		setters,
		setConversationLoading,
		setConversationError,
	]);

	const sendComposerMessage = useCallback(
		async (automatic: boolean) => {
			const trimmedInput = inputValue.trim();
			const staged = automatic ? [] : stagedAttachments;
			// Attachments alone are a message too ("here is the spec").
			if (
				(!trimmedInput && staged.length === 0) ||
				(!automatic && isReadingAttachments) ||
				state.isConversationLoading ||
				refs.isSendingRef.current
			) {
				return;
			}

			const attachments = staged.map(toPromptAttachment);
			const images = staged.flatMap((a) => (a.kind === 'image' && a.dataUrl ? [a.dataUrl] : []));

			const requestId = ++requestIdRef.current;
			const isCurrentRequest = () => requestIdRef.current === requestId;
			refs.isSendingRef.current = true;

			if (trimmedInput !== AUTO_CONTINUE_MESSAGE) {
				refs.autoContinueTriggeredRef.current = false;
			}

			setters.setInputValue('');
			if (!automatic) clearStagedAttachments();
			if (refs.inputRef.current) {
				refs.inputRef.current.style.height = 'auto';
			}
			setConversationError(null);
			resetTransientState(setters);

			if (showInitialQuestion && !refs.initialQuestionAddedRef.current) {
				refs.initialQuestionAddedRef.current = true;
				addMessage({
					role: 'assistant',
					content: initialQuestion,
				});
				setters.setShowInitialQuestion(false);
			}

			addMessage(createUserMessage(trimmedInput, attachments));
			setConversationLoading(true);
			announce('Message sent. AI assistant is thinking...');

			let delivered = false;
			try {
				if (!state.selectedAgent) {
					setConversationError('No agent selected. Please go back and select an agent.');
					return;
				}

				const existingDocs = await fetchExistingDocsForWizard(
					state.directoryPath,
					state.existingDocsChoice
				);
				if (!isCurrentRequest()) return;

				// Refresh even an active manager's launch configuration. The manager itself
				// decides whether this message can continue the provider session.
				// That includes the model picked in the Planner bar, so a pick made
				// after the conversation started applies from this message on.
				await conversationManager.startConversation({
					agentType: state.selectedAgent,
					directoryPath: state.directoryPath,
					projectName: projectNameFromPath(state.directoryPath),
					model: state.plannerModel,
					sessionCustomPath: state.customPath,
					sessionCustomArgs: state.customArgs,
					sessionCustomEnvVars: state.customEnvVars,
					existingDocs: existingDocs.length > 0 ? existingDocs : undefined,
					sshRemoteConfig: state.sessionSshRemoteConfig,
					additionalDirectories: state.additionalDirectories,
					claudeTokenSource: getClaudeTokenSourceFields(state),
					crewCompatible: Boolean(state.crewCompatible),
				});
				if (!isCurrentRequest()) return;

				let handledByOnError = false;
				const result = await conversationManager.sendMessage(
					trimmedInput,
					state.conversationHistory,
					createSendCallbacks({
						mode: 'message',
						agentType: state.selectedAgent,
						isCurrentRequest,
						setters,
						refs,
						addMessage,
						setConfidenceLevel,
						setIsReadyToProceed,
						setConversationError,
						announce,
						scheduleAutoContinue,
						markErrorHandled: () => {
							handledByOnError = true;
						},
					}),
					{ attachments, images }
				);

				delivered = result.success;
				if (isCurrentRequest()) {
					applySendFailure(result, setConversationError, setters, handledByOnError);
				}
			} catch (error) {
				if (!isCurrentRequest()) return;
				const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
				setConversationError(errorMessage);
				setters.setErrorRetryCount((prev) => prev + 1);
			} finally {
				// The staged copies are the only place a pasted screenshot's bytes
				// live, so a send that failed (or was cut off by a settings change)
				// hands them back rather than losing them.
				if (!delivered && staged.length > 0) restoreStagedAttachments?.(staged);
				if (isCurrentRequest()) {
					requestIdRef.current += 1;
					setConversationLoading(false);
					refs.isSendingRef.current = false;
					refs.inputRef.current?.focus();
				}
			}
		},
		[
			inputValue,
			stagedAttachments,
			clearStagedAttachments,
			restoreStagedAttachments,
			isReadingAttachments,
			showInitialQuestion,
			state.isConversationLoading,
			state.conversationHistory,
			state.selectedAgent,
			state.directoryPath,
			state.plannerModel,
			state.customPath,
			state.customArgs,
			state.customEnvVars,
			state.existingDocsChoice,
			state.enableMaestroP,
			state.maestroPMode,
			state.maestroPPath,
			state.sessionSshRemoteConfig,
			state.crewCompatible,
			refs,
			setters,
			addMessage,
			initialQuestion,
			setConversationLoading,
			setConversationError,
			setConfidenceLevel,
			setIsReadyToProceed,
			announce,
			scheduleAutoContinue,
		]
	);

	const handleSendMessage = useCallback(() => sendComposerMessage(false), [sendComposerMessage]);
	const sendAutoContinue = useCallback(() => sendComposerMessage(true), [sendComposerMessage]);

	const sendOpeningMessage = useCallback(
		async (kind: WizardOpeningKind) => {
			if (state.isConversationLoading || refs.isSendingRef.current) {
				return;
			}

			const requestId = ++requestIdRef.current;
			const isCurrentRequest = () => requestIdRef.current === requestId;
			refs.isSendingRef.current = true;

			setConversationError(null);
			resetTransientState(setters);

			setters.setShowInitialQuestion(false);
			refs.initialQuestionAddedRef.current = true;

			const continueMessage = OPENING_MESSAGES[kind];
			// A retry reuses the bubble already on screen. The prompt carries the message
			// itself, so the history sent with it must not hold the same one.
			const isRetry = unansweredOpening(state.conversationHistory) === kind;
			const priorHistory = isRetry
				? state.conversationHistory.slice(0, -1)
				: state.conversationHistory;
			if (!isRetry) addMessage(createUserMessage(continueMessage));
			setConversationLoading(true);
			announce(
				kind === 'existing-docs' ? 'Analyzing existing documents...' : 'Reading your project...'
			);

			try {
				if (!state.selectedAgent) {
					setConversationError('No agent selected. Please go back and select an agent.');
					return;
				}

				const existingDocs = await fetchExistingDocsForWizard(
					state.directoryPath,
					kind === 'existing-docs' ? 'continue' : state.existingDocsChoice
				);
				if (!isCurrentRequest()) return;

				await conversationManager.startConversation({
					agentType: state.selectedAgent,
					directoryPath: state.directoryPath,
					projectName: projectNameFromPath(state.directoryPath),
					model: state.plannerModel,
					sessionCustomPath: state.customPath,
					sessionCustomArgs: state.customArgs,
					sessionCustomEnvVars: state.customEnvVars,
					existingDocs: existingDocs.length > 0 ? existingDocs : undefined,
					sshRemoteConfig: state.sessionSshRemoteConfig,
					additionalDirectories: state.additionalDirectories,
					claudeTokenSource: getClaudeTokenSourceFields(state),
					crewCompatible: Boolean(state.crewCompatible),
				});
				if (!isCurrentRequest()) return;

				let handledByOnError = false;
				const result = await conversationManager.sendMessage(
					continueMessage,
					priorHistory,
					createSendCallbacks({
						mode: 'continue',
						agentType: state.selectedAgent,
						isCurrentRequest,
						setters,
						refs,
						addMessage,
						setConfidenceLevel,
						setIsReadyToProceed,
						setConversationError,
						announce,
						scheduleAutoContinue,
						markErrorHandled: () => {
							handledByOnError = true;
						},
					})
				);

				if (isCurrentRequest()) {
					applySendFailure(result, setConversationError, setters, handledByOnError);
				}
			} catch (error) {
				if (!isCurrentRequest()) return;
				const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
				setConversationError(errorMessage);
				setters.setErrorRetryCount((prev) => prev + 1);
			} finally {
				if (isCurrentRequest()) {
					requestIdRef.current += 1;
					setConversationLoading(false);
					refs.isSendingRef.current = false;
					refs.inputRef.current?.focus();
				}
			}
		},
		[
			state.isConversationLoading,
			state.conversationHistory,
			state.selectedAgent,
			state.directoryPath,
			state.plannerModel,
			state.customPath,
			state.customArgs,
			state.customEnvVars,
			state.existingDocsChoice,
			state.enableMaestroP,
			state.maestroPMode,
			state.maestroPPath,
			state.sessionSshRemoteConfig,
			state.crewCompatible,
			refs,
			setters,
			addMessage,
			setConversationLoading,
			setConversationError,
			setConfidenceLevel,
			setIsReadyToProceed,
			announce,
			scheduleAutoContinue,
		]
	);

	return { handleSendMessage, sendAutoContinue, sendOpeningMessage };
}

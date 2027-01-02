/**
 * conversationManager.ts
 *
 * Manages the back-and-forth conversation flow between the wizard and the
 * AI agent during project discovery. Handles message sending, response parsing,
 * and conversation state management.
 */

import type { ToolType, LogEntry, ProcessConfig } from '../../../types';
import type { AdditionalDirectory } from '../../../../shared/types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import type { WizardMessage } from '../WizardContext';
import { messageWithAttachments, type PromptAttachment } from '../../../utils/promptAttachments';
import {
	generateSystemPrompt,
	resolveWizardReadableDirectories,
	parseStructuredOutput,
	formatUserMessage,
	isReadyToProceed,
	type StructuredAgentResponse,
	type ParsedResponse,
	type ExistingDocument,
	READY_CONFIDENCE_THRESHOLD,
} from './wizardPrompts';
import {
	detectWizardError,
	createGenericErrorMessage,
	type WizardError,
} from './wizardErrorDetection';
import { wizardDebugLogger } from './phaseGenerator';
import { agentNotInstalledMessage } from '../../../../shared/agentInstall';
import { hostPlatform } from '../../../utils/platformUtils';
import { generateId } from '../../../utils/ids';
import { CLAUDE_WIZARD_INTERVIEW_ARGS } from '../../../utils/claudeWizard';
import { wizardInterviewSpawnFields } from '../../../utils/wizardInterview';
import {
	recordWizardTurn,
	wizardSessionToResume,
	type WizardContinuation,
} from '../../../utils/wizardContinuation';
import { readGrokWizardOutput, GROK_WIZARD_DISCOVERY_ARGS } from '../../../utils/grokWizard';
import {
	wizardHasOwnCommand,
	wizardProviderLabel,
	wizardTurnAccess,
	wizardTurnNamesAccess,
} from '../../../utils/wizardTurn';
import {
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../../../shared/claudeTokenMode';
import type { HarnessControlMode } from '../../../../shared/maestro-lib/providers/native-control';

/**
 * Configuration for starting a conversation
 */
export interface ConversationConfig extends Pick<
	ProcessConfig,
	'sessionCustomPath' | 'sessionCustomArgs' | 'sessionCustomEnvVars' | 'sessionCustomEffort'
> {
	/** The agent type to use for the conversation */
	agentType: ToolType;
	/** The working directory for the agent */
	directoryPath: string;
	/** Project name (used in system prompt) */
	projectName: string;
	/** Existing Auto Run documents (when continuing from previous session) */
	existingDocs?: ExistingDocument[];
	/**
	 * Model to plan with, overriding the agent's configured model for this run.
	 * Undefined leaves the agent's own configuration in charge.
	 */
	model?: string;
	/** SSH remote configuration (for remote execution) */
	sshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** The Claude token source picked for the new agent, so a TUI pick plans through maestro-p */
	claudeTokenSource?: ClaudeTokenSourceFields;
	/** Native protocol selection for this conversation's turns. */
	harnessControlMode?: HarnessControlMode;
	/** Extra folders granted on the Directory screen ("Add Different Folder") */
	additionalDirectories?: AdditionalDirectory[];
	/** Whether to tailor discovery for a Crew-compatible Auto Run Playbook */
	crewCompatible?: boolean;
}

/**
 * Result of sending a message
 */
/** What travels with one message besides its text. */
export interface SendMessageOptions {
	/** Files attached to this message, written into the prompt after the text. */
	attachments?: PromptAttachment[];
	/** Image data URLs for this message, delivered natively to the provider. */
	images?: string[];
}

export interface SendMessageResult {
	/** Whether the message was sent and response received successfully */
	success: boolean;
	/** The parsed agent response */
	response?: ParsedResponse;
	/** Error message if unsuccessful */
	error?: string;
	/** The raw output data (for debugging) */
	rawOutput?: string;
	/** Detected provider error (auth, rate limit, etc.) */
	detectedError?: WizardError;
	/** The provider session an answered message ran in, unless its turn failed */
	agentSessionId?: string;
	/** The provider no longer has the session this message was to continue */
	sessionLost?: boolean;
}

/**
 * Callback type for receiving agent output chunks
 */
export type OutputChunkCallback = (chunk: string) => void;

/**
 * Callback type for conversation state changes
 */
export interface ConversationCallbacks {
	/** Called when a message is being sent */
	onSending?: () => void;
	/** Called when agent starts responding */
	onReceiving?: () => void;
	/** Called with partial output chunks (for streaming display) */
	onChunk?: OutputChunkCallback;
	/** Called with thinking content chunks from the AI (for showThinking display) */
	onThinkingChunk?: (content: string) => void;
	/** Called when a tool execution event is received (for showThinking display) */
	onToolExecution?: (toolEvent: { toolName: string; state?: unknown; timestamp: number }) => void;
	/** Called when response is complete */
	onComplete?: (result: SendMessageResult) => void;
	/** Called when an error occurs */
	onError?: (error: string) => void;
}

/**
 * State of an active conversation session
 */
interface ConversationSession extends Pick<
	ConversationConfig,
	'sessionCustomPath' | 'sessionCustomArgs' | 'sessionCustomEnvVars' | 'sessionCustomEffort'
> {
	/** Unique session ID for this wizard conversation */
	sessionId: string;
	/** The agent type */
	agentType: ToolType;
	/** Working directory */
	directoryPath: string;
	/** Project name */
	projectName: string;
	/** Per-run model override, or undefined for the agent's configured model */
	model?: string;
	/** Extra folders the wizard may read, already reduced to read-only grants */
	additionalDirectories?: AdditionalDirectory[];
	/** Whether the agent process is active */
	isActive: boolean;
	/** Includes asynchronous configuration lookup before a process exists. */
	isSending?: boolean;
	/** System prompt used for this session */
	systemPrompt: string;
	/** Accumulated output buffer for parsing */
	outputBuffer: string;
	/**
	 * Accumulated stderr for the current turn. A CLI that rejects its argv
	 * (or fails before it emits any JSON) explains why only here, so the
	 * failure message and the debug log must read it (#1983).
	 */
	stderrBuffer: string;
	/** Resolve function for pending message */
	pendingResolve?: (result: SendMessageResult) => void;
	/** Callbacks for the conversation */
	callbacks?: ConversationCallbacks;
	/** Cleanup function for data listener */
	dataListenerCleanup?: () => void;
	/** Cleanup function for normalized provider errors */
	errorListenerCleanup?: () => void;
	/** Cleanup function for the provider session id listener */
	sessionIdListenerCleanup?: () => void;
	/** Cleanup function for exit listener */
	exitListenerCleanup?: () => void;
	/** Cleanup function for stderr listener */
	stderrListenerCleanup?: () => void;
	/** Cleanup function for thinking chunk listener */
	thinkingListenerCleanup?: () => void;
	/** Cleanup function for tool execution listener */
	toolExecutionListenerCleanup?: () => void;
	/** Timeout ID for response inactivity timeout (for cleanup) */
	responseTimeoutId?: ReturnType<typeof setTimeout>;
	/** Function to reset the inactivity timeout (called on activity) */
	resetResponseTimeout?: () => void;
	/** SSH remote configuration (for remote execution) */
	sshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** The Claude token source picked for the new agent, so a TUI pick plans through maestro-p */
	claudeTokenSource?: ClaudeTokenSourceFields;
	/** Native protocol selection for this conversation's turns. */
	harnessControlMode?: HarnessControlMode;
}

/**
 * ConversationManager class
 *
 * Manages a single conversation session between the wizard and an AI agent.
 * Handles:
 * - Spawning the agent process with the wizard system prompt
 * - Sending user messages with structured output reminders
 * - Parsing and validating agent responses
 * - Tracking conversation state and history
 */
class ConversationManager {
	/** Current active session (only one wizard conversation at a time) */
	private session: ConversationSession | null = null;
	private conversationGeneration = 0;
	/**
	 * The provider session the last answered message ran in. Kept here because the
	 * wizard starts a new `session` for every message, to pick up changed settings.
	 */
	private continuation: WizardContinuation | null = null;

	/**
	 * Start a new conversation session
	 *
	 * @param config Configuration for the conversation
	 * @returns Session ID for the conversation
	 */
	async startConversation(config: ConversationConfig): Promise<string> {
		// Closing invalidates older starts synchronously, before awaiting process shutdown.
		const closing = this.endConversation();
		const generation = this.conversationGeneration;
		await closing;
		if (generation !== this.conversationGeneration) {
			throw new Error('Wizard conversation setup was superseded.');
		}

		const sessionId = `wizard-${generateId()}`;
		const additionalDirectories = await resolveWizardReadableDirectories(
			config.additionalDirectories,
			config.sshRemoteConfig
		);
		if (generation !== this.conversationGeneration) {
			throw new Error('Wizard conversation setup was superseded.');
		}
		const systemPrompt = generateSystemPrompt({
			agentName: config.projectName,
			agentPath: config.directoryPath,
			existingDocs: config.existingDocs,
			additionalDirectories,
			crewCompatible: config.crewCompatible,
		});

		this.session = {
			sessionId,
			agentType: config.agentType,
			directoryPath: config.directoryPath,
			projectName: config.projectName,
			model: config.model,
			sessionCustomPath: config.sessionCustomPath,
			sessionCustomArgs: config.sessionCustomArgs,
			sessionCustomEnvVars:
				config.sessionCustomEnvVars === undefined ? undefined : { ...config.sessionCustomEnvVars },
			sessionCustomEffort: config.sessionCustomEffort,
			additionalDirectories,
			isActive: true,
			systemPrompt,
			outputBuffer: '',
			stderrBuffer: '',
			sshRemoteConfig: config.sshRemoteConfig,
			claudeTokenSource: config.claudeTokenSource,
			harnessControlMode: config.harnessControlMode,
		};

		// Log conversation start
		wizardDebugLogger.log('info', 'Conversation started', {
			sessionId,
			agentType: config.agentType,
			directoryPath: config.directoryPath,
			projectName: config.projectName,
			hasExistingDocs: !!config.existingDocs,
			existingDocsCount: config.existingDocs?.length || 0,
			hasRemoteSsh: !!config.sshRemoteConfig?.enabled,
			remoteId: config.sshRemoteConfig?.remoteId || null,
		});

		return sessionId;
	}

	/**
	 * Send a message to the agent and wait for a response
	 *
	 * This method:
	 * 1. Spawns a new agent process, which continues the provider session of the
	 *    previous message, or gets the full conversation when it cannot
	 * 2. Waits for the agent to complete its response
	 * 3. Parses the structured output
	 * 4. Returns the result
	 *
	 * @param userMessage The user's message to send
	 * @param conversationHistory Previous messages in the conversation
	 * @param callbacks Optional callbacks for progress updates
	 * @returns SendMessageResult with the parsed response
	 */
	async sendMessage(
		userMessage: string,
		conversationHistory: WizardMessage[],
		callbacks?: ConversationCallbacks,
		options?: SendMessageOptions
	): Promise<SendMessageResult> {
		const session = this.session;
		if (!session?.isActive) {
			return {
				success: false,
				error: 'No active conversation session. Call startConversation first.',
			};
		}

		if (session.isSending) {
			return { success: false, error: 'A wizard response is already pending.' };
		}

		session.isSending = true;

		// Update callbacks
		session.callbacks = callbacks;

		// Log message send
		wizardDebugLogger.log('info', 'Sending message to agent', {
			sessionId: session.sessionId,
			messageLength: userMessage.length,
			historyLength: conversationHistory.length,
			attachmentCount: options?.attachments?.length ?? 0,
			imageCount: options?.images?.length ?? 0,
			model: session.model ?? null,
		});

		try {
			callbacks?.onSending?.();
			// Get the agent configuration
			const [agent, providerSettings] = await Promise.all([
				window.maestro.agents.get(session.agentType),
				window.maestro.agents.getConfig(session.agentType),
			]);
			if (this.session !== session || !session.isActive) {
				return { success: false, error: 'Wizard conversation was cancelled.' };
			}
			if (session.sshRemoteConfig?.enabled && !session.sshRemoteConfig.remoteId) {
				return { success: false, error: 'Select an SSH remote before starting discovery.' };
			}

			// For SSH remote sessions, skip the availability check since we're executing remotely
			// The agent detector checks for binaries locally, but we need to execute on the remote host
			const isRemoteSession = session.sshRemoteConfig?.enabled && session.sshRemoteConfig?.remoteId;

			if (!agent) {
				const error = `Agent ${session.agentType} configuration not found`;
				wizardDebugLogger.log('error', 'Agent config not found', {
					agentType: session.agentType,
				});
				return {
					success: false,
					error,
				};
			}

			// Only check availability for local sessions
			if (
				!isRemoteSession &&
				!agent.available &&
				!wizardHasOwnCommand(session.agentType, session.sessionCustomPath)
			) {
				const error = `${getAgentDisplayName(session.agentType)} is not available locally. Install it or configure its executable path, then refresh detection.`;
				wizardDebugLogger.log('error', 'Agent not available locally', {
					agentType: session.agentType,
					agent: {
						available: agent.available,
						path: agent.path,
						command: agent.command,
						customPath: (agent as any).customPath,
					},
				});
				return {
					success: false,
					error,
				};
			}

			// For remote sessions, log that we're skipping the availability check
			if (isRemoteSession) {
				wizardDebugLogger.log(
					'info',
					'Executing agent on SSH remote (skipping local availability check)',
					{
						agentType: session.agentType,
						remoteId: session.sshRemoteConfig?.remoteId,
						agentCommand: agent.command,
						agentPath: agent.path,
						agentCustomPath: (agent as any).customPath,
					}
				);
			}

			const messageText = messageWithAttachments(userMessage, options?.attachments);
			const fullPrompt = this.buildPromptWithContext(messageText, conversationHistory);

			const launch = {
				agentType: session.agentType,
				directoryPath: session.directoryPath,
				systemPrompt: session.systemPrompt,
				sshRemoteConfig: session.sshRemoteConfig,
				additionalDirectories: session.additionalDirectories,
				customPath: session.sessionCustomPath,
				customArgs: session.sessionCustomArgs,
				customEnvVars: session.sessionCustomEnvVars,
				model: session.model,
				effort: session.sessionCustomEffort,
				claudeTokenSource: session.claudeTokenSource,
				harnessControlMode: session.harnessControlMode,
				providerSettings,
			};
			const history = conversationHistory.map(({ role, content, attachments }) => ({
				role,
				content: messageWithAttachments(content, attachments),
			}));
			const resumeSessionId = wizardSessionToResume(agent, this.continuation, launch, history);
			// Only an answered message leaves a session to continue.
			this.continuation = null;

			// Spawn the agent process and wait for completion
			// spawnAgentForMessage returns when the agent exits with parsed response
			let result = await this.spawnAgentForMessage(
				agent,
				resumeSessionId ? formatUserMessage(messageText) : fullPrompt,
				options?.images,
				resumeSessionId
			);
			if (this.session !== session || !session.isActive) return result;
			if (resumeSessionId && result.sessionLost) {
				// The provider no longer has the session, and refused before it did any work.
				result = await this.spawnAgentForMessage(agent, fullPrompt, options?.images);
				if (this.session !== session || !session.isActive) return result;
			}

			if (!result.success) {
				wizardDebugLogger.log('error', 'Message send failed', {
					sessionId: session.sessionId,
					error: result.error,
					hasDetectedError: !!result.detectedError,
					detectedErrorType: result.detectedError?.type,
					rawOutputLength: result.rawOutput?.length || 0,
				});
				callbacks?.onError?.(result.error || 'Failed to get response from agent');
				return result;
			}

			this.continuation = recordWizardTurn(result.agentSessionId, launch, history, messageText);

			// Log success
			wizardDebugLogger.log('info', 'Message response received', {
				sessionId: session.sessionId,
				parseSuccess: result.response?.parseSuccess,
				confidence: result.response?.structured?.confidence,
				ready: result.response?.structured?.ready,
			});

			// Notify complete with the result
			callbacks?.onComplete?.(result);

			return result;
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
			wizardDebugLogger.log('error', 'Message send exception', {
				sessionId: session?.sessionId,
				error: errorMessage,
			});
			if (this.session === session && session.isActive) callbacks?.onError?.(errorMessage);
			return {
				success: false,
				error: errorMessage,
			};
		} finally {
			session.isSending = false;
		}
	}

	/**
	 * Switch the planning model for the rest of this run. Each message spawns a
	 * fresh process, so the very next send uses it. Undefined hands the choice
	 * back to the agent's configured model.
	 */
	setModel(model: string | undefined): void {
		if (this.session) {
			this.session.model = model;
		}
	}

	/**
	 * Build the full prompt including conversation context
	 */
	private buildPromptWithContext(
		userMessage: string,
		conversationHistory: WizardMessage[]
	): string {
		if (!this.session) {
			return formatUserMessage(userMessage);
		}

		// Start with the system prompt
		let prompt = this.session.systemPrompt + '\n\n';

		// Add conversation history
		if (conversationHistory.length > 0) {
			prompt += '## Previous Conversation\n\n';
			for (const msg of conversationHistory) {
				if (msg.role === 'user') {
					prompt += `User: ${messageWithAttachments(msg.content, msg.attachments)}\n\n`;
				} else if (msg.role === 'assistant') {
					prompt += `Assistant: ${msg.content}\n\n`;
				}
			}
		}

		// Add the current user message with the structured output suffix
		prompt += '## Current Message\n\n';
		prompt += formatUserMessage(userMessage);

		return prompt;
	}

	/**
	 * Spawn the agent process for a single message exchange
	 */
	private async spawnAgentForMessage(
		agent: any,
		prompt: string,
		images?: string[],
		resumeSessionId?: string
	): Promise<SendMessageResult> {
		const session = this.session;
		if (!session?.isActive) {
			return { success: false, error: 'No active session' };
		}

		session.outputBuffer = '';
		session.stderrBuffer = '';

		return new Promise<SendMessageResult>((resolveResult) => {
			let settled = false;
			let providerError: string | undefined;
			let spawnAccepted = false;
			let pendingExit: SendMessageResult | undefined;
			let providerSessionId: string | undefined;
			let sessionLost = false;
			// An answer can parse even though its turn failed. The user still sees it,
			// but a session that ended that way is not continued.
			let turnFailed = false;
			const resolve = (result: SendMessageResult) => {
				if (settled) return;
				settled = true;
				this.cleanupListeners(session);
				session.pendingResolve = undefined;
				resolveResult(
					result.success
						? {
								...result,
								agentSessionId: turnFailed ? undefined : (providerSessionId ?? resumeSessionId),
							}
						: { ...result, sessionLost }
				);
			};
			wizardDebugLogger.log('spawn', 'Setting up agent spawn', {
				sessionId: session.sessionId,
				agentId: agent.id,
				agentCommand: agent.command,
				directoryPath: session.directoryPath,
				promptLength: prompt.length,
			});

			// Activity-based timeout: resets whenever the agent produces output.
			// This prevents false timeouts on complex prompts where the agent is
			// actively reading files or thinking, while still catching true stalls.
			const INACTIVITY_TIMEOUT_MS = 1200000; // 20 minutes of inactivity
			let lastActivityTime = Date.now();

			const resetTimeout = () => {
				if (session?.responseTimeoutId) {
					clearTimeout(session.responseTimeoutId);
				}
				lastActivityTime = Date.now();
				const newTimeoutId = setTimeout(() => {
					const timeSinceLastActivity = Date.now() - lastActivityTime;
					wizardDebugLogger.log('timeout', 'Response inactivity timeout after 20 minutes', {
						sessionId: session?.sessionId,
						timeSinceLastActivityMs: timeSinceLastActivity,
						outputBufferLength: session?.outputBuffer?.length || 0,
						outputPreview: session?.outputBuffer?.slice(-500),
					});
					session.isActive = false;
					void window.maestro.process.kill(session.sessionId).catch((error: Error) => {
						wizardDebugLogger.log('error', 'Failed to stop timed-out wizard process', {
							sessionId: session.sessionId,
							error: error.message,
						});
					});
					resolve({
						success: false,
						error: 'Response timeout - agent did not complete in time',
						rawOutput: session?.outputBuffer,
					});
				}, INACTIVITY_TIMEOUT_MS);

				if (this.session === session) {
					session.responseTimeoutId = newTimeoutId;
				}
			};

			// Start the initial timeout and store the reset function for listeners
			resetTimeout();
			if (this.session === session) {
				session.resetResponseTimeout = resetTimeout;
			}

			session.errorListenerCleanup = window.maestro.process.onAgentError((id, error) => {
				if (settled || !session.isActive || this.session !== session || id !== session.sessionId) {
					return;
				}
				turnFailed = true;
				if (error.type === 'session_not_found') sessionLost = true;
				if (wizardTurnNamesAccess(session.agentType)) {
					providerError ??=
						error.message || `${wizardProviderLabel(session.agentType)} wizard turn failed.`;
				}
			});

			session.sessionIdListenerCleanup = window.maestro.process.onSessionId(
				(id, startedSessionId) => {
					if (id === session.sessionId) providerSessionId = startedSessionId;
				}
			);

			// Set up data listener
			session.dataListenerCleanup = window.maestro.process.onData(
				(sessionId: string, data: string) => {
					if (
						!settled &&
						!pendingExit &&
						session.isActive &&
						this.session === session &&
						sessionId === session.sessionId
					) {
						session.outputBuffer += data;
						session.resetResponseTimeout?.();
						session.callbacks?.onChunk?.(data);
					}
				}
			);

			// Set up stderr listener. Not fed to the response parser; it is the
			// only place a CLI that fails on startup says why.
			session.stderrListenerCleanup = window.maestro.process.onStderr(
				(sessionId: string, data: string) => {
					if (
						!settled &&
						!pendingExit &&
						session.isActive &&
						this.session === session &&
						sessionId === session.sessionId
					) {
						session.stderrBuffer += data;
						session.resetResponseTimeout?.();
					}
				}
			);

			// Set up thinking chunk listener - uses the dedicated event from process-manager
			// This receives parsed thinking content (isPartial text) that's already extracted
			if (session.callbacks?.onThinkingChunk) {
				session.thinkingListenerCleanup = window.maestro.process.onThinkingChunk?.(
					(sessionId: string, content: string) => {
						if (
							!settled &&
							!pendingExit &&
							session.isActive &&
							this.session === session &&
							sessionId === session.sessionId &&
							content
						) {
							session.resetResponseTimeout?.();
							session.callbacks?.onThinkingChunk?.(content);
						}
					}
				);
			}

			// Set up tool execution listener - shows tool use (Read, Write, etc.) when showThinking is enabled
			// This is important because in batch mode, we don't get streaming assistant messages,
			// but we DO get tool execution events which show what the agent is doing
			if (session.callbacks?.onToolExecution) {
				session.toolExecutionListenerCleanup = window.maestro.process.onToolExecution?.(
					(
						sessionId: string,
						toolEvent: { toolName: string; state?: unknown; timestamp: number }
					) => {
						if (
							!settled &&
							!pendingExit &&
							session.isActive &&
							this.session === session &&
							sessionId === session.sessionId
						) {
							session.resetResponseTimeout?.();
							session.callbacks?.onToolExecution?.(toolEvent);
						}
					}
				);
			}

			// Set up exit listener
			session.exitListenerCleanup = window.maestro.process.onExit(
				(sessionId: string, code: number, signal?: number) => {
					wizardDebugLogger.log('exit', 'Exit event received', {
						receivedId: sessionId,
						expectedId: session?.sessionId,
						code,
					});
					if (
						!settled &&
						!pendingExit &&
						session.isActive &&
						this.session === session &&
						sessionId === session.sessionId
					) {
						wizardDebugLogger.log('exit', 'Session ID matched, processing exit', { sessionId });
						if (code !== 0 || signal != null) turnFailed = true;

						if (session.agentType === 'grok') {
							const response = this.parseAgentOutput();
							const error =
								providerError ||
								(signal != null ? 'Grok wizard conversation was cancelled.' : undefined) ||
								(code !== 0 ? `Agent exited with code ${code}` : undefined) ||
								(!response.parseSuccess ? response.parseError : undefined);
							if (error) {
								const detectedError = detectWizardError(
									`${error}\n${session.outputBuffer}`,
									session.agentType
								);
								resolve({
									success: false,
									error,
									detectedError: detectedError ?? undefined,
									rawOutput: session.outputBuffer,
								});
							} else {
								const result: SendMessageResult = {
									success: true,
									response,
									rawOutput: session.outputBuffer,
								};
								// A fast exit may precede the IPC receipt. Keep cancellation and
								// inactivity tracking until the launch is explicitly accepted.
								if (!spawnAccepted) pendingExit = result;
								else resolve(result);
							}
							return;
						}

						// Agent finished - cleanupListeners() clears the inactivity timeout
						this.cleanupListeners(session);

						if (code === 0) {
							const parsedResponse = this.parseAgentOutput();
							wizardDebugLogger.log('data', 'Parsed agent response', {
								parseSuccess: parsedResponse.parseSuccess,
								hasStructured: !!parsedResponse.structured,
								confidence: parsedResponse.structured?.confidence,
								ready: parsedResponse.structured?.ready,
							});
							wizardDebugLogger.log('exit', `Agent exited successfully (code 0)`, {
								sessionId,
								outputBufferLength: session?.outputBuffer?.length || 0,
								parseSuccess: parsedResponse.parseSuccess,
							});
							resolve({
								success: true,
								response: parsedResponse,
								rawOutput: session?.outputBuffer,
							});
						} else if (providerError) {
							// The provider said why itself, so there is nothing to guess.
							resolve({
								success: false,
								error: providerError,
								rawOutput: session.outputBuffer,
							});
						} else {
							// Check for provider errors in the output
							const rawOutput = session?.outputBuffer || '';
							const stderrOutput = session?.stderrBuffer || '';
							// stdout first, so a JSON error event still wins over a stderr line.
							const errorText = stderrOutput ? `${rawOutput}\n${stderrOutput}` : rawOutput;
							const detectedError = session
								? detectWizardError(errorText, session.agentType, {
										exitCode: code,
										stderr: stderrOutput,
										command: agent.path || agent.command,
										local: !session.sshRemoteConfig?.enabled,
									})
								: null;

							if (detectedError) {
								wizardDebugLogger.log('error', 'Detected provider error', {
									errorType: detectedError.type,
									errorTitle: detectedError.title,
									errorMessage: detectedError.message,
								});
								wizardDebugLogger.log('exit', `Agent exited with provider error (code ${code})`, {
									sessionId,
									exitCode: code,
									errorType: detectedError.type,
									errorTitle: detectedError.title,
									errorMessage: detectedError.message,
									rawOutputLength: rawOutput.length,
									rawOutputPreview: rawOutput.slice(-500),
									stderrLength: stderrOutput.length,
									stderrPreview: stderrOutput.slice(-1000),
								});
								resolve({
									success: false,
									error: `${detectedError.title}: ${detectedError.message}`,
									rawOutput,
									detectedError,
								});
							} else {
								// Try to parse the output as a structured response
								const parsedResponse = this.parseAgentOutput();
								if (
									parsedResponse.parseSuccess &&
									(parsedResponse.structured || parsedResponse.rawText)
								) {
									wizardDebugLogger.log(
										'exit',
										`Agent exited nonzero but output parsed as valid response`,
										{
											sessionId,
											exitCode: code,
											parseSuccess: parsedResponse.parseSuccess,
											hasStructured: !!parsedResponse.structured,
											rawTextLength: parsedResponse.rawText?.length,
										}
									);
									resolve({
										success: true,
										response: parsedResponse,
										rawOutput,
									});
								} else {
									// No specific error detected, create generic message
									const errorMessage = createGenericErrorMessage(errorText, code);
									wizardDebugLogger.log('exit', `Agent exited with error (code ${code})`, {
										sessionId,
										exitCode: code,
										errorMessage,
										rawOutputLength: rawOutput.length,
										rawOutputPreview: rawOutput.slice(-500),
										stderrLength: stderrOutput.length,
										stderrPreview: stderrOutput.slice(-1000),
									});
									resolve({
										success: false,
										error: errorMessage,
										rawOutput,
									});
								}
							}
						}
					} else {
						wizardDebugLogger.log('exit', 'Session ID mismatch, ignoring exit event', {
							receivedId: sessionId,
							expectedId: session?.sessionId,
						});
					}
				}
			);

			// Store resolve for potential early termination
			session.pendingResolve = resolve;

			// Build args based on agent type
			// Each agent has different CLI structure for batch mode
			const argsForSpawn = this.buildArgsForAgent(agent);

			// Use the agent's resolved path if available, falling back to command name
			// This is critical for packaged Electron apps where PATH may not include agent locations
			const commandToUse = agent.path || agent.command;

			// Log spawn details to main process
			wizardDebugLogger.log('spawn', 'Preparing to spawn agent process', {
				sessionId: session.sessionId,
				toolType: session.agentType,
				command: commandToUse,
				agentPath: agent.path,
				agentCommand: agent.command,
				argsCount: argsForSpawn.length,
				cwd: session.directoryPath,
				hasRemoteSsh: !!session.sshRemoteConfig?.enabled,
				remoteId: session.sshRemoteConfig?.remoteId || null,
			});

			wizardDebugLogger.log('spawn', 'Calling process.spawn', {
				sessionId: session.sessionId,
				command: commandToUse,
				agentPath: agent.path,
				agentCommand: agent.command,
				args: argsForSpawn,
				// These are NOT the final argv. The main process adds the batch-mode
				// subcommand (Codex `exec`, OpenCode `run`) and `-C <dir>` before it
				// spawns, so running this list by hand is not the same command (#1983).
				argsNote: 'pre-build args; main adds batchModePrefix and workingDirArgs',
				cwd: session.directoryPath,
				hasRemoteSsh: !!session.sshRemoteConfig?.enabled,
				remoteId: session.sshRemoteConfig?.remoteId || null,
			});

			window.maestro.process
				.spawn({
					sessionId: session.sessionId,
					toolType: session.agentType,
					cwd: session.directoryPath,
					command: commandToUse,
					args: argsForSpawn,
					prompt: prompt,
					...(resumeSessionId ? { agentSessionId: resumeSessionId } : {}),
					...wizardInterviewSpawnFields(agent),
					// Images attached to this message. The main process delivers them
					// per provider (stream-json, -i temp files) locally and over SSH.
					...(images && images.length > 0 ? { images } : {}),
					// Planning model for this run. Undefined leaves the agent's own
					// configured model in charge (see applyAgentConfigOverrides).
					sessionCustomModel: session.model,
					sessionCustomPath: session.sessionCustomPath,
					sessionCustomArgs: session.sessionCustomArgs,
					sessionCustomEnvVars: session.sessionCustomEnvVars,
					sessionCustomEffort: session.sessionCustomEffort,
					...wizardTurnAccess(session.agentType, 'discovery'),
					// Pass SSH configuration for remote execution
					sessionSshRemoteConfig: session.sshRemoteConfig,
					// The wizard's process id names no agent, so the folders granted on the
					// Directory screen travel inline (native grants such as --add-dir).
					sessionAdditionalDirectories: session.additionalDirectories,
					// The wizard's process id names no agent, so the TUI pick travels inline.
					harnessControlMode: session.harnessControlMode,
					...getClaudeTokenSourceFields(session.claudeTokenSource),
				})
				.then((spawnResult) => {
					if (!session.isActive) {
						// A spawn receipt may arrive after cancellation or the inactivity limit.
						return window.maestro.process.kill(session.sessionId);
					}
					if (settled || this.session !== session) return;
					if (wizardTurnNamesAccess(session.agentType) && spawnResult?.success !== true) {
						resolve({
							success: false,
							error:
								providerError ||
								`${wizardProviderLabel(session.agentType)} wizard launch was refused.`,
						});
						return;
					}
					// The main process can refuse a spawn without throwing (an unusable
					// local cwd, for one). No exit event follows, so without settling here
					// the send would wait out the 20-minute inactivity timeout.
					if (spawnResult && spawnResult.success === false) {
						wizardDebugLogger.log('error', 'Agent process was refused', {
							sessionId: session.sessionId,
							cwd: session.directoryPath,
						});
						const directory = session.directoryPath;
						// The main process returns this same result for an unusable folder
						// and for a spawn that threw inside it, so name the folder as a
						// thing to check, not as the cause.
						resolve({
							success: false,
							error: directory
								? `Failed to spawn agent: the agent process did not start in ${directory}. If that folder is missing or not readable, fix it and try again.`
								: 'Failed to spawn agent: the agent process did not start.',
						});
						return;
					}
					spawnAccepted = true;
					if (pendingExit) {
						resolve(
							providerError
								? { success: false, error: providerError, rawOutput: session.outputBuffer }
								: pendingExit
						);
						return;
					}
					wizardDebugLogger.log('spawn', 'Agent process spawned successfully', {
						sessionId: session?.sessionId,
					});
					// Notify that we're receiving
					session?.callbacks?.onReceiving?.();
				})
				.catch((error: Error) => {
					if (settled) return;
					wizardDebugLogger.log('error', 'Failed to spawn agent process', {
						sessionId: session?.sessionId,
						error: error.message,
					});
					this.cleanupListeners(session);
					// A local spawn that never started the binary is the same
					// missing-CLI case as a non-zero exit, and a raw `spawn ENOENT`
					// gives the user nothing to act on.
					const local = !session?.sshRemoteConfig?.enabled;
					const missing = local && (error as NodeJS.ErrnoException).code === 'ENOENT';
					resolve({
						success: false,
						error:
							missing && session
								? agentNotInstalledMessage(session.agentType, 'not-found', hostPlatform())
								: `Failed to spawn agent: ${error.message}`,
					});
				});
		});
	}

	/**
	 * Build CLI args for the agent based on its type and capabilities.
	 *
	 * Note: The main process IPC handler (process.ts) automatically adds:
	 * - batchModePrefix (e.g., 'exec' for Codex, 'run' for OpenCode)
	 * - batchModeArgs (e.g., YOLO mode flags)
	 * - jsonOutputArgs (e.g., --json, --format json)
	 * - workingDirArgs (e.g., -C dir for Codex)
	 *
	 * So we only need to add agent-specific flags that aren't covered by
	 * the standard argument builders.
	 */
	private buildArgsForAgent(agent: any): string[] {
		const agentId = agent.id || this.session?.agentType;

		switch (agentId) {
			case 'claude-code': {
				// Claude Code: start with base args, add required flags for streaming and thinking
				const args = [...(agent.args || [])];
				// Ensure stream-json output format for proper parsing and thinking-chunk events
				if (!args.includes('--output-format')) {
					args.push('--output-format', 'stream-json');
				}
				if (!args.includes('--include-partial-messages')) {
					args.push('--include-partial-messages');
				}
				// The interview reads the project and must not change it.
				args.push(...CLAUDE_WIZARD_INTERVIEW_ARGS);
				return args;
			}

			case 'codex': {
				// Codex requires exec batch mode with JSON output for wizard conversations
				// Must include these explicitly since wizard pre-builds args before IPC handler
				const args = [];

				// Add base args (if any) - batchModePrefix will be added by buildAgentArgs
				args.push(...(agent.args || []));

				// Add JSON output: '--json'
				if (agent.jsonOutputArgs) {
					args.push(...agent.jsonOutputArgs);
				}

				return args;
			}

			case 'opencode':
			case 'kilo': {
				// OpenCode requires 'run' batch mode with JSON output for wizard conversations
				const args = [];

				// Add base args (if any) - batchModePrefix will be added by buildAgentArgs
				args.push(...(agent.args || []));

				// Add JSON output: '--format json'
				if (agent.jsonOutputArgs) {
					args.push(...agent.jsonOutputArgs);
				}

				return args;
			}

			case 'copilot-cli': {
				// Copilot: base args + JSON output format
				const args = [...(agent.args || [])];

				if (agent.jsonOutputArgs) {
					args.push(...agent.jsonOutputArgs);
				}

				return args;
			}

			case 'grok': {
				// Shared discovery caps with inline wizard (see grokWizard.ts).
				const args = [...(agent.args || [])];
				args.push(...GROK_WIZARD_DISCOVERY_ARGS);
				return args;
			}

			default: {
				// For unknown agents, use base args
				return [...(agent.args || [])];
			}
		}
	}

	/**
	 * Parse the accumulated agent output to extract the structured response
	 */
	private parseAgentOutput(): ParsedResponse {
		if (!this.session) {
			return {
				structured: null,
				rawText: '',
				parseSuccess: false,
				parseError: 'No active session',
			};
		}

		const output = this.session.outputBuffer;
		if (this.session.agentType === 'grok') {
			const { text, error } = readGrokWizardOutput(output);
			const parsed = parseStructuredOutput(text);
			if (
				error ||
				!parsed.parseSuccess ||
				!parsed.structured?.message.trim() ||
				!Number.isFinite(parsed.structured.confidence)
			) {
				return {
					structured: null,
					rawText: text,
					parseSuccess: false,
					parseError: error || 'Grok did not return a valid structured discovery response.',
				};
			}
			return parsed;
		}
		wizardDebugLogger.log('data', 'Raw output buffer details', {
			bufferLength: output.length,
			bufferPreview: output.slice(-500),
		});

		// Try to extract the result from stream-json format
		const extractedResult = this.extractResultFromStreamJson(output);
		const textToParse = extractedResult || output;

		wizardDebugLogger.log('data', 'Stream JSON extraction result', {
			extracted: !!extractedResult,
			textToParseLength: textToParse.length,
			textToParsePreview: textToParse.slice(0, 300),
		});

		const parsed = parseStructuredOutput(textToParse);
		wizardDebugLogger.log('data', 'Parse result', {
			parseSuccess: parsed.parseSuccess,
			hasStructured: !!parsed.structured,
			confidence: parsed.structured?.confidence,
			ready: parsed.structured?.ready,
			parseError: parsed.parseError,
		});

		return parsed;
	}

	/**
	 * Extract the result text from agent JSON output.
	 * Handles different agent output formats:
	 * - Claude Code: stream-json with { type: 'result', result: '...' }
	 * - Copilot: JSONL with { type: 'assistant.message', data: { phase: 'final_answer', content: '...' } }
	 * - OpenCode: JSONL with { type: 'text', part: { text: '...' } }
	 * - Codex: JSONL with { type: 'message', content: '...' } or similar
	 */
	private extractResultFromStreamJson(output: string): string | null {
		const agentType = this.session?.agentType;

		try {
			const lines = output.split('\n');

			// For OpenCode: concatenate all text parts
			if (agentType === 'opencode' || agentType === 'kilo') {
				const textParts: string[] = [];
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const msg = JSON.parse(line);
						// OpenCode text messages have type: 'text' and part.text
						if (msg.type === 'text' && msg.part?.text) {
							textParts.push(msg.part.text);
						}
					} catch {
						// Ignore non-JSON lines
					}
				}
				if (textParts.length > 0) {
					return textParts.join('');
				}
			}

			// For Codex: look for message content
			if (agentType === 'codex') {
				const textParts: string[] = [];
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const msg = JSON.parse(line);
						// Codex uses agent_message type with content array
						if (msg.type === 'agent_message' && msg.content) {
							for (const block of msg.content) {
								if (block.type === 'text' && block.text) {
									textParts.push(block.text);
								}
							}
						}
						// Also check for message type with text field (older format)
						if (msg.type === 'message' && msg.text) {
							textParts.push(msg.text);
						}
					} catch {
						// Ignore non-JSON lines
					}
				}
				if (textParts.length > 0) {
					return textParts.join('');
				}
			}

			// For Copilot: look for the final assistant message
			if (agentType === 'copilot-cli') {
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const msg = JSON.parse(line);
						if (msg.type === 'assistant.message' && msg.data?.phase === 'final_answer') {
							return typeof msg.data?.content === 'string' ? msg.data.content : null;
						}
					} catch {
						// Ignore non-JSON lines
					}
				}
			}

			// For Claude Code: look for result message
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line);
					if (msg.type === 'result' && msg.result) {
						return msg.result;
					}
				} catch {
					// Ignore non-JSON lines
				}
			}
		} catch {
			// Fallback to raw output
		}
		return null;
	}

	/**
	 * Clean up event listeners and any pending timeouts
	 */
	private cleanupListeners(session = this.session): void {
		session?.errorListenerCleanup?.();
		if (session) session.errorListenerCleanup = undefined;
		session?.sessionIdListenerCleanup?.();
		if (session) session.sessionIdListenerCleanup = undefined;
		if (session?.dataListenerCleanup) {
			session.dataListenerCleanup();
			session.dataListenerCleanup = undefined;
		}
		if (session?.exitListenerCleanup) {
			session.exitListenerCleanup();
			session.exitListenerCleanup = undefined;
		}
		if (session?.stderrListenerCleanup) {
			session.stderrListenerCleanup();
			session.stderrListenerCleanup = undefined;
		}
		if (session?.thinkingListenerCleanup) {
			session.thinkingListenerCleanup();
			session.thinkingListenerCleanup = undefined;
		}
		if (session?.toolExecutionListenerCleanup) {
			session.toolExecutionListenerCleanup();
			session.toolExecutionListenerCleanup = undefined;
		}
		if (session?.responseTimeoutId) {
			clearTimeout(session.responseTimeoutId);
			session.responseTimeoutId = undefined;
		}
		if (session) {
			session.resetResponseTimeout = undefined;
		}
	}

	/**
	 * End the current conversation session
	 */
	async endConversation(): Promise<void> {
		this.conversationGeneration += 1;
		const session = this.session;
		if (!session) return;
		session.isActive = false;
		this.session = null;
		this.cleanupListeners(session);
		session.pendingResolve?.({ success: false, error: 'Wizard conversation was cancelled.' });

		// Stop only the process owned by the conversation being closed.
		try {
			await window.maestro.process.kill(session.sessionId);
		} catch {
			// Process may already be dead
		}
	}

	/**
	 * Check if there's an active conversation
	 */
	isConversationActive(): boolean {
		return this.session !== null && this.session.isActive;
	}

	/**
	 * Get the current session ID (if any)
	 */
	getSessionId(): string | null {
		return this.session?.sessionId || null;
	}

	/**
	 * Get the ready confidence threshold
	 */
	getReadyThreshold(): number {
		return READY_CONFIDENCE_THRESHOLD;
	}

	/**
	 * Check if a response indicates ready to proceed
	 */
	checkIsReady(response: StructuredAgentResponse): boolean {
		return isReadyToProceed(response);
	}
}

// Export singleton instance
export const conversationManager = new ConversationManager();

/**
 * Helper function to create a user message for the conversation history
 */
export function createUserMessage(
	content: string,
	attachments?: PromptAttachment[]
): Omit<WizardMessage, 'id' | 'timestamp'> {
	return {
		role: 'user',
		content,
		...(attachments && attachments.length > 0 ? { attachments } : {}),
	};
}

/**
 * Helper function to create an assistant message for the conversation history
 */
export function createAssistantMessage(
	response: ParsedResponse
): Omit<WizardMessage, 'id' | 'timestamp'> {
	const structured = response.structured;
	return {
		role: 'assistant',
		content: structured?.message || response.rawText,
		confidence: structured?.confidence,
		ready: structured?.ready,
	};
}

/**
 * Generate a unique log entry ID
 */
function generateLogEntryId(): string {
	return `log-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Convert wizard conversation history to session log entries.
 *
 * This function is used when the wizard completes to populate the
 * "Project Discovery" tab's conversation history with the wizard's
 * project discovery conversation.
 *
 * @param messages The wizard's conversation history (WizardMessage[])
 * @returns LogEntry[] suitable for populating an AITab's logs
 */
export function convertWizardMessagesToLogEntries(messages: WizardMessage[]): LogEntry[] {
	return messages.map((msg) => {
		const logEntry: LogEntry = {
			id: generateLogEntryId(),
			timestamp: msg.timestamp,
			source: msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'ai' : 'system',
			text: msg.content,
		};

		// Mark user messages as delivered (they were successfully sent during wizard)
		if (msg.role === 'user') {
			logEntry.delivered = true;
		}

		return logEntry;
	});
}

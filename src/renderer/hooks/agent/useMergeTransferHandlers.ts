/**
 * useMergeTransferHandlers - extracted from App.tsx (Phase 2.5)
 *
 * Orchestrates merge-session and send-to-agent workflows:
 *   - useMergeSessionWithSessions (merge context between sessions)
 *   - useSendToAgentWithSessions (transfer context to a different agent)
 *   - Transfer source/target agent tracking state
 *   - 7 handler callbacks wired to AppModals + MainPanel
 *
 * Reads from: sessionStore, modalStore
 * Writes to: modalStore (merge/send-to-agent modal open state)
 */

import { useState, useCallback, useMemo } from 'react';
import type { Session, ToolType, LogEntry, AITab, QueuedItem } from '../../types';
import type { GroomingProgress } from '../../types/contextMerge';
import type { MergeOptions } from '../../components/MergeSessionModal';
import type { SendToAgentOptions } from '../../components/SendToAgentModal';
import type { MergeState } from '../../stores/operationStore';
import type { MergeResult } from '../../types/contextMerge';
import type { MergePlacement } from './useMergeSession';
import type { TransferState } from '../../stores/operationStore';
import {
	useSessionStore,
	selectActiveSession,
	selectSessionById,
	mapSessionTab,
	updateSessionWith,
} from '../../stores/sessionStore';
import { useTabStore } from '../../stores/tabStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { notifyToast, showOsNotification } from '../../stores/notificationStore';
import { useMergeSessionWithSessions } from './useMergeSession';
import { useSendToAgentWithSessions } from './useSendToAgent';
import { captureException } from '../../utils/sentry';
import {
	aiTabFocusFields,
	getActiveTab,
	permissionModeFields,
	settleTabThinkingState,
} from '../../utils/tabHelpers';
import { filterYoloArgs } from '../../utils/agentArgs';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { generateId } from '../../utils/ids';
import {
	captureQueuedTurnSettings,
	codifyTurnSettings,
	projectTabProvider,
	resolveTabNativeProvider,
} from '../../utils/providerTabSessions';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import { hostedTargetOf, startHostedConversation } from '../../services/hostedTurns';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseMergeTransferHandlersDeps {
	/** Sessions ref for non-reactive access in callbacks */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Active session ID ref for non-reactive access in callbacks */
	activeSessionIdRef: React.MutableRefObject<string>;
	/** Navigate to a session (dismisses group chat, flushes batched updates) */
	setActiveSessionId: (id: string) => void;
}

// ============================================================================
// Return type
// ============================================================================

/** What a Send to Agent produced. */
export interface TransferTabContextResult {
	success: boolean;
	error?: string;
	newSessionId?: string;
	newTabId?: string;
	/** The target was busy, so the context waits in its execution queue. */
	queued?: boolean;
}

/** Where a Send to Agent's new tab appears, and what it carries. */
export interface TransferPlacement {
	/**
	 * Add the tab without selecting it or the target agent, and skip the
	 * success notices (`maestro-cli tab transfer --background`).
	 */
	background?: boolean;
	/**
	 * A terminal tab's buffer to send instead of the source tab's transcript.
	 * Only the Send to Agent modal opened from a terminal tab passes one.
	 */
	terminalBuffer?: { content: string; sourceName: string } | null;
}

export interface UseMergeTransferHandlersReturn {
	// Merge state (from useMergeSessionWithSessions)
	mergeState: MergeState;
	mergeProgress: GroomingProgress | null;
	mergeStartTime: number;
	mergeSourceName: string | undefined;
	mergeTargetName: string | undefined;
	cancelMergeTab: (tabId: string) => void;
	clearMergeTabState: (tabId: string) => void;

	// Transfer state (from useSendToAgentWithSessions)
	transferState: TransferState;
	transferProgress: GroomingProgress | null;
	transferSourceAgent: ToolType | null;
	transferTargetAgent: ToolType | null;

	// Handlers
	handleCloseMergeSession: () => void;
	handleMerge: (
		targetSessionId: string,
		targetTabId: string | undefined,
		options: MergeOptions
	) => Promise<{ success: boolean; error?: string }>;
	handleCancelTransfer: () => void;
	handleCompleteTransfer: () => void;
	handleSendToAgent: (
		targetSessionId: string,
		options: SendToAgentOptions
	) => Promise<TransferTabContextResult>;
	/**
	 * Context: Merge Into for one tab of any agent - the body behind
	 * `handleMerge`, also run by `maestro-cli tab merge`.
	 */
	mergeTabContext: (
		sourceSessionId: string,
		sourceTabId: string,
		targetSessionId: string,
		targetTabId: string | undefined,
		options: MergeOptions,
		placement?: MergePlacement
	) => Promise<MergeResult>;
	/**
	 * Context: Send to Agent for one tab of any agent - the body behind
	 * `handleSendToAgent`, also run by `maestro-cli tab transfer`.
	 */
	transferTabContext: (
		sourceSessionId: string,
		sourceTabId: string,
		targetSessionId: string,
		options: SendToAgentOptions,
		placement?: TransferPlacement
	) => Promise<TransferTabContextResult>;
	handleMergeWith: (tabId: string) => void;
	handleOpenSendToAgentModal: (tabId: string) => void;
}

// ============================================================================
// Hook
// ============================================================================

export function useMergeTransferHandlers(
	deps: UseMergeTransferHandlersDeps
): UseMergeTransferHandlersReturn {
	const { sessionsRef, activeSessionIdRef, setActiveSessionId } = deps;

	// PERF: Never subscribe to full sessions / active Session. Streaming rebuilds
	// would wake App. Merge/send resolve agents via getState(); useMergeSession
	// only needs the active AI tab id for per-tab progress UI.
	const setSessions = useMemo(() => useSessionStore.getState().setSessions, []);
	const activeTabId = useSessionStore((s) => selectActiveSession(s)?.activeTabId);

	// --- Transfer agent tracking state ---
	const [transferSourceAgent, setTransferSourceAgent] = useState<ToolType | null>(null);
	const [transferTargetAgent, setTransferTargetAgent] = useState<ToolType | null>(null);

	// ====================================================================
	// useMergeSessionWithSessions - merge context between sessions
	// ====================================================================

	const {
		mergeState,
		progress: mergeProgress,
		error: _mergeError,
		startTime: mergeStartTime,
		sourceName: mergeSourceName,
		targetName: mergeTargetName,
		executeMerge,
		cancelTab: cancelMergeTab,
		cancelMerge: _cancelMerge,
		clearTabState: clearMergeTabState,
		reset: resetMerge,
	} = useMergeSessionWithSessions({
		setSessions,
		activeTabId,
		onSessionCreated: (info, placement) => {
			// Pin source tab before navigate so deferred clear does not race focus switch.
			const sourceTabIdToClear = activeTabId;
			const clearSourceTab = () => {
				if (sourceTabIdToClear) {
					setTimeout(() => {
						clearMergeTabState(sourceTabIdToClear);
					}, 1000);
				}
			};
			if (placement?.background) {
				clearSourceTab();
				return;
			}

			// Navigate to the newly created merged session
			setActiveSessionId(info.sessionId);
			useModalStore.getState().closeModal('mergeSession');

			// Build informative message with token info
			const tokenInfo = info.estimatedTokens
				? ` (~${info.estimatedTokens.toLocaleString()} tokens)`
				: '';
			const savedInfo =
				info.tokensSaved && info.tokensSaved > 0
					? ` Saved ~${info.tokensSaved.toLocaleString()} tokens.`
					: '';
			const sourceInfo =
				info.sourceSessionName && info.targetSessionName
					? `"${info.sourceSessionName}" + "${info.targetSessionName}"`
					: info.sessionName;

			// Show toast notification in the UI
			notifyToast({
				type: 'success',
				title: 'Session Merged',
				message: `Created "${info.sessionName}" from ${sourceInfo}${tokenInfo}.${savedInfo}`,
				sessionId: info.sessionId,
			});

			// Show desktop notification for visibility when app is not focused. The
			// toast above is already visible, so skip the web-desktop fallback toast.
			showOsNotification(
				'Session Merged',
				`Created "${info.sessionName}" with merged context`,
				undefined,
				undefined,
				{
					fallbackToast: false,
				}
			);

			// Clear the merge state for the source tab after a short delay
			clearSourceTab();
		},
		onMergeComplete: (sourceTabId, result, placement) => {
			// A background merge leaves the context staged on the target tab: it
			// sends when that tab is next opened (App's autoSendOnActivate effect),
			// and nothing moves or toasts now.
			if (result.success && placement?.background) {
				setTimeout(() => {
					clearMergeTabState(sourceTabId);
				}, 1000);
				return;
			}
			// For merge into existing tab, navigate to target and show toast
			if (result.success && result.targetSessionId) {
				const tokenInfo = result.estimatedTokens
					? ` (~${result.estimatedTokens.toLocaleString()} tokens)`
					: '';
				const savedInfo =
					result.tokensSaved && result.tokensSaved > 0
						? ` Saved ~${result.tokensSaved.toLocaleString()} tokens.`
						: '';

				// Navigate to the target session/tab so autoSendOnActivate will trigger
				// This ensures the merged context is immediately sent to the agent
				setActiveSessionId(result.targetSessionId);
				if (result.targetTabId) {
					const targetTabId = result.targetTabId; // Extract to satisfy TypeScript narrowing
					setSessions((prev) =>
						prev.map((s) => {
							if (s.id !== result.targetSessionId) return s;
							return { ...s, ...aiTabFocusFields(targetTabId) };
						})
					);
				}

				notifyToast({
					type: 'success',
					title: 'Context Merged',
					message: `"${result.sourceSessionName || 'Current Session'}" → "${
						result.targetSessionName || 'Selected Session'
					}"${tokenInfo}.${savedInfo}`,
					sessionId: result.targetSessionId,
					tabId: result.targetTabId,
				});

				// Clear the merge state for the source tab
				setTimeout(() => {
					clearMergeTabState(sourceTabId);
				}, 1000);
			}
		},
	});

	// ====================================================================
	// useSendToAgentWithSessions - transfer context to a different agent
	// ====================================================================

	const {
		transferState,
		progress: transferProgress,
		error: _transferError,
		executeTransfer: _executeTransfer,
		cancelTransfer,
		reset: resetTransfer,
	} = useSendToAgentWithSessions({
		setSessions,
		onSessionCreated: (sessionId, sessionName) => {
			// Navigate to the newly created transferred session
			setActiveSessionId(sessionId);
			useModalStore.getState().closeModal('sendToAgent');

			// Show toast notification in the UI
			notifyToast({
				type: 'success',
				title: 'Context Transferred',
				message: `Created "${sessionName}" with transferred context`,
				sessionId,
			});

			// Show desktop notification for visibility when app is not focused. The
			// toast above is already visible, so skip the web-desktop fallback toast.
			showOsNotification(
				'Context Transferred',
				`Created "${sessionName}" with transferred context`,
				undefined,
				undefined,
				{ fallbackToast: false }
			);

			// Reset the transfer state after a short delay to allow progress modal to show "Complete"
			setTimeout(() => {
				resetTransfer();
				setTransferSourceAgent(null);
				setTransferTargetAgent(null);
			}, 1500);
		},
	});

	// ====================================================================
	// Handlers
	// ====================================================================

	// MergeSessionModal handlers
	const handleCloseMergeSession = useCallback(() => {
		useModalStore.getState().closeModal('mergeSession');
		resetMerge();
	}, [resetMerge]);

	const mergeTabContext = useCallback(
		async (
			sourceSessionId: string,
			sourceTabId: string,
			targetSessionId: string,
			targetTabId: string | undefined,
			options: MergeOptions,
			placement: MergePlacement = {}
		): Promise<MergeResult> => {
			const sourceSession = selectSessionById(sourceSessionId)(useSessionStore.getState());
			if (!sourceSession) {
				return { success: false, error: `Agent not found: ${sourceSessionId}` };
			}

			// Execute merge using the hook (callbacks handle toasts and navigation)
			const result = await executeMerge(
				sourceSession,
				sourceTabId,
				targetSessionId,
				targetTabId,
				options,
				placement
			);

			if (!result.success) {
				notifyToast({
					type: 'error',
					title: 'Merge Failed',
					message: result.error || 'Failed to merge contexts',
				});
			}
			// Note: Success toasts are handled by onSessionCreated (for new sessions)
			// and onMergeComplete (for merging into existing sessions) callbacks

			return result;
		},
		[executeMerge]
	);

	const handleMerge = useCallback(
		async (targetSessionId: string, targetTabId: string | undefined, options: MergeOptions) => {
			// Close the modal - merge will show in the input area overlay
			useModalStore.getState().closeModal('mergeSession');

			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession) {
				return { success: false as const, error: 'No active session' };
			}

			return mergeTabContext(
				activeSession.id,
				activeSession.activeTabId,
				targetSessionId,
				targetTabId,
				options
			);
		},
		[mergeTabContext]
	);

	// TransferProgressModal handlers
	const handleCancelTransfer = useCallback(() => {
		cancelTransfer();
		setTransferSourceAgent(null);
		setTransferTargetAgent(null);
		useTabStore.getState().setPendingTerminalBufferSend(null);
	}, [cancelTransfer]);

	const handleCompleteTransfer = useCallback(() => {
		resetTransfer();
		setTransferSourceAgent(null);
		setTransferTargetAgent(null);
	}, [resetTransfer]);

	const transferTabContext = useCallback(
		async (
			sourceSessionId: string,
			sourceTabId: string,
			targetSessionId: string,
			options: SendToAgentOptions,
			placement: TransferPlacement = {}
		): Promise<TransferTabContextResult> => {
			const background = placement.background === true;
			const sourceSession = selectSessionById(sourceSessionId)(useSessionStore.getState());
			if (!sourceSession) {
				return { success: false, error: `Agent not found: ${sourceSessionId}` };
			}

			// Find the target session
			const targetSession = useSessionStore
				.getState()
				.sessions.find((s) => s.id === targetSessionId);
			if (!targetSession) {
				return { success: false, error: 'Target session not found' };
			}

			// Terminal-buffer transfer path: when a terminal tab queued its buffer for send,
			// we bypass AI-log extraction and forward the raw buffer text as the message body.
			const pendingBuffer = placement.terminalBuffer ?? null;

			// Store source and target agents for progress modal display
			setTransferTargetAgent(targetSession.toolType);

			// Get source tab context
			const sourceTab = sourceSession.aiTabs.find((t) => t.id === sourceTabId);
			setTransferSourceAgent(resolveTabNativeProvider(sourceTab, sourceSession));
			if (!pendingBuffer && !sourceTab) {
				setTransferSourceAgent(null);
				setTransferTargetAgent(null);
				return { success: false, error: 'Source tab not found' };
			}

			// Format the context as text to be sent to the agent
			// AI-tab path: only include user messages and AI responses, not system messages
			const formattedContext = pendingBuffer
				? pendingBuffer.content
				: sourceTab!.logs
						.filter(
							(log) =>
								log.text &&
								log.text.trim() &&
								(log.source === 'user' || log.source === 'ai' || log.source === 'stdout')
						)
						.map((log) => {
							const role = log.source === 'user' ? 'User' : 'Assistant';
							return `${role}: ${log.text}`;
						})
						.join('\n\n');

			const sourceName = pendingBuffer
				? pendingBuffer.sourceName
				: sourceSession.name || sourceSession.projectRoot.split('/').pop() || 'Unknown';
			const sourceAgentName = resolveTabNativeProvider(sourceTab, sourceSession);

			// Create the context message to be sent directly to the agent
			const contextMessage = pendingBuffer
				? formattedContext.trim()
					? `# Terminal Buffer from "${sourceName}"

The following is the complete output captured from a terminal session. Review it to understand the commands that were run, their output, and any errors or state that resulted.

---

${formattedContext}

---

# Your Task

Based on the terminal output above, summarize what happened and ask what the user would like to do next.`
					: 'No terminal output was captured.'
				: formattedContext
					? `# Context from Previous Session

The following is a conversation from another session ("${sourceName}" using ${sourceAgentName}). Review this context to understand the prior work and decisions made.

---

${formattedContext}

---

# Your Task

You are taking over this conversation. Based on the context above, provide a brief summary of where things left off and ask what the user would like to focus on next.`
					: 'No context available from the previous session.';

			// Transfer context to the target session's active tab
			// Create a new tab in the target session and immediately send context to agent
			const newTabId = `tab-${Date.now()}`;
			// The new tab takes the permission mode the person set on the target agent's
			// active tab, resolved by the one rule the toolbar pill and the composer use,
			// and is stamped with it so its pill, a queued dispatch and this first turn
			// agree. Never left implicit: a spawn with no mode plans `standard`.
			const transferPermissionMode = resolveTabPermissionMode(getActiveTab(targetSession));
			const transferNotice: LogEntry = {
				id: `transfer-notice-${Date.now()}`,
				timestamp: Date.now(),
				source: 'system',
				text: pendingBuffer
					? `Terminal buffer transferred from "${sourceName}"`
					: `Context transferred from "${sourceName}" (${sourceAgentName})${
							options.groomContext ? ' - cleaned to reduce size' : ''
						}`,
			};

			// Calculate estimated tokens for the toast
			const estimatedTokens = pendingBuffer
				? Math.round(pendingBuffer.content.length / 4)
				: sourceTab!.logs
						.filter((log) => log.text && log.source !== 'system')
						.reduce((sum, log) => sum + Math.round((log.text?.length || 0) / 4), 0);
			const tokenInfo = estimatedTokens > 0 ? ` (~${estimatedTokens.toLocaleString()} tokens)` : '';

			const finishTransfer = () => {
				resetTransfer();
				setTransferSourceAgent(null);
				setTransferTargetAgent(null);
				// Clear pending terminal buffer so subsequent AI-tab sends use the normal path
				if (pendingBuffer) useTabStore.getState().setPendingTerminalBufferSend(null);
			};

			// A hosted agent's tabs and turns are its host's. The transfer opens its tab there and
			// the host runs the context as that tab's first turn, as a fork of a hosted tab starts
			// (a busy host queues it behind the running turn, as this queue would). The notice is
			// this record's own entry; the host's transcript brings the context message.
			if (hostedTargetOf(targetSession)) {
				const hostTabId = await startHostedConversation(targetSession, {
					name: `From: ${sourceName}`,
					prompt: contextMessage,
					fields: { logs: [transferNotice], ...permissionModeFields(transferPermissionMode) },
					...(background ? { background: true } : {}),
				});
				finishTransfer();
				if (!hostTabId) {
					return {
						success: false,
						error: `"${targetSession.name}" runs on its host, which did not take the context.`,
					};
				}
				if (!background) {
					setActiveSessionId(targetSessionId);
					notifyToast({
						type: 'success',
						title: 'Context Sent',
						message: `"${sourceName}" → "${targetSession.name}"${tokenInfo}`,
						sessionId: targetSessionId,
						tabId: hostTabId,
					});
				}
				return { success: true, newSessionId: targetSessionId, newTabId: hostTabId };
			}

			// A busy target keeps the sequential-per-agent rule: the context waits in
			// its execution queue behind the running turn. Only an explicit Force Send
			// with Forced Parallel Execution on spawns alongside it - the same gate the
			// queue's own Force Send uses (see getForceSendEligibility).
			const forceParallel =
				options.forceSend === true && useSettingsStore.getState().forcedParallelExecution;
			if (targetSession.state === 'busy' && !forceParallel) {
				const queuedTab: AITab = {
					id: newTabId,
					name: `From: ${sourceName}`,
					// The user entry is appended when the queue dispatches the item.
					logs: [transferNotice],
					agentSessionId: null,
					starred: false,
					inputValue: '',
					stagedImages: [],
					createdAt: Date.now(),
					state: 'idle',
					...permissionModeFields(transferPermissionMode),
				};
				const queuedItem: QueuedItem = {
					id: generateId(),
					timestamp: Date.now(),
					tabId: newTabId,
					type: 'message',
					text: contextMessage,
					tabName: `From: ${sourceName}`,
					turnSettings: captureQueuedTurnSettings(queuedTab, targetSession),
				};

				setSessions((prev) =>
					prev.map((s) =>
						s.id === targetSessionId
							? {
									...s,
									aiTabs: [...s.aiTabs, queuedTab],
									...(background ? {} : aiTabFocusFields(newTabId)),
									unifiedTabOrder: [
										...(s.unifiedTabOrder || []),
										{ type: 'ai' as const, id: newTabId },
									],
									executionQueue: [...s.executionQueue, queuedItem],
								}
							: s
					)
				);
				if (!background) {
					setActiveSessionId(targetSessionId);

					notifyToast({
						type: 'info',
						title: 'Context Queued',
						message: `"${sourceName}" → "${targetSession.name}"${tokenInfo} - runs when the current turn finishes`,
						sessionId: targetSessionId,
						tabId: newTabId,
					});
				}

				finishTransfer();
				return { success: true, newSessionId: targetSessionId, newTabId, queued: true };
			}

			// Create user message entry for the context being sent
			const userContextMessage: LogEntry = {
				id: `user-context-${Date.now()}`,
				timestamp: Date.now(),
				source: 'user',
				text: contextMessage,
			};

			const newTab: AITab = {
				id: newTabId,
				name: `From: ${sourceName}`,
				logs: [transferNotice, userContextMessage],
				agentSessionId: null,
				starred: false,
				inputValue: '',
				stagedImages: [],
				createdAt: Date.now(),
				state: 'busy', // Start in busy state since we're spawning immediately
				thinkingStartTime: Date.now(),
				awaitingSessionId: true, // Mark as awaiting session ID
				...permissionModeFields(transferPermissionMode),
			};

			Object.assign(newTab, codifyTurnSettings(newTab, targetSession));
			const launchSession = projectTabProvider(targetSession, newTab).agent;

			// Add the new tab to the target session and set it as active
			setSessions((prev) =>
				prev.map((s) => {
					if (s.id === targetSessionId) {
						return {
							...s,
							state: 'busy',
							busySource: 'ai',
							thinkingStartTime: Date.now(),
							aiTabs: [...s.aiTabs, newTab],
							...(background ? {} : aiTabFocusFields(newTabId)),
							unifiedTabOrder: [
								...(s.unifiedTabOrder || []),
								{ type: 'ai' as const, id: newTabId },
							],
						};
					}
					return s;
				})
			);

			if (!background) {
				// Navigate to the target session
				setActiveSessionId(targetSessionId);

				// Show success toast
				notifyToast({
					type: 'success',
					title: 'Context Sent',
					message: `"${sourceName}" → "${targetSession.name}"${tokenInfo}`,
					sessionId: targetSessionId,
					tabId: newTabId,
				});
			}

			finishTransfer();

			// Spawn the agent with the context - do this after state updates
			(async () => {
				try {
					// Get agent configuration
					const agent = await window.maestro.agents.get(launchSession.toolType);
					if (!agent) throw new Error(`${launchSession.toolType} agent not found`);

					const isReadOnly = transferPermissionMode === 'readonly';
					const baseArgs = agent.args ?? [];
					const commandToUse = agent.path || agent.command;
					if (!commandToUse) {
						throw new Error(`${launchSession.toolType} agent has no command configured`);
					}

					const effectivePrompt = contextMessage;

					const appendSystemPrompt = await prepareMaestroSystemPrompt({
						session: launchSession,
						activeTabId: newTabId,
					});

					// Spawn agent
					const spawnSessionId = `${targetSessionId}-ai-${newTabId}`;
					await window.maestro.process.spawn({
						sessionId: spawnSessionId,
						toolType: launchSession.toolType,
						cwd: targetSession.cwd,
						command: commandToUse,
						args: isReadOnly ? filterYoloArgs(baseArgs, agent) : [...baseArgs],
						prompt: effectivePrompt,
						appendSystemPrompt,
						readOnlyMode: isReadOnly,
						permissionMode: transferPermissionMode,
						// Per-session config overrides (if set)
						sessionCustomPath: launchSession.customPath,
						sessionCustomArgs: launchSession.customArgs,
						sessionAdditionalDirectories: targetSession.additionalDirectories,
						sessionCustomEnvVars: launchSession.customEnvVars,
						sessionCustomModel: launchSession.customModel,
						sessionCustomEffort: launchSession.customEffort,
						sessionCyberAccessProgram: launchSession.cyberAccessProgram,
						sessionCustomContextWindow: launchSession.customContextWindow,
						sessionSshRemoteConfig: targetSession.sessionSshRemoteConfig,
						// Windows stdin handling - context transfer prompts contain the
						// full conversation history and can easily exceed shell limits
					});
				} catch (error) {
					captureException(error, {
						extra: {
							targetSessionId,
							toolType: launchSession.toolType,
							newTabId,
							operation: 'context-transfer-spawn',
						},
					});
					const errorLog: LogEntry = {
						id: `error-${Date.now()}`,
						timestamp: Date.now(),
						source: 'system',
						text: `Error: Failed to spawn agent - ${(error as Error).message}`,
					};
					// Settle only the transfer's tab: another tab mid-turn keeps the
					// agent busy.
					updateSessionWith(targetSessionId, (s) =>
						settleTabThinkingState(
							{
								...s,
								aiTabs: mapSessionTab(s.aiTabs, newTabId, (tab) => ({
									...tab,
									logs: [...tab.logs, errorLog],
								})),
							},
							newTabId
						)
					);
				}
			})();

			return { success: true, newSessionId: targetSessionId, newTabId };
		},
		[setSessions, setActiveSessionId, resetTransfer]
	);

	const handleSendToAgent = useCallback(
		async (targetSessionId: string, options: SendToAgentOptions) => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession) {
				useModalStore.getState().closeModal('sendToAgent');
				useTabStore.getState().setPendingTerminalBufferSend(null);
				return { success: false, error: 'No active session' };
			}
			// A vanished target leaves the modal open so the user can pick another.
			if (!useSessionStore.getState().sessions.some((s) => s.id === targetSessionId)) {
				return { success: false, error: 'Target session not found' };
			}

			// Close the selection modal - progress modal will take over
			useModalStore.getState().closeModal('sendToAgent');

			return transferTabContext(
				activeSession.id,
				activeSession.activeTabId,
				targetSessionId,
				options,
				{ terminalBuffer: useTabStore.getState().pendingTerminalBufferSend }
			);
		},
		[transferTabContext]
	);

	// Tab context menu handlers - switch to tab then open modal
	const handleMergeWith = useCallback(
		(tabId: string) => {
			const currentSession = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
			if (currentSession) {
				setSessions((prev) =>
					prev.map((s) => (s.id === currentSession.id ? { ...s, ...aiTabFocusFields(tabId) } : s))
				);
			}
			useModalStore.getState().openModal('mergeSession');
		},
		[sessionsRef, activeSessionIdRef, setSessions]
	);

	const handleOpenSendToAgentModal = useCallback(
		(tabId: string) => {
			const currentSession = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
			if (currentSession) {
				setSessions((prev) =>
					prev.map((s) => (s.id === currentSession.id ? { ...s, ...aiTabFocusFields(tabId) } : s))
				);
			}
			useModalStore.getState().openModal('sendToAgent');
		},
		[sessionsRef, activeSessionIdRef, setSessions]
	);

	// ====================================================================
	// Return
	// ====================================================================

	return {
		// Merge state
		mergeState,
		mergeProgress,
		mergeStartTime,
		mergeSourceName,
		mergeTargetName,
		cancelMergeTab,
		clearMergeTabState,

		// Transfer state
		transferState,
		transferProgress,
		transferSourceAgent,
		transferTargetAgent,

		// Handlers
		handleCloseMergeSession,
		handleMerge,
		handleCancelTransfer,
		handleCompleteTransfer,
		handleSendToAgent,
		handleMergeWith,
		handleOpenSendToAgentModal,
		mergeTabContext,
		transferTabContext,
	};
}

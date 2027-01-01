import { resolveImageOnlyPrompt } from '../../../shared/maestro-lib/turns/prompt';
/**
 * useRemoteHandlers - extracted from App.tsx (Phase 2K)
 *
 * Handles remote command processing from the web interface:
 *   - handleRemoteCommand event listener (terminal + AI mode dispatching)
 *   - handleQuickActionsToggleRemoteControl (live mode toggle)
 *   - sessionSshRemoteNames (memoized map for group chat participant cards)
 *
 * Reads from: sessionStore, uiStore
 * Event: 'maestro:remoteCommand' custom DOM event
 */

import { useEffect, useMemo, useCallback } from 'react';
import type { Session, SessionState, LogEntry, CustomAICommand } from '../../types';
import {
	getCachedCapabilities,
	setCapabilitiesCache,
	DEFAULT_CAPABILITIES,
	type AgentCapabilities,
} from '../agent/useAgentCapabilities';
import {
	useSessionStore,
	updateAiTab,
	updateSessionWith,
	restorePendingMergedContext,
	restorePendingProviderHandoff,
} from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import {
	flushSessionPersistenceNow,
	flushSessionTranscriptNow,
} from '../../services/sessionPersistenceFlush';
import { takeTurnPrompt } from '../../services/turnPrompt';
import { useUIStore } from '../../stores/uiStore';
import {
	getActiveTab,
	isAwaitingComeHome,
	settleAgentStateFromTabs,
	settleTabThinkingState,
} from '../../utils/tabHelpers';
import { isTranscriptParked, PARKED_TRANSCRIPT_UNREADABLE } from '../../../shared/parkedTranscript';
import { ensureTabTranscript } from '../../services/parkedTranscripts';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { generateId } from '../../utils/ids';
import {
	captureQueuedTurnSettings,
	codifyQueuedTurnSettings,
	projectTabProvider,
} from '../../utils/providerTabSessions';
import { settleAutoTurn } from '../../services/autoTurn';
import { enqueuePromptForTab, sendQueuedItemNow } from '../../services/queuedPrompt';
import { getGrokCommandScope, getGrokSlashCommandRefusal } from '../../slashCommands';
import { canonicalJson } from '../../../shared/canonicalJson';
import { captureException } from '../../utils/sentry';
import { isAgentAlreadyRunningError } from '../../../shared/processErrors';
import { filterYoloArgs } from '../../utils/agentArgs';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import { DEFAULT_IMAGE_ONLY_PROMPT, loadInputProcessingPrompts } from '../input/useInputProcessing';
import {
	planCrossAgentMentions,
	dispatchCrossAgentMentions,
	previewMentionDispatch,
	withMentionTurnNotes,
} from '../../services/crossAgentMentions';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import {
	HOST_CANNOT_GUARD_REASON,
	HOST_DID_NOT_TAKE_IT,
	hostRefusedReason,
} from '../../../shared/federationCommands';
import {
	LAST_MESSAGE_CHANGED_REASON,
	lastSessionMessageId,
	PERSON_WRITING_REASON,
} from '../../../shared/sessionHistoryMessages';
import { noteDirectDispatch } from '../../stores/retryStore';
import {
	migrationHoldsTab,
	pendingTranslationSource,
} from '../../../shared/maestro-lib/translation/send';
import { requestTabAutoNameForMessage } from '../../services/tabAutoNaming';
import { hostedTargetOf, sendHostedTurn } from '../../services/hostedTurns';
import { dispatchShellCommand } from '../../services/shellCommand';
import {
	runMaestroBuiltinCommand,
	runsOutsideComposer,
} from '../../services/maestroBuiltinCommands';
import { parseMaestroBuiltinCommand } from '../../../shared/maestroBuiltinCommands';
import { logger } from '../../utils/logger';
import type { ConsultChain } from '../../../shared/consultBudget';
import { sentFromFields } from '../../services/thisComputer';
import { useComposerInputStore } from '../../stores/composerInputStore';
import { userInputHold } from '../../utils/userInputActivity';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseRemoteHandlersDeps {
	/** Sessions ref for non-reactive access in event handlers */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Custom AI commands ref (updated on every render) */
	customAICommandsRef: React.MutableRefObject<CustomAICommand[]>;
	/** Spec-Kit commands ref */
	speckitCommandsRef: React.MutableRefObject<CustomAICommand[]>;
	/** OpenSpec commands ref */
	openspecCommandsRef: React.MutableRefObject<CustomAICommand[]>;
	/** BMAD commands ref */
	bmadCommandsRef?: React.MutableRefObject<CustomAICommand[]>;
	/** Toggle global live mode (web interface) */
	toggleGlobalLive: () => Promise<void>;
	/** Whether live/remote mode is active */
	isLiveMode: boolean;
	/** SSH remote configs from app initialization */
	sshRemoteConfigs: Array<{ id: string; name: string }>;
}

// A native start can outlive the listener that reserved it.
const pendingRemoteStarts = new Set<string>();

function managedDispatchTargetAvailable(
	session: Session,
	tabId: string | undefined,
	inputMode: Session['inputMode']
): boolean {
	return (
		inputMode === 'ai' &&
		!!tabId &&
		session.state !== 'busy' &&
		!session.agentErrorPaused &&
		!isAwaitingComeHome(session) &&
		!!session.aiTabs?.some((tab) => tab.id === tabId && tab.state !== 'busy' && !tab.agentError)
	);
}

/** A draft that was touched this recently is a message about to be sent. */
const WRITING_WITHIN_MS = 10 * 60_000;

/** Whether the person has a draft in this chat's message box and is still at it. */
function isPersonWritingIn(tabId: string | undefined): boolean {
	const { aiValue, aiValueTabId } = useComposerInputStore.getState();
	return (
		aiValueTabId === tabId &&
		aiValue.trim().length > 0 &&
		userInputHold({ quietMs: WRITING_WITHIN_MS, activeElement: null }) !== null
	);
}

/**
 * The settings a remote dispatch launches with, compared at reservation and passed to the native
 * spawn. The model, effort and Cyber Access Program are the
 * target tab's own, the same ones stamped on it: they travel together, since one without the other
 * can be a pair Codex refuses on every turn.
 */
function remoteLaunchSettings(session: Session, tab: Session['aiTabs'][number]) {
	const settings = captureQueuedTurnSettings(tab, session);
	return {
		codexTransport: session.codexTransport,
		harnessControlMode: session.harnessControlMode,
		cwd: session.cwd,
		sessionCustomPath: session.customPath,
		sessionCustomArgs: session.customArgs,
		sessionAdditionalDirectories: session.additionalDirectories,
		sessionCustomEnvVars: session.customEnvVars,
		sessionCustomModel: settings.model,
		sessionCustomEffort: settings.effort,
		sessionCyberAccessProgram: settings.cyberAccessProgram ?? undefined,
		sessionCustomContextWindow: session.customContextWindow,
		sessionSshRemoteConfig: session.sessionSshRemoteConfig,
	};
}

// ============================================================================
// Return type
// ============================================================================

export interface UseRemoteHandlersReturn {
	/** Toggle remote control live mode */
	handleQuickActionsToggleRemoteControl: () => Promise<void>;
	/** Map of session names to SSH remote config names */
	sessionSshRemoteNames: Map<string, string>;
}

// ============================================================================
// Hook
// ============================================================================

export function useRemoteHandlers(deps: UseRemoteHandlersDeps): UseRemoteHandlersReturn {
	const {
		sessionsRef,
		customAICommandsRef,
		speckitCommandsRef,
		openspecCommandsRef,
		bmadCommandsRef,
		toggleGlobalLive,
		isLiveMode,
		sshRemoteConfigs,
	} = deps;

	// PERF: SSH remote signature only - streaming must not wake App via sessions[].
	// Remote command handler already reads via sessionsRef / getState().
	const sessionSshRemoteKey = useSessionStore((s) =>
		s.sessions
			.filter(
				(sess) => sess.sessionSshRemoteConfig?.enabled && sess.sessionSshRemoteConfig.remoteId
			)
			.map((sess) => `${sess.name}|${sess.sessionSshRemoteConfig!.remoteId}`)
			.join('\n')
	);
	const addLogToTab = useMemo(() => useSessionStore.getState().addLogToTab, []);
	const setSuccessFlashNotification = useMemo(
		() => useUIStore.getState().setSuccessFlashNotification,
		[]
	);

	// ====================================================================
	// sessionSshRemoteNames - memoized map for group chat participant cards
	// ====================================================================

	const sessionSshRemoteNames = useMemo(() => {
		const map = new Map<string, string>();
		for (const session of useSessionStore.getState().sessions) {
			if (session.sessionSshRemoteConfig?.enabled && session.sessionSshRemoteConfig.remoteId) {
				const sshConfig = sshRemoteConfigs.find(
					(c) => c.id === session.sessionSshRemoteConfig?.remoteId
				);
				if (sshConfig) {
					map.set(session.name, sshConfig.name);
				}
			}
		}
		return map;
		// sessionSshRemoteKey encodes name+remoteId pairs without a full sessions[] sub.
	}, [sessionSshRemoteKey, sshRemoteConfigs]);

	// ====================================================================
	// handleRemoteCommand - processes commands from web interface
	// ====================================================================

	useEffect(() => {
		const targetSubscriptions = new Set<() => void>();
		let disposed = false;
		const runRemoteCommand = async (
			event: Event,
			targetLifetime: { removed: boolean; dispose?: () => void }
		) => {
			const customEvent = event as CustomEvent<{
				sessionId: string;
				command: string;
				inputMode?: 'ai' | 'terminal';
				/** Optional explicit tab target (from `maestro-cli dispatch --session
				 *  <tabId>`). When unset, falls back to the active tab. When set
				 *  but unknown, the command is dropped (we never silently re-route
				 *  to the active tab - callers chaining `--session <tabId>` would
				 *  otherwise believe the command landed in the requested tab). */
				tabId?: string;
				/** When true, the prompt may land in a tab that is itself mid-turn
				 *  (`dispatch --force` behind `allowConcurrentSend`, a Cadenza
				 *  decision answered mid-turn). An idle tab needs no force. */
				force?: boolean;
				/** Optional base64 data URLs pasted from a web/mobile client.
				 *  Forwarded to the agent spawn so AI tabs can render and send
				 *  them in the prompt, mirroring desktop staged-images. */
				images?: string[];
				/** New-tab provider commands that have no Maestro prompt expansion. */
				literalPrompt?: boolean;
				/** `dispatch --routing`: the `@mention` routing the composer strip
				 *  would set. Absent leaves the wording in charge. */
				mentionRouting?: MentionRouting;
				/** Reply channel for the web server's delivery receipt. Set when the
				 *  command arrived over `remote:executeCommand`; absent for
				 *  in-renderer synthetic dispatches. */
				receiptChannel?: string;
				/** The place in a consult chain this command's turn takes, set when
				 *  another agent's `maestro-cli dispatch` sent it. Handed to the
				 *  spawn so the delegated turn's own consults spend the chain it
				 *  descends from (shared/consultBudget.ts). */
				consultChain?: ConsultChain;
				pianolaDispatchId?: string;
				/** Refuse unless this is still the target tab's last message
				 *  (`dispatch --if-last-message`). */
				ifLastMessageId?: string;
			}>;
			const {
				sessionId,
				command,
				inputMode: webInputMode,
				tabId: requestedTabId,
				force,
				images,
				literalPrompt,
				mentionRouting,
				receiptChannel,
				consultChain,
				pianolaDispatchId,
				ifLastMessageId,
			} = customEvent.detail;

			// The sender's success flag is this receipt, not the fact that an IPC
			// send happened. It is the command's OUTCOME: `accepted: true` once the
			// turn started or the prompt was queued (never after the agent
			// replies), `false` with the reason on every drop branch below.
			// Managed admissions confirm the exact native start separately.
			//
			// No timer answers for a slow step. This command was claimed from main
			// before it got here, so main knows this renderer has it and how long
			// to wait is the sender's decision (`src/shared/remoteCommandReceipt.ts`).
			// A grace timer used to ack a slow spawn from here, and missed the
			// slow steps before the spawn: on a large worktree the system prompt's
			// `git status` outlasted the sender, which reported a prompt that then
			// ran normally as "not delivered (renderer-timeout)".
			let receiptSent = false;
			const reportDelivery = (
				accepted: boolean,
				reason?: string,
				queued?: { itemId: string; position: number }
			) => {
				if (!receiptChannel || receiptSent) return;
				receiptSent = true;
				if (queued) {
					window.maestro.process.sendRemoteCommandReceipt(receiptChannel, accepted, reason, queued);
				} else {
					window.maestro.process.sendRemoteCommandReceipt(receiptChannel, accepted, reason);
				}
			};

			logger.info('[Remote] Processing remote command via event:', undefined, {
				sessionId,
				command: command.substring(0, 50),
				webInputMode,
				requestedTabId,
			});

			// Find the session directly from sessionsRef (not from React state which may be stale)
			let session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) {
				logger.info('[Remote] ERROR: Session not found in sessionsRef:', undefined, sessionId);
				reportDelivery(false, 'session-not-found');
				return;
			}

			// Use web's inputMode if provided, otherwise fall back to session state
			const effectiveInputMode = webInputMode || session.inputMode;

			logger.info('[Remote] Found session:', undefined, {
				id: session.id,
				agentSessionId: session.agentSessionId || 'none',
				state: session.state,
				sessionInputMode: session.inputMode,
				effectiveInputMode,
				toolType: session.toolType,
			});

			if (
				pianolaDispatchId &&
				!managedDispatchTargetAvailable(session, requestedTabId, effectiveInputMode)
			) {
				reportDelivery(false, 'DispatchTargetUnavailable');
				return;
			}
			// Handle terminal mode commands
			if (effectiveInputMode === 'terminal') {
				// A hosted agent's folder is on its host, so the command runs there, as the chat's
				// `!command` does. Its card is where the output goes: this path has no other view of it.
				if (hostedTargetOf(session)) {
					const tab = requestedTabId
						? session.aiTabs?.find((t) => t.id === requestedTabId)
						: getActiveTab(session);
					if (!tab) {
						reportDelivery(
							false,
							requestedTabId ? `tab-not-found:${requestedTabId}` : 'no-target-tab'
						);
						return;
					}
					void dispatchShellCommand({ session, tabId: tab.id, command, reveal: false });
					reportDelivery(true);
					return;
				}
				logger.info('[Remote] Terminal mode - using runCommand for clean output');

				// Add user message to shell logs and set state to busy
				updateSessionWith(sessionId, (s) => ({
					...s,
					state: 'busy' as SessionState,
					busySource: 'terminal',
					// TODO: Remove shellLogs once terminal tabs migration is complete
					...(!s.terminalTabs?.length && {
						shellLogs: [
							...s.shellLogs,
							{
								id: generateId(),
								timestamp: Date.now(),
								source: 'user',
								text: command,
							},
						],
					}),
				}));

				// The command is committed to the shell path from here on, so ack
				// delivery before awaiting the run - the receipt reports handover,
				// not the command's exit status.
				reportDelivery(true);

				// Use runCommand for clean stdout/stderr capture (same as desktop)
				// When SSH is enabled for the session, the command runs on the remote host
				const isRemote = !!session.sshRemoteId || !!session.sessionSshRemoteConfig?.enabled;
				const commandCwd = isRemote
					? session.remoteCwd || session.sessionSshRemoteConfig?.workingDirOverride || session.cwd
					: session.shellCwd || session.cwd;
				try {
					await window.maestro.process.runCommand({
						sessionId: sessionId,
						command: command,
						cwd: commandCwd,
						sessionSshRemoteConfig: session.sessionSshRemoteConfig,
					});
					logger.info('[Remote] Terminal command completed successfully');
				} catch (error: unknown) {
					captureException(error, {
						extra: {
							sessionId,
							toolType: session.toolType,
							mode: 'terminal',
							operation: 'remote-command',
						},
					});
					const errorMessage = error instanceof Error ? error.message : 'Unknown error';
					updateSessionWith(sessionId, (s) => ({
						...settleAgentStateFromTabs(s),
						// TODO: Remove shellLogs once terminal tabs migration is complete
						...(!s.terminalTabs?.length && {
							shellLogs: [
								...s.shellLogs,
								{
									id: generateId(),
									timestamp: Date.now(),
									source: 'system',
									text: `Error: Failed to run command - ${errorMessage}`,
								},
							],
						}),
					}));
				}
				return;
			}

			// Pin the target BEFORE capability lookup can yield so unknown-
			// command error logs land on the targeted tab instead of whichever
			// tab happens to be active. This also lets us short-circuit early
			// when `--session <tabId>` names a tab that no longer exists, rather
			// than silently re-routing to the active tab (which would mislead
			// callers chaining `command_result.tabId` back as `--session`).
			const requestedTab = requestedTabId
				? session.aiTabs?.find((t) => t.id === requestedTabId)
				: undefined;
			if (requestedTabId && !requestedTab) {
				logger.warn(
					`[Remote] Requested tabId "${requestedTabId}" not found in session ${sessionId} - dropping command (avoiding silent re-route to active tab)`
				);
				reportDelivery(false, `tab-not-found:${requestedTabId}`);
				return;
			}
			const targetTab = requestedTab ?? getActiveTab(session);
			const writeTabId = targetTab?.id;
			// Everything below (capabilities, commands, the spawn) is the target
			// tab's provider, not the agent default.
			session = projectTabProvider(session, targetTab).agent;

			// A hosted agent's turns run on its Federation host, so the message goes there as
			// typed (the composer's `sendHostedTurn()`), with the tab's own settings. The host
			// expands a slash command and runs `/history` and `/skills` itself. A managed Pianola
			// admission stays with its native owner. The receipt is the host's: it took the
			// message, or it said why not in a toast.
			const hostedTarget = pianolaDispatchId ? undefined : hostedTargetOf(session);
			if (!targetTab && !hostedTarget) {
				const mentionOnly = planCrossAgentMentions(
					command,
					sessionId,
					mentionRouting
				)?.suppressLocal;
				reportDelivery(false, mentionOnly ? 'no-target-tab-for-mention' : 'no-target-tab');
				return;
			}
			// `dispatch --if-last-message`: the prompt answers one message, so it must
			// not land after anything newer. A running turn counts as moved on. Reads
			// the store, not `targetTab`, because it runs again after the awaits below.
			const hasMovedOn = (live = useSessionStore.getState().sessions): boolean => {
				if (ifLastMessageId === undefined) return false;
				const liveTab = live
					.find((s) => s.id === sessionId)
					?.aiTabs?.find((t) => t.id === writeTabId);
				return (
					!liveTab ||
					liveTab.state === 'busy' ||
					lastSessionMessageId(liveTab.id, liveTab.logs) !== ifLastMessageId
				);
			};
			if (ifLastMessageId !== undefined && hostedTarget) {
				// The transcript and the running turn are the host's, and its send has no
				// guard: it would queue the prompt behind a newer turn. Refuse, never guess.
				reportDelivery(false, HOST_CANNOT_GUARD_REASON);
				return;
			}
			if (ifLastMessageId !== undefined && targetTab && isTranscriptParked(targetTab)) {
				// The last message is in the tab's file. Unread, it can prove nothing.
				if (!(await ensureTabTranscript(sessionId, targetTab.id))) {
					reportDelivery(false, PARKED_TRANSCRIPT_UNREADABLE);
					return;
				}
			}
			if (hasMovedOn()) {
				reportDelivery(false, LAST_MESSAGE_CHANGED_REASON);
				return;
			}
			const commandText = command.trim();
			const resolvesAsCommand =
				commandText.startsWith('/') && (!literalPrompt || session.toolType === 'grok');
			const launchSettings =
				targetTab && !hostedTarget && !resolvesAsCommand
					? structuredClone(remoteLaunchSettings(session, targetTab))
					: undefined;

			if (targetTab && !hostedTarget && !resolvesAsCommand) {
				const { id, createdAt } = targetTab;
				const isPresent = (sessions: Session[]) =>
					sessions
						.find((live) => live.id === sessionId && live.createdAt === session.createdAt)
						?.aiTabs.some((tab) => tab.id === id && tab.createdAt === createdAt) === true;
				targetLifetime.removed = !isPresent(useSessionStore.getState().sessions);
				// A closed tab can be restored with the same saved ID and creation time.
				targetLifetime.dispose = useSessionStore.subscribe((live, previous) => {
					if (!targetLifetime.removed && live.sessions !== previous.sessions)
						targetLifetime.removed = !isPresent(live.sessions);
				});
				targetSubscriptions.add(targetLifetime.dispose);
			}

			const sendToHost = async (namesTab = false) => {
				let refusal: string | undefined;
				const receipt = await sendHostedTurn(session, writeTabId, command, images ?? [], {
					automated: true,
					...(consultChain ? { consultChain } : {}),
					...(namesTab ? { nameFrom: { text: command, label: 'remote' } } : {}),
					onRefused: (message) => {
						refusal = message;
					},
				});
				// A host has no `--force`: a message for a busy host tab waits in its queue, and the
				// CLI says queued, never delivered.
				reportDelivery(
					!!receipt,
					receipt ? undefined : hostRefusedReason(refusal ?? HOST_DID_NOT_TAKE_IT),
					receipt?.status === 'queued'
						? { itemId: receipt.itemId, position: receipt.position }
						: undefined
				);
			};

			// Maestro's own commands run for the tab now, busy or not, as the composer runs them,
			// and in every mode: here for a local or SSH agent, on the host for a hosted one.
			const builtin = literalPrompt ? null : parseMaestroBuiltinCommand(command, session.toolType);
			if (builtin && runsOutsideComposer(builtin) && writeTabId) {
				if (hostedTarget) {
					await sendToHost();
					return;
				}
				if (runMaestroBuiltinCommand(builtin, { sessionId, tabId: writeTabId })) {
					reportDelivery(true);
					return;
				}
			}

			const grokCommandScope = canonicalJson({
				...getGrokCommandScope({ ...session, activeTabId: writeTabId ?? session.activeTabId }),
				pid: undefined,
				state: undefined,
				remoteCwd: session.remoteCwd,
				permissionMode: resolveTabPermissionMode(targetTab),
			});

			// Handle AI mode for batch-mode agents.
			//
			// A cache MISS is not an answer. `hasCapabilityCached` reports one as
			// the conservative default (`supportsBatchMode: false`), which is how
			// dispatches to agent types the user had not opened this renderer
			// session were silently dropped. Startup priming normally fills the
			// cache, but resolve on demand here too so this path is structurally
			// incapable of acting on a miss if priming races or fails. A cached
			// `false` still drops - that is correct for `terminal`/`web`.
			let supportsBatchMode = getCachedCapabilities(session.toolType)?.supportsBatchMode;
			if (supportsBatchMode === undefined) {
				try {
					const resolved = await window.maestro.agents.getCapabilities(session.toolType);
					const full: AgentCapabilities = { ...DEFAULT_CAPABILITIES, ...resolved };
					setCapabilitiesCache(session.toolType, full);
					supportsBatchMode = full.supportsBatchMode;
				} catch (error: unknown) {
					logger.warn(
						`[Remote] Failed to resolve capabilities for toolType "${session.toolType}" - dropping command`,
						undefined,
						error
					);
					reportDelivery(false, `capability-lookup-failed:${session.toolType}`);
					return;
				}
			}
			if (disposed) {
				reportDelivery(false, 'DispatchTargetUnavailable');
				return;
			}
			if (!supportsBatchMode) {
				logger.info('[Remote] Not a batch-mode agent, skipping', undefined, {
					toolType: session.toolType,
					supportsBatchMode,
				});
				reportDelivery(false, `not-a-batch-mode-agent:${session.toolType}`);
				return;
			}

			const submittedSettings = captureQueuedTurnSettings(targetTab, session);

			// Checked again after the capability lookup, before any branch that hands the
			// prompt over without a further await.
			if (hasMovedOn()) {
				reportDelivery(false, LAST_MESSAGE_CHANGED_REASON);
				return;
			}

			// Busy guard, decided per TAB. A busy agent only means some tab of it is
			// working; an idle tab beside it runs its own turn in parallel, the same
			// as a desktop tab. Only a tab that is itself mid-turn is refused,
			// because a second turn there interleaves two answers in one
			// conversation. `force` (`dispatch --force` behind allowConcurrentSend,
			// a Cadenza decision) lifts even that.
			if (targetTab?.state === 'busy' && !force) {
				logger.info('[Remote] Target tab is mid-turn, cannot process command');
				reportDelivery(false, 'tab-busy');
				return;
			}

			if (hostedTarget) {
				// Named from the dispatched text as a local dispatch names it, so the tab and its
				// History entries carry the same name in every mode.
				await sendToHost(!resolvesAsCommand);
				return;
			}

			// Maestro prompt commands share the ordinary queue's argument/template
			// expansion and admitted spawn. A native advertisement is never a prompt.
			if (resolvesAsCommand) {
				const baseCommand = commandText.split(/\s/, 1)[0];
				const matchingCommand =
					!literalPrompt &&
					[
						...customAICommandsRef.current,
						...speckitCommandsRef.current,
						...openspecCommandsRef.current,
						...(bmadCommandsRef?.current ?? []),
					].find((candidate) => candidate.command === baseCommand);

				if (matchingCommand) {
					// enqueuePromptForTab intentionally falls back to the active tab.
					// This dispatch has a pinned recipient: refuse a missing target
					// before the synchronous enqueue instead of accepting that fallback.
					const liveSession = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
					const liveTab = liveSession?.aiTabs.find((tab) => tab.id === writeTabId);
					if (!liveSession || !liveTab || !writeTabId) {
						reportDelivery(false, 'command-target-unavailable');
						return;
					}
					const liveAgent = projectTabProvider(liveSession, liveTab).agent;
					if (
						liveAgent.toolType !== session.toolType ||
						(session.toolType === 'grok' &&
							canonicalJson({
								...getGrokCommandScope({ ...liveAgent, activeTabId: writeTabId }),
								pid: undefined,
								state: undefined,
								remoteCwd: liveAgent.remoteCwd,
								permissionMode: resolveTabPermissionMode(liveTab),
							}) !== grokCommandScope)
					) {
						addLogToTab(
							sessionId,
							{
								source: 'error',
								text: 'The command target changed during preparation. Retry with the intended account, host and tab.',
							},
							writeTabId
						);
						reportDelivery(false, 'command-target-changed');
						return;
					}
					if (liveTab.state === 'busy' && !force) {
						reportDelivery(false, 'tab-busy');
						return;
					}
					// The command queue does not yet forward attachments at its spawn
					// boundary. Refuse before accepting a prompt whose images it would drop.
					if (images?.length) {
						addLogToTab(
							sessionId,
							{
								source: 'error',
								text: 'Attachments are not supported for queued AI commands yet.',
							},
							writeTabId
						);
						reportDelivery(false, 'command-images-unsupported');
						return;
					}
					const queued = enqueuePromptForTab({
						sessionId,
						tabId: writeTabId,
						text: command,
						images,
						slashCommand: true,
					});
					if (!queued) {
						reportDelivery(false, 'command-target-unavailable');
						return;
					}
					updateSessionWith(sessionId, (s) => ({
						...s,
						aiCommandHistory: Array.from(
							new Set([...(s.aiCommandHistory || []), commandText])
						).slice(-50),
					}));
					// Delivery is accepted by the queue, not proof of provider execution.
					reportDelivery(true);
					if (force) sendQueuedItemNow(sessionId, queued.id);
					return;
				}

				if (session.toolType === 'grok') {
					// Discovery may wait three seconds; refuse the receipt immediately
					// so the sender does not time out while the explanation is loading.
					reportDelivery(false, 'unsupported-grok-command');
					const refusal = await getGrokSlashCommandRefusal(session, targetTab, commandText);
					if (writeTabId) addLogToTab(sessionId, { source: 'error', text: refusal }, writeTabId);
					return;
				}
				addLogToTab(
					sessionId,
					{ source: 'error', text: `Unknown command: ${commandText}` },
					writeTabId
				);
				// No command arguments enter the receipt's main-process log.
				reportDelivery(false, 'unknown-command');
				return;
			}

			// An agent an earlier release moved onto a host is coming home (hosting off):
			// its turns may not start here yet, because the host can still hold its
			// provider session. Queue the prompt the way the composer does
			// (`useInputProcessing`, `isAwaitingComeHome`); the queue drain runs it once the
			// agent is home. Sending now would only be refused by main, and the prompt lost.
			// `force` does not lift this: the refusal is about the session's owner, not a
			// busy tab. Slash commands never reach here: the branch above queues them as
			// commands, and the drain holds them the same way.
			const comingHomeSession = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
			if (comingHomeSession && isAwaitingComeHome(comingHomeSession)) {
				// A managed dispatch is refused here too, not only by the guard above: the
				// setting can change while capabilities are awaited, and this queue would drop
				// its admission identity.
				if (pianolaDispatchId) {
					reportDelivery(false, 'DispatchTargetUnavailable');
					return;
				}
				// Closing the pinned tab invalidates this send even if its ID is restored.
				const pinnedTab =
					writeTabId && !targetLifetime.removed
						? comingHomeSession.aiTabs.find((tab) => tab.id === writeTabId)
						: undefined;
				const queued = pinnedTab
					? enqueuePromptForTab({
							sessionId,
							tabId: pinnedTab.id,
							text: command,
							images,
							mentionRouting,
							automated: true,
						})
					: null;
				if (!queued) {
					reportDelivery(false, 'command-target-unavailable');
					return;
				}
				logger.info('[Remote] Agent is coming home from its host; queued the command');
				// Say it was queued, with its place, so `dispatch` reports queued, not delivered.
				const waiting =
					useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.executionQueue ?? [];
				reportDelivery(true, undefined, {
					itemId: queued.id,
					position: waiting.findIndex((item) => item.id === queued.id) + 1,
				});
				return;
			}

			// Cross-agent @mentions, resolved the way the composer does it
			// (useInputProcessing): a remote prompt is the same message a user would
			// have typed, so a mention in it must consult the target agent too.
			// A prompt that should wait goes through `dispatch --queue`,
			// which stamps the intent on the queued item instead. A routing the
			// caller picked (`dispatch --routing`) wins over the wording, as the
			// strip's does.
			const mentionPlan = planCrossAgentMentions(command, sessionId, mentionRouting);
			if (pianolaDispatchId && mentionPlan) {
				reportDelivery(false, 'DispatchMentionRoutingUnavailable');
				return;
			}
			if (mentionPlan?.suppressLocal) {
				// Leading mention: addressed only at the consulted agent(s). This
				// agent does not answer, so record the user's bubble and skip the spawn.
				//
				// Without a tab there is nowhere to anchor the consult's streamed
				// reply, so DROP the dispatch rather than letting it fall through:
				// falling through would send a message the user addressed to someone
				// else straight to this agent, which is the one thing `suppressLocal`
				// exists to prevent.
				if (!writeTabId) {
					logger.warn(
						`[Remote] Leading @mention for session ${sessionId} has no AI tab to anchor the consult - dropping`
					);
					reportDelivery(false, 'no-target-tab-for-mention');
					return;
				}
				const liveTab = useSessionStore
					.getState()
					.sessions.find((s) => s.id === sessionId)
					?.aiTabs.find((tab) => tab.id === writeTabId);
				if (targetLifetime.removed || !liveTab) {
					reportDelivery(false, 'dispatch-target-changed');
					return;
				}
				if (
					pendingRemoteStarts.has(`${sessionId}-ai-${writeTabId}`) ||
					(liveTab.state === 'busy' && !force)
				) {
					reportDelivery(false, 'tab-busy');
					return;
				}
				// `consultChain` is set when another agent's `maestro-cli dispatch` sent
				// this prompt: its mentions are then that agent's consults, and spend
				// the chain the prompt arrived in.
				dispatchCrossAgentMentions(mentionPlan, command, session, writeTabId, images, {
					consultChain,
				});
				// The bubble below lands in this tab, so name it from the message just as
				// the composer does for a leading mention (it names before planning).
				requestTabAutoNameForMessage(session, writeTabId, command, 'remote');
				const mentionOnlyEntry: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'user',
					text: command,
					...sentFromFields(),
					...(images && images.length > 0 && { images }),
				};
				updateAiTab(sessionId, writeTabId, (tab) => ({
					...tab,
					logs: [...tab.logs, mentionOnlyEntry],
				}));
				reportDelivery(true);
				return;
			}

			if (!targetTab || !launchSettings) {
				reportDelivery(false, 'no-target-tab');
				return;
			}
			const { id: dispatchTabId, createdAt: tabCreatedAt } = targetTab;
			const tabAgentSessionId = targetTab.agentSessionId ?? null;
			const effectivePermissionMode =
				targetTab.readOnlyMode === true ? 'readonly' : resolveTabPermissionMode(targetTab);
			const isReadOnly = effectivePermissionMode === 'readonly';

			let busyOwner: { tabId: string; boundaryId: string; startedAt: number } | undefined;
			let pendingStartId: string | undefined;
			let targetSessionId: string | undefined;
			let claimedProviderHandoff:
				| NonNullable<Session['aiTabs'][number]['pendingProviderHandoff']>
				| undefined;
			let claimedMergedContext: string | undefined;
			try {
				// Managed sends read the same host prompt as the spawn guard. Resolve it
				// after routing so a customized default remains literal image prompt text.
				const imagePrompt = resolveImageOnlyPrompt(command, !!images?.length, async () => {
					if (!pianolaDispatchId) {
						if (!DEFAULT_IMAGE_ONLY_PROMPT) {
							try {
								await loadInputProcessingPrompts();
							} catch {
								// Non-fatal: fall back to current value if prompt bridge is unavailable
							}
						}
						return DEFAULT_IMAGE_ONLY_PROMPT;
					}
					const result = await window.maestro.prompts.get('image-only-default');
					if (!result.success || result.content === undefined)
						throw new Error('Image-only prompt unavailable');
					return result.content;
				});

				const promptToSend = typeof imagePrompt === 'string' ? imagePrompt : await imagePrompt;

				// Pending native context uses the queue's shared send gate. A warning
				// can then hold the original message and its captured settings safely.
				if (
					pendingTranslationSource(session, dispatchTabId, session.toolType) ||
					migrationHoldsTab(session, dispatchTabId)
				) {
					const queued = enqueuePromptForTab({
						sessionId,
						tabId: dispatchTabId,
						text: promptToSend,
						turnSettings: submittedSettings,
						images,
						consultChain,
					});
					reportDelivery(!!queued, queued ? undefined : 'translation-queue-unavailable');
					return;
				}

				// Get agent configuration for this session's tool type
				const agent = await window.maestro.agents.get(session.toolType);
				if (!agent) {
					logger.info(`[Remote] ERROR: Agent not found for toolType: ${session.toolType}`);
					reportDelivery(false, `agent-not-configured:${session.toolType}`);
					return;
				}

				// Filter out YOLO/skip-permissions flags when read-only mode is active
				const agentArgs = agent.args ?? [];
				const spawnArgs = isReadOnly ? filterYoloArgs(agentArgs, agent) : [...agentArgs];

				const commandToUse = agent.path ?? agent.command ?? '';

				const appendSystemPrompt = await prepareMaestroSystemPrompt({
					session,
					activeTabId: dispatchTabId,
					consultChain,
				});

				const remoteImages = images && images.length > 0 ? images : undefined;

				// Add user message to target tab's logs and set state to busy
				const userLogEntry: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'user',
					text: promptToSend,
					...sentFromFields(),
					...(pianolaDispatchId && { byPianola: pianolaDispatchId }),
					...(remoteImages && { images: remoteImages }),
				};

				let refusal = 'session-not-found';
				const launchFingerprint = canonicalJson(launchSettings);
				updateSessionWith(sessionId, (s) => {
					if (
						disposed ||
						(pianolaDispatchId &&
							!managedDispatchTargetAvailable(s, requestedTabId, webInputMode || s.inputMode))
					) {
						refusal = 'DispatchTargetUnavailable';
						return s;
					}
					// The person always comes first, also in the middle of a sentence.
					if (pianolaDispatchId && isPersonWritingIn(requestedTabId)) {
						refusal = PERSON_WRITING_REASON;
						return s;
					}

					// The last check and the user row are one store write, so a second send
					// answering the same message is refused.
					if (hasMovedOn([s])) {
						refusal = LAST_MESSAGE_CHANGED_REASON;
						return s;
					}

					const currentTab = s.aiTabs?.find((tab) => tab.id === dispatchTabId);
					if (!currentTab) {
						refusal = `tab-closed-before-spawn:${dispatchTabId}`;
						return s;
					}
					const liveAgent = projectTabProvider(s, currentTab).agent;
					const livePermissionMode =
						currentTab.readOnlyMode === true ? 'readonly' : resolveTabPermissionMode(currentTab);
					// The prepared spawn belongs to the original tab and provider binding.
					if (
						targetLifetime.removed ||
						s.createdAt !== session.createdAt ||
						liveAgent.toolType !== session.toolType ||
						currentTab.createdAt !== tabCreatedAt ||
						(currentTab.agentSessionId ?? null) !== tabAgentSessionId ||
						livePermissionMode !== effectivePermissionMode ||
						canonicalJson(currentTab.nativeSessionBinding ?? null) !==
							canonicalJson(targetTab.nativeSessionBinding ?? null) ||
						canonicalJson(remoteLaunchSettings(liveAgent, currentTab)) !== launchFingerprint
					) {
						refusal = 'dispatch-target-changed';
						return s;
					}
					const processId = `${sessionId}-ai-${currentTab.id}`;
					// The user row and reservation are committed together. Force can
					// interleave with a running turn after its remote spawn is confirmed.
					if (pendingRemoteStarts.has(processId) || (currentTab.state === 'busy' && !force)) {
						refusal = 'tab-busy';
						return s;
					}

					targetSessionId = processId;
					pendingStartId = processId;
					pendingRemoteStarts.add(processId);
					const startedAt = userLogEntry.timestamp;
					if (currentTab.state !== 'busy') {
						busyOwner = { tabId: currentTab.id, boundaryId: userLogEntry.id, startedAt };
					}
					const updatedAiTabs = s.aiTabs.map((tab) =>
						tab === currentTab
							? {
									...tab,
									state: 'busy' as const,
									thinkingStartTime: busyOwner ? startedAt : tab.thinkingStartTime,
									logs: [...tab.logs, userLogEntry],
									...codifyQueuedTurnSettings({ turnSettings: submittedSettings }, tab, s),
								}
							: tab
					);

					return {
						...s,
						state: 'busy' as const,
						busySource: 'ai',
						thinkingStartTime: Date.now(),
						currentCycleTokens: 0,
						currentCycleBytes: 0,
						aiTabs: updatedAiTabs,
					};
				});
				if (!targetSessionId) {
					reportDelivery(false, refusal);
					return;
				}

				// A typed message's layers, less the nudge: a dispatch is not typed. Agent-only: the
				// user bubble keeps the plain `promptToSend`. Taken only now that the tab is ours.
				const turnPrompt = takeTurnPrompt({
					sessionId,
					tabId: dispatchTabId,
					toolType: session.toolType,
					text: promptToSend,
					newSessionMessage: session.newSessionMessage,
					agentSessionId: tabAgentSessionId,
					readOnly: isReadOnly,
					keepMergedContext: !!pianolaDispatchId,
				});
				const agentPrompt = turnPrompt.prompt;
				claimedProviderHandoff = turnPrompt.claimed;
				claimedMergedContext = turnPrompt.mergedContext;

				logger.info('[Remote] Spawning agent:', undefined, {
					maestroSessionId: sessionId,
					targetSessionId,
					targetTabId: dispatchTabId,
					tabAgentSessionId: tabAgentSessionId || 'NEW SESSION',
					isResume: !!tabAgentSessionId,
					hasAppendSystemPrompt: !!appendSystemPrompt,
					command: commandToUse,
					args: spawnArgs,
					prompt: promptToSend.substring(0, 100),
					imageCount: remoteImages?.length ?? 0,
				});

				// Name the tab from what was dispatched, exactly as the composer does for a
				// typed message. `maestro-cli dispatch`, `send --live`, an idle `dispatch
				// --new-tab`, and the web/mobile composer all land here without passing
				// through the desktop composer, so this is the only chance such a tab
				// gets to be named. A matched slash command is skipped, as it is in the
				// composer (which returns before naming) and in the queue drain (which
				// skips `command` items): its text is a command name, not a request.
				// Runs after the awaits above, and the helper reads the live tab, so a
				// tab closed or named in the meantime is left alone.
				if (targetTab) {
					requestTabAutoNameForMessage(session, targetTab.id, command, 'remote');
				}

				// Agent Resilience: snapshot the prompt BEFORE spawning so a
				// transient failure can auto-resend it.
				//
				// This path spawns directly rather than going through
				// `agentStore.processQueuedItem`, so it snapshots for itself - every
				// prompt that arrives from `maestro-cli dispatch`, a Cue pipeline, or
				// the web/mobile composer would otherwise fail with "No prompt
				// snapshot to resend" and fall back to the error modal. Those are the
				// UNATTENDED paths, where nobody is watching to press retry.
				//
				// The item mirrors what the composer queues: a plain message pinned to
				// the resolved target tab, so a replay lands on the same tab this
				// spawn is writing to.
				if (targetTab?.id) {
					noteDirectDispatch(sessionId, {
						id: generateId(),
						timestamp: Date.now(),
						tabId: targetTab.id,
						type: 'message',
						text: promptToSend,
						// A resend of a delegated turn stays in the chain it was
						// admitted to, rather than rooting a fresh one.
						...(consultChain ? { consultChain } : {}),
						automated: true,
					});
				}

				// The host learns of a chat made a moment ago with the next save. Pianola can only
				// follow a turn of a chat that the host knew when it started.
				if (!tabAgentSessionId && useSettingsStore.getState().encoreFeatures.pianola) {
					try {
						await flushSessionPersistenceNow(useSessionStore.getState().sessions);
						await flushSessionTranscriptNow(sessionId, dispatchTabId, userLogEntry.id);
					} catch (error) {
						// The message still goes out. Only Pianola does not follow this first turn.
						logger.warn('[Remote] Chat not saved before its first turn', undefined, error);
					}
				}

				// A command that lands on an agent set to the Auto model took the tab
				// with a pending stamp just above. Settle it before the spawn: the
				// router's answer decides the model, effort and place. Null on a named
				// model, which keeps what this path has always passed. A tier target
				// that cannot be used throws, into the catch below.
				const autoLaunch = await settleAutoTurn({
					sessionId,
					tabId: dispatchTabId,
					prompt: promptToSend,
				});

				if (disposed || targetLifetime.removed) throw new Error('DispatchTargetUnavailable');
				const spawnResult = await window.maestro.process.spawn({
					sessionId: targetSessionId,
					transcriptBoundaryId: userLogEntry.id,
					pianolaDispatchId,
					toolType: session.toolType,
					...launchSettings,
					command: commandToUse,
					args: spawnArgs,
					// A trailing mention is answered by the consulted agent in parallel,
					// or handed this turn's answer when it ends (dispatched below); tell
					// this turn which, so it waits for the reply or writes an answer
					// that stands alone. Agent-only: the user bubble above keeps the
					// plain `promptToSend`.
					prompt:
						mentionPlan && writeTabId
							? withMentionTurnNotes(agentPrompt, previewMentionDispatch(mentionPlan))
							: agentPrompt,
					images: remoteImages,
					appendSystemPrompt,
					agentSessionId: tabAgentSessionId ?? undefined,
					readOnlyMode: isReadOnly,
					permissionMode: effectivePermissionMode,
					...(autoLaunch
						? {
								sessionCustomModel: autoLaunch.model,
								sessionCustomEffort: autoLaunch.effort,
								...(autoLaunch.runOn ? { runOnOverride: autoLaunch.runOn } : {}),
							}
						: {
								sessionCustomModel: submittedSettings.model,
								sessionCustomEffort: submittedSettings.effort,
								runOnOverride: submittedSettings.runOn,
							}),
					...(consultChain ? { consultChain } : {}),
				});
				if (spawnResult?.success === false)
					throw new Error(spawnResult.error ?? 'Agent spawn was refused');

				// The native process now owns the busy interval and settles it on exit.
				busyOwner = undefined;
				claimedMergedContext = undefined;
				reportDelivery(true);
				logger.info(`[Remote] ${session.toolType} spawn initiated successfully`);
				// Trailing mention: this agent answers AND the mentioned agent is
				// consulted alongside it, or handed the answer when it ends.
				if (mentionPlan && writeTabId) {
					dispatchCrossAgentMentions(mentionPlan, command, session, writeTabId, images, {
						consultChain,
					});
				}
			} catch (error: unknown) {
				restorePendingProviderHandoff(sessionId, dispatchTabId, claimedProviderHandoff);
				restorePendingMergedContext(sessionId, dispatchTabId, claimedMergedContext, error);
				// A remote command that lands while the agent is mid-turn is refused
				// by ProcessManager, on purpose - the session already owns a live
				// process. That is an ordinary race, not a fault: the caller gets an
				// honest `accepted: false` receipt below and the tab gets the error
				// log, so the user is told either way. Reporting it paged Sentry for
				// nothing (MAESTRO-ZS). Every other spawn failure still reports.
				const isSpawnCollision = isAgentAlreadyRunningError(error);
				if (!isSpawnCollision) {
					captureException(error, {
						extra: {
							sessionId,
							toolType: session.toolType,
							mode: 'ai',
							operation: 'remote-spawn',
						},
					});
				}
				const errorMessage = error instanceof Error ? error.message : String(error);
				// Reports every failure honestly, however late it comes: the steps
				// before the spawn (agent config lookup, prompt preparation) and a
				// spawn that rejects, which is the common missing-binary case.
				reportDelivery(false, `remote-spawn-error:${errorMessage}`);
				const errorLogEntry: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					text: `Error: Failed to process remote command - ${errorMessage}`,
				};
				updateSessionWith(sessionId, (s) => {
					if (s.createdAt !== session.createdAt) return s;
					const liveTab = s.aiTabs?.find((tab) => tab.id === dispatchTabId);
					const tab = liveTab ?? s.orphanedThinkingTabs?.find((tab) => tab.id === dispatchTabId);
					if (!tab || tab.createdAt !== tabCreatedAt) return s;

					// A restored tab can still carry our exact pending busy interval.
					// Release only that interval, and keep stale error output out of restored tabs.
					const ownsBusy =
						!isSpawnCollision &&
						busyOwner?.tabId === tab.id &&
						tab.state === 'busy' &&
						tab.thinkingStartTime === busyOwner.startedAt &&
						tab.logs.filter((entry) => entry.source === 'user').at(-1)?.id === busyOwner.boundaryId;
					const withLog =
						liveTab && !targetLifetime.removed && !disposed
							? {
									...s,
									aiTabs: s.aiTabs.map((tab) =>
										tab === liveTab ? { ...tab, logs: [...tab.logs, errorLogEntry] } : tab
									),
								}
							: s;
					if (!ownsBusy) return withLog;
					const settled = settleTabThinkingState(withLog, tab.id);
					return withLog.busySource === 'terminal'
						? {
								...settled,
								state: withLog.state,
								busySource: withLog.busySource,
								thinkingStartTime: withLog.thinkingStartTime,
							}
						: settled;
				});
			} finally {
				if (pendingStartId) pendingRemoteStarts.delete(pendingStartId);
			}
		};
		const handleRemoteCommand = async (event: Event) => {
			const targetLifetime: { removed: boolean; dispose?: () => void } = { removed: false };
			try {
				await runRemoteCommand(event, targetLifetime);
			} finally {
				if (targetLifetime.dispose && targetSubscriptions.delete(targetLifetime.dispose))
					targetLifetime.dispose();
			}
		};
		window.addEventListener('maestro:remoteCommand', handleRemoteCommand);
		return () => {
			disposed = true;
			window.removeEventListener('maestro:remoteCommand', handleRemoteCommand);
			for (const dispose of targetSubscriptions) dispose();
			targetSubscriptions.clear();
		};
	}, []);

	// ====================================================================
	// handleQuickActionsToggleRemoteControl
	// ====================================================================

	const handleQuickActionsToggleRemoteControl = useCallback(async () => {
		await toggleGlobalLive();
		if (isLiveMode) {
			setSuccessFlashNotification(
				'Remote Control: OFFLINE - Turn it on again from the radio icon in the Left Bar'
			);
		} else {
			setSuccessFlashNotification(
				'Remote Control: LIVE - Click the green radio icon in the Left Bar for the QR code'
			);
		}
		setTimeout(() => setSuccessFlashNotification(null), 4000);
	}, [toggleGlobalLive, isLiveMode, setSuccessFlashNotification]);

	// ====================================================================
	// Return
	// ====================================================================

	return {
		handleQuickActionsToggleRemoteControl,
		sessionSshRemoteNames,
	};
}

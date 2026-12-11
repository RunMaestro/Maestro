import { canonicalJson } from '../../../shared/canonicalJson';
import { inspectTabProvider } from '../../../shared/desktopTabs';
import { resolveTabProvider } from '../../utils/providerTabSessions';
import { getAgentCommands } from '../../utils/agentCommands';
import { prepareSessionForPersistence } from '../utils/useDebouncedPersistence';
import type { PianolaNewTabControl } from '../../../shared/pianola/pianola-dispatch';
import { dispatchToastClickAction } from '../../services/toastClickActions';
import { jumpToAgent } from '../../services/agentNavigation';
import { startNotificationHistorySync } from '../../stores/notificationStore';
import { performNotificationInboxAction } from '../../services/notificationInbox';
import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { Session, ThinkingMode, QueuedItem, CustomAICommand } from '../../types';
import type { GroupAppearance, GroupUpdateRequest } from '../../../shared/groupAppearance';
import type { MediaOpenMode } from '../../../shared/mediaTypes';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import { planCrossAgentMentions } from '../../services/crossAgentMentions';
import { cueService } from '../../services/cue';
import { captureException } from '../../utils/sentry';
import { isExpectedBridgeError } from '../../../shared/bridgeError';
import {
	addAiTabToUnifiedHistory,
	aiTabFocusFields,
	createTab,
	closeTab,
	focusAiTabInSession,
	getActiveTab,
	getRepairedUnifiedTabOrder,
	reopenClosedAiTabById,
	hasActiveWizard,
	isAwaitingComeHome,
	resolveQueuedItemTarget,
	syncAgentStateToTabs,
	visibleAiTabs,
} from '../../utils/tabHelpers';
import { focusAiTabWithSnooze, type FocusAiTabOutcome } from '../../utils/snoozeHelpers';
import { logger } from '../../utils/logger';
import {
	buildQueuedMessageItem,
	matchQueuedSlashCommand,
	enqueuePromptForTab,
	sendQueuedItemNow,
	sendQueuedItemNowSettled,
	removeQueuedItemSettled,
	setQueuedItemPausedSettled,
	editQueuedItemSettled,
	mergeQueuedItemIntoAboveSettled,
	moveQueuedItemSettled,
} from '../../services/queuedPrompt';
import { routeQueuedAutoItem } from '../../services/autoTurn';
import {
	queuedItemRunsReadOnly,
	withQueuedTurnOverrides,
} from '../../../shared/queuedTurnSettings';
import type { TurnAgentText, TurnOverrides } from '../../../shared/maestro-lib/client/types';
import { runCrossAgentAsk } from '../../services/crossAgentAsk';
import { runRemoteSideQuestion } from '../../services/sideQuestion';
import { runMaestroBuiltinCommand } from '../../services/maestroBuiltinCommands';
import {
	closeHostedTab,
	hostedTargetOf,
	openHostedTab,
	openHostedTabOrHere,
	renameHostedTabSettled,
	sendHostedTurn,
} from '../../services/hostedTurns';
import { hostedTabHoldsLine } from '../../utils/hostedTabLine';
import { parseMaestroBuiltinCommand } from '../../../shared/maestroBuiltinCommands';
import { runRemoteSnoozeCommand } from '../../services/snoozeActions';
import {
	reopenHostedClosedEntry,
	runRemoteClosedTabCommand,
} from '../../services/closedTabCommands';
import { runRemoteRecallCommand } from '../../services/recall';
import { runRemoteMessagePinCommand } from '../../services/messagePins';
import { runRemoteThroughputGaugeCommand } from '../../services/throughputGaugeCommands';
import { answerSteeringCommand } from '../../services/autoRunSteering';
import { runRemoteDiffReviewCommand } from '../../services/diffReview';
import { runRemoteFileReviewCommand } from '../../services/fileReview';
import { runRemoteDesignPickCommand } from '../../services/designModePick';
import type { DiffReviewCommandResult } from '../../../shared/diffReviewCommands';
import type { SnoozeCommandResult } from '../../../shared/snoozeCommands';
import type { ClosedTabCommandResult } from '../../../shared/closedTabCommands';
import type { RecallCommandResult } from '../../../shared/recallCommands';
import type { MessagePinCommandResult } from '../../../shared/messagePinCommands';
import type { TabContextOpRequest, TabContextOpResult } from '../../../shared/tabContextOps';
import { TAB_CONTEXT_OP_EVENT, type TabContextOpEventDetail } from '../../services/tabContextOps';
import type { ThroughputGaugeCommandResult } from '../../../shared/throughputGaugeCommands';
import type { AccountCommandResult } from '../../../shared/agentAccountCommands';
import { runRemoteAccountCommand } from '../../services/agentAccountCommands';
import type { SteeringCommandResult } from '../../../shared/autoRunSteeringCommands';
import { recordAgentDelegation } from '../../services/agentDelegation';
import { requestFileTreeRefresh } from '../../utils/fileTreeRefresh';
import { setTabStarred } from '../../services/tabStar';
import { resolveTurnProvider } from '../../../shared/maestro-lib/agents/providerSwap';
import { formatLogsForClipboard } from '../../utils/contextExtractor';
import { messagesToLogEntries } from '../../components/AgentSessionsBrowser/utils/messagesToLogEntries';
import type { SessionMessage } from '../agent/useSessionViewer';
import { resolveSessionProjectPath } from '../../components/AgentSessionsBrowser/utils/sessionProjectPath';
import { notifyToast } from '../../stores/notificationStore';
import { applyCadenzaPayload, useCadenzaStore } from '../../stores/cadenzaStore';
import {
	applyMovementPayload,
	getMovementSnapshot,
	isConcertoStageOpen,
	useMovementStore,
} from '../../stores/movementStore';
import { openUiSurface } from '../../utils/openUiSurface';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { steerQueuedItem } from '../../services/chatSteering';
import { interruptTurn } from '../../services/turnInterrupt';
import { interruptTurnFailure, type InterruptTurnResult } from '../../../shared/turnInterrupt';
import {
	selectSessionById,
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../../stores/sessionStore';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { useConcertoCreationActivityStore } from '../../stores/concertoCreationActivityStore';
import { buildThinkingItems } from '../../utils/thinkingItems';
import type { ConcertoCreationPhase, ConcertoProgressNote } from '../../../shared/movement-types';
import {
	getConcertoDesignerFrameSnapshot,
	interactWithConcertoDesignerFrame,
	waitForConcertoDesignerFrameReady,
} from '../../components/Concerto/concertoDesignerBridge';
import { useFileExplorerStore } from '../../stores/fileExplorerStore';
import {
	startDesktopAiTabSelectionSync,
	pruneDesktopAiTabSelections,
	consumeDesktopAiTabSelection,
	noteDesktopAiTabSelection,
} from '../../utils/desktopTabSelectionSync';
import { loadAllSettings } from '../../stores/settingsStore';
import { useRemoteGroupChat } from './useRemoteGroupChat';
import type { ConsultChain } from '../../../shared/consultBudget';
import { isWebDesktop } from '../../utils/runtimeContext';
import { getGrokSlashCommandRefusal } from '../../slashCommands';
import { toQueuedItemSnapshot } from '../../../shared/queueSnapshot';

/**
 * Dependencies for the useRemoteIntegration hook.
 * Uses refs for values that change frequently to avoid re-attaching listeners.
 */
export interface UseRemoteIntegrationDeps {
	/** Current active session ID */
	activeSessionId: string;
	/** Whether live mode is enabled (web interface) */
	isLiveMode: boolean;
	/** Ref to current sessions array (avoids stale closures) */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Ref to current active session ID (avoids stale closures) */
	activeSessionIdRef: React.MutableRefObject<string>;
	/** Active session ID setter */
	setActiveSessionId: (id: string) => void;
	/** Default value for saveToHistory on new tabs */
	defaultSaveToHistory: boolean;
	/** Default value for showThinking on new tabs */
	defaultShowThinking: ThinkingMode;
	/** Prompt-backed commands available to the ordinary command queue. */
	customAICommandsRef?: React.RefObject<CustomAICommand[]>;
	speckitCommandsRef?: React.RefObject<CustomAICommand[]>;
	openspecCommandsRef?: React.RefObject<CustomAICommand[]>;
	bmadCommandsRef?: React.RefObject<CustomAICommand[]>;
}

/**
 * Return type for useRemoteIntegration hook.
 * Currently empty as all functionality is side effects.
 */
export interface UseRemoteIntegrationReturn {
	// No return values - all functionality is via side effects
}

const MOVEMENT_INSPECTION_PAINT_FALLBACK_MS = 250;

/**
 * Attribute a Concerto bridge event only when one AI tab is unambiguously busy.
 * The bridge does not yet carry its originating session, so guessing in a
 * concurrent run could put another agent's design status on the focused pill.
 */
function recordConcertoCreationActivity(
	movementId: string,
	phase: ConcertoCreationPhase,
	revision?: number,
	reportedTitle?: string,
	step?: number,
	steps?: number,
	notes?: ConcertoProgressNote[]
): void {
	const thinkingItems = buildThinkingItems(useSessionStore.getState().sessions);
	if (thinkingItems.length !== 1) return;

	const [{ session, tab }] = thinkingItems;
	const thinkingStartTime = tab?.thinkingStartTime ?? session.thinkingStartTime;
	if (thinkingStartTime === undefined) return;

	const movement = useMovementStore
		.getState()
		.items.find((candidate) => candidate.id === movementId);
	// A progress event may arrive before the subagent has mounted its HTML. Other
	// Movement events must resolve to an authored HTML mockup so native/plugin
	// panels never create a Concerto pipeline track.
	if (!reportedTitle && (!movement || movement.viewType !== 'html')) return;

	useConcertoCreationActivityStore.getState().upsertTrack({
		sessionId: session.id,
		tabId: tab?.id ?? null,
		thinkingStartTime,
		movementId,
		title: reportedTitle?.trim() || movement?.title?.trim() || movementId,
		phase,
		step,
		steps,
		notes,
		width: movement ? Math.round(movement.width) : undefined,
		height:
			movement?.measuredHeight !== undefined
				? Math.round(movement.measuredHeight)
				: movement?.height !== undefined
					? Math.round(movement.height)
					: undefined,
		revision,
	});
}

/**
 * Wait until Chromium has had a full rendering opportunity after a synchronous
 * surface update. The second animation frame runs after the first frame's paint.
 * A bounded fallback keeps inspection responsive when background throttling
 * suppresses animation frames.
 */
function waitForMovementInspectionPaint(): Promise<void> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			window.clearTimeout(fallbackTimeout);
			resolve();
		};
		const fallbackTimeout = window.setTimeout(finish, MOVEMENT_INSPECTION_PAINT_FALLBACK_MS);
		window.requestAnimationFrame(() => {
			window.requestAnimationFrame(finish);
		});
	});
}

/**
 * Upper bound on messages pulled from a provider transcript for a gist. The
 * read is tail-anchored, so this keeps the newest N and reports the cut.
 */
const GIST_SESSION_MESSAGE_LIMIT = 10000;

/**
 * Remote renames of ONE tab, serialized by `${sessionId}:${tabId}`.
 *
 * This is where a rename's work happens (provider metadata write, history
 * relabel, store patch), so this is where it has to run one at a time for the
 * LATEST rename to end up authoritative. `tabCallbacks.ts` has its own per-tab
 * queue, but that one orders the PROTOCOL and cannot order work performed in
 * this process: it stops waiting after a bounded delay so an unresponsive
 * renderer cannot wedge the tab, and it then dispatches the next rename while
 * the abandoned one may still be running here. Those two would race, and the
 * older one landing last is exactly the failure both queues exist to prevent.
 *
 * Module scope, not a ref: the listener is registered from an effect that can
 * re-run, and a queue rebuilt on re-registration would forget the rename still
 * in flight. Same reason `group-chat-storage.ts` holds its own at module scope.
 */
const remoteRenameQueue = createKeyedWriteQueue();

/**
 * How long a rename may hold its tab's queue slot before the next one starts.
 * The persistence calls are `ipcRenderer.invoke`, which never times out, so a
 * main-process handler that never returns leaves its promise pending for the
 * life of the window; without this every later rename for the tab would sit
 * behind it unattempted. Well past any plausible write, since handing the slot
 * on early costs at most a redundant write rather than correctness.
 */
const RENAME_SLOT_HANDOFF_MS = 15_000;

/**
 * Per tab, the newest name a remote rename has REQUESTED. A writer re-reads it
 * when its own write lands to find out whether it was superseded meanwhile,
 * which is how a stale write that lands late gets corrected. Kept only while a
 * rename is in flight, and module scope for the same reason the queue is.
 */
const remoteRenameStates = new Map<string, { desired: string; active: number }>();

/**
 * Resolve when `work` settles, or when the handoff budget expires - whichever
 * comes first. The work is NOT abandoned or cancelled on expiry (an in-flight
 * IPC cannot be recalled); it keeps running and re-checks the desired name when
 * it lands, which is what stops a late stale write from being the final word.
 * One timer per rename, always cleared once the work settles.
 */
function handOffRenameSlotAfter(work: Promise<void>, budgetMs: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, budgetMs);
		// `catch` rather than a bare `void`: the work answers its own caller and
		// resolves the slot either way, so a rejection here has nowhere to go and
		// would surface as an unhandled rejection. The one way it can reject is the
		// reply itself throwing, which the caller's `finally` deliberately runs last.
		work
			.finally(() => {
				clearTimeout(timer);
				resolve();
			})
			.catch(() => {});
	});
}

type GistBody = { body: string } | { error: string };

/**
 * Transcript body for `gist create <agent-id> --session <id>` - ONE provider
 * session, not the agent's open AI tabs.
 *
 * Headless callers (Maestro Relay, playbooks, Cue, CI) address a conversation
 * by its provider session id and have no desktop tab, so publishing the
 * agent's tabs for them puts an unrelated conversation in a URL-readable gist.
 *
 * Prefers a live tab holding that session (its logs are already in memory and
 * every provider has them) and falls back to the provider's on-disk transcript,
 * which is where a purely headless session lives.
 */
async function buildSessionGistBody(session: Session, agentSessionId: string): Promise<GistBody> {
	const liveTab = session.aiTabs.find((tab) => tab.agentSessionId === agentSessionId);
	if (liveTab) {
		const body = formatLogsForClipboard(liveTab.logs);
		return body ? { body } : { error: `Session has no conversation history: ${agentSessionId}` };
	}
	const parkedOwners = session.aiTabs.flatMap((tab) =>
		Object.entries(tab.providerSessions ?? {})
			.filter(([, slot]) => slot?.agentSessionId === agentSessionId)
			.map(([provider]) => provider)
	);
	if (new Set(parkedOwners).size > 1)
		return { error: `Ambiguous provider session: ${agentSessionId}` };
	const transcriptProvider = parkedOwners[0] ?? session.toolType;

	const { projectPathForSessions, sshRemoteId } = resolveSessionProjectPath(session);
	if (!projectPathForSessions) {
		return { error: `Cannot resolve a project path for agent ${session.id}` };
	}

	let result: { messages: SessionMessage[]; hasMore: boolean };
	try {
		result = await window.maestro.agentSessions.read(
			transcriptProvider,
			projectPathForSessions,
			agentSessionId,
			{ offset: 0, limit: GIST_SESSION_MESSAGE_LIMIT },
			sshRemoteId
		);
	} catch {
		// A missing transcript throws out of the provider storage read. That is
		// an ordinary miss (wrong id, wrong agent, provider without on-disk
		// sessions), so answer the caller instead of reporting a crash.
		return { error: `No transcript found for session ${agentSessionId}` };
	}

	const body = formatLogsForClipboard(messagesToLogEntries(result.messages, agentSessionId));
	if (!body) {
		return { error: `No transcript found for session ${agentSessionId}` };
	}
	// Say so when the tail was cut - a silently truncated transcript reads as a
	// complete one to whoever opens the gist.
	return {
		body: result.hasMore
			? `_Older messages truncated - showing the most recent ${GIST_SESSION_MESSAGE_LIMIT}._\n\n${body}`
			: body,
	};
}

/** Publish the owner's current tab IDs; browser clients never mint replacement IDs. */
function broadcastTabInventory(session: Session, activeTabChanged = false): void {
	const tabsForBroadcast = session.aiTabs.map((tab) => ({
		id: tab.id,
		agentSessionId: tab.agentSessionId,
		...inspectTabProvider(tab, session),
		name: tab.name,
		starred: tab.starred,
		inputValue: tab.inputValue,
		usageStats: tab.usageStats,
		createdAt: tab.createdAt,
		state: tab.state,
		thinkingStartTime: tab.thinkingStartTime,
		hasUnread: tab.hasUnread,
	}));
	void Promise.resolve(
		window.maestro.web.broadcastTabsChange(
			session.id,
			tabsForBroadcast,
			session.activeTabId || session.aiTabs[0]?.id || '',
			activeTabChanged
		)
	).catch((error) => {
		if (!isExpectedBridgeError(error)) {
			captureException(error, {
				extra: { operation: 'web:broadcastTabsChange', sessionId: session.id },
			});
		}
	});
}

/**
 * Hook for handling web interface communication.
 *
 * Sets up listeners for remote commands from the web interface:
 * - Active session broadcast to web clients
 * - Remote command listener (dispatches event for App.tsx to handle)
 * - Remote mode switching
 * - Remote interrupt handling
 * - Remote session/tab selection
 * - Remote tab creation and closing
 * - Tab change broadcasting to web clients
 *
 * All effects have explicit cleanup functions to prevent memory leaks.
 *
 * @param deps - Hook dependencies
 * @returns Empty object (all functionality via side effects)
 */
export function useRemoteIntegration(deps: UseRemoteIntegrationDeps): UseRemoteIntegrationReturn {
	const {
		activeSessionId,
		isLiveMode,
		sessionsRef,
		activeSessionIdRef,
		setActiveSessionId,
		defaultSaveToHistory,
		defaultShowThinking,
	} = deps;

	// Broadcast active session change to web clients
	useEffect(() => {
		if (activeSessionId && isLiveMode) {
			void Promise.resolve(window.maestro.live.broadcastActiveSession(activeSessionId)).catch(
				(error) => {
					if (!isExpectedBridgeError(error)) {
						captureException(error, {
							extra: { operation: 'live:broadcastActiveSession', sessionId: activeSessionId },
						});
					}
				}
			);
		}
	}, [activeSessionId, isLiveMode]);

	// Handle remote commands from web interface
	// This allows web commands to go through the exact same code path as desktop commands
	useEffect(() => {
		logger.info('[useRemoteIntegration] Setting up onRemoteCommand listener');
		const unsubscribeRemote = window.maestro.process.onRemoteCommand(
			(
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				force?: boolean,
				images?: string[],
				background?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				receiptChannel?: string,
				pianolaDispatchId?: string
			) => {
				// Delivery receipt for the web server's `executeCommand` promise.
				// Every early return below must answer it, or the caller waits out
				// the main-side timeout and reads the drop as a generic failure.
				// The accept ack itself is sent further downstream, by
				// handleRemoteCommand, once the prompt reaches the spawn logic.
				const rejectDelivery = (reason: string) => {
					if (receiptChannel) {
						window.maestro.process.sendRemoteCommandReceipt(receiptChannel, false, reason);
					}
				};
				// Log metadata only at info level - remote commands can carry
				// secrets, proprietary code, or PII. Mirror the redaction the
				// main process applies in web-server-factory; the truncated
				// preview moves to debug, which only opted-in users enable.
				logger.info('[useRemoteIntegration] onRemoteCommand callback invoked:', undefined, {
					sessionId,
					commandLength: command?.length ?? 0,
					inputMode,
					tabId,
					force,
					imageCount: images?.length ?? 0,
					background,
				});
				logger.debug('[useRemoteIntegration] onRemoteCommand preview:', undefined, {
					sessionId,
					commandPreview: command?.substring(0, 50),
				});

				// Verify the session exists
				const targetSession = sessionsRef.current.find((s) => s.id === sessionId);
				logger.info('[useRemoteIntegration] Target session lookup:', undefined, {
					found: !!targetSession,
					sessionCount: sessionsRef.current.length,
					availableIds: sessionsRef.current.map((s) => s.id),
				});

				if (!targetSession) {
					logger.warn('[useRemoteIntegration] Session not found, dropping command');
					rejectDelivery('session-not-found');
					return;
				}

				// No busy check here: busy is decided per TAB in handleRemoteCommand,
				// which resolves the target tab. An agent-level check at this point
				// would refuse an idle tab just because a sibling tab is working.

				// If web provided an inputMode, sync the session state before executing
				// This ensures the renderer uses the same mode the web intended
				if (inputMode && targetSession.inputMode !== inputMode) {
					updateSessionWith(sessionId, (s) => ({
						...s,
						inputMode,
						...(inputMode === 'terminal' && { activeFileTabId: null }),
					}));
				}

				// Switch to the target session (for visual feedback). A phone tapping
				// send wants exactly this; an agent handing work to another agent
				// does not, and until `background` existed it had no way to say so -
				// which is also what defeated `create-worktree --background` the
				// moment it was given a message to deliver.
				if (background === true) {
					logger.info(
						'[useRemoteIntegration] Background dispatch - leaving the view where it is:',
						undefined,
						sessionId
					);
				} else {
					setActiveSessionId(sessionId);
					logger.info('[useRemoteIntegration] Switched active session to:', undefined, sessionId);
				}

				// Dispatch event directly - handleRemoteCommand handles all the logic
				// Don't set inputValue - we don't want command text to appear in the input bar
				// Pass the inputMode from web so handleRemoteCommand uses it
				logger.info('[useRemoteIntegration] Dispatching maestro:remoteCommand event:', undefined, {
					sessionId,
					commandLength: command?.length ?? 0,
					inputMode,
					tabId,
					force,
					imageCount: images?.length ?? 0,
				});
				logger.debug(
					'[useRemoteIntegration] Dispatching maestro:remoteCommand preview:',
					undefined,
					{ sessionId, commandPreview: command?.substring(0, 50) }
				);
				window.dispatchEvent(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId,
							command,
							inputMode,
							tabId,
							force,
							images,
							mentionRouting,
							receiptChannel,
							// The turn's place in a consult chain, when another agent's
							// `maestro-cli dispatch` sent this command.
							...(consultChain ? { consultChain } : {}),
							pianolaDispatchId,
						},
					})
				);
				logger.info('[useRemoteIntegration] Event dispatched successfully');
			}
		);

		return () => {
			unsubscribeRemote();
		};
	}, [sessionsRef, setActiveSessionId]);

	// Handle remote mode switches from web interface
	// This allows web mode switches to go through the same code path as desktop
	useEffect(() => {
		const unsubscribeSwitchMode = window.maestro.process.onRemoteSwitchMode(
			(sessionId: string, mode: 'ai' | 'terminal', background?: boolean) => {
				// Find the session and update its mode
				const session = sessionsRef.current.find((s) => s.id === sessionId);
				if (!session) return;

				// Only switch if mode is different
				if (session.inputMode === mode) return;

				// Background placement: mode IS the rendered surface, so switching
				// the agent the human is looking at would move their view. Nothing
				// is created here that could sit in a tab bar instead, so the only
				// honest background behaviour is to decline. Agents that are not on
				// screen switch normally - that changes no pixels.
				if (background && useSessionStore.getState().activeSessionId === sessionId) return;

				// Clear activeFileTabId when switching to terminal mode to prevent
				// orphaned file preview without tab bar
				updateSessionWith(sessionId, (s) => ({
					...s,
					inputMode: mode,
					...(mode === 'terminal' && { activeFileTabId: null }),
				}));
			}
		);

		return () => {
			unsubscribeSwitchMode();
		};
	}, [sessionsRef]);

	// Handle remote interrupts (REST `POST /api/session/:id/interrupt` and
	// `maestro-cli interrupt`). Runs the same `interruptTurn()` the desktop Stop
	// pill runs, scoped to one tab when the caller named one, and answers main
	// with the result so the caller learns what stopped. Main sends this to the
	// window that owns the agent, so no ownership check is needed here.
	useEffect(() => {
		const unsubscribeInterrupt = window.maestro.process.onRemoteInterrupt(
			async (sessionId, tabId, responseChannel) => {
				let result: InterruptTurnResult;
				try {
					result = await interruptTurn(sessionId, { tabId });
				} catch (error) {
					// Answer before rethrowing, so the caller is not left waiting for
					// the timeout, and the bug still reaches Sentry.
					if (responseChannel) {
						window.maestro.process.sendRemoteInterruptResponse(
							responseChannel,
							interruptTurnFailure(
								sessionId,
								tabId ?? null,
								'SIGNAL_FAILED',
								error instanceof Error ? error.message : String(error)
							)
						);
					}
					throw error;
				}
				if (responseChannel) {
					window.maestro.process.sendRemoteInterruptResponse(responseChannel, result);
				}
			}
		);

		return () => {
			unsubscribeInterrupt();
		};
	}, []);

	// Handle remote session selection from web interface
	// This allows web clients to switch the active session in the desktop app
	// If tabId is provided, also switches to that tab within the session
	useEffect(() => {
		const unsubscribeSelectSession = window.maestro.process.onRemoteSelectSession(
			(sessionId: string, tabId?: string) => {
				// Check if session exists
				const session = sessionsRef.current.find((s) => s.id === sessionId);
				if (!session) {
					return;
				}

				// Switch to the session (same as clicking in SessionList)
				setActiveSessionId(sessionId);

				// If tabId provided, also switch to that tab
				if (tabId) {
					// The shared jump, not a hand-rolled focus: it reveals a hidden
					// consult tab, reopens one from the closed-tab history, and
					// activates a tab that lives inside a tiled group as a pane. A tab
					// that is neither open nor in that history changes nothing: the
					// jump's own fallback would move the view to the agent's AI tab.
					updateSessionWith(sessionId, (s) =>
						s.aiTabs.some((t) => t.id === tabId) || reopenClosedAiTabById(s, tabId)
							? focusAiTabInSession(s, tabId)
							: s
					);
				}
			}
		);

		// A Cappella's spoken recall: land on one AI tab and say what that took.
		// Answers on a response channel because the caller has to know whether the
		// tab was focused, woken out of a snooze, or reopened - it narrates the
		// result out loud, and main cannot see any of those three states.
		const unsubscribeFocusAiTab = window.maestro.process.onRemoteFocusAiTab(
			(sessionId: string, tabId: string, responseChannel: string) => {
				let outcome: FocusAiTabOutcome | null = null;

				updateSessionWith(sessionId, (s) => {
					outcome = focusAiTabWithSnooze(s, tabId);
					return outcome.session;
				});

				const result = outcome as FocusAiTabOutcome | null;
				if (result && result.action !== 'missing' && result.tabId) {
					setActiveSessionId(sessionId);
					window.maestro.process.sendRemoteFocusAiTabResponse(responseChannel, {
						ok: true,
						tabId: result.tabId,
						action: result.action,
					});
					return;
				}
				window.maestro.process.sendRemoteFocusAiTabResponse(responseChannel, {
					ok: false,
					reason: result ? 'tab-not-found' : 'agent-not-found',
				});
			}
		);

		// Handle explicit Web -> Desktop tab selection and Web-Desktop inventory sync.
		const unsubscribeSelectTab = window.maestro.process.onRemoteSelectTab(
			(sessionId, tabId, remoteTabs) => {
				const currentActiveId = activeSessionIdRef.current;
				const isInventorySync = remoteTabs !== undefined;

				// A bare remote:selectTab event is an explicit Web -> Desktop navigation
				// request. A tabs_changed packet also arrives on this channel in
				// Web-Desktop, but it is primarily an inventory snapshot and must not
				// pull the browser into whichever background agent happened to change.
				if (!isInventorySync && currentActiveId !== sessionId) {
					setActiveSessionId(sessionId);
				}

				// The legacy `tabs_changed` web packet carries the complete desktop tab
				// inventory as its third argument. Reconcile that snapshot here so the
				// browser adds and removes tabs instead of only following an ID it may not
				// have. Existing tabs retain renderer-only data such as logs and drafts.
				updateSessionWith(sessionId, (s) => {
					let updatedSession = s;
					if (isInventorySync) {
						const existingById = new Map(s.aiTabs.map((tab) => [tab.id, tab]));
						const deferredTabIds = new Set(s.deferredContent?.tabIds ?? []);
						const aiTabs: Session['aiTabs'] = remoteTabs.map((remoteTab) => {
							const existing = existingById.get(remoteTab.id);
							const syncedFields = {
								id: remoteTab.id,
								agentSessionId: remoteTab.agentSessionId,
								name: remoteTab.name,
								starred: remoteTab.starred,
								usageStats: remoteTab.usageStats ?? undefined,
								createdAt: remoteTab.createdAt,
								state: remoteTab.state,
								thinkingStartTime: remoteTab.thinkingStartTime ?? undefined,
								hasUnread: remoteTab.hasUnread,
							};

							// Desktop snapshots intentionally exclude draft changes from their
							// change signature. Preserve the browser's current draft for tabs it
							// already knows so unrelated updates cannot replace newer input.
							if (existing) return { ...existing, ...syncedFields };
							deferredTabIds.add(remoteTab.id);
							return {
								...syncedFields,
								inputValue: '',
								logs: [],
								stagedImages: [],
								saveToHistory: defaultSaveToHistory,
								showThinking: defaultShowThinking,
							};
						});
						const hostTabIds = new Set(remoteTabs.map((tab) => tab.id));
						aiTabs.push(
							...s.aiTabs.filter((tab) => tab.wizardState?.isActive && !hostTabIds.has(tab.id))
						);
						const pendingTabIds = aiTabs
							.filter((tab) => deferredTabIds.has(tab.id))
							.map((tab) => tab.id);
						updatedSession = {
							...s,
							aiTabs,
							deferredContent:
								pendingTabIds.length > 0 || s.deferredContent?.commands
									? { ...s.deferredContent, tabIds: pendingTabIds }
									: undefined,
						};
						updatedSession = {
							...updatedSession,
							unifiedTabOrder: getRepairedUnifiedTabOrder(updatedSession),
						};
						// The snapshot carries tab states only; derive the agent's from them
						// so its Left Bar dot and Thinking pill agree with the tabs it draws.
						updatedSession = syncAgentStateToTabs(updatedSession);
					}

					const targetExists = updatedSession.aiTabs.some((tab) => tab.id === tabId);
					if (!isInventorySync) {
						return targetExists ? focusAiTabInSession(updatedSession, tabId) : updatedSession;
					}

					// An inventory snapshot never moves the browser's visible tab, even
					// when the desktop's own selection changed: focus belongs to the
					// person holding this client, not to whoever is at the desktop.

					// If the browser's remembered AI tab was removed, repair the dormant id
					// without clearing a currently focused file/terminal/browser surface.
					if (!updatedSession.aiTabs.some((tab) => tab.id === updatedSession.activeTabId)) {
						const visibleTabs = visibleAiTabs(updatedSession.aiTabs);
						const fallbackTabId = visibleTabs.some((tab) => tab.id === tabId)
							? tabId
							: visibleTabs[0]?.id || '';
						return { ...updatedSession, activeTabId: fallbackTabId };
					}

					return updatedSession;
				});
			}
		);

		// Handle remote new tab from web interface
		const unsubscribeNewTab = window.maestro.process.onRemoteNewTab(
			(sessionId: string, responseChannel: string, background?: boolean, tabId?: string) => {
				// A hosted agent's AI tabs live on its host: `maestro-cli tab new` makes the tab
				// through the service the window's New Tab calls (`openHostedTabOrHere()`), on the
				// host and here, with the same defaults, so the id it prints names one tab on both
				// sides (R42). A Federation client's request (`tabId`) names a tab of this machine.
				const hostedSession = tabId
					? undefined
					: selectSessionById(sessionId)(useSessionStore.getState());
				if (hostedSession && hostedTargetOf(hostedSession)) {
					void openHostedTabOrHere(hostedSession, {
						fields: { saveToHistory: defaultSaveToHistory, showThinking: defaultShowThinking },
						...(background ? { background: true } : {}),
					})
						.catch(() => null)
						.then((hostedTabId) => {
							if (hostedTabId && !background) {
								setActiveSessionId(sessionId);
								noteDesktopAiTabSelection(sessionId, hostedTabId);
							}
							window.maestro.process.sendRemoteNewTabResponse(
								responseChannel,
								hostedTabId ? { tabId: hostedTabId } : null
							);
						});
					return;
				}
				let newTabId: string | null = null;

				flushSync(() => {
					updateSessionWith(sessionId, (s) => {
						// A Federation client draws the tab under a fresh id before it asks (R15), so a
						// tab already under that id is the one this same request made (its answer was
						// lost): answer it, make no second one (R25).
						if (tabId && s.aiTabs.some((tab) => tab.id === tabId)) {
							newTabId = tabId;
							return s;
						}
						// Use createTab helper. `activate: false` appends the tab without
						// touching any active-* id, so it shows up in the tab bar the way
						// a browser opens a background tab. A Federation client's id for a tab it
						// already drew (R15) is taken.
						const result = createTab(s, {
							...(tabId ? { id: tabId } : {}),
							saveToHistory: defaultSaveToHistory,
							showThinking: defaultShowThinking,
							activate: !background,
						});
						if (!result) return s;
						newTabId = result.tab.id;
						return result.session;
					});
				});
				// A background create must not pull the Left Bar over either.
				if (newTabId && !background) {
					setActiveSessionId(sessionId);
					// The inventory poll broadcasts `activeTabChanged` ONLY for a tab
					// selection it was told about. Web-desktop clients no longer act on
					// the flag (focus is per client), but it still rides the
					// `tabs_changed` packet for any consumer of the wire format.
					// Creating a foreground tab from the
					// web interface therefore added the chip on the phone and left the
					// user on the old conversation, which reads as the button doing
					// nothing. A foreground create IS a selection, so say so.
					noteDesktopAiTabSelection(sessionId, newTabId);
				}

				// Send response back with the new tab ID
				if (newTabId) {
					window.maestro.process.sendRemoteNewTabResponse(responseChannel, { tabId: newTabId });
				} else {
					window.maestro.process.sendRemoteNewTabResponse(responseChannel, null);
				}
			}
		);

		// Handle remote "new AI tab with prompt" from CLI (dispatch --new-tab).
		// Atomically creates a fresh AI tab and delivers the prompt into it through
		// the same maestro:remoteCommand event path a plain dispatch uses, so
		// downstream spawn/history/state flows are identical. A fresh tab is never
		// mid-turn, so the prompt runs now even while another tab of the agent is
		// working - the same as opening a new desktop tab and sending.
		// A background dispatch (the default) creates the new tab without focus so
		// the user's current view is preserved; `dispatch --focus` makes the new
		// tab active instead. A hidden dispatch (the `dispatch --new-tab` default)
		// also leaves no chip in the strip: a hand-off from another agent or a Cue
		// pipeline runs out of sight, still named from its prompt, and the user
		// opens it from the completion toast or the caller's delegation pill
		// (both deep-link through `focusAiTabInSession`, which reveals it).
		// flushSync forces React to commit the new tab into
		// session state before we fire the event, so the downstream handler can
		// resolve the freshly-created tabId (which we always pass explicitly)
		// instead of racing on a stale snapshot.
		// Ack the renderer result on responseChannel so the CLI only reports
		// success when a tab was actually created - and reports the REASON when it
		// was not, rather than leaving the CLI to infer one from a missing tab id.
		const releasedAdmissions = new Set<string>();
		const unsubscribeNewTabWithPrompt = window.maestro.process.onRemoteNewAITabWithPrompt(
			async (
				sessionId: string,
				prompt: string,
				responseChannel: string,
				background?: boolean,
				hidden?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				control?: PianolaNewTabControl
			) => {
				const ack = (result: {
					success: boolean;
					tabId?: string;
					queued?: boolean;
					error?: string;
				}) => window.maestro.process.sendRemoteNewAITabWithPromptResponse(responseChannel, result);
				try {
					// A missing agent is the one unrecoverable case: there is nothing to
					// create the tab on. Check before creating so we never leave an
					// orphan tab behind a failed ack.
					const targetSession = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
					if (!targetSession) {
						logger.warn(
							'[useRemoteIntegration] onRemoteNewAITabWithPrompt: session not found, dropping prompt'
						);
						ack({ success: false, error: `Agent not found: ${sessionId}` });
						return;
					}
					if (targetSession.toolType === 'terminal') {
						ack({ success: false, error: 'A terminal agent cannot receive a new AI tab prompt' });
						return;
					}
					// A hosted agent's tabs and turns are its host's: the new tab opens there, placed
					// and shown (or hidden) as a local one is, and the prompt runs there as typed (the
					// host expands a slash command). A managed Pianola admission stays with its owner.
					if (!control && hostedTargetOf(targetSession)) {
						const hostTabId = await openHostedTab(targetSession, {
							fields: {
								saveToHistory: defaultSaveToHistory,
								showThinking: defaultShowThinking,
								...(background && hidden === true ? { hidden: true } : {}),
							},
							...(background ? { background: true } : {}),
						});
						if (!hostTabId) {
							ack({ success: false, error: 'The host did not open a new tab' });
							return;
						}
						if (!background) {
							setActiveSessionId(sessionId);
							noteDesktopAiTabSelection(sessionId, hostTabId);
						}
						const live = selectSessionById(sessionId)(useSessionStore.getState()) ?? targetSession;
						const receipt = await sendHostedTurn(live, hostTabId, prompt, []);
						ack(
							receipt
								? { success: true, tabId: hostTabId, queued: receipt.status === 'queued' }
								: { success: false, tabId: hostTabId, error: 'The host did not take the prompt' }
						);
						return;
					}
					const commandName = prompt.trim().split(/\s/, 1)[0];
					const isMaestroCommand =
						commandName.startsWith('/') &&
						[
							...(deps.customAICommandsRef?.current ?? []),
							...(deps.speckitCommandsRef?.current ?? []),
							...(deps.openspecCommandsRef?.current ?? []),
							...(deps.bmadCommandsRef?.current ?? []),
						].some((candidate) => candidate.command === commandName);
					if (
						targetSession.toolType === 'grok' &&
						commandName.startsWith('/') &&
						!isMaestroCommand
					) {
						// Persisted/advertised native commands are not Maestro macros. A
						// fresh tab has no native catalog: do not borrow the active tab's
						// identity, create an orphan tab or acknowledge an ordinary-chat send.
						void getGrokSlashCommandRefusal(targetSession, undefined, prompt).then(
							(error) => ack({ success: false, error }),
							(error: unknown) => {
								ack({
									success: false,
									error: 'Grok command dispatch failed. No command was sent.',
								});
								captureException(error, { extra: { context: 'remoteNewTabCommandRefusal' } });
							}
						);
						return;
					}
					const isSlashCommand =
						isMaestroCommand ||
						(commandName.startsWith('/') &&
							targetSession.toolType !== 'grok' &&
							// A fresh tab runs on the agent's default provider, so only that
							// provider's discovered commands count.
							(getAgentCommands(targetSession) ?? []).some(
								(candidate) => candidate.command === commandName && candidate.prompt?.trim()
							));
					// A BUSY agent is deliberately NOT a refusal here (#1602), and no
					// longer a reason to queue either: busy is an agent-level state, but
					// the turn runs in the fresh tab, which owns no process.
					if (control && planCrossAgentMentions(prompt, sessionId, mentionRouting)) {
						ack({ success: false, error: 'DispatchMentionRoutingUnavailable' });
						return;
					}
					let createdTabId: string | undefined;
					if (control?.phase === 'release') {
						if (releasedAdmissions.has(control.dispatchId)) {
							ack({ success: false, error: 'DispatchAlreadyReleased' });
							return;
						}
						const tab = targetSession.aiTabs.find((t) => t.id === control.tabId);
						if (
							!tab ||
							targetSession.agentErrorPaused ||
							tab.agentError ||
							targetSession.state === 'busy' ||
							tab.logs.length ||
							tab.state === 'busy' ||
							tab.wizardState?.isActive
						) {
							ack({ success: false, error: 'DispatchTargetUnavailable' });
							return;
						}
						createdTabId = tab.id;
					}
					if (!createdTabId) {
						flushSync(() => {
							updateSessionWith(sessionId, (s) => {
								if (control && s.aiTabs.some((t) => t.id === control.tabId)) {
									createdTabId = control.tabId;
									return s;
								}
								const result = createTab(s, {
									...(control ? { id: control.tabId } : {}),
									saveToHistory: defaultSaveToHistory,
									showThinking: defaultShowThinking,
									// Background dispatch is the default (`--focus` opts into the
									// foreground): create the tab without making it active so the
									// user's current view is preserved.
									activate: !background,
									hidden: background && hidden === true,
								});
								if (!result) return s;
								createdTabId = result.tab.id;
								return result.session;
							});
							if (createdTabId && !background) {
								setActiveSessionId(sessionId);
								// Same reason as the plain new-tab handler above: without this
								// the poll broadcasts the new active tab with
								// `activeTabChanged: false`, and a browser watching this agent
								// keeps rendering the tab the user was already on.
								noteDesktopAiTabSelection(sessionId, createdTabId);
							}
						});
					}
					if (!createdTabId) {
						logger.warn(
							'[useRemoteIntegration] onRemoteNewAITabWithPrompt: createTab failed, dropping prompt'
						);
						ack({ success: false, error: 'Could not create a new AI tab' });
						return;
					}
					if (control?.phase === 'prepare') {
						try {
							const updated = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
							if (!updated) throw new Error('DispatchTargetUnavailable');
							const saved = await window.maestro.sessions.setMany(
								[prepareSessionForPersistence(updated)],
								[],
								[prepareSessionForPersistence(targetSession)]
							);
							if (saved === false) throw new Error('DispatchTabPersistenceFailed');
							ack({ success: true, tabId: createdTabId });
						} catch (error) {
							ack({
								success: false,
								error: error instanceof Error ? error.message : 'DispatchTabPersistenceFailed',
							});
						}
						return;
					}

					// Re-read the agent rather than trusting the snapshot taken before
					// the tab was created: the store write above is the only thing that
					// ran in between, but the supervised refusal below is about live
					// state. A busy agent does not hold back an unsupervised prompt: the
					// fresh tab runs its own turn beside the one already working.
					const liveSession = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
					if (
						!liveSession?.aiTabs.some((tab) => tab.id === createdTabId) ||
						liveSession.toolType !== targetSession.toolType
					) {
						ack({
							success: false,
							tabId: createdTabId,
							error: 'The new tab target changed before the prompt could be delivered',
						});
						return;
					}
					const isBusy = liveSession.state === 'busy';
					if (control && (isBusy || isSlashCommand)) {
						ack({ success: false, error: 'Supervised new-tab queue admission is unavailable' });
						return;
					}
					if (isSlashCommand) {
						// Slash commands use the command queue, as the composer does: its
						// drain resolves custom and project commands and substitutes
						// $ARGUMENTS. The direct remote-command path lacks project commands.
						const queued = enqueuePromptForTab({
							sessionId,
							tabId: createdTabId,
							text: prompt,
							slashCommand: isSlashCommand,
							consultChain,
							mentionRouting,
						});
						if (!queued) {
							logger.warn(
								'[useRemoteIntegration] onRemoteNewAITabWithPrompt: could not queue prompt for the new tab'
							);
							ack({
								success: false,
								tabId: createdTabId,
								error: 'Created the tab but could not queue the prompt for it',
							});
							return;
						}
						ack({ success: true, tabId: createdTabId, queued: true });
						return;
					}
					// The command handler refuses a managed dispatch while the agent is coming home
					// (`isAwaitingComeHome()`): refuse it here, before the release is recorded and
					// acknowledged, so the release stays retryable and its sender keeps it (#2199).
					if (control && isAwaitingComeHome(liveSession)) {
						ack({ success: false, error: 'DispatchTargetUnavailable' });
						return;
					}
					if (control) releasedAdmissions.add(control.dispatchId);
					// Pass the new tab id explicitly so the renderer writes into the tab
					// we just created - without it, useRemoteHandlers would fall back to
					// activeTabId, which is correct here but would race in any future
					// caller that doesn't atomically setActiveSessionId.
					window.dispatchEvent(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId,
								command: prompt,
								inputMode: 'ai',
								tabId: createdTabId,
								// Unexpanded provider commands go to the provider as typed.
								literalPrompt: commandName.startsWith('/'),
								mentionRouting,
								pianolaDispatchId: control?.dispatchId,
								consultChain,
							},
						})
					);
					ack({ success: true, tabId: createdTabId });
				} catch (error) {
					ack({ success: false, error: 'Remote new-tab preparation failed' });
					void captureException(error, { tags: { operation: 'remote-new-tab' } });
				}
			}
		);

		// Cross-agent consult from the CLI (`maestro-cli ask`). Rides the same
		// consult path a typed `@mention` uses - hidden tab on the target, no
		// focus, no unread - and answers the response channel when the consulted
		// agent finishes, so the calling agent gets the reply as its tool result
		// instead of the question landing in whatever tab the human had open.
		// A `maestro-cli dispatch` an agent ran from its own shell, already
		// delivered. Mark the hand-off in the delegating agent's transcript, the way
		// a typed @mention's reply names the agent that answered.
		const unsubscribeAgentDelegation = window.maestro.process.onRemoteAgentDelegation((notice) => {
			recordAgentDelegation(notice);
		});

		const unsubscribeCrossAgentAsk = window.maestro.process.onRemoteCrossAgentAsk(
			(request, responseChannel) => {
				// `ask --btw` rides the same wire but forks the target's tab instead of
				// consulting it, exactly as a typed `/btw` in that tab would.
				const run = request.sideQuestion
					? runRemoteSideQuestion({
							targetSessionId: request.targetSessionId,
							question: request.question,
							tabId: request.targetTabId,
						}).then((outcome) => ({
							success: outcome.success,
							answer: outcome.answer,
							error: outcome.error,
							targetAgentName: outcome.agentName,
							targetTabId: outcome.tabId,
						}))
					: runCrossAgentAsk(request);
				void run
					.then((result) => {
						window.maestro.process.sendRemoteCrossAgentAskResponse(responseChannel, result);
					})
					.catch((error) => {
						logger.error('[useRemoteIntegration] Cross-agent ask failed', undefined, error);
						window.maestro.process.sendRemoteCrossAgentAskResponse(responseChannel, {
							success: false,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}
		);

		// Acknowledge the mutation, not merely delivery of the IPC event.
		const unsubscribeCloseTab = window.maestro.process.onRemoteCloseTab(
			(sessionId: string, tabId: string, responseChannel: string) => {
				let closed = false;
				let closedSession: Session | undefined;
				try {
					const before = selectSessionById(sessionId)(useSessionStore.getState());
					updateSessionWith(sessionId, (s) => {
						const tab = s.aiTabs.find((t) => t.id === tabId);
						if (!tab) return s;
						const isWizardTab = hasActiveWizard(tab);
						const result = closeTab(s, tabId, undefined, { skipHistory: isWizardTab });
						if (!result) return s;
						const unifiedIndex = s.unifiedTabOrder.findIndex(
							(ref) => ref.type === 'ai' && ref.id === tabId
						);
						const updated = isWizardTab
							? result.session
							: addAiTabToUnifiedHistory(result.session, tab, unifiedIndex);
						closed = true;
						closedSession = updated;
						return updated;
					});
					// A hosted agent's tab closes on its host too, as the window's close does
					// (`closeHostedTab()`, a no-op for any other agent), so the host sync does not
					// bring it back (R42). Only once the close here was allowed: a refused one leaves
					// the tab open in both places, never gone on the host while the CLI says not
					// closed (R57).
					if (closed && before) closeHostedTab(before, tabId);
					// Do not leave a confirmed close waiting for the 500ms inventory poll.
					if (closedSession) broadcastTabInventory(closedSession);
				} finally {
					window.maestro.process.sendRemoteCloseTabResponse(responseChannel, closed);
				}
			}
		);

		const unsubscribeReopenTab = window.maestro.process.onRemoteReopenTab(
			(sessionId: string, tabId: string, responseChannel: string) => {
				// A hosted agent's AI tab closed on its host too (R42): it reopens there, as the
				// window's reopen does (`reopenHostedClosedEntry()`), so its conversation goes on in
				// that host tab, never a second one. A host that cannot reopen it says so in a toast,
				// the entry stays closed, and the caller hears null (CodeRabbit on #2171).
				const current = selectSessionById(sessionId)(useSessionStore.getState());
				const hostedEntry =
					current && hostedTargetOf(current)
						? current.unifiedClosedTabHistory?.find(
								(entry) => entry.type === 'ai' && entry.tab.id === tabId
							)
						: undefined;
				if (current && hostedEntry) {
					void reopenHostedClosedEntry(current, hostedEntry)
						.then((hosted) => {
							if (hosted) {
								updateSessionWith(sessionId, (session) => ({
									...session,
									closedTabHistory: session.closedTabHistory.filter(
										(entry) => entry.tab.id !== tabId
									),
								}));
							}
							window.maestro.process.sendRemoteReopenTabResponse(
								responseChannel,
								hosted ? { tabId: hosted.tabId } : null
							);
						})
						.catch((error) => {
							logger.error('[useRemoteIntegration] Hosted reopen failed', undefined, error);
							window.maestro.process.sendRemoteReopenTabResponse(responseChannel, null);
						});
					return;
				}
				let reopened: { tabId: string } | null = null;
				try {
					updateSessionWith(sessionId, (session) => {
						const result = reopenClosedAiTabById(session, tabId);
						if (!result) return session;
						reopened = { tabId: result.tabId };
						return {
							...result.session,
							...aiTabFocusFields(result.tabId),
							closedTabHistory: result.session.closedTabHistory.filter(
								(entry) => entry.tab.id !== tabId
							),
						};
					});
				} finally {
					window.maestro.process.sendRemoteReopenTabResponse(responseChannel, reopened);
				}
			}
		);

		// Handle remote rename tab from web interface
		const unsubscribeRenameTab = window.maestro.process.onRemoteRenameTab(
			async (sessionId: string, tabId: string, newName: string, responseChannel: string) => {
				const reply = (result: { success: boolean; error?: string }) =>
					window.maestro.process.sendRemoteRenameTabResponse(responseChannel, result);

				const key = `${sessionId}:${tabId}`;
				const persistedName = newName || '';

				// Recording the request BEFORE anything is written is what lets a
				// writer already in flight discover that it has been superseded.
				const state = remoteRenameStates.get(key) ?? { desired: persistedName, active: 0 };
				state.desired = persistedName;
				state.active += 1;
				remoteRenameStates.set(key, state);

				// One write: provider metadata, then history, then the store. The
				// session and tab are resolved HERE rather than at dispatch, so a
				// rename that waited reads the state its predecessor left.
				const applyRename = async (
					target: string
				): Promise<{ success: boolean; error?: string }> => {
					const session = sessionsRef.current.find((s) => s.id === sessionId);
					if (!session) return { success: false, error: `Session not found: ${sessionId}` };

					const tab = session.aiTabs.find((t) => t.id === tabId);
					if (!tab) return { success: false, error: `Tab not found: ${tabId}` };

					// A hosted agent's tab is renamed on its host first, as the Rename Tab modal
					// does (`useSessionLifecycle`): the tab is drawn from the host's record, so a
					// name kept only here is gone on the next sync. A name the host refuses
					// changes nothing here and answers the caller with the host's reason.
					const onHost = renameHostedTabSettled(session, tabId, target);
					if (onHost) {
						const outcome = await onHost;
						if (!outcome.saved) return { success: false, error: outcome.reason };
					}

					const isGrokTab =
						session.toolType === 'grok' || resolveTurnProvider(tab, session) === 'grok';
					// Keep Grok's label in the persisted Maestro tab, including turns
					// retained after a provider switch. These metadata/History APIs
					// cannot scope a native ID to its account and host or rename its title.
					if (tab.agentSessionId && !isGrokTab) {
						const agentId = resolveTabProvider(tab, session);
						if (agentId === 'claude-code') {
							await window.maestro.claude.updateSessionName(
								session.projectRoot,
								tab.agentSessionId,
								target
							);
						} else {
							await window.maestro.agentSessions.setSessionName(
								agentId,
								session.projectRoot,
								tab.agentSessionId,
								target || null
							);
						}
						// Relabelling past history entries is SECONDARY, and it is awaited
						// only so that a thrown error still fails the rename. A count of
						// zero is not a failure: `agentSessionId` is stamped when the
						// provider emits its id at the START of a turn, while the entry
						// carrying that id is written by the exit listener at the END, so
						// a tab renamed during its first turn legitimately has nothing to
						// relabel (as does one whose entries aged out of `maxEntries`).
						// Failing there would be worse than the bug this path fixes: the
						// provider metadata above has already been written with the new
						// name, so refusing here leaves the desktop and the web showing
						// the old name while the new one resurfaces in the Agent Sessions
						// browser and on resume. It would also make the same rename
						// succeed on the desktop and fail from the phone, since
						// `useSessionLifecycle` treats this call as best effort too.
						await window.maestro.history.updateSessionName(tab.agentSessionId, target);
					}

					updateAiTab(sessionId, tabId, (t) => ({
						...t,
						name: target || null,
						isGeneratingName: false,
					}));
					const updatedTab = useSessionStore
						.getState()
						.sessions.find((s) => s.id === sessionId)
						?.aiTabs.find((t) => t.id === tabId);
					if (!updatedTab) {
						return { success: false, error: `Tab not found after rename: ${tabId}` };
					}
					if (updatedTab.name !== (target || null)) {
						return { success: false, error: `Tab rename did not update state: ${tabId}` };
					}
					return { success: true };
				};

				// Write this request's name, then LOOK AGAIN. Re-reading the desired
				// name after the write is what keeps the newest one authoritative when
				// this write was a stale one that landed late: the writer that lands
				// last simply writes once more, so persistence and the tab both end on
				// the newest name rather than on whichever call happened to return
				// last.
				//
				// Every pass WRITES, even when the tab already shows the name asked
				// for. Nothing available here is evidence that the provider agrees
				// with the tab: auto-naming (`useSessionLifecycle`, `useInputProcessing`)
				// sets `tab.name` through `updateAiTab` alone, with no provider write,
				// and a desktop rename writes the provider outside this queue, so a
				// remembered value goes stale too. Skipping on either signal reports
				// success for a name that was never persisted. The write is idempotent,
				// so the cost of always making it is one redundant round trip when two
				// renames of a tab overlap.
				const runRename = async () => {
					// What to tell THIS request's caller, answered once at the end. A
					// failure is remembered rather than returned on the spot: a write
					// that failed can still have left a side effect behind, so
					// reconciling has to happen after ANY of them, or a stale operation
					// that failed late leaves the provider disagreeing with the tab and
					// with what the newer request was already told.
					let ownOutcome: { success: boolean; error?: string } = { success: true };
					try {
						let target = persistedName;
						// Each pass either settles on the desired name or adopts the
						// newer one that arrived while it was writing, so it cannot spin:
						// a failed pass moves to `state.desired` and the next pass ends
						// unless a real request has changed it again.
						for (;;) {
							const result = await applyRename(target).catch((error) => {
								logger.error('Failed to persist remote tab name:', undefined, error);
								return {
									success: false,
									error: error instanceof Error ? error.message : String(error),
								};
							});
							// Only this request's OWN name decides its answer. A repair
							// write belongs to whoever asked for that name, so failing it
							// must not turn this caller's successful rename into an error.
							if (!result.success && target === persistedName) ownOutcome = result;
							if (state.desired === target) break;
							target = state.desired;
						}
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						logger.error('Failed to persist remote tab name:', undefined, error);
						ownOutcome = { success: false, error: message };
					} finally {
						// Cleanup before the reply, so a send that throws cannot leave
						// this tab's bookkeeping behind for the life of the window.
						state.active -= 1;
						if (state.active === 0 && remoteRenameStates.get(key) === state) {
							remoteRenameStates.delete(key);
						}
						reply(ownOutcome);
					}
				};

				// The queue keeps a tab's renames in order. Its slot is handed on once
				// the work settles OR the budget expires, so a persistence call that
				// never settles cannot wedge the tab: the next rename still runs, and
				// the loop above repairs the order if the hung one ever lands.
				await remoteRenameQueue.enqueue(key, () =>
					handOffRenameSlotAfter(runRename(), RENAME_SLOT_HANDOFF_MS)
				);
			}
		);
		// Handle remote star tab from web interface
		const unsubscribeStarTab = window.maestro.process.onRemoteStarTab(
			(sessionId: string, tabId: string, starred: boolean) => {
				const session = sessionsRef.current.find((s) => s.id === sessionId);
				const tab = session?.aiTabs.find((t) => t.id === tabId);
				if (!session || !tab?.agentSessionId) return;

				// The desktop star's own write: a hosted agent's host gets it too, so the
				// next sync does not draw the tab unstarred again.
				setTabStarred(sessionId, tabId, starred);
			}
		);

		// Handle a remote snooze verb (`maestro-cli snooze`). The renderer owns the
		// authoritative snooze state - the parked tabs themselves live in
		// `session.snoozedTabs` - so every verb is answered here, through the same
		// service the Snooze dialog and the Snoozed Tabs list call.
		const unsubscribeSnoozeCommand = window.maestro.process.onRemoteSnoozeCommand(
			(request, responseChannel) => {
				const reply = (result: SnoozeCommandResult) =>
					window.maestro.process.sendRemoteSnoozeCommandResponse(responseChannel, result);
				try {
					reply(runRemoteSnoozeCommand(request));
				} catch (error) {
					logger.error('[useRemoteIntegration] Snooze command failed', undefined, error);
					reply({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// `maestro-cli tab closed` / `tab reopen`. This window owns the agent's
		// live closed-tab stack, so it lists and reopens through the same
		// function Cmd+Shift+T calls. Async: a reopen answers after the tab's
		// content is read back and the change is flushed.
		const unsubscribeClosedTabCommand = window.maestro.process.onRemoteClosedTabCommand(
			(request, responseChannel) => {
				const reply = (result: ClosedTabCommandResult) =>
					window.maestro.process.sendRemoteClosedTabCommandResponse(responseChannel, result);
				runRemoteClosedTabCommand(request, { selectAgent: setActiveSessionId })
					.then(reply)
					.catch((error) => {
						logger.error('[useRemoteIntegration] Closed-tab command failed', undefined, error);
						reply({
							success: false,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}
		);

		// `maestro-cli recall search` / `recall open`. The corpus is this
		// renderer's, so the CLI runs the same service the Recall modal uses (it
		// refuses on its own while the Encore flag is off).
		const unsubscribeRecallCommand = window.maestro.process.onRemoteRecallCommand(
			(request, responseChannel) => {
				const reply = (result: RecallCommandResult) =>
					window.maestro.process.sendRemoteRecallCommandResponse(responseChannel, result);
				runRemoteRecallCommand(request)
					.then(reply)
					.catch((error) => {
						logger.error('[useRemoteIntegration] Recall command failed', undefined, error);
						reply({
							success: false,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}
		);

		// `maestro-cli tab pins ...`. Pins live on this window's tab, so they are
		// read and changed through the same functions the pin button and panel use.
		const unsubscribeMessagePinCommand = window.maestro.process.onRemoteMessagePinCommand(
			(request, responseChannel) => {
				let result: MessagePinCommandResult;
				try {
					result = runRemoteMessagePinCommand(request, { selectAgent: setActiveSessionId });
				} catch (error) {
					logger.error('[useRemoteIntegration] Message pin command failed', undefined, error);
					result = {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					};
				}
				window.maestro.process.sendRemoteMessagePinCommandResponse(responseChannel, result);
			}
		);

		// `maestro-cli tab compact|merge|transfer`: the overlay menu's Context
		// items. Their handlers live in App's hooks, so the request crosses to
		// useAppRemoteEventListeners (mounted after them), which answers on the
		// same response channel. The three preload replies are the same send.
		const forwardTabContextOp =
			(respond: (responseChannel: string, result: TabContextOpResult) => void) =>
			(request: TabContextOpRequest, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent<TabContextOpEventDetail>(TAB_CONTEXT_OP_EVENT, {
						detail: {
							request,
							reply: (result) => respond(responseChannel, result),
						},
					})
				);
			};
		const unsubscribeSummarizeContext = window.maestro.process.onRemoteSummarizeContext(
			forwardTabContextOp(window.maestro.process.sendRemoteSummarizeContextResponse)
		);
		const unsubscribeMergeContext = window.maestro.process.onRemoteMergeContext(
			forwardTabContextOp(window.maestro.process.sendRemoteMergeContextResponse)
		);
		const unsubscribeTransferContext = window.maestro.process.onRemoteTransferContext(
			forwardTabContextOp(window.maestro.process.sendRemoteTransferContextResponse)
		);
		const unsubscribeContinuityPreview = window.maestro.process.onRemoteContinuityPreview(
			forwardTabContextOp(window.maestro.process.sendRemoteContinuityPreviewResponse)
		);

		// `maestro-cli account` - list provider accounts, or switch the agent to one.
		// The service decides; this only relays the answer back to the waiting caller.
		const unsubscribeAccountCommand = window.maestro.process.onRemoteAccountCommand(
			(request, responseChannel) => {
				const reply = (result: AccountCommandResult) =>
					window.maestro.process.sendRemoteAccountCommandResponse(responseChannel, result);
				runRemoteAccountCommand(request).then(reply, (error: unknown) =>
					reply({ success: false, error: error instanceof Error ? error.message : String(error) })
				);
			}
		);

		// Handle remote reorder tab from web interface
		const unsubscribeReorderTab = window.maestro.process.onRemoteReorderTab(
			(sessionId: string, fromIndex: number, toIndex: number) => {
				updateSessionWith(sessionId, (s) => {
					if (!s.aiTabs) return s;
					const tabs = [...s.aiTabs];
					const [movedTab] = tabs.splice(fromIndex, 1);
					tabs.splice(toIndex, 0, movedTab);
					return { ...s, aiTabs: tabs };
				});
			}
		);

		// Handle remote bookmark toggle from web interface
		const unsubscribeToggleBookmark = window.maestro.process.onRemoteToggleBookmark(
			(sessionId: string) => {
				updateSessionWith(sessionId, (s) => ({ ...s, bookmarked: !s.bookmarked }));
			}
		);

		// Handle remote "enqueue command" from the CLI (`dispatch --queue`). The
		// renderer owns the authoritative execution queue, so the queue-vs-dispatch
		// decision lives here: a busy target joins `session.executionQueue` (FIFO);
		// an idle target dispatches immediately through the same maestro:remoteCommand
		// path as a plain dispatch. The ack carries the queue outcome so the CLI can
		// report position. Enqueued items are byte-identical to UI-queued items, so
		// they render in the ExecutionQueueBrowser/Indicator, are editable/reorderable/
		// removable, and the closed-tab resolver (resolveQueuedItemTarget) applies at
		// drain time.
		const unsubscribeEnqueueCommand = window.maestro.process.onRemoteEnqueueCommand(
			async (
				sessionId: string,
				command: string,
				responseChannel: string,
				_inputMode?: 'ai' | 'terminal',
				tabId?: string,
				images?: string[],
				background?: boolean,
				held?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				dispatchCallback?: boolean,
				control?: import('../../../shared/pianola/pianola-dispatch').PianolaQueueControl,
				// A Federation sender's own tab chips for this one message (`TurnInput.overrides`).
				// The model, effort, and read-only ride on the queued item; save-to-History has no
				// per-item field here, so the tab's own chip decides it.
				turnOverrides?: TurnOverrides,
				// A Federation sender's agent-only text for this turn: a consult's replies ahead of the
				// message, the `@mention` notes behind it. It rides on the queued item, never drawn.
				agentText?: TurnAgentText,
				// The id a Federation sender named for the message's entry (`TurnInput.entryId`): the
				// user entry takes it when the item runs, as a headless host writes it.
				entryId?: string,
				// Sent over the client protocol (a Federation conductor): the turn is a hosted
				// agent's. It always takes the queue path, which carries the mark to the spawn.
				hostedTurn?: boolean
			) => {
				const withAgentText = (item: QueuedItem): QueuedItem => ({
					...item,
					...(agentText?.agentContext ? { agentContext: agentText.agentContext } : {}),
					...(agentText?.agentNotes ? { agentNotes: agentText.agentNotes } : {}),
					...(entryId ? { entryId } : {}),
				});
				const reply = (result: {
					success: boolean;
					tabId?: string;
					queued?: boolean;
					queuePosition?: number;
					queueLength?: number;
					itemId?: string;
					ran?: boolean;
					error?: string;
					reason?: 'session-not-found' | 'tab-not-found' | 'no-ai-tabs';
				}) => window.maestro.process.sendRemoteEnqueueCommandResponse(responseChannel, result);

				try {
					const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
					if (!session) {
						reply({ success: false, error: 'Session not found', reason: 'session-not-found' });
						return;
					}

					// Resolve the target tab. An explicit --tab that no longer exists is
					// an error - never silently reroute to the active tab, which would
					// mislead callers chaining the returned tabId. No --tab -> active tab.
					// The `tab-not-found` reason is what lets a dispatch callback (which
					// has no caller listening for the error) fall back to agent-level
					// delivery instead of dropping the wake; see deliverCallback.
					const requestedTab = tabId ? session.aiTabs?.find((t) => t.id === tabId) : undefined;
					if (tabId && !requestedTab) {
						reply({ success: false, error: `Tab not found: ${tabId}`, reason: 'tab-not-found' });
						return;
					}
					const targetTab = requestedTab ?? getActiveTab(session);
					if (!targetTab) {
						reply({ success: false, error: 'Session has no AI tabs', reason: 'no-ai-tabs' });
						return;
					}
					const resolvedTabId = targetTab.id;
					if (control) {
						const item = control.item;
						if (
							item.tabId !== resolvedTabId ||
							item.pendingAdmissionId !== control.dispatchId ||
							item.text !== command ||
							item.type !== 'message'
						)
							throw new Error('DispatchQueueIntentMismatch');
						const existing = session.executionQueue.filter(
							(q) => q.id === item.id || q.pendingAdmissionId === control.dispatchId
						);
						if (existing.length) throw new Error('DispatchQueueAlreadyPrepared');
						updateSessionWith(sessionId, (s) => ({
							...s,
							executionQueue: [...s.executionQueue, item],
						}));
						const updated = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
						if (!updated) throw new Error('DispatchTargetUnavailable');
						const saved = await window.maestro.sessions.setMany(
							[prepareSessionForPersistence(updated)],
							[],
							[prepareSessionForPersistence(session)]
						);
						if (saved !== true) throw new Error('DispatchQueuePersistenceUnknown');
						reply({
							success: true,
							tabId: resolvedTabId,
							queued: true,
							itemId: item.id,
							queueLength: updated.executionQueue.length,
							queuePosition: updated.executionQueue.length,
						});
						return;
					}

					// A hosted agent's line is its host's queue: the message goes there as typed, with
					// the sender's chips, and the host runs it now, runs `/history` or `/skills` for the
					// tab, or queues it (held when held), as this handler does below for a local agent.
					// Nothing waits here for a drain, unless it `@mentions` another agent: the mention
					// runs on this machine (its roster), so the message gets in this machine's line as
					// for a local agent, and the drain consults as it hands the turn to the host
					// (`sendTakenItemToHost()`). Never the text alone with the mention dropped.
					// This machine holds a line for the tab (a consult's hold, a mention waiting its turn):
					// a plain follow-up waits behind it too, as it does for a local agent.
					// A turn of the tab on its way to the host, or a consult waiting for its turn there,
					// holds the line too (`hostedTabHoldsLine()`).
					const hostedLocalLine =
						hostedTabHoldsLine(sessionId, resolvedTabId) ||
						(session.executionQueue ?? []).some(
							(queued) => queued.tabId === resolvedTabId && !queued.hostQueued
						);
					if (
						hostedTargetOf(session) &&
						(hostedLocalLine || planCrossAgentMentions(command, sessionId, mentionRouting))
					) {
						const item: QueuedItem = {
							...withAgentText(
								withQueuedTurnOverrides(
									buildQueuedMessageItem({
										session,
										tab: targetTab,
										text: command,
										images,
										mentionRouting,
									}),
									turnOverrides
								)
							),
							...(held && { paused: true }),
						};
						// It waits in this machine's line, and an idle drain takes it at once. The caller
						// gets its id either way, so a turn the host then refuses (back here, held) can be
						// found and resumed.
						updateSessionWith(sessionId, (s) => ({
							...s,
							executionQueue: [...s.executionQueue, item],
						}));
						const waiting =
							useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.executionQueue ??
							[];
						reply({
							success: true,
							tabId: resolvedTabId,
							queued: true,
							queuePosition: waiting.findIndex((queued) => queued.id === item.id) + 1,
							queueLength: waiting.length,
							itemId: item.id,
						});
						return;
					}
					if (hostedTargetOf(session)) {
						const receipt = await sendHostedTurn(session, resolvedTabId, command, images ?? [], {
							held,
							overrides: turnOverrides,
							...(entryId ? { entryId } : {}),
							...(agentText?.agentContext ? { agentContext: agentText.agentContext } : {}),
							...(agentText?.agentNotes ? { agentNotes: agentText.agentNotes } : {}),
						});
						if (!receipt) {
							reply({ success: false, tabId: resolvedTabId, error: 'The host did not take it' });
						} else if (receipt.status === 'queued') {
							reply({
								success: true,
								tabId: resolvedTabId,
								queued: true,
								itemId: receipt.itemId,
								queuePosition: receipt.position,
								queueLength: receipt.queueLength,
							});
						} else {
							reply({
								success: true,
								tabId: resolvedTabId,
								queued: false,
								...(receipt.status === 'ran' ? { ran: true } : {}),
							});
						}
						return;
					}

					// One of Maestro's own commands (`/history`, `/skills`) runs now for the named tab, as
					// the composer runs it on the active tab, busy or not. This is how a hosted agent's
					// user gets a local agent's `/history`: the client sends the text here, and what the
					// command writes reaches the tab's transcript and mirrors back. A held send stays a
					// message, as Queue Held keeps it.
					if (!held) {
						const builtin = parseMaestroBuiltinCommand(command, session.toolType);
						if (builtin && runMaestroBuiltinCommand(builtin, { sessionId, tabId: resolvedTabId })) {
							reply({ success: true, tabId: resolvedTabId, queued: false, ran: true });
							return;
						}
					}

					// Idle target TAB with nothing queued for it: no line to wait in,
					// dispatch now through the shared remote-command path (identical to a
					// plain `dispatch`). Another tab of the agent being busy is not a line:
					// that tab's turn runs beside this one, as desktop tabs do. Respect
					// the dispatch --focus opt-in via `background`. A held send (Queue
					// Held, `dispatch --queue --held`) never dispatches now: it waits paused.
					// An agent coming home from a host (hosting off) is a line of its own: its
					// turns wait in the queue until it is home, as the composer's do. Sending now
					// would only be refused by main, and the prompt lost.
					const lineForTab =
						isAwaitingComeHome(session) ||
						(session.executionQueue ?? []).some((item) => item.tabId === resolvedTabId);
					// One of the user's own slash commands (custom AI, speckit, openspec, bmad) is queued
					// as a command, so the drain expands it, as the composer and the plain remote-command
					// path do. A provider's own `/compact` stays a message, as typed.
					const isUserSlashCommand = matchQueuedSlashCommand(session, command) !== null;
					// The plain remote-command path spawns on the live tab's settings and the bare text, so
					// a message carrying the sender's own chips, agent-only text or entry id (or a hosted
					// agent's turn mark) goes through the queue instead and is sent at once from there
					// (Force Send): the queued item carries them.
					if (
						(turnOverrides || agentText || entryId || hostedTurn) &&
						targetTab.state !== 'busy' &&
						!lineForTab &&
						!held
					) {
						const item: QueuedItem = {
							...withAgentText(
								withQueuedTurnOverrides(
									buildQueuedMessageItem({
										session,
										tab: targetTab,
										text: command,
										images,
										mentionRouting,
										slashCommand: isUserSlashCommand,
									}),
									turnOverrides
								)
							),
							...(hostedTurn && { hostedTurn: true }),
						};
						if (!background) {
							setActiveSessionId(sessionId);
						}
						updateSessionWith(sessionId, (s) => ({
							...s,
							executionQueue: [...s.executionQueue, item],
						}));
						if (sendQueuedItemNow(sessionId, item.id)) {
							reply({ success: true, tabId: resolvedTabId, queued: false });
							return;
						}
						// Nothing could run it yet: it keeps its place and runs when the queue drains.
						const waiting =
							useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.executionQueue ??
							[];
						reply({
							success: true,
							tabId: resolvedTabId,
							queued: true,
							queuePosition: waiting.findIndex((queued) => queued.id === item.id) + 1,
							queueLength: waiting.length,
							itemId: item.id,
						});
						return;
					}
					if (targetTab.state !== 'busy' && !lineForTab && !held) {
						if (!background) {
							setActiveSessionId(sessionId);
						}
						window.dispatchEvent(
							new CustomEvent('maestro:remoteCommand', {
								detail: {
									sessionId,
									command,
									inputMode: 'ai',
									tabId: resolvedTabId,
									images,
									...(consultChain ? { consultChain } : {}),
									mentionRouting,
								},
							})
						);
						reply({ success: true, tabId: resolvedTabId, queued: false });
						return;
					}

					// Busy target: get in line. The item is built by the shared builder,
					// so it is byte-identical to one the composer would have queued -
					// including the `@mention` intent flags (fired at drain time, not
					// here) and the model/effort capture that keeps a queued turn running
					// under the settings it was queued with.
					const queuedItem: QueuedItem = {
						...withAgentText(
							withQueuedTurnOverrides(
								buildQueuedMessageItem({
									session,
									tab: targetTab,
									text: command,
									images,
									consultChain,
									mentionRouting,
									slashCommand: isUserSlashCommand,
								}),
								turnOverrides
							)
						),
						...(held && { paused: true }),
						...(dispatchCallback && { dispatchCallback: true }),
						...(hostedTurn && { hostedTurn: true }),
					};

					// Position is deterministic from the snapshot we already read: the item
					// is appended to the tail, so it lands at length+1 (1-based). Computing
					// it here (not inside the state updater) keeps the returned position
					// independent of when the store applies the update.
					const queueLength = (session.executionQueue?.length ?? 0) + 1;
					updateSessionWith(sessionId, (s) => ({
						...s,
						executionQueue: [...s.executionQueue, queuedItem],
					}));
					// Routed as it is queued when the agent is set to the Auto model,
					// like a message the composer queues. A no-op on a named model.
					routeQueuedAutoItem(sessionId, queuedItem);

					reply({
						success: true,
						tabId: resolvedTabId,
						queued: true,
						// 1-based position from the front; the item sits at the tail.
						queuePosition: queueLength,
						queueLength,
						itemId: queuedItem.id,
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteEnqueueCommand failed:', undefined, error);
					reply({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "list queue" from the CLI (`queue list`). Read-only snapshot
		// of the authoritative executionQueue(s) so scripts can inspect what is
		// pending. Reads the store directly (useSessionStore.getState) so the snapshot
		// is always current, per the store's outside-React contract.
		const unsubscribeListQueue = window.maestro.process.onRemoteListQueue(
			(sessionId: string | undefined, responseChannel: string) => {
				try {
					const sessions = useSessionStore.getState().sessions;
					const relevant = sessionId
						? sessions.filter((s) => s.id === sessionId)
						: sessions.filter((s) => (s.executionQueue?.length ?? 0) > 0);
					const dispatchTabOf = (s: Session, item: QueuedItem) => {
						const target = resolveQueuedItemTarget(s, item);
						if (!target) return undefined;
						return [...(s.aiTabs ?? []), ...(s.orphanedThinkingTabs ?? [])].find(
							(tab) => tab.id === target.tabId
						);
					};
					const queues = relevant.map((s) => ({
						sessionId: s.id,
						name: s.name,
						state: s.state,
						items: (s.executionQueue ?? []).map((item) => ({
							...toQueuedItemSnapshot(item),
							// What the item runs with here, so a Move Back keeps it (Federation): its
							// tab as dispatch resolves it (a closed tab's orphan, else the active tab).
							readOnly: queuedItemRunsReadOnly(item, dispatchTabOf(s, item)),
							// Only the sender's own choice may lift a tab's read-only after a Move Back.
							...(typeof item.turnReadOnly === 'boolean'
								? { readOnlyChoice: 'sender' as const }
								: {}),
							...(item.turnSaveToHistory !== undefined
								? { saveToHistory: item.turnSaveToHistory }
								: {}),
						})),
					}));
					window.maestro.process.sendRemoteListQueueResponse(responseChannel, {
						success: true,
						queues,
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteListQueue failed:', undefined, error);
					window.maestro.process.sendRemoteListQueueResponse(responseChannel, {
						success: false,
						queues: [],
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "remove queue item" from the CLI (`queue remove`). Drops the
		// item by id from the authoritative queue, exactly like the UI trash action.
		const unsubscribeRemoveQueueItem = window.maestro.process.onRemoteRemoveQueueItem(
			async (sessionId: string, itemId: string, responseChannel: string) => {
				try {
					// The trash action's own removal: a hosted agent's host item is removed on its host.
					const removed = await removeQueuedItemSettled(sessionId, itemId);
					window.maestro.process.sendRemoteRemoveQueueItemResponse(responseChannel, {
						success: true,
						removed,
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteRemoveQueueItem failed:', undefined, error);
					window.maestro.process.sendRemoteRemoveQueueItemResponse(responseChannel, {
						success: false,
						removed: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "hold / resume queue item" from the CLI (`queue hold`,
		// `queue resume`). Same flag the queued card's Hold / Resume button flips.
		const unsubscribeSetQueueItemPaused = window.maestro.process.onRemoteSetQueueItemPaused?.(
			async (sessionId: string, itemId: string, paused: boolean, responseChannel: string) => {
				try {
					const found = await setQueuedItemPausedSettled(sessionId, itemId, paused);
					window.maestro.process.sendRemoteSetQueueItemPausedResponse(responseChannel, {
						success: true,
						found,
						...(found ? { paused } : {}),
					});
				} catch (error) {
					logger.error(
						'[useRemoteIntegration] onRemoteSetQueueItemPaused failed:',
						undefined,
						error
					);
					window.maestro.process.sendRemoteSetQueueItemPausedResponse(responseChannel, {
						success: false,
						found: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "merge queue item" from the CLI (`queue merge`). Same merge
		// the queued card's Merge button runs.
		const unsubscribeMergeQueueItem = window.maestro.process.onRemoteMergeQueueItem?.(
			async (sessionId: string, itemId: string, responseChannel: string) => {
				try {
					const mergedIntoId = await mergeQueuedItemIntoAboveSettled(sessionId, itemId);
					window.maestro.process.sendRemoteMergeQueueItemResponse(responseChannel, {
						success: true,
						merged: mergedIntoId !== null,
						...(mergedIntoId ? { mergedIntoId } : {}),
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteMergeQueueItem failed:', undefined, error);
					window.maestro.process.sendRemoteMergeQueueItemResponse(responseChannel, {
						success: false,
						merged: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "edit queue item" from the CLI (`queue edit`) or a client's
		// hosted queued card. Same edit the queued card's Edit runs.
		const unsubscribeEditQueueItem = window.maestro.process.onRemoteEditQueueItem?.(
			async (sessionId, itemId, edit, responseChannel) => {
				try {
					const found = await editQueuedItemSettled(sessionId, itemId, edit);
					window.maestro.process.sendRemoteEditQueueItemResponse(responseChannel, {
						success: true,
						found,
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteEditQueueItem failed:', undefined, error);
					window.maestro.process.sendRemoteEditQueueItemResponse(responseChannel, {
						success: false,
						found: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "move queue item" from the CLI (`queue move`) or a client's
		// hosted queued card's drag. Same move the drag runs.
		const unsubscribeMoveQueueItem = window.maestro.process.onRemoteMoveQueueItem?.(
			async (sessionId, itemId, toIndex, tabId, responseChannel) => {
				try {
					const moved = await moveQueuedItemSettled(sessionId, itemId, toIndex, tabId ?? undefined);
					window.maestro.process.sendRemoteMoveQueueItemResponse(responseChannel, {
						success: true,
						moved,
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteMoveQueueItem failed:', undefined, error);
					window.maestro.process.sendRemoteMoveQueueItemResponse(responseChannel, {
						success: false,
						moved: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "send queue item now" from the CLI (`queue send-now`) or a
		// client's hosted queued card's Force Send. Same send, and the same Forced
		// Parallel Execution gate, the Force Send button has.
		const unsubscribeSendQueueItemNow = window.maestro.process.onRemoteSendQueueItemNow?.(
			async (sessionId, itemId, responseChannel) => {
				try {
					const sent = await sendQueuedItemNowSettled(sessionId, itemId);
					window.maestro.process.sendRemoteSendQueueItemNowResponse(responseChannel, {
						success: true,
						sent,
					});
				} catch (error) {
					logger.error('[useRemoteIntegration] onRemoteSendQueueItemNow failed:', undefined, error);
					window.maestro.process.sendRemoteSendQueueItemNowResponse(responseChannel, {
						success: false,
						sent: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		);

		// Handle remote "steer queue item" from the CLI (`queue steer`). Runs the SAME
		// steerQueuedItem() the Steer button does, so the queue removal and the later
		// re-queue on a `dropped` verdict happen exactly as they do for a click.
		const unsubscribeSteerQueueItem = window.maestro.process.onRemoteSteerQueueItem?.(
			(sessionId: string, itemId: string, responseChannel: string) => {
				steerQueuedItem(sessionId, itemId)
					.then((result) => {
						window.maestro.process.sendRemoteSteerQueueItemResponse(responseChannel, {
							success: true,
							result,
						});
					})
					.catch((error) => {
						logger.error('[useRemoteIntegration] onRemoteSteerQueueItem failed:', undefined, error);
						window.maestro.process.sendRemoteSteerQueueItemResponse(responseChannel, {
							success: false,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}
		);

		return () => {
			unsubscribeSelectSession();
			unsubscribeFocusAiTab();
			unsubscribeSelectTab();
			unsubscribeNewTab();
			unsubscribeNewTabWithPrompt();
			unsubscribeCrossAgentAsk();
			unsubscribeAgentDelegation();
			unsubscribeCloseTab();
			unsubscribeReopenTab();
			unsubscribeRenameTab();
			unsubscribeStarTab();
			unsubscribeSnoozeCommand();
			unsubscribeClosedTabCommand();
			unsubscribeRecallCommand();
			unsubscribeMessagePinCommand();
			unsubscribeSummarizeContext();
			unsubscribeMergeContext();
			unsubscribeTransferContext();
			unsubscribeContinuityPreview();
			unsubscribeAccountCommand();
			unsubscribeReorderTab();
			unsubscribeToggleBookmark();
			unsubscribeEnqueueCommand();
			unsubscribeListQueue();
			unsubscribeRemoveQueueItem();
			unsubscribeSteerQueueItem?.();
			unsubscribeSetQueueItemPaused?.();
			unsubscribeMergeQueueItem?.();
			unsubscribeEditQueueItem?.();
			unsubscribeMoveQueueItem?.();
			unsubscribeSendQueueItemNow?.();
		};
	}, [
		sessionsRef,
		activeSessionIdRef,
		setActiveSessionId,
		defaultSaveToHistory,
		defaultShowThinking,
	]);

	// Handle a remote Throughput Gauge verb (`maestro-cli throughput-gauge`). Main
	// sends it to the primary window, which owns the live rates; the service
	// calls the same store actions as the hotkey, palette, menu, and popover.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteThroughputGaugeCommand(
			(request, responseChannel) => {
				const reply = (result: ThroughputGaugeCommandResult) =>
					window.maestro.process.sendRemoteThroughputGaugeCommandResponse(responseChannel, result);
				runRemoteThroughputGaugeCommand(request).then(reply, (error: unknown) => {
					// Expected failures (feature off, bad patch, disk refused the write)
					// come back as a result; a rejection is a defect, so Sentry sees it.
					logger.error('[useRemoteIntegration] Throughput Gauge command failed', undefined, error);
					captureException(error, {
						extra: { context: 'remoteThroughputGaugeCommand', action: request.action },
					});
					reply({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote open file tab from web/CLI interface
	// Dispatches a CustomEvent for App.tsx to handle (avoids hook ordering issues)
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteOpenFileTab(
			(
				sessionId: string,
				filePath: string,
				options: { background: boolean; switchToAgent: boolean; mediaMode: MediaOpenMode }
			) => {
				window.dispatchEvent(
					new CustomEvent('maestro:openFileTab', {
						detail: {
							sessionId,
							filePath,
							background: options.background,
							switchToAgent: options.switchToAgent,
							mediaMode: options.mediaMode,
						},
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	useEffect(() => startNotificationHistorySync(), []);
	useEffect(
		() =>
			window.maestro.notification.onActivateAction?.((action) => {
				return dispatchToastClickAction(action, {
					onSessionClick: (sessionId, tabId) => jumpToAgent(sessionId, { tabId }),
				});
			}),
		[]
	);

	useEffect(
		() => window.maestro.process.onRemoteNotificationInbox?.(performNotificationInboxAction),
		[]
	);

	// Handle a remote request to open a modal / dashboard (`maestro-cli open`).
	// The main process has already validated the surface, tab, group and agent
	// scope, so this is a straight hand-off to the shared opener.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteOpenModal((params) => {
			openUiSurface(params);
		});
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle a remote request to graph a set of documents (`maestro-cli
	// open-graph`). Paths arrive absolute; the graph addresses files relative to
	// its own root, so they are relativized against the target agent here rather
	// than in the main process, which does not know which root the view uses.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteOpenDocumentGraph((params) => {
			const session = useSessionStore
				.getState()
				.sessions.find((s: Session) => s.id === params.sessionId);
			const root = session?.projectRoot || session?.cwd || '';
			const relative = (absolutePath: string): string => {
				if (!root) return absolutePath;
				if (absolutePath === root) return '';
				const prefix = root.endsWith('/') ? root : `${root}/`;
				return absolutePath.startsWith(prefix) ? absolutePath.slice(prefix.length) : absolutePath;
			};

			// Focusing the agent first: the graph is a full-window view on ONE
			// agent, so rendering it under a different agent than the one the user
			// is looking at would put it somewhere they cannot see.
			if (session) setActiveSessionId(params.sessionId);

			useFileExplorerStore.getState().openGraphScope({
				files: params.files?.length ? params.files.map(relative) : undefined,
				directory: params.directory !== undefined ? relative(params.directory) : undefined,
				focusPath: params.focusPath ? relative(params.focusPath) : undefined,
			});
		});
		return () => {
			unsubscribe();
		};
	}, [setActiveSessionId]);

	// Handle remote refresh file tree from web/CLI interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteRefreshFileTree((sessionId: string) => {
			requestFileTreeRefresh(sessionId);
		});
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote toast notifications from CLI/web interface.
	// Resolves the agent (if provided) so the toast carries project/tab metadata,
	// enabling click-to-jump behavior.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteNotifyToast((params) => {
			const {
				title,
				message,
				color,
				duration,
				dismissible,
				sessionId,
				sourceAgent,
				tabId: explicitTabId,
				actionUrl,
				actionLabel,
				clickAction,
			} = params;
			// Resolve agent metadata for the header strip. Only stamp a tab on
			// the toast when the caller explicitly passed one - otherwise the
			// agent's currently-focused tab would leak onto every agent-scoped
			// toast (e.g. cron-fired notifications), which is misleading.
			// An explicit `sourceAgent` label wins over the store-resolved name:
			// it's store-independent, so cron/watchdog toasts always show who
			// fired them even when that agent isn't loaded in the Left Bar.
			let project: string | undefined = sourceAgent;
			let tabId: string | undefined = explicitTabId;
			let tabName: string | undefined;
			if (sessionId) {
				const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
				if (!project) project = session?.name;
				if (explicitTabId) {
					const targetTab = session?.aiTabs?.find((t) => t.id === explicitTabId);
					if (targetTab) {
						tabId = targetTab.id;
						tabName = targetTab.name ?? undefined;
					}
				}
			}
			notifyToast({
				color,
				title,
				message,
				duration,
				dismissible,
				sessionId,
				tabId,
				tabName,
				project,
				actionUrl,
				actionLabel,
				clickAction,
			});
		});
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote center-flash notifications from CLI/web interface.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteNotifyCenterFlash((params) => {
			notifyCenterFlash({
				message: params.message,
				detail: params.detail,
				color: params.color,
				duration: params.duration,
			});
		});
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote cadenza-view operations (open/update/close) from CLI/web interface.
	useEffect(() => {
		// Guard: on a dev hot-restart the renderer can mount before the rebuilt
		// preload exposes newer bridge methods. Degrade gracefully instead of
		// crashing the whole app into the error boundary.
		const proc = window.maestro?.process;
		if (typeof proc?.onRemoteCadenza !== 'function') return;
		const unsubscribe = proc.onRemoteCadenza((params) => {
			applyCadenzaPayload(params);
		});
		// Flash a cadenza when a chat chip points at it. Main routes the flash here
		// only in the in-app fallback case (no HUD window); normally it goes to the HUD.
		const unsubscribeFlash = proc.onRemoteCadenzaFlash?.((id) => {
			useCadenzaStore.getState().flashItem(id);
		});
		return () => {
			unsubscribe();
			unsubscribeFlash?.();
		};
	}, []);

	// Handle remote movement operations and Concerto progress reports from CLI/web.
	useEffect(() => {
		// Guard: on a dev hot-restart the renderer can mount before the rebuilt
		// preload exposes newer bridge methods. Degrade gracefully instead of
		// crashing the whole app into the error boundary.
		const proc = window.maestro?.process;
		if (typeof proc?.onRemoteMovement !== 'function') return;
		const unsubscribe = proc.onRemoteMovement((params, responseChannel) => {
			const reply = (applied: boolean) => {
				if (responseChannel) proc.sendMovementAppliedResponse?.(responseChannel, applied);
			};
			if (params.op === 'progress') {
				if (!params.id || !params.phase || !params.title) {
					reply(false);
					return;
				}
				recordConcertoCreationActivity(
					params.id,
					params.phase,
					params.revision,
					params.title,
					params.step,
					params.steps,
					params.notes
				);
				reply(true);
				return;
			}
			try {
				flushSync(() => applyMovementPayload(params));
			} catch {
				reply(false);
				return;
			}
			if (params.op === 'clear') {
				useConcertoCreationActivityStore.getState().clear();
			} else if (params.op === 'remove' && params.id) {
				useConcertoCreationActivityStore.getState().clearMovement(params.id);
			} else if (params.id) {
				let phase: ConcertoCreationPhase = 'refining';
				if (params.op === 'begin' || params.op === 'add') phase = 'composing';
				else if (
					useMovementStore.getState().items.find((movement) => movement.id === params.id)?.preparing
				) {
					phase = 'composing';
				} else if (
					params.op === 'move' ||
					(params.body === undefined && params.title === undefined && params.viewType === undefined)
				) {
					phase = 'arranging';
				}
				recordConcertoCreationActivity(params.id, phase, params.revision);
			}
			if (params.id && params.revision !== undefined) {
				void waitForConcertoDesignerFrameReady('movement', params.id, 3500, params.revision)
					.then(reply)
					.catch(() => reply(false));
				return;
			}
			reply(true);
		});
		return () => {
			unsubscribe();
		};
	}, []);

	// Answer `movement state` reads: the main process sends a request with a
	// response channel; reply with the current movement snapshot (items + size).
	useEffect(() => {
		const proc = window.maestro?.process;
		if (typeof proc?.onRequestMovementState !== 'function') return;
		const unsubscribe = proc.onRequestMovementState((responseChannel: string) => {
			proc.sendMovementStateResponse?.(responseChannel, getMovementSnapshot());
		});
		return () => unsubscribe();
	}, []);

	// Designer feedback for HTML Movements: report the live iframe crop and
	// diagnostics so main can capture exactly what the user sees.
	useEffect(() => {
		const proc = window.maestro?.process;
		if (typeof proc?.onRequestMovementDesignerInspection !== 'function') return;
		const unsubscribe = proc.onRequestMovementDesignerInspection(
			(id, expectedRevision, responseChannel) => {
				// Screenshot inspection preserves the user's stage and minimization choices.
				const item = useMovementStore.getState().items.find((candidate) => candidate.id === id);
				if (!isConcertoStageOpen() || !item || item.minimized) {
					proc.sendMovementDesignerInspectionResponse?.(responseChannel, null);
					return;
				}
				// Inspection is read-only for the iframe, but the requested panel must be
				// visible above overlapping peers for Chromium's compositor crop to show it.
				flushSync(() => useMovementStore.getState().surfaceItem(id));
				recordConcertoCreationActivity(id, 'reviewing', expectedRevision);
				void waitForMovementInspectionPaint()
					.then(() => getConcertoDesignerFrameSnapshot('movement', id, undefined, expectedRevision))
					.then((snapshot) =>
						proc.sendMovementDesignerInspectionResponse?.(responseChannel, snapshot)
					)
					.catch(() => proc.sendMovementDesignerInspectionResponse?.(responseChannel, null));
			}
		);
		return () => unsubscribe();
	}, []);

	// Selector-scoped click/type actions stay inside the sandboxed mockup and
	// let an agent verify interactive states before taking another screenshot.
	useEffect(() => {
		const proc = window.maestro?.process;
		if (typeof proc?.onRequestMovementDesignerInteraction !== 'function') return;
		const unsubscribe = proc.onRequestMovementDesignerInteraction(
			(id, action, expectedRevision, responseChannel) => {
				recordConcertoCreationActivity(id, 'testing', expectedRevision);
				void interactWithConcertoDesignerFrame('movement', id, action, undefined, expectedRevision)
					.then((result) => proc.sendMovementDesignerInteractionResponse?.(responseChannel, result))
					.catch((error) =>
						proc.sendMovementDesignerInteractionResponse?.(responseChannel, {
							ok: false,
							action: action.kind,
							selector: action.selector,
							message: error instanceof Error ? error.message : String(error),
						})
					);
			}
		);
		return () => unsubscribe();
	}, []);

	// Handle remote open browser tab from CLI/web interface.
	// responseChannel is forwarded so the App-level listener can ack the
	// CLI once the browser tab actually exists.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteOpenBrowserTab(
			(
				sessionId: string,
				url: string,
				responseChannel: string,
				options: { background?: boolean }
			) => {
				window.dispatchEvent(
					new CustomEvent('maestro:openBrowserTab', {
						detail: { sessionId, url, responseChannel, background: options?.background === true },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote close browser tab from CLI/web interface. The owning agent
	// is resolved by tab id in the App-level listener, so the caller only needs
	// the id handed back by open-browser.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteCloseBrowserTab(
			(tabId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:closeBrowserTab', {
						detail: { tabId, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote open terminal tab from CLI/web interface.
	// responseChannel is forwarded so the App-level listener can ack the
	// CLI once the terminal tab actually exists.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteOpenTerminalTab(
			(
				sessionId: string,
				config: {
					cwd?: string;
					shell?: string;
					name?: string | null;
					command?: string;
					inputRequired?: boolean;
				},
				responseChannel: string,
				options: { background?: boolean }
			) => {
				window.dispatchEvent(
					new CustomEvent('maestro:openTerminalTab', {
						detail: {
							sessionId,
							config,
							responseChannel,
							background: options?.background === true,
						},
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote writes into an existing terminal tab from CLI/web interface.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteWriteTerminalTab(
			(sessionId: string, payload: { tabRef?: string; data: string }, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:writeTerminalTab', {
						detail: { sessionId, ...payload, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote terminal tab listing from CLI/web interface.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteListTerminalTabs(
			(sessionId: string | undefined, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:listTerminalTabs', {
						detail: { sessionId, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote refresh auto-run docs from web/CLI interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteRefreshAutoRunDocs(
			(sessionId: string, background?: boolean) => {
				window.dispatchEvent(
					new CustomEvent('maestro:refreshAutoRunDocs', {
						detail: { sessionId, background },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote configure auto-run from CLI/web interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteConfigureAutoRun(
			(sessionId: string, config: any, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:configureAutoRun', {
						detail: { sessionId, config, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle a remote Goal-Driven Auto Run launch (`goal-run --visible`) from the CLI
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteLaunchGoalRun(
			(
				sessionId: string,
				config: {
					goal: string;
					exitCriteria?: string;
					maxIterations?: number | null;
					model?: string;
					effort?: string;
					runOn?: import('../../../shared/local-models/run-on').RunOnTarget;
				},
				responseChannel: string
			) => {
				window.dispatchEvent(
					new CustomEvent('maestro:launchGoalRun', {
						detail: { sessionId, config, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote create-worktree-agent from the CLI. Creates a new agent in a
	// git worktree branched off a parent agent, without an Auto Run playbook.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteCreateWorktreeSession(
			(parentSessionId: string, config: any, responseChannel: string, background?: boolean) => {
				window.dispatchEvent(
					new CustomEvent('maestro:createWorktreeSession', {
						detail: { parentSessionId, config, responseChannel, background },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote set Auto Run folder from web interface - repoints a session
	// at a different `.maestro/` folder, mirroring desktop's `dialog.selectFolder`
	// + `handleAutoRunFolderSelected` flow.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteSetAutoRunFolder(
			(sessionId: string, folderPath: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:setAutoRunFolder', {
						detail: { sessionId, folderPath, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote get auto-run docs from web interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteGetAutoRunDocs(
			(sessionId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:getAutoRunDocs', {
						detail: { sessionId, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote get auto-run doc content from web interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteGetAutoRunDocContent(
			(sessionId: string, filename: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:getAutoRunDocContent', {
						detail: { sessionId, filename, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote save auto-run doc from web interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteSaveAutoRunDoc(
			(sessionId: string, filename: string, content: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:saveAutoRunDoc', {
						detail: { sessionId, filename, content, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote stop auto-run from web interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteStopAutoRun((sessionId: string) => {
			window.dispatchEvent(
				new CustomEvent('maestro:stopAutoRun', {
					detail: { sessionId },
				})
			);
		});
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle a remote review verb: `maestro-cli diff-review` (Git Diff viewer)
	// or `maestro-cli file-review` (File Preview line comments, which name a
	// `file`). The pending comments are this renderer's state (the views draw
	// them), so every verb is answered here, through the same service the
	// views' Send Review and Edit in Composer buttons call.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteDiffReviewCommand(
			(request, responseChannel) => {
				const reply = (result: DiffReviewCommandResult) =>
					window.maestro.process.sendRemoteDiffReviewCommandResponse(responseChannel, result);
				const { file } = request;
				(file
					? runRemoteFileReviewCommand({ ...request, file })
					: runRemoteDiffReviewCommand(request)
				)
					.then(reply)
					.catch((error) => {
						logger.error('[useRemoteIntegration] Review command failed', undefined, error);
						reply({
							success: false,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle a remote Design Mode chip verb (`maestro-cli browser-picks`): list
	// the chips waiting in an agent's composer, or take one off. The chips are
	// this renderer's state (the composer draws them), so the service answers
	// from the live store, through the same remover the chip's X calls. The
	// preload sends the answer back, a throw included.
	useEffect(
		() => window.maestro.process.onRemoteDesignPickCommand?.(runRemoteDesignPickCommand),
		[]
	);

	// Handle a remote Auto Run steering verb (`maestro-cli steer-auto-run`). The
	// notes are this renderer's state and its run loop is what reads them, so
	// every verb is answered here, through the same service the Thought Stream
	// panel's Steer bar calls.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteAutoRunSteeringCommand(
			(request, responseChannel) => {
				const reply = (result: SteeringCommandResult) =>
					window.maestro.process.sendRemoteAutoRunSteeringCommandResponse(responseChannel, result);
				// A hosted agent's answer comes from its host, so the reply waits for it.
				answerSteeringCommand(request).then(reply, (error: unknown) => {
					logger.error('[useRemoteIntegration] Steering command failed', undefined, error);
					reply({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote reset-tasks from web interface
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteResetAutoRunDocTasks(
			(sessionId: string, filename: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:resetAutoRunDocTasks', {
						detail: { sessionId, filename, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote auto-run error-recovery actions (resume / skip / abort) from web
	useEffect(() => {
		const unsubResume = window.maestro.process.onRemoteResumeAutoRunError(
			(sessionId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:resumeAutoRunError', {
						detail: { sessionId, responseChannel },
					})
				);
			}
		);
		const unsubSkip = window.maestro.process.onRemoteSkipAutoRunDocument(
			(sessionId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:skipAutoRunDocument', {
						detail: { sessionId, responseChannel },
					})
				);
			}
		);
		const unsubAbort = window.maestro.process.onRemoteAbortAutoRunError(
			(sessionId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:abortAutoRunError', {
						detail: { sessionId, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubResume();
			unsubSkip();
			unsubAbort();
		};
	}, []);

	// Handle remote playbook CRUD from web interface (request-response)
	useEffect(() => {
		const unsubList = window.maestro.process.onRemoteListPlaybooks(
			(sessionId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:listPlaybooks', {
						detail: { sessionId, responseChannel },
					})
				);
			}
		);
		const unsubCreate = window.maestro.process.onRemoteCreatePlaybook(
			(sessionId: string, playbook: unknown, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:createPlaybook', {
						detail: { sessionId, playbook, responseChannel },
					})
				);
			}
		);
		const unsubUpdate = window.maestro.process.onRemoteUpdatePlaybook(
			(sessionId: string, playbookId: string, updates: unknown, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:updatePlaybook', {
						detail: { sessionId, playbookId, updates, responseChannel },
					})
				);
			}
		);
		const unsubDelete = window.maestro.process.onRemoteDeletePlaybook(
			(sessionId: string, playbookId: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:deletePlaybook', {
						detail: { sessionId, playbookId, responseChannel },
					})
				);
			}
		);
		return () => {
			unsubList();
			unsubCreate();
			unsubUpdate();
			unsubDelete();
		};
	}, []);

	// Handle remote set setting from the web interface and the CLI bridge
	// (`maestro-cli set-theme`, `gloss`, `encore`, `theme import`, ...).
	// Uses the existing settings infrastructure via window.maestro.settings.set().
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteSetSetting(
			async (key: string, value: unknown, responseChannel: string) => {
				try {
					await window.maestro.settings.set(key, value);
					// settings.set() only PERSISTS - it does not touch the Zustand
					// store the live UI renders from, so without this the app kept
					// showing the old value until the next launch (a CLI theme
					// switch reported success and changed nothing on screen). The
					// settings file watcher cannot cover this either: the write
					// came from the renderer, so it is deliberately suppressed
					// there as an internal write. Re-reading is cheap here and
					// reuses the one mapping table that knows every setting key;
					// the load already drops any key the user edited mid-flight.
					await loadAllSettings();
					window.maestro.process.sendRemoteSetSettingResponse(responseChannel, true);
				} catch {
					window.maestro.process.sendRemoteSetSettingResponse(responseChannel, false);
				}
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote get git status from web interface
	// Uses existing git IPC infrastructure (window.maestro.git.status + window.maestro.git.branch)
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteGetGitStatus(
			async (sessionId: string, responseChannel: string) => {
				try {
					// Look up the session's cwd
					const session = sessionsRef.current.find((s) => s.id === sessionId);
					if (!session) {
						window.maestro.process.sendRemoteGetGitStatusResponse(responseChannel, {
							branch: '',
							files: [],
							ahead: 0,
							behind: 0,
						});
						return;
					}

					const cwd = session.cwd;

					// Run git status --porcelain and git branch in parallel
					const [statusResult, branchResult] = await Promise.all([
						window.maestro.git.status(cwd),
						window.maestro.git.branch(cwd),
					]);

					// Parse status output
					const statusLines = (statusResult.stdout || '')
						.replace(/\s+$/, '')
						.split('\n')
						.filter((line: string) => line.length > 0);

					const files = statusLines.map((line: string) => {
						const status = line.substring(0, 2);
						const pathField = line.substring(3);
						const renameParts = pathField.split(' -> ');
						const filePath = renameParts[renameParts.length - 1] || pathField;
						// Staged if index column (first char) is not space or ?
						const staged = status[0] !== ' ' && status[0] !== '?';
						return { path: filePath, status: status.trim(), staged };
					});

					const branch = (branchResult.stdout || '').trim();

					// Get ahead/behind info
					let ahead = 0;
					let behind = 0;
					try {
						const infoResult = await window.maestro.git.info(cwd);
						ahead = infoResult.ahead || 0;
						behind = infoResult.behind || 0;
					} catch {
						// ahead/behind not available, that's fine
					}

					window.maestro.process.sendRemoteGetGitStatusResponse(responseChannel, {
						branch,
						files,
						ahead,
						behind,
					});
				} catch {
					window.maestro.process.sendRemoteGetGitStatusResponse(responseChannel, {
						branch: '',
						files: [],
						ahead: 0,
						behind: 0,
					});
				}
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote get git diff from web interface
	// Uses existing git IPC infrastructure (window.maestro.git.diff)
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteGetGitDiff(
			async (sessionId: string, filePath: string | undefined, responseChannel: string) => {
				try {
					// Look up the session's cwd
					const session = sessionsRef.current.find((s) => s.id === sessionId);
					if (!session) {
						window.maestro.process.sendRemoteGetGitDiffResponse(responseChannel, {
							diff: '',
							files: [],
						});
						return;
					}

					const cwd = session.cwd;
					const diffResult = await window.maestro.git.diff(cwd, filePath);
					const diff = diffResult.stdout || '';

					// Extract changed file paths from diff output
					const fileMatches = diff.match(/^diff --git a\/.+ b\/(.+)$/gm) || [];
					const files = fileMatches
						.map((line: string) => {
							const match = line.match(/^diff --git a\/.+ b\/(.+)$/);
							return match ? match[1] : '';
						})
						.filter(Boolean);

					window.maestro.process.sendRemoteGetGitDiffResponse(responseChannel, {
						diff,
						files,
					});
				} catch {
					window.maestro.process.sendRemoteGetGitDiffResponse(responseChannel, {
						diff: '',
						files: [],
					});
				}
			}
		);
		return () => {
			unsubscribe();
		};
	}, []);

	// Handle remote session/group management from web interface
	// These dispatch CustomEvents for App.tsx to handle via existing session/group management hooks
	useEffect(() => {
		const unsubscribeCreateSession = window.maestro.process.onRemoteCreateSession(
			(
				name: string,
				toolType: string,
				cwd: string,
				groupId: string | undefined,
				config: Record<string, unknown> | undefined,
				responseChannel: string,
				background?: boolean
			) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteCreateSession', {
						detail: { name, toolType, cwd, groupId, config, responseChannel, background },
					})
				);
			}
		);

		const unsubscribeDeleteSession = window.maestro.process.onRemoteDeleteSession(
			(sessionId: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteDeleteSession', {
						detail: { sessionId },
					})
				);
			}
		);

		const unsubscribeRenameSession = window.maestro.process.onRemoteRenameSession(
			(sessionId: string, newName: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteRenameSession', {
						detail: { sessionId, newName, responseChannel },
					})
				);
			}
		);

		const unsubscribeUpdateSessionCwd = window.maestro.process.onRemoteUpdateSessionCwd(
			(sessionId: string, newCwd: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteUpdateSessionCwd', {
						detail: { sessionId, newCwd, responseChannel },
					})
				);
			}
		);

		const unsubscribeUpdateSessionSsh = window.maestro.process.onRemoteUpdateSessionSsh(
			(sessionId: string, sshPatch: Record<string, unknown>, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteUpdateSessionSsh', {
						detail: { sessionId, sshPatch, responseChannel },
					})
				);
			}
		);

		const unsubscribeUpdateSessionConfig = window.maestro.process.onRemoteUpdateSessionConfig(
			(sessionId: string, configPatch: Record<string, unknown>, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteUpdateSessionConfig', {
						detail: { sessionId, configPatch, responseChannel },
					})
				);
			}
		);

		const unsubscribeCreateGroup = window.maestro.process.onRemoteCreateGroup(
			(
				name: string,
				emoji: string | undefined,
				parentGroupId: string | undefined,
				appearance: GroupAppearance,
				responseChannel: string
			) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteCreateGroup', {
						detail: { name, emoji, parentGroupId, appearance, responseChannel },
					})
				);
			}
		);

		const unsubscribeUpdateGroup = window.maestro.process.onRemoteUpdateGroup(
			(groupId: string, update: GroupUpdateRequest, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteUpdateGroup', {
						detail: { groupId, update, responseChannel },
					})
				);
			}
		);

		const unsubscribeUpdateGroupSettings = window.maestro.process.onRemoteUpdateGroupSettings(
			(groupId, request, responseChannel) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteUpdateGroupSettings', {
						detail: { groupId, request, responseChannel },
					})
				);
			}
		);

		const unsubscribeRenameGroup = window.maestro.process.onRemoteRenameGroup(
			(groupId: string, name: string, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteRenameGroup', {
						detail: { groupId, name, responseChannel },
					})
				);
			}
		);

		const unsubscribeDeleteGroup = window.maestro.process.onRemoteDeleteGroup((groupId: string) => {
			window.dispatchEvent(
				new CustomEvent('maestro:remoteDeleteGroup', {
					detail: { groupId },
				})
			);
		});

		const unsubscribeMoveSessionToGroup = window.maestro.process.onRemoteMoveSessionToGroup(
			(sessionId: string, groupId: string | null, responseChannel: string) => {
				window.dispatchEvent(
					new CustomEvent('maestro:remoteMoveSessionToGroup', {
						detail: { sessionId, groupId, responseChannel },
					})
				);
			}
		);

		return () => {
			unsubscribeCreateSession();
			unsubscribeDeleteSession();
			unsubscribeRenameSession();
			unsubscribeUpdateSessionCwd();
			unsubscribeUpdateSessionSsh();
			unsubscribeUpdateSessionConfig();
			unsubscribeCreateGroup();
			unsubscribeRenameGroup();
			unsubscribeUpdateGroup();
			unsubscribeUpdateGroupSettings();
			unsubscribeDeleteGroup();
			unsubscribeMoveSessionToGroup();
		};
	}, []);

	// Broadcast tab changes to web clients when tabs, activeTabId, or tab properties change
	// PERFORMANCE FIX: This effect was previously missing its dependency array, causing it to
	// run on EVERY render (including every keystroke). Now it only runs when isLiveMode changes,
	// and uses the sessionsRef to avoid reacting to every session state change.
	// The internal comparison logic ensures broadcasts only happen when actually needed.
	const prevTabsRef = useRef<
		Map<string, { tabCount: number; activeTabId: string; tabsHash: string }>
	>(new Map());

	// Track previous session states for broadcasting state changes to web clients
	// This is separate from tab changes because session state (busy/idle) changes need
	// to be broadcast immediately for proper UI feedback on the web interface
	const prevSessionStatesRef = useRef<Map<string, string>>(new Map());

	// The agent object each tick last hashed. Agents are replaced, never mutated,
	// so an agent that is the same object as last tick has the same tabs and the
	// same hash, and the tick can skip it. A Nov 2026 field trace measured this
	// loop as the window's single largest JS cost (~1.2s of every minute in Live
	// mode) on a branch whose hash projects each tab's provider: every tab of
	// every agent, twice a second, for agents that had not changed.
	const prevHashedSessionsRef = useRef<Map<string, Session>>(new Map());

	// Only set up the interval when live mode is active
	useEffect(() => {
		// Skip entirely if not in live mode - no web clients to broadcast to
		if (!isLiveMode) return;
		const stopSelectionSync = startDesktopAiTabSelectionSync();
		const previousTabs = prevTabsRef.current;
		const previousStates = prevSessionStatesRef.current;
		const previousHashed = prevHashedSessionsRef.current;

		// Use an interval to periodically check for changes instead of running on every render
		// This dramatically reduces CPU usage during normal typing
		const intervalId = setInterval(() => {
			const sessions = sessionsRef.current;
			const sessionIds = new Set(sessions.map((session) => session.id));
			for (const cache of [previousTabs, previousStates, previousHashed]) {
				for (const sessionId of cache.keys()) {
					if (!sessionIds.has(sessionId)) cache.delete(sessionId);
				}
			}
			pruneDesktopAiTabSelections(sessionIds);

			sessions.forEach((session) => {
				// Broadcast session state changes (busy/idle) to web clients
				// This bypasses the debounced persistence which resets state to 'idle' before saving
				const prevState = prevSessionStatesRef.current.get(session.id);
				if (prevState !== session.state) {
					const sentState = session.state;
					prevSessionStatesRef.current.set(session.id, sentState);
					void Promise.resolve(
						window.maestro.web.broadcastSessionState(session.id, sentState, {
							name: session.name,
							toolType: session.toolType,
							inputMode: session.inputMode,
							cwd: session.cwd,
						})
					).catch((error) => {
						if (prevSessionStatesRef.current.get(session.id) === sentState) {
							prevSessionStatesRef.current.delete(session.id);
						}
						if (!isExpectedBridgeError(error)) {
							captureException(error, {
								extra: { operation: 'web:broadcastSessionState', sessionId: session.id },
							});
						}
					});
				}

				const activeTabChanged = consumeDesktopAiTabSelection(
					session.id,
					session.activeTabId || session.aiTabs?.[0]?.id || ''
				);

				// Unchanged since the last tick: nothing the hash reads can differ.
				if (!activeTabChanged && previousHashed.get(session.id) === session) return;
				previousHashed.set(session.id, session);

				// An empty aiTabs array is a valid state and still has to be broadcast,
				// otherwise remote clients keep rendering tabs the user already closed.
				if (!session.aiTabs) return;

				// Create a hash of tab properties that should trigger a broadcast when changed
				const tabsHash = session.aiTabs
					.map(
						(t) =>
							`${t.id}:${t.name || ''}:${t.starred}:${t.state}:${t.hasUnread ?? false}:${canonicalJson(inspectTabProvider(t, session))}`
					)
					.join('|');

				const prev = prevTabsRef.current.get(session.id);
				const current = {
					tabCount: session.aiTabs.length,
					activeTabId: session.activeTabId || session.aiTabs[0]?.id || '',
					tabsHash,
				};
				// Check if anything changed
				if (
					!prev ||
					prev.tabCount !== current.tabCount ||
					prev.activeTabId !== current.activeTabId ||
					prev.tabsHash !== current.tabsHash ||
					activeTabChanged
				) {
					broadcastTabInventory(session, activeTabChanged);

					prevTabsRef.current.set(session.id, current);
				}
			});
		}, 500); // Check every 500ms - fast enough for good UX, slow enough to not impact typing

		return () => {
			clearInterval(intervalId);
			previousTabs.clear();
			previousStates.clear();
			previousHashed.clear();
			stopSelectionSync();
		};
	}, [isLiveMode, sessionsRef]);

	// Handle remote trigger Cue subscription requests (from web/CLI clients)
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteTriggerCueSubscription(
			async (
				subscriptionName: string,
				prompt: string | undefined,
				responseChannel: string,
				sourceAgentId?: string
			) => {
				try {
					const result = await cueService.triggerSubscription(
						subscriptionName,
						prompt,
						sourceAgentId
					);
					window.maestro.process.sendRemoteTriggerCueSubscriptionResponse(responseChannel, result);
				} catch (error) {
					console.error('[Remote Cue Trigger] Failed:', subscriptionName, error);
					logger.error('[Remote Cue Trigger] Failed:', undefined, [subscriptionName, error]);
					// Never send the raw prompt to telemetry - remote-triggered
					// Cue prompts can carry user-authored content with PII or
					// secrets. Send length/presence so we can correlate failures
					// against payload size without leaking the body.
					captureException(error, {
						extra: {
							context: 'remoteTriggerCueSubscription',
							subscriptionName,
							responseChannel,
							promptLength: prompt?.length ?? 0,
							promptProvided: prompt !== undefined,
						},
					});
					window.maestro.process.sendRemoteTriggerCueSubscriptionResponse(responseChannel, false);
				}
			}
		);
		return unsubscribe;
	}, []);

	// Handle remote create-gist requests (from CLI / web clients).
	// Gathers every AI tab's transcript for the session, formats it the same
	// way the desktop "Publish Gist" flow does, and shells out to `gh gist
	// create` via the existing git IPC handler.
	useEffect(() => {
		const unsubscribe = window.maestro.process.onRemoteCreateGist(
			async (
				sessionId: string,
				description: string,
				isPublic: boolean,
				agentSessionId: string | undefined,
				allowSecrets: boolean,
				responseChannel: string
			) => {
				try {
					const session = sessionsRef.current.find((s) => s.id === sessionId);
					if (!session) {
						window.maestro.process.sendRemoteCreateGistResponse(responseChannel, {
							success: false,
							error: `Session not found: ${sessionId}`,
						});
						return;
					}

					let content: string;
					if (agentSessionId) {
						// Narrowed to one provider session: publish exactly that
						// conversation, never a fallback to the agent's tabs. A caller
						// that named a session and got a different one published has
						// leaked it - gists are readable by anyone with the URL.
						const result = await buildSessionGistBody(session, agentSessionId);
						if ('error' in result) {
							window.maestro.process.sendRemoteCreateGistResponse(responseChannel, {
								success: false,
								error: result.error,
							});
							return;
						}
						content = `# ${session.name}\n\n_Session \`${agentSessionId}\`_\n\n${result.body}\n`;
					} else {
						const sections: string[] = [];
						for (const tab of session.aiTabs) {
							const body = formatLogsForClipboard(tab.logs);
							if (!body) continue;
							const header = tab.name || tab.id.slice(0, 8);
							sections.push(`## Tab: ${header}\n\n${body}`);
						}

						if (sections.length === 0) {
							window.maestro.process.sendRemoteCreateGistResponse(responseChannel, {
								success: false,
								error: 'Session has no conversation history to publish',
							});
							return;
						}

						content = `# ${session.name}\n\n${sections.join('\n\n---\n\n')}\n`;
					}

					const safeName =
						(session.name || 'session').replace(/[^a-zA-Z0-9]/g, '_').slice(0, 60) || 'session';
					// Session ids are provider-issued, so scrub them the same way as the
					// agent name before they become a gist filename.
					const safeSessionId = agentSessionId?.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 8);
					const filename = safeSessionId
						? `${safeName}_${safeSessionId}_context.md`
						: `${safeName}_context.md`;

					// No dialog on this path: a refusal from the secret screen goes
					// back to the caller with its masked findings, and only an
					// explicit `--allow-secrets` publishes past it.
					const result = await window.maestro.git.createGist(
						filename,
						content,
						description,
						isPublic,
						undefined,
						{ allowSecrets }
					);
					window.maestro.process.sendRemoteCreateGistResponse(responseChannel, result);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					// Known recoverable modes (session missing, empty history, `gh`
					// not installed/authenticated) already returned above as
					// structured results. Anything that lands here is unexpected -
					// report to Sentry without the transcript/description/filename,
					// which can carry PII/secrets.
					captureException(error, {
						extra: {
							context: 'remoteCreateGist',
							sessionId,
							isPublic,
							descriptionProvided: Boolean(description),
							agentSessionTargeted: Boolean(agentSessionId),
						},
					});
					window.maestro.process.sendRemoteCreateGistResponse(responseChannel, {
						success: false,
						error: message,
					});
				}
			}
		);
		return unsubscribe;
	}, [sessionsRef]);

	// Group chat requests from the CLI / web client
	useRemoteGroupChat();

	// Register after the remote-operation hooks. Read current initialization
	// state at probe time so a failed session read cannot look like an empty host.
	useEffect(() => {
		if (isWebDesktop()) return;
		return window.maestro.web.onLiteReady(() => {
			const state = useSessionStore.getState();
			return state.initialLoadComplete && state.sessionsReadOk;
		});
	}, []);

	return {};
}

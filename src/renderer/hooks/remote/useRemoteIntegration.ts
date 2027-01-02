import { canonicalJson } from '../../../shared/canonicalJson';
import { inspectTabProvider } from '../../../shared/desktopTabs';
import { memoizeByIdentity } from '../../../shared/memoizeByIdentity';
import { resolveTabProvider } from '../../utils/providerTabSessions';
import { getAgentCommands } from '../../utils/agentCommands';
import { HOST_DID_NOT_TAKE_IT } from '../../../shared/federationCommands';
import { prepareSessionForPersistence } from '../utils/useDebouncedPersistence';
import type { PianolaNewTabControl } from '../../../shared/pianola/pianola-dispatch';
import { dispatchToastClickAction } from '../../services/toastClickActions';
import {
	dismissAgentCover,
	jumpToAgent,
	revealAgentInSidebar,
} from '../../services/agentNavigation';
import { standaloneAiTabIds } from '../../../shared/tabStripMembership';
import { runNavigateCommand } from '../../services/interfaceNavigation';
import { startNotificationHistorySync } from '../../stores/notificationStore';
import { performNotificationInboxAction } from '../../services/notificationInbox';
import { lastLogTimestamp, toSessionHistoryMessages } from '../../../shared/sessionHistoryMessages';
import { getLiveSessionsSnapshot } from '../session/useLiveSessions';
import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { Session, AITab, Theme, ThinkingMode, QueuedItem, CustomAICommand } from '../../types';
import { deriveConsultSubject, type MentionRouting } from '../../../shared/crossAgentContext';
import { buildConsultTabName } from '../../../shared/maestro-lib/agents/consult-prompt';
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
	getValidTabSelection,
	reopenClosedAiTabById,
	hasActiveWizard,
	isAwaitingComeHome,
	moveUnifiedTabToTarget,
	resolveQueuedItemTarget,
	syncAgentStateToTabs,
} from '../../utils/tabHelpers';
import { focusAiTabWithSnooze, type FocusAiTabOutcome } from '../../utils/snoozeHelpers';
import { ownWizardState } from '../../utils/wizardMirror';
import { reconcileTabInventory } from '../../utils/tabHelpers/inventorySync';
import type { AITabData } from '../../../main/web-server/types';
import { holdUnreadMarks } from '../../services/desktopTabEdit';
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
	renameHostedTab,
	renameHostedTabSettled,
	sendHostedTurn,
} from '../../services/hostedTurns';
import { queuedItemHostText } from '../../services/hostedQueuedTurn';
import { hostedTabHoldsLine } from '../../utils/hostedTabLine';
import { tabRunsUserEntry, userEntryAnswered } from '../../../shared/maestro-lib/agents/rules';
import { parseMaestroBuiltinCommand } from '../../../shared/maestroBuiltinCommands';
import { runRemoteSnoozeCommand } from '../../services/snoozeActions';
import {
	reopenHostedClosedEntry,
	runRemoteClosedTabCommand,
} from '../../services/closedTabCommands';
import { runRemoteRecallCommand } from '../../services/recall';
import { runRemoteDeclinedStepCommand } from '../../services/declinedStep';
import { runRemoteAutoDriveFilterCommand } from '../../services/autoDriveFilter';
import { isTranscriptParked, tabHasTranscript } from '../../../shared/parkedTranscript';
import { readTabTranscript } from '../../services/parkedTranscripts';
import { runRemoteMessagePinCommand } from '../../services/messagePins';
import { runRemoteDeleteMessage } from '../../services/messageDeletion';
import { runRemoteSketchCommand } from '../../services/sketchRemoteCommands';
import { useSketchSessionStore } from '../../stores/sketchSessionStore';
import { runRemoteSessionRefresh } from '../../services/ompSessionImporter';
import { runRemoteClearAgentErrors } from '../../services/agentErrors';
import { runRemoteThroughputGaugeCommand } from '../../services/throughputGaugeCommands';
import { answerSteeringCommand } from '../../services/autoRunSteering';
import { programmeStock } from '../../components/AutoRunProgramme/programmeStyle';
import { runRemoteAutoRunProgrammeCommand } from '../../services/autoRunProgramme';
import { runRemoteAchievementCardCommand } from '../../services/achievementShare';
import { attachStationFilesToDraft, runRemoteDraftCommand } from '../../services/draftMessages';
import { runRemoteDiffReviewCommand } from '../../services/diffReview';
import { runRemoteFileReviewCommand } from '../../services/fileReview';
import { runRemoteDesignPickCommand } from '../../services/designModePick';
import type { TabContextOpRequest, TabContextOpResult } from '../../../shared/tabContextOps';
import { TAB_CONTEXT_OP_EVENT, type TabContextOpEventDetail } from '../../services/tabContextOps';
import { runRemoteAccountCommand } from '../../services/agentAccountCommands';
import { runRemoteChatShellCommand } from '../../services/remoteShellCommand';
import { recordAgentDelegation } from '../../services/agentDelegation';
import { requestConsultTabAutoName } from '../../services/tabAutoNaming';
import { persistHandoffRows } from '../../services/handoffRows';
import { requestFileTreeRefresh } from '../../utils/fileTreeRefresh';
import { setTabStarredAndConfirm } from '../../services/tabStar';
import { resolveTurnProvider } from '../../../shared/maestro-lib/agents/providerSwap';
import type { StarTabResult } from '../../../shared/starTab';
import type { ReorderTabResult } from '../../../shared/reorderTab';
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
import { openUiSurfaceAndConfirm } from '../../utils/openUiSurface';
import type { OpenSurfaceResult } from '../../../shared/uiSurfaces';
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
import { isQueueHeldForQuit } from '../../stores/quitWhenIdleStore';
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
	/** Ref to the active theme, for images the CLI asks this window to draw */
	themeRef: React.MutableRefObject<Theme>;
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
const LIVE_SESSION_SYNC_DEBOUNCE_MS = 250;

/** Every agent field `inspectTabProvider()` reads: only these change what a tab reports. */
function agentProviderInputs(session: Session): readonly unknown[] {
	return [
		session.toolType,
		session.customModel,
		session.customEffort,
		session.runOn,
		session.providerOverrides,
	];
}

// All three cached per tab object. A streaming agent is a new object several times a second
// while nearly all of its tabs are not, and agents here hold hundreds of hidden tabs. A CLI
// client that connects also asks for every tab of every agent again.
const inspectTabForWeb = memoizeByIdentity(
	(tab: AITab, session: Session) => inspectTabProvider(tab, session),
	agentProviderInputs
);
const tabSyncSignature = memoizeByIdentity(
	(tab: AITab, session: Session) =>
		`${tab.id}:${tab.name || ''}:${tab.starred}:${tab.state}:${tab.hasUnread ?? false}:${canonicalJson(inspectTabForWeb(tab, session))}`,
	agentProviderInputs
);
const tabInventoryEntry = memoizeByIdentity(
	(tab: AITab, session: Session) => ({
		id: tab.id,
		agentSessionId: tab.agentSessionId,
		...inspectTabForWeb(tab, session),
		name: tab.name,
		starred: tab.starred,
		inputValue: tab.inputValue,
		usageStats: tab.usageStats,
		createdAt: tab.createdAt,
		state: tab.state,
		thinkingStartTime: tab.thinkingStartTime,
		hasUnread: tab.hasUnread,
		hidden: tab.hidden === true,
	}),
	agentProviderInputs
);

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
	const heldTab = session.aiTabs.find((tab) => tab.agentSessionId === agentSessionId);
	if (heldTab) {
		const liveTab = await readTabTranscript(heldTab);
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
function broadcastTabInventory(
	session: Session,
	activeTabChanged = false,
	onNoWebClients?: () => void
): void {
	const tabsForBroadcast = session.aiTabs.map((tab) => tabInventoryEntry(tab, session));
	void Promise.resolve(
		window.maestro.web.broadcastTabsChange(
			session.id,
			tabsForBroadcast,
			session.activeTabId || session.aiTabs[0]?.id || '',
			activeTabChanged
		)
	)
		.then((delivered) => {
			if (delivered === false) onNoWebClients?.();
		})
		.catch((error) => {
			if (!isExpectedBridgeError(error)) {
				captureException(error, {
					extra: { operation: 'web:broadcastTabsChange', sessionId: session.id },
				});
			}
		});
}

type ProcessApi = Window['maestro']['process'];
type Unsubscribe = (() => void) | undefined;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Bind a request/response IPC listener whose final argument is `responseChannel`.
 * Sync handlers reply synchronously; async handlers reply on settlement.
 */
function bindRemoteRpc<Args extends unknown[], Res>(
	subscribe: ((cb: (...args: [...Args, string]) => void) => () => void) | undefined,
	respond: ((responseChannel: string, result: Res) => void) | undefined,
	handler: (...args: Args) => Res | Promise<Res>,
	onError?: (error: unknown, ...args: Args) => Res
): () => void {
	if (typeof subscribe !== 'function') return () => {};
	return subscribe((...allArgs: [...Args, string]) => {
		const responseChannel = allArgs[allArgs.length - 1] as string;
		const args = allArgs.slice(0, -1) as Args;
		const reply = (result: Res) => respond?.(responseChannel, result);
		const fail = (error: unknown) => {
			reply(
				onError ? onError(error, ...args) : ({ success: false, error: errorMessage(error) } as Res)
			);
		};
		try {
			const out = handler(...args);
			if (out instanceof Promise) out.then(reply, fail);
			else reply(out);
		} catch (error) {
			fail(error);
		}
	});
}

function logRpcFailure<Extra extends Record<string, unknown>>(
	label: string,
	extra?: Extra
): (error: unknown) => { success: false; error: string } & Extra {
	return (error: unknown) => {
		logger.error(`[useRemoteIntegration] ${label}`, undefined, error);
		return { success: false, ...extra, error: errorMessage(error) } as {
			success: false;
			error: string;
		} & Extra;
	};
}

type ProcessBridgeKey = {
	[K in keyof ProcessApi]: NonNullable<ProcessApi[K]> extends (cb: infer Cb) => () => void
		? Cb extends (...args: infer _Args) => void
			? K
			: never
		: never;
}[keyof ProcessApi];

type ProcessBridgeArgs<K extends ProcessBridgeKey> =
	NonNullable<ProcessApi[K]> extends (cb: infer Cb) => () => void
		? Cb extends (...args: infer Args) => void
			? Args
			: never
		: never;

function ipcEventBridge<K extends ProcessBridgeKey>(
	method: K,
	event: string,
	detail: (...args: ProcessBridgeArgs<K>) => Record<string, unknown>
): (proc: ProcessApi) => () => void {
	return (proc) => {
		const subscribe = proc[method] as unknown as
			| ((cb: (...args: ProcessBridgeArgs<K>) => void) => () => void)
			| undefined;
		if (typeof subscribe !== 'function') return () => {};
		return subscribe.call(proc, (...args: ProcessBridgeArgs<K>) => {
			window.dispatchEvent(new CustomEvent(event, { detail: detail(...args) }));
		});
	};
}

const IPC_EVENT_BRIDGES: Array<(proc: ProcessApi) => () => void> = [
	ipcEventBridge('onRemoteOpenFileTab', 'maestro:openFileTab', (sessionId, filePath, options) => ({
		sessionId,
		filePath,
		background: options.background,
		switchToAgent: options.switchToAgent,
		mediaMode: options.mediaMode,
		heading: options.heading,
		...(options.documentChat ? { documentChat: 'text' as const } : {}),
	})),
	ipcEventBridge(
		'onRemoteOpenBrowserTab',
		'maestro:openBrowserTab',
		(sessionId, url, responseChannel, options) => ({
			sessionId,
			url,
			responseChannel,
			background: options?.background === true,
		})
	),
	ipcEventBridge(
		'onRemoteCloseBrowserTab',
		'maestro:closeBrowserTab',
		(tabId, responseChannel) => ({
			tabId,
			responseChannel,
		})
	),
	ipcEventBridge(
		'onRemoteOpenTerminalTab',
		'maestro:openTerminalTab',
		(sessionId, config, responseChannel, options) => ({
			sessionId,
			config,
			responseChannel,
			background: options?.background === true,
		})
	),
	ipcEventBridge(
		'onRemoteWriteTerminalTab',
		'maestro:writeTerminalTab',
		(sessionId, payload, responseChannel) => ({ sessionId, ...payload, responseChannel })
	),
	ipcEventBridge(
		'onRemoteListTerminalTabs',
		'maestro:listTerminalTabs',
		(sessionId, responseChannel) => ({ sessionId, responseChannel })
	),
	ipcEventBridge(
		'onRemoteRefreshAutoRunDocs',
		'maestro:refreshAutoRunDocs',
		(sessionId, background) => ({ sessionId, background })
	),
	ipcEventBridge(
		'onRemoteConfigureAutoRun',
		'maestro:configureAutoRun',
		(sessionId, config, responseChannel) => ({ sessionId, config, responseChannel })
	),
	ipcEventBridge(
		'onRemoteLaunchGoalRun',
		'maestro:launchGoalRun',
		(sessionId, config, responseChannel) => ({ sessionId, config, responseChannel })
	),
	ipcEventBridge(
		'onRemoteCreateWorktreeSession',
		'maestro:createWorktreeSession',
		(parentSessionId, config, responseChannel, background) => ({
			parentSessionId,
			config,
			responseChannel,
			background,
		})
	),
	ipcEventBridge(
		'onRemoteSetAutoRunFolder',
		'maestro:setAutoRunFolder',
		(sessionId, folderPath, responseChannel) => ({ sessionId, folderPath, responseChannel })
	),
	ipcEventBridge(
		'onRemoteGetAutoRunDocs',
		'maestro:getAutoRunDocs',
		(sessionId, responseChannel) => ({ sessionId, responseChannel })
	),
	ipcEventBridge(
		'onRemoteGetAutoRunDocContent',
		'maestro:getAutoRunDocContent',
		(sessionId, filename, responseChannel) => ({ sessionId, filename, responseChannel })
	),
	ipcEventBridge(
		'onRemoteSaveAutoRunDoc',
		'maestro:saveAutoRunDoc',
		(sessionId, filename, content, responseChannel) => ({
			sessionId,
			filename,
			content,
			responseChannel,
		})
	),
	ipcEventBridge('onRemoteStopAutoRun', 'maestro:stopAutoRun', (sessionId) => ({ sessionId })),
	ipcEventBridge(
		'onRemoteResetAutoRunDocTasks',
		'maestro:resetAutoRunDocTasks',
		(sessionId, filename, responseChannel) => ({ sessionId, filename, responseChannel })
	),
	ipcEventBridge(
		'onRemoteResumeAutoRunError',
		'maestro:resumeAutoRunError',
		(sessionId, responseChannel) => ({ sessionId, responseChannel })
	),
	ipcEventBridge(
		'onRemoteSkipAutoRunDocument',
		'maestro:skipAutoRunDocument',
		(sessionId, responseChannel) => ({ sessionId, responseChannel })
	),
	ipcEventBridge(
		'onRemoteAbortAutoRunError',
		'maestro:abortAutoRunError',
		(sessionId, responseChannel) => ({ sessionId, responseChannel })
	),
	ipcEventBridge(
		'onRemoteListPlaybooks',
		'maestro:listPlaybooks',
		(sessionId, responseChannel) => ({
			sessionId,
			responseChannel,
		})
	),
	ipcEventBridge(
		'onRemoteCreatePlaybook',
		'maestro:createPlaybook',
		(sessionId, playbook, responseChannel) => ({ sessionId, playbook, responseChannel })
	),
	ipcEventBridge(
		'onRemoteUpdatePlaybook',
		'maestro:updatePlaybook',
		(sessionId, playbookId, updates, responseChannel) => ({
			sessionId,
			playbookId,
			updates,
			responseChannel,
		})
	),
	ipcEventBridge(
		'onRemoteDeletePlaybook',
		'maestro:deletePlaybook',
		(sessionId, playbookId, responseChannel) => ({ sessionId, playbookId, responseChannel })
	),
	ipcEventBridge(
		'onRemoteCreateSession',
		'maestro:remoteCreateSession',
		(name, toolType, cwd, groupId, config, responseChannel, background) => ({
			name,
			toolType,
			cwd,
			groupId,
			config,
			responseChannel,
			background,
		})
	),
	ipcEventBridge('onRemoteDeleteSession', 'maestro:remoteDeleteSession', (sessionId) => ({
		sessionId,
	})),
	ipcEventBridge(
		'onRemoteRenameSession',
		'maestro:remoteRenameSession',
		(sessionId, newName, responseChannel) => ({ sessionId, newName, responseChannel })
	),
	ipcEventBridge(
		'onRemoteUpdateSessionCwd',
		'maestro:remoteUpdateSessionCwd',
		(sessionId, newCwd, responseChannel) => ({ sessionId, newCwd, responseChannel })
	),
	ipcEventBridge(
		'onRemoteUpdateSessionSsh',
		'maestro:remoteUpdateSessionSsh',
		(sessionId, sshPatch, responseChannel) => ({ sessionId, sshPatch, responseChannel })
	),
	ipcEventBridge(
		'onRemoteUpdateSessionConfig',
		'maestro:remoteUpdateSessionConfig',
		(sessionId, configPatch, responseChannel) => ({ sessionId, configPatch, responseChannel })
	),
	ipcEventBridge(
		'onRemoteCreateGroup',
		'maestro:remoteCreateGroup',
		(name, emoji, parentGroupId, appearance, responseChannel) => ({
			name,
			emoji,
			parentGroupId,
			appearance,
			responseChannel,
		})
	),
	ipcEventBridge(
		'onRemoteUpdateGroup',
		'maestro:remoteUpdateGroup',
		(groupId, update, responseChannel) => ({ groupId, update, responseChannel })
	),
	ipcEventBridge(
		'onRemoteUpdateGroupSettings',
		'maestro:remoteUpdateGroupSettings',
		(groupId, request, responseChannel) => ({ groupId, request, responseChannel })
	),
	ipcEventBridge(
		'onRemoteRenameGroup',
		'maestro:remoteRenameGroup',
		(groupId, name, responseChannel) => ({ groupId, name, responseChannel })
	),
	ipcEventBridge('onRemoteDeleteGroup', 'maestro:remoteDeleteGroup', (groupId) => ({ groupId })),
	ipcEventBridge(
		'onRemoteMoveSessionToGroup',
		'maestro:remoteMoveSessionToGroup',
		(sessionId, groupId, responseChannel) => ({ sessionId, groupId, responseChannel })
	),
];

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
		themeRef,
	} = deps;

	const notifyRemoteWebActivityRef = useRef<(() => void) | null>(null);

	// The last tab inventory frame received for each agent, by agent id. The next
	// frame is compared with it to tell a desktop change from a repeated value.
	const lastTabFramesRef = useRef(new Map<string, AITabData[]>());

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
				pianolaDispatchId?: string,
				ifLastMessageId?: string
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
				notifyRemoteWebActivityRef.current?.();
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
							ifLastMessageId,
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

				// Switch to the session (same as clicking in SessionList), with nothing
				// left drawn over it and its row on screen.
				dismissAgentCover();
				setActiveSessionId(sessionId);
				revealAgentInSidebar(session);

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
				// have. Existing tabs retain renderer-only data such as logs and drafts,
				// and what this client's user changed since the last frame.
				const lastFrame = lastTabFramesRef.current.get(sessionId);
				if (isInventorySync) lastTabFramesRef.current.set(sessionId, remoteTabs);
				const heldUnreadTabIds = isInventorySync
					? holdUnreadMarks(sessionId, remoteTabs)
					: undefined;
				updateSessionWith(sessionId, (s) => {
					let updatedSession = s;
					if (isInventorySync) {
						const settledTabs = reconcileTabInventory(s, remoteTabs, {
							lastFrame,
							isActiveAgent: currentActiveId === sessionId,
							heldUnreadTabIds,
						});
						const existingById = new Map(s.aiTabs.map((tab) => [tab.id, tab]));
						const deferredTabIds = new Set(s.deferredContent?.tabIds ?? []);
						const aiTabs: Session['aiTabs'] = settledTabs.map((remoteTab) => {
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
								// A consult the desktop holds with no chip has none here, and shows once
								// the desktop reveals it. A frame with no flag leaves the tab as it was.
								...(typeof remoteTab.hidden === 'boolean'
									? { hidden: remoteTab.hidden || undefined }
									: {}),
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
							...s.aiTabs.filter((tab) => ownWizardState(tab)?.isActive && !hostTabIds.has(tab.id))
						);
						const pendingTabIds = aiTabs
							.filter((tab) => deferredTabIds.has(tab.id))
							.map((tab) => tab.id);
						// A tab parked here that the desktop still has open is that same tab. Its rows load
						// from the desktop, so the copy here is dropped, not folded in: it can be behind.
						const parked = s.orphanedThinkingTabs?.filter((tab) => !hostTabIds.has(tab.id));
						updatedSession = {
							...s,
							aiTabs,
							orphanedThinkingTabs: parked?.length ? parked : undefined,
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

					// The one exception is a selected AI tab that is gone. This is how a tab
					// closed in the browser leaves it (the desktop does the close), so focus
					// moves to the tab next to it, as on the desktop. A file, terminal or
					// browser tab in front stays there and only the remembered id is repaired.
					if (!updatedSession.aiTabs.some((tab) => tab.id === updatedSession.activeTabId)) {
						return { ...updatedSession, ...getValidTabSelection(updatedSession, s) };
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
				control?: PianolaNewTabControl,
				quietCompletion?: boolean,
				fromSessionId?: string
			) => {
				// Main's own background tab (a dispatch callback with no tab to return to):
				// hidden, no completion toast, and always saved to History, which is
				// then the one place its turn shows up.
				const quiet = background === true && hidden === true && quietCompletion === true;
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
					// Work another agent handed over: name the tab after that agent, the
					// way its consult tab is named. With no sender (a person at a shell) or
					// an agent opening a tab on itself, the tab stays unnamed here and the
					// send path names it like any other. Named BEFORE the prompt goes out,
					// so the send path's own namer leaves it alone. A managed Pianola tab
					// is created before its prompt is known, so it keeps that namer too.
					const sourceAgentName =
						!control && fromSessionId && fromSessionId !== sessionId
							? selectSessionById(fromSessionId)(useSessionStore.getState())?.name
							: undefined;
					const createdName = sourceAgentName
						? buildConsultTabName(sourceAgentName, deriveConsultSubject(prompt))
						: undefined;
					const describeDispatchedTab = (tabId: string) => {
						if (!sourceAgentName || !createdName) return;
						requestConsultTabAutoName({
							sessionId,
							tabId,
							prefix: `${buildConsultTabName(sourceAgentName)} `,
							createdName,
							question: prompt,
							label: 'dispatch',
						});
					};
					// A hosted agent's tabs and turns are its host's: the new tab opens there, placed
					// and shown (or hidden) as a local one is, and the prompt runs there as typed (the
					// host expands a slash command). A managed Pianola admission stays with its owner.
					if (!control && hostedTargetOf(targetSession)) {
						const hostTabId = await openHostedTab(targetSession, {
							fields: {
								saveToHistory: defaultSaveToHistory,
								showThinking: defaultShowThinking,
								...(background && hidden === true ? { hidden: true } : {}),
								...(createdName ? { name: createdName } : {}),
							},
							...(background ? { background: true } : {}),
						});
						if (!hostTabId) {
							ack({ success: false, error: 'The host did not open a new tab' });
							return;
						}
						if (createdName) renameHostedTab(targetSession, hostTabId, createdName);
						if (!background) {
							setActiveSessionId(sessionId);
							noteDesktopAiTabSelection(sessionId, hostTabId);
						}
						const live = selectSessionById(sessionId)(useSessionStore.getState()) ?? targetSession;
						let refusal: string | undefined;
						const receipt = await sendHostedTurn(live, hostTabId, prompt, [], {
							...(consultChain ? { consultChain } : {}),
							onRefused: (message) => {
								refusal = message;
							},
						});
						ack(
							receipt
								? { success: true, tabId: hostTabId, queued: receipt.status === 'queued' }
								: { success: false, tabId: hostTabId, error: refusal ?? HOST_DID_NOT_TAKE_IT }
						);
						if (receipt) describeDispatchedTab(hostTabId);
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
							tabHasTranscript(tab) ||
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
									name: createdName,
									saveToHistory: quiet || defaultSaveToHistory,
									showThinking: defaultShowThinking,
									// Background dispatch is the default (`--focus` opts into the
									// foreground): create the tab without making it active so the
									// user's current view is preserved.
									activate: !background,
									hidden: background && hidden === true,
									quietCompletion: quiet,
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
						describeDispatchedTab(createdTabId);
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
					describeDispatchedTab(createdTabId);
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
					const closedTab = closed ? before?.aiTabs.find((t) => t.id === tabId) : undefined;
					if (closedTab) persistHandoffRows(closedTab);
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
		// Handle a remote star / unstar (`maestro-cli tab star`). A round trip:
		// the caller is told whether the star took, so a tab the desktop would
		// not offer Star on (no provider session yet) is refused out loud
		// instead of being dropped after the CLI already printed a check.
		const unsubscribeStarTab = window.maestro.process.onRemoteStarTab(
			async (sessionId: string, tabId: string, starred: boolean, responseChannel: string) => {
				const reply = (result: StarTabResult) =>
					window.maestro.process.sendRemoteStarTabResponse(responseChannel, result);
				reply(await setTabStarredAndConfirm(sessionId, tabId, starred));
			}
		);

		const proc = window.maestro.process;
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

		const unsubscribeRpcCommands: Unsubscribe[] = [
			bindRemoteRpc(
				proc.onRemoteSnoozeCommand,
				proc.sendRemoteSnoozeCommandResponse,
				(request) => runRemoteSnoozeCommand(request),
				logRpcFailure('Snooze command failed')
			),
			bindRemoteRpc(
				proc.onRemoteClosedTabCommand,
				proc.sendRemoteClosedTabCommandResponse,
				(request) => runRemoteClosedTabCommand(request, { selectAgent: setActiveSessionId }),
				logRpcFailure('Closed-tab command failed')
			),
			bindRemoteRpc(
				proc.onRemoteRecallCommand,
				proc.sendRemoteRecallCommandResponse,
				(request) => runRemoteRecallCommand(request),
				logRpcFailure('Recall command failed')
			),
			bindRemoteRpc(
				proc.onRemoteMessagePinCommand,
				proc.sendRemoteMessagePinCommandResponse,
				(request) => runRemoteMessagePinCommand(request, { selectAgent: setActiveSessionId }),
				logRpcFailure('Message pin command failed')
			),
			bindRemoteRpc(
				proc.onRemoteDeclinedStepCommand,
				proc.sendRemoteDeclinedStepCommandResponse,
				(request) => runRemoteDeclinedStepCommand(request),
				logRpcFailure('Declined step command failed')
			),
			bindRemoteRpc(
				proc.onRemoteAutoDriveFilterCommand,
				proc.sendRemoteAutoDriveFilterCommandResponse,
				runRemoteAutoDriveFilterCommand,
				logRpcFailure('Auto Drive filter command failed')
			),
			bindRemoteRpc(
				proc.onRemoteDeleteMessage,
				proc.sendRemoteDeleteMessageResponse,
				(request) => runRemoteDeleteMessage(request),
				logRpcFailure('Message delete failed')
			),
			bindRemoteRpc(
				proc.onRemoteRefreshSession,
				proc.sendRemoteRefreshSessionResponse,
				(request) => runRemoteSessionRefresh(request),
				logRpcFailure('Session refresh failed')
			),
			bindRemoteRpc(
				proc.onRemoteClearAgentErrors,
				proc.sendRemoteClearAgentErrorsResponse,
				(request) => runRemoteClearAgentErrors(request),
				logRpcFailure('Clear-error failed')
			),
			proc.onRemoteSummarizeContext(forwardTabContextOp(proc.sendRemoteSummarizeContextResponse)),
			proc.onRemoteMergeContext(forwardTabContextOp(proc.sendRemoteMergeContextResponse)),
			proc.onRemoteTransferContext(forwardTabContextOp(proc.sendRemoteTransferContextResponse)),
			proc.onRemoteContinuityPreview(forwardTabContextOp(proc.sendRemoteContinuityPreviewResponse)),
			bindRemoteRpc(proc.onRemoteAccountCommand, proc.sendRemoteAccountCommandResponse, (request) =>
				runRemoteAccountCommand(request)
			),
			// `maestro-cli drafts`, through the same service the Draft Messages review calls.
			bindRemoteRpc(
				proc.onRemoteDraftCommand,
				proc.sendRemoteDraftCommandResponse,
				(request) =>
					request.action === 'attach'
						? attachStationFilesToDraft(request.attachment)
						: runRemoteDraftCommand(request),
				logRpcFailure('Draft command failed')
			),
			// `maestro-cli dispatch --shell` / `shell` - command mode in an AI chat. `run`
			// answers as soon as the card exists; the output is read back separately.
			bindRemoteRpc(
				proc.onRemoteChatShellCommand,
				proc.sendRemoteChatShellCommandResponse,
				(request) => runRemoteChatShellCommand(request),
				logRpcFailure('Chat shell command failed')
			),
			// `maestro-cli sketch new|open|export`: main asks the window that owns the
			// agent to open the sketch tab, or to draw a PNG or SVG (Excalidraw needs a
			// DOM). The runner answers every path, a failure included.
			bindRemoteRpc(
				window.maestro.sketch.onRemoteCommand,
				window.maestro.sketch.sendRemoteCommandResponse,
				(request) => runRemoteSketchCommand(request),
				logRpcFailure('Sketch command failed')
			),
		];

		// An agent called a sketch tool: the Sketch tab and its chip show it
		// working until the turn that made the call ends (`useSketchAgentWork()`).
		const unsubscribeSketchActivity = window.maestro.sketch.onAgentActivity((activity) =>
			useSketchSessionStore.getState().noteSketchAgentActivity(activity)
		);

		// Handle remote reorder tab from web interface
		const unsubscribeReorderTab = window.maestro.process.onRemoteReorderTab(
			(sessionId: string, tabId: string, toIndex: number, responseChannel: string) => {
				const reply = (result: ReorderTabResult) =>
					window.maestro.process.sendRemoteReorderTabResponse(responseChannel, result);
				const session = sessionsRef.current.find((s) => s.id === sessionId);
				if (!session?.aiTabs.some((t) => t.id === tabId)) {
					reply({ success: false, error: `Tab not found: ${tabId}` });
					return;
				}
				// The strip draws `unifiedTabOrder`, so both places are read from it and
				// never from `aiTabs`.
				const drawn = standaloneAiTabIds(session);
				const fromIndex = drawn.indexOf(tabId);
				if (fromIndex < 0) {
					reply({
						success: false,
						error: `Tab ${tabId} has no place of its own in the tab bar (it is hidden or tiled into a group)`,
					});
					return;
				}
				const landing = Math.min(toIndex, drawn.length - 1);
				updateSessionWith(sessionId, (s) => moveUnifiedTabToTarget(s, tabId, drawn[landing]));
				reply({ success: true, fromIndex, toIndex: landing });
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
				// The computer the person sent it from: the message and its History entry name it.
				originHost?: string,
				// Said only beside `originHost`: a dispatch from another computer.
				automatedThere?: boolean,
				// Sent over the client protocol (a Federation conductor): the turn is a hosted
				// agent's. It always takes the queue path, which carries the mark to the spawn.
				hostedTurn?: boolean
			) => {
				// Only a Federation sender names the person's computer. The rest is `dispatch`.
				const automated = automatedThere === true || !originHost;
				const withAgentText = (item: QueuedItem): QueuedItem => ({
					...item,
					...(agentText?.agentContext ? { agentContext: agentText.agentContext } : {}),
					...(agentText?.agentNotes ? { agentNotes: agentText.agentNotes } : {}),
					...(entryId ? { entryId } : {}),
					...(originHost ? { originHost } : {}),
					...(automated ? { automated: true } : {}),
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

					// A second copy of a message that still waits here (its sender lost the first
					// receipt): one line, one run. One that ran or runs now is known by its entry
					// (`desktopTabAnswered()`); one edited while it waited is another message.
					const queueNow = session.executionQueue ?? [];
					const waitingAt = entryId
						? queueNow.findIndex(
								(queued) =>
									queued.tabId === resolvedTabId &&
									queued.entryId === entryId &&
									queuedItemHostText(queued) === command &&
									(queued.images?.length ?? 0) === (images?.length ?? 0)
							)
						: -1;
					if (waitingAt !== -1) {
						reply({
							success: true,
							tabId: resolvedTabId,
							queued: true,
							queuePosition: waitingAt + 1,
							queueLength: queueNow.length,
							itemId: queueNow[waitingAt].id,
						});
						return;
					}
					// The line drained that copy after the main process read the transcript for it: it
					// runs now, or ran. Its own images are named, since this tab keeps them as store
					// refs. A turn that failed or was cut is neither, and runs again.
					const drained = entryId
						? targetTab.logs.find((entry) => entry.id === entryId && entry.source === 'user')
						: undefined;
					const drainedEntry = drained && {
						id: drained.id,
						text: command,
						images: drained.images,
					};
					if (drainedEntry && (drainedEntry.images?.length ?? 0) === (images?.length ?? 0)) {
						// `answered`: no turn begins, so the sender must not wait for one to end.
						const answered = userEntryAnswered(targetTab.logs, drainedEntry, 'desktop');
						if (
							answered ||
							tabRunsUserEntry(targetTab.logs, drainedEntry, {
								busy: targetTab.state === 'busy',
								startedAt: targetTab.thinkingStartTime,
							})
						) {
							reply({
								success: true,
								tabId: resolvedTabId,
								queued: false,
								...(answered ? { answered: true } : {}),
							});
							return;
						}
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
										consultChain,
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
						let refusal: string | undefined;
						const receipt = await sendHostedTurn(session, resolvedTabId, command, images ?? [], {
							held,
							onRefused: (message) => {
								refusal = message;
							},
							overrides: turnOverrides,
							...(entryId ? { entryId } : {}),
							...(agentText?.agentContext ? { agentContext: agentText.agentContext } : {}),
							...(agentText?.agentNotes ? { agentNotes: agentText.agentNotes } : {}),
							...(originHost ? { originHost } : {}),
							...(automated ? { automated: true } : {}),
							...(consultChain ? { consultChain } : {}),
						});
						if (!receipt) {
							reply({
								success: false,
								tabId: resolvedTabId,
								error: refusal ?? HOST_DID_NOT_TAKE_IT,
							});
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
					// A deferred quit holds every queue, so a queued dispatch waits for the next launch.
					const lineForTab =
						isQueueHeldForQuit() ||
						isAwaitingComeHome(session) ||
						(session.executionQueue ?? []).some((item) => item.tabId === resolvedTabId);
					// One of the user's own slash commands (custom AI, speckit, openspec, bmad) is queued
					// as a command, so the drain expands it, as the composer and the plain remote-command
					// path do. A provider's own `/compact` stays a message, as typed.
					const isUserSlashCommand = matchQueuedSlashCommand(session, command) !== null;
					// The plain remote-command path spawns on the live tab's settings and the bare text, so
					// a message carrying the sender's chips, agent-only text, entry id or name (or a hosted
					// agent's turn mark) goes through the queue instead and is sent at once from there
					// (Force Send): the queued item carries them.
					if (
						(turnOverrides || agentText || entryId || originHost || hostedTurn) &&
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
										consultChain,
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

		// Live transcript read for the CLI (`session show`). The persisted store
		// trails this one by the save debounce, so main asks here first. Live
		// agents only, as in main's own read: a dormant Pianola's tab is not found.
		const unsubscribeReadTabHistory = window.maestro.process.onRemoteReadTabHistory(
			(tabId, options) => {
				for (const session of getLiveSessionsSnapshot()) {
					const tab = session.aiTabs?.find((t) => t.id === tabId);
					if (!tab) continue;
					// Main reads a parked tab from its file, or says why it cannot.
					if (isTranscriptParked(tab)) return null;
					return {
						agentId: session.id,
						agentSessionId: tab.agentSessionId ?? null,
						projectPath: session.cwd,
						messages: toSessionHistoryMessages(tabId, tab.logs, options),
						lastTimestamp: lastLogTimestamp(tab.logs),
					};
				}
				return null;
			}
		);

		const unsubscribeQueueRpcs: Unsubscribe[] = [
			bindRemoteRpc(
				proc.onRemoteListQueue,
				proc.sendRemoteListQueueResponse,
				(sessionId: string | undefined) => {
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
							readOnly: queuedItemRunsReadOnly(item, dispatchTabOf(s, item)),
							...(typeof item.turnReadOnly === 'boolean'
								? { readOnlyChoice: 'sender' as const }
								: {}),
							...(item.turnSaveToHistory !== undefined
								? { saveToHistory: item.turnSaveToHistory }
								: {}),
						})),
					}));
					return { success: true, queues };
				},
				logRpcFailure('onRemoteListQueue failed:', { queues: [] })
			),
			bindRemoteRpc(
				proc.onRemoteRemoveQueueItem,
				proc.sendRemoteRemoveQueueItemResponse,
				async (sessionId: string, itemId: string) => ({
					success: true,
					removed: await removeQueuedItemSettled(sessionId, itemId),
				}),
				logRpcFailure('onRemoteRemoveQueueItem failed:', { removed: false })
			),
			// `maestro-cli pianola briefing`. Loaded on demand: nobody asks while Pianola is off.
			bindRemoteRpc(
				window.maestro.pianola?.onBriefingRequest,
				window.maestro.pianola?.sendBriefing,
				async () =>
					(await import('../../components/PianolaDashboard/usePianolaFeed')).readPianolaBriefing(),
				() => null
			),
			bindRemoteRpc(
				proc.onRemoteSetQueueItemPaused,
				proc.sendRemoteSetQueueItemPausedResponse,
				async (sessionId: string, itemId: string, paused: boolean) => {
					const found = await setQueuedItemPausedSettled(sessionId, itemId, paused);
					return { success: true, found, ...(found ? { paused } : {}) };
				},
				logRpcFailure('onRemoteSetQueueItemPaused failed:', { found: false })
			),
			bindRemoteRpc(
				proc.onRemoteMergeQueueItem,
				proc.sendRemoteMergeQueueItemResponse,
				async (sessionId: string, itemId: string) => {
					const mergedIntoId = await mergeQueuedItemIntoAboveSettled(sessionId, itemId);
					return {
						success: true,
						merged: mergedIntoId !== null,
						...(mergedIntoId ? { mergedIntoId } : {}),
					};
				},
				logRpcFailure('onRemoteMergeQueueItem failed:', { merged: false })
			),
			bindRemoteRpc(
				proc.onRemoteEditQueueItem,
				proc.sendRemoteEditQueueItemResponse,
				async (sessionId, itemId, edit) => ({
					success: true,
					found: await editQueuedItemSettled(sessionId, itemId, edit),
				}),
				logRpcFailure('onRemoteEditQueueItem failed:', { found: false })
			),
			bindRemoteRpc(
				proc.onRemoteMoveQueueItem,
				proc.sendRemoteMoveQueueItemResponse,
				async (sessionId, itemId, toIndex, tabId) => ({
					success: true,
					moved: await moveQueuedItemSettled(sessionId, itemId, toIndex, tabId ?? undefined),
				}),
				logRpcFailure('onRemoteMoveQueueItem failed:', { moved: false })
			),
			bindRemoteRpc(
				proc.onRemoteSendQueueItemNow,
				proc.sendRemoteSendQueueItemNowResponse,
				async (sessionId, itemId) => ({
					success: true,
					sent: await sendQueuedItemNowSettled(sessionId, itemId),
				}),
				logRpcFailure('onRemoteSendQueueItemNow failed:', { sent: false })
			),
			bindRemoteRpc(
				proc.onRemoteSteerQueueItem,
				proc.sendRemoteSteerQueueItemResponse,
				async (sessionId: string, itemId: string) => ({
					success: true,
					result: await steerQueuedItem(sessionId, itemId),
				}),
				logRpcFailure('onRemoteSteerQueueItem failed:')
			),
		];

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
			unsubscribeSketchActivity();
			unsubscribeReorderTab();
			unsubscribeToggleBookmark();
			unsubscribeEnqueueCommand();
			unsubscribeReadTabHistory();
			for (const unsub of unsubscribeRpcCommands) unsub?.();
			for (const unsub of unsubscribeQueueRpcs) unsub?.();
		};
	}, [
		sessionsRef,
		activeSessionIdRef,
		setActiveSessionId,
		defaultSaveToHistory,
		defaultShowThinking,
	]);

	// Stateless IPC -> CustomEvent bridges + request/response RPCs + notifications
	useEffect(() => {
		const proc = window.maestro?.process;
		const unsubs: Unsubscribe[] = [
			startNotificationHistorySync(),
			window.maestro.notification.onActivateAction?.((action) =>
				dispatchToastClickAction(action, {
					onSessionClick: (sessionId, tabId) => jumpToAgent(sessionId, { tabId }),
				})
			),
			...(proc ? IPC_EVENT_BRIDGES.map((bind) => bind(proc)) : []),
			proc?.onRemoteNotificationInbox?.(performNotificationInboxAction),
			// `maestro-cli open`. The caller often cannot see the screen, so it is told
			// what happened, not that the request arrived. The main process has already
			// validated the surface, tab, group and agent scope.
			bindRemoteRpc(
				proc?.onRemoteOpenModal,
				proc?.sendRemoteOpenModalResponse,
				async (request): Promise<OpenSurfaceResult> => {
					const { ok, error } = await openUiSurfaceAndConfirm(request);
					return { success: ok, error };
				},
				logRpcFailure('Open surface failed')
			),
			// `maestro-cli nav` and the voice Operator: the keyboard's own walks and
			// filters, answered with where the window landed so a voice can say it.
			bindRemoteRpc(
				proc?.onRemoteNavigateCommand,
				proc?.sendRemoteNavigateCommandResponse,
				(request) => runNavigateCommand(request),
				(error, request) => {
					logger.error('[useRemoteIntegration] Navigate command failed', undefined, error);
					captureException(error, {
						extra: { context: 'remoteNavigateCommand', action: request.action },
					});
					return { success: false, error: errorMessage(error) };
				}
			),
			proc?.onRemoteRefreshFileTree?.((sessionId: string) => requestFileTreeRefresh(sessionId)),
			proc?.onRemoteNotifyCenterFlash?.((params) =>
				notifyCenterFlash({
					message: params.message,
					detail: params.detail,
					color: params.color,
					duration: params.duration,
				})
			),
			proc?.onRemoteDesignPickCommand?.(runRemoteDesignPickCommand),
			proc?.onRemoteCadenza?.((params) => applyCadenzaPayload(params)),
			proc?.onRemoteCadenzaFlash?.((id) => useCadenzaStore.getState().flashItem(id)),
			bindRemoteRpc(
				proc?.onRemoteThroughputGaugeCommand,
				proc?.sendRemoteThroughputGaugeCommandResponse,
				(request) => runRemoteThroughputGaugeCommand(request),
				(error, request) => {
					logger.error('[useRemoteIntegration] Throughput Gauge command failed', undefined, error);
					captureException(error, {
						extra: { context: 'remoteThroughputGaugeCommand', action: request.action },
					});
					return { success: false, error: errorMessage(error) };
				}
			),
			bindRemoteRpc(
				proc?.onRemoteDiffReviewCommand,
				proc?.sendRemoteDiffReviewCommandResponse,
				(request) =>
					request.file
						? runRemoteFileReviewCommand({ ...request, file: request.file })
						: runRemoteDiffReviewCommand(request),
				logRpcFailure('Review command failed')
			),
			bindRemoteRpc(
				proc?.onRemoteAutoRunSteeringCommand,
				proc?.sendRemoteAutoRunSteeringCommandResponse,
				(request) => answerSteeringCommand(request),
				logRpcFailure('Steering command failed')
			),
			bindRemoteRpc(
				proc?.onRemoteAutoRunProgrammeCommand,
				proc?.sendRemoteAutoRunProgrammeCommandResponse,
				(request) => runRemoteAutoRunProgrammeCommand(request, programmeStock(themeRef.current)),
				logRpcFailure('Programme command failed')
			),
			bindRemoteRpc(
				proc?.onRemoteAchievementCardCommand,
				proc?.sendRemoteAchievementCardCommandResponse,
				(request) => runRemoteAchievementCardCommand(request),
				logRpcFailure('Achievement card command failed')
			),
			bindRemoteRpc(
				proc?.onRemoteSetSetting,
				proc?.sendRemoteSetSettingResponse,
				async (key: string, value: unknown) => {
					await window.maestro.settings.set(key, value);
					await loadAllSettings();
					return true;
				},
				() => false
			),
			bindRemoteRpc(proc?.onRequestMovementState, proc?.sendMovementStateResponse, () =>
				getMovementSnapshot()
			),
			bindRemoteRpc(
				proc?.onRequestMovementDesignerInteraction,
				proc?.sendMovementDesignerInteractionResponse,
				(id, action, expectedRevision) => {
					recordConcertoCreationActivity(id, 'testing', expectedRevision);
					return interactWithConcertoDesignerFrame(
						'movement',
						id,
						action,
						undefined,
						expectedRevision
					);
				},
				(error, _id, action) => ({
					ok: false,
					action: action.kind,
					selector: action.selector,
					message: errorMessage(error),
				})
			),
			bindRemoteRpc(
				proc?.onRemoteGetGitStatus,
				proc?.sendRemoteGetGitStatusResponse,
				async (sessionId: string) => {
					const session = sessionsRef.current.find((s) => s.id === sessionId);
					if (!session) return { branch: '', files: [], ahead: 0, behind: 0 };
					const cwd = session.cwd;
					const [statusResult, branchResult] = await Promise.all([
						window.maestro.git.status(cwd),
						window.maestro.git.branch(cwd),
					]);
					const files = (statusResult.stdout || '')
						.replace(/\s+$/, '')
						.split('\n')
						.filter((line: string) => line.length > 0)
						.map((line: string) => {
							const status = line.substring(0, 2);
							const pathField = line.substring(3);
							const renameParts = pathField.split(' -> ');
							const filePath = renameParts[renameParts.length - 1] || pathField;
							const staged = status[0] !== ' ' && status[0] !== '?';
							return { path: filePath, status: status.trim(), staged };
						});
					const branch = (branchResult.stdout || '').trim();
					let ahead = 0;
					let behind = 0;
					try {
						const infoResult = await window.maestro.git.info(cwd);
						ahead = infoResult.ahead || 0;
						behind = infoResult.behind || 0;
					} catch {
						// ahead/behind not available
					}
					return { branch, files, ahead, behind };
				},
				() => ({ branch: '', files: [], ahead: 0, behind: 0 })
			),
			bindRemoteRpc(
				proc?.onRemoteGetGitDiff,
				proc?.sendRemoteGetGitDiffResponse,
				async (sessionId: string, filePath: string | undefined) => {
					const session = sessionsRef.current.find((s) => s.id === sessionId);
					if (!session) return { diff: '', files: [] };
					const diffResult = await window.maestro.git.diff(session.cwd, filePath);
					const diff = diffResult.stdout || '';
					const files = (diff.match(/^diff --git a\/.+ b\/(.+)$/gm) || [])
						.map((line: string) => line.match(/^diff --git a\/.+ b\/(.+)$/)?.[1] ?? '')
						.filter(Boolean);
					return { diff, files };
				},
				() => ({ diff: '', files: [] })
			),
			proc?.onRemoteNotifyToast?.((params) => {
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
			}),
			proc?.onRemoteMovement?.((params, responseChannel) => {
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
						useMovementStore.getState().items.find((movement) => movement.id === params.id)
							?.preparing
					) {
						phase = 'composing';
					} else if (
						params.op === 'move' ||
						(params.body === undefined &&
							params.title === undefined &&
							params.viewType === undefined)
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
			}),
			proc?.onRequestMovementDesignerInspection?.((id, expectedRevision, responseChannel) => {
				const item = useMovementStore.getState().items.find((candidate) => candidate.id === id);
				if (!isConcertoStageOpen() || !item || item.minimized) {
					proc.sendMovementDesignerInspectionResponse?.(responseChannel, null);
					return;
				}
				flushSync(() => useMovementStore.getState().surfaceItem(id));
				recordConcertoCreationActivity(id, 'reviewing', expectedRevision);
				void waitForMovementInspectionPaint()
					.then(() => getConcertoDesignerFrameSnapshot('movement', id, undefined, expectedRevision))
					.then((snapshot) =>
						proc.sendMovementDesignerInspectionResponse?.(responseChannel, snapshot)
					)
					.catch(() => proc.sendMovementDesignerInspectionResponse?.(responseChannel, null));
			}),
		];

		return () => {
			for (const unsub of unsubs) unsub?.();
		};
	}, [sessionsRef]);

	// Handle a remote request to graph a set of documents (`maestro-cli open-graph`).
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

	// Event-driven Live Mode session/tab sync, gated on connected web clients:
	// - When 0 web clients are connected, perform zero periodic polling and zero IPC calls.
	// - When web clients connect (0 -> >0), perform an immediate initial sync and subscribe
	//   to useSessionStore with trailing debounce/throttling instead of an always-on 500ms interval.
	useEffect(() => {
		// Skip entirely if not in live mode - no web clients to broadcast to
		if (!isLiveMode) return;
		const previousTabs = prevTabsRef.current;
		const previousStates = prevSessionStatesRef.current;
		const previousHashed = prevHashedSessionsRef.current;
		let disposed = false;
		let hasWebClients = false;
		let hasNonBridgeClients = false;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribeStore: (() => void) | null = null;
		let stopSelectionSync: (() => void) | null = null;
		let presenceCheckInFlight = false;
		let presenceRecheckQueued = false;
		let presenceRecheckResync = false;
		let presenceEpoch = 0;

		const getConnectedClients = window.maestro.webserver?.getConnectedClients;
		const getHasNonBridgeClients = window.maestro.webserver?.hasNonBridgeClients;

		const clearDebounceTimer = () => {
			if (debounceTimer !== null) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
		};

		const clearCaches = () => {
			previousTabs.clear();
			previousStates.clear();
			previousHashed.clear();
		};

		const handleBroadcastUndelivered = (broadcastEpoch: number, nonBridgeOnly = false) => {
			if (disposed || broadcastEpoch !== presenceEpoch) return;
			if (typeof getConnectedClients === 'function') {
				refreshWebClientPresence(!nonBridgeOnly);
			} else if (nonBridgeOnly) {
				hasNonBridgeClients = false;
			} else {
				setWebClientsActive(false);
			}
		};

		const syncNow = () => {
			if (disposed || !hasWebClients) return;
			const broadcastEpoch = presenceEpoch;
			const sessions = sessionsRef.current;
			const sessionIds = new Set(sessions.map((session) => session.id));
			for (const cache of [previousTabs, previousStates, previousHashed]) {
				for (const sessionId of cache.keys()) {
					if (!sessionIds.has(sessionId)) cache.delete(sessionId);
				}
			}
			pruneDesktopAiTabSelections(sessionIds);

			sessions.forEach((session) => {
				// Broadcast session state changes (busy/idle) only when legacy/CLI
				// (non-bridge) web clients are connected; bridge clients receive
				// state transitions through `bridge.event` / lifecycle sync.
				if (hasNonBridgeClients) {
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
						)
							.then((delivered) => {
								if (delivered === false && !disposed) {
									if (prevSessionStatesRef.current.get(session.id) === sentState) {
										prevSessionStatesRef.current.delete(session.id);
									}
									handleBroadcastUndelivered(broadcastEpoch, true);
								}
							})
							.catch((error) => {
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
				}

				const activeTabChanged = consumeDesktopAiTabSelection(
					session.id,
					session.activeTabId || session.aiTabs?.[0]?.id || ''
				);

				// Unchanged since the last sync: nothing the hash reads can differ.
				if (!activeTabChanged && previousHashed.get(session.id) === session) return;
				previousHashed.set(session.id, session);

				// An empty aiTabs array is a valid state and still has to be broadcast,
				// otherwise remote clients keep rendering tabs the user already closed.
				if (!session.aiTabs) return;

				// Create a hash of tab properties that should trigger a broadcast when changed
				const tabsHash = session.aiTabs.map((t) => tabSyncSignature(t, session)).join('|');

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
					broadcastTabInventory(session, activeTabChanged, () => {
						if (disposed) return;
						if (prevTabsRef.current.get(session.id) === current) {
							prevTabsRef.current.delete(session.id);
						}
						previousHashed.delete(session.id);
						handleBroadcastUndelivered(broadcastEpoch);
					});

					prevTabsRef.current.set(session.id, current);
				}
			});
		};

		const scheduleSync = () => {
			if (disposed || !hasWebClients) return;
			if (debounceTimer !== null) return;
			debounceTimer = setTimeout(() => {
				debounceTimer = null;
				syncNow();
			}, LIVE_SESSION_SYNC_DEBOUNCE_MS);
		};

		const setWebClientsActive = (active: boolean, immediateInitialSync = true) => {
			if (disposed || active === hasWebClients) return;
			hasWebClients = active;
			if (active) {
				stopSelectionSync = startDesktopAiTabSelectionSync();
				unsubscribeStore = useSessionStore.subscribe((state, previous) => {
					if (state.sessions !== previous.sessions) {
						scheduleSync();
					}
				});
				if (immediateInitialSync) {
					syncNow();
				} else {
					scheduleSync();
				}
			} else {
				hasNonBridgeClients = false;
				clearDebounceTimer();
				unsubscribeStore?.();
				unsubscribeStore = null;
				stopSelectionSync?.();
				stopSelectionSync = null;
				clearCaches();
			}
		};

		const refreshWebClientPresence = (resyncIfActive = false) => {
			if (disposed || typeof getConnectedClients !== 'function') return;
			if (presenceCheckInFlight) {
				presenceRecheckQueued = true;
				presenceRecheckResync = presenceRecheckResync || resyncIfActive;
				presenceEpoch++;
				return;
			}
			presenceCheckInFlight = true;
			const checkEpoch = ++presenceEpoch;
			void Promise.resolve(getConnectedClients())
				.then(async (count) => {
					if (disposed || checkEpoch !== presenceEpoch) return;
					const active = typeof count === 'number' && count > 0;
					let nonBridge = active;
					if (active && typeof getHasNonBridgeClients === 'function') {
						nonBridge = (await Promise.resolve(getHasNonBridgeClients())) === true;
						if (disposed || checkEpoch !== presenceEpoch) return;
					}
					const nonBridgeActivated = nonBridge && !hasNonBridgeClients;
					if (nonBridge !== hasNonBridgeClients) {
						hasNonBridgeClients = nonBridge;
						previousStates.clear();
					}
					if (active && hasWebClients && (resyncIfActive || nonBridgeActivated)) {
						scheduleSync();
					} else {
						setWebClientsActive(active, true);
					}
				})
				.catch(() => {})
				.finally(() => {
					presenceCheckInFlight = false;
					if (!disposed && presenceRecheckQueued) {
						const shouldResync = presenceRecheckResync;
						presenceRecheckQueued = false;
						presenceRecheckResync = false;
						refreshWebClientPresence(shouldResync);
					}
				});
		};

		const unsubscribeSubscribers = window.maestro.sessions?.onTranscriptSubscribersChanged?.(
			(active) => {
				if (disposed || typeof active !== 'boolean') return;
				if (!active) {
					presenceEpoch++;
					presenceRecheckQueued = false;
					presenceRecheckResync = false;
					setWebClientsActive(false);
					return;
				}
				if (typeof getConnectedClients === 'function') {
					refreshWebClientPresence();
				} else {
					presenceEpoch++;
					hasNonBridgeClients = true;
					setWebClientsActive(true, true);
				}
			}
		);

		notifyRemoteWebActivityRef.current = () => {
			if (!hasWebClients || !hasNonBridgeClients) refreshWebClientPresence();
		};

		if (typeof getConnectedClients === 'function') {
			refreshWebClientPresence();
		} else {
			// When webserver.getConnectedClients is omitted (e.g. unit test mocks),
			// stay active in live mode and schedule the initial sync via debounce timer.
			hasNonBridgeClients = true;
			setWebClientsActive(true, false);
		}

		return () => {
			disposed = true;
			notifyRemoteWebActivityRef.current = null;
			unsubscribeSubscribers?.();
			clearDebounceTimer();
			unsubscribeStore?.();
			stopSelectionSync?.();
			clearCaches();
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
						// A tab that cannot be read fails the gist: a partial one would look complete.
						for (const tab of session.aiTabs) {
							const body = formatLogsForClipboard((await readTabTranscript(tab)).logs);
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

/**
 * Quick Chat engine - the app-renderer half of Quick Chat.
 *
 * The floating window is a thin view; the conversation lives in ordinary AI tabs
 * on the chosen agent, owned here. Commands arrive from the main process (the
 * window's buttons and `maestro-cli quick-chat` take the same path), and every
 * change is reported back as a snapshot the window renders. See
 * src/shared/quickChat.ts for the full picture.
 *
 * A chat is a THREAD of turns, and it lives in ONE tab. The chat's first message
 * is routed to the tab it belongs in (src/renderer/services/quickChatRouter.ts):
 * an open tab, a closed conversation reopened for it, or a new tab. Every later
 * message goes to that same tab, because a follow-up continues the conversation
 * it follows. The one exception is a message sent while a Quick Chat tab is
 * mid-reply. It runs BESIDE the chat's tab, in a hidden tab of its own (see
 * runsBeside), unless it follows up on an answer still being written, which it
 * waits for (see deliverFollowUp). When both tabs are done, the question and its
 * answer move into the chat's tab as a pair (see mergeFinishedTurns), so the chat
 * ends up whole in that one tab. A new subject is a new chat (the user's call, never a guess). The
 * thread is not a transcript: a turn's reply is read back out of the tab it ran
 * in, so what the window shows is always what the tab holds.
 *
 * A turn is sent through the agent's execution queue, the same path the composer
 * takes, so spawning, resume, SSH, model settings, and history all follow the
 * tab's normal rules. A turn for a free tab is run at once, alongside whatever
 * the agent's other tabs are doing. A turn for one of the user's own tabs that is
 * mid-reply waits in the queue behind it, and the user can move it to a new tab
 * instead of waiting.
 *
 * Only Stop stops a turn. Closing the window hides a view of work that runs
 * here, and starting a new chat (or switching agent, or recalling another chat)
 * lets the old chat finish out of sight: see endChat.
 */

import {
	EMPTY_QUICK_CHAT_SNAPSHOT,
	QUICK_CHAT_IMAGE_PREVIEW_EDGE,
	QUICK_CHAT_MAX_MESSAGES,
	logsToQuickChatMessages,
	type QuickChatCommand,
	type QuickChatCommandResult,
	type QuickChatDailyRollover,
	type QuickChatMessage,
	type QuickChatDailyTabRef,
	type QuickChatRoute,
	type QuickChatNextTarget,
	type QuickChatRecent,
	type QuickChatRecentTurn,
	type QuickChatRouteOrigin,
	type QuickChatSnapshot,
	type QuickChatTabChoice,
	type QuickChatTabOption,
} from '../../shared/quickChat';
import {
	useSessionStore,
	getSessionById,
	getSessionAiTab,
	mapSessionTab,
	updateAiTab,
	updateSessionWith,
} from '../stores/sessionStore';
import { selectGroupsPlusEnabled, useSettingsStore } from '../stores/settingsStore';
import { cancelRecoveryForTab, hasPendingRetry, isHeldByRecovery } from '../stores/retryStore';
import type { AITab, LogEntry, Session } from '../types';
import { nextThinkingMode, THINKING_MODES, type ThinkingMode } from '../../shared/types';
import { closeTab, createTab, getTabDisplayName, revealAiTab } from '../utils/tabHelpers';
import { setTabThinkingMode } from './tabThinkingMode';
import { aiTabFocusFields } from '../utils/tabFocusFields';
import { isAiTabHidden, visibleAiTabs } from '../utils/unifiedTabOrderUtils';
import {
	describeSteerBlocked,
	getSteerEligibility,
	nextRunnableQueueItem,
	spawnCollisionCooldownMs,
} from '../utils/executionQueue';
import { steerQueuedItem } from './chatSteering';
import { leftBarAgentOrder } from '../utils/leftBarOrder';
import { generateId } from '../utils/ids';
import { buildQuickChatContext } from '../../shared/quickChatContext';
import {
	collectRouteText,
	mayFollowUp,
	ROUTE_SHORTLIST_SIZE,
	type RouteCandidate,
} from '../../shared/quickChatRouting';
import { resolveQuickChatTurnSettings } from '../../shared/quickChatTurnSettings';
import { prependMergedContext } from '../../shared/maestro-lib/turns/prompt';
import { isUserTurnStart } from '../../shared/maestro-lib/agents/rules';
import { downscaleImageDataUrl } from '../utils/imageData';
import { captureException } from '../utils/sentry';
import { jumpToAgent } from './agentNavigation';
import { enqueuePromptForTab, removeQueuedItem, sendQueuedItemNow } from './queuedPrompt';
import { queuedItemHostSend } from './hostedQueuedTurn';
import {
	closeHostedTab,
	hostedTargetOf,
	interruptHostedTurn,
	openHostedTab,
	renameHostedTab,
} from './hostedTurns';
import {
	askRoutingModel,
	FOLLOW_UP_MODEL_TIMEOUT_MS,
	reopenClosedConversation,
	routeQuickChatMessage,
} from './quickChatRouter';
import {
	describeSelectionChange,
	liveTabBinding,
	matchesNativeSessionBinding,
	requiresNativeOwnership,
	resumeSelectionKey,
	SessionResumeRefusedError,
} from './resumableSession';
import type { NativeSessionBinding } from '../../shared/maestro-lib/agents/providerSwap';
import { collectNamingPrompt, requestTabAutoName } from './tabAutoNaming';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { projectTabProvider } from '../utils/providerTabSessions';
import { isAgentDormant } from '../../shared/agentVisibility';
import { steerRefusalSentence } from '../../shared/chatSteering';
import {
	decideDailyRollover,
	isQuickChatDailyTab,
	parseQuickChatDailyTabDay,
	quickChatDailyTabName,
	quickChatDailyTabNameForDay,
	quickChatDay,
	quickChatYesterday,
	type DailyRolloverDecision,
} from '../../shared/quickChatDaily';
import { isTranscriptParked, tabLastLogAt } from '../../shared/parkedTranscript';
import { runRemoteClosedTabCommand } from './closedTabCommands';
import { noteStopRunHere } from './turnInterrupt';

/**
 * The name a tab Quick Chat creates carries when automatic tab naming is off.
 * With it on, the tab is left unnamed and named from the message, which is what
 * lets a later message find it and what its pill reads.
 */
export const QUICK_CHAT_TAB_NAME = 'Quick Chat';

/** One message the user sent, and where it went. */
interface Turn {
	id: string;
	text: string;
	/** Typed in the window, as opposed to `maestro-cli quick-chat send`. */
	typed?: boolean;
	/** Images sent with the text, as data URLs. They go to the tab with it. */
	images: string[];
	/** Small copies of `images` for the window, filled in once they are drawn. */
	previews: string[];
	timestamp: number;
	/**
	 * `searching` until a tab is chosen; `delivered` once the message is in the
	 * agent's queue (from there its status is read off the store, see turnView);
	 * `cancelled` and `failed` are final.
	 */
	phase: 'searching' | 'delivered' | 'cancelled' | 'failed';
	/** Why it failed, shown under the message. */
	error: string | null;
	tabId: string | null;
	origin: QuickChatRouteOrigin | null;
	/** Links the turn to its queue item and, once it runs, to its card in the tab. */
	queuedItemId: string | null;
	/** Whether its card has been seen in the tab, so a later miss is not "never ran". */
	started: boolean;
	/** The tab's name and the reply as last read, kept for when the tab is gone. */
	tabName: string | null;
	reply: QuickChatMessage[];
	/** The tab's provider conversation as last read, so a closed tab can be reopened. */
	agentSessionId: string | null;
	nativeSessionBinding?: NativeSessionBinding;
	/** In-memory fence for observing the native ID allocated after this turn starts. */
	selectionKey?: string;
	/**
	 * Set when the queue handed the turn to the agent's host (a hosted agent). The host's
	 * transcript does not carry this machine's queue item id, so the turn's card there is the
	 * first message after `anchor`: the tab's last log entry while the turn still waited (null:
	 * the tab was empty). `since` is when it last waited, for the moment between the host taking
	 * it and its transcript showing it.
	 */
	host?: { anchor: string | null; since: number };
	/**
	 * The chat's tab, on a turn that ran beside it because it was mid-reply. Kept once
	 * the turn has moved into that tab: `tabId` is then the same tab (see isBeside).
	 */
	besideTabId?: string;
	/** Set once the tab in `besideTabId` has been told about this turn. */
	caughtUp?: boolean;
}

/**
 * How long a turn the host took may show as running before its card reaches the tab's transcript.
 * Past it, with the tab idle and no card, the turn reads as taken out of the queue.
 */
const HOST_CARD_GRACE_MS = 15_000;

/** The id of a tab's last log entry, the anchor a host turn's card is found after. */
function lastLogId(tab: AITab | undefined): string | null {
	return tab?.logs.at(-1)?.id ?? null;
}

/** Where a host turn's card is in `logs`: the first message after `anchor`, or -1. */
function hostCardIndex(logs: LogEntry[], anchor: string | null): number {
	const start = anchor === null ? 0 : logs.findIndex((log) => log.id === anchor) + 1;
	if (anchor !== null && start === 0) return -1;
	return logs.findIndex((log, index) => index >= start && log.source === 'user');
}

/** Stop the reply running in one tab, on the machine that runs the agent's turns. */
function interruptTab(session: Session, tabId: string): Promise<unknown> {
	if (hostedTargetOf(session)) return interruptHostedTurn(session, tabId);
	const processId = `${session.id}-ai-${tabId}`;
	noteStopRunHere(processId);
	return window.maestro.process.interrupt(processId).catch(() => false);
}

/** Wait for every turn of `c` still on its way to a host, so its queue item id is the host's. */
async function settleHostSends(c: Chat): Promise<void> {
	await Promise.all(
		c.turns.map((turn) =>
			turn.queuedItemId ? queuedItemHostSend(turn.queuedItemId)?.catch(() => null) : undefined
		)
	);
}

/** One chat: a thread of turns on one agent. */
interface Chat {
	/** The chat's id in the recent chats list; null until a message is sent. */
	id: string | null;
	createdAt: number;
	/** Agent the current chat runs on; null until a message is sent. */
	sessionId: string | null;
	/** Mode chosen for this chat; null means "use the setting". */
	persistent: boolean | null;
	turns: Turn[];
	/**
	 * Tabs this chat put on the agent: created, or reopened for a message. They
	 * are hidden until the user keeps the chat, and a hidden one goes when the
	 * chat ends. A tab the agent already had open is the user's own. A day's tab
	 * is not here either: it is hidden the same way, and outlives the chat.
	 */
	ownedTabIds: Set<string>;
	/**
	 * The tab the chat lives in: resolves once the message that chose it has a
	 * tab. Set synchronously on every send, so a message sent while the first is
	 * still being routed waits for that answer instead of routing on its own.
	 */
	home: Promise<string | null> | null;
	/**
	 * The latest message being checked for which question it follows up on (see
	 * deliverFollowUp). Checks run one after another, so a follow-up to a follow-up
	 * finds the first one placed. Messages that need no check never wait for it.
	 */
	followUpCheck: Promise<void> | null;
	/** What `home` last resolved to, for the window to show. */
	homeTabId: string | null;
	/** A refused native continuation stays refused until the user chooses another destination. */
	resumeRefusal: string | null;
	homeSelectionKey?: string;
	/** Preserve the selected home when recall refuses, even though no tab was committed. */
	recalledHome?: Pick<
		QuickChatRecent,
		'homeTabId' | 'homeAgentSessionId' | 'homeTabName' | 'homeNativeSessionBinding'
	>;
	/**
	 * Where the user asked the NEXT message to go, overriding `home`. Taken by
	 * the next send; null means the message follows the chat.
	 */
	choice: QuickChatTabChoice | null;
	/** The last record written to the recent chats list, so an unchanged chat is not written again. */
	savedRecent: string;
	/**
	 * Daily tab mode: the local day on which the user settled where this chat
	 * goes (kept going in an older day's tab, chose a tab, or recalled the chat).
	 * The chat does not ask about the new day again that day.
	 */
	answeredDay: string | null;
}

function newChat(): Chat {
	return {
		id: null,
		createdAt: 0,
		sessionId: null,
		persistent: null,
		turns: [],
		ownedTabIds: new Set(),
		home: null,
		followUpCheck: null,
		homeTabId: null,
		resumeRefusal: null,
		choice: null,
		savedRecent: '',
		answeredDay: null,
	};
}

/** The chat in the window. Module state: there is one Quick Chat per app window. */
let chat: Chat = newChat();
/** A newer recall supersedes a pending recent-record read, even before it replaces the chat. */
let recallGeneration = 0;

/**
 * Chats the user moved on from while their work was still in motion. Each
 * finishes out of sight, and is retired once it has (see settleEndedChats).
 */
const endedChats = new Set<Chat>();

/** Reset module state. Tests only. */
export function resetQuickChatEngineForTests(): void {
	chat = newChat();
	recallGeneration = 0;
	endedChats.clear();
	lastPushed = '';
	if (recentTimer) clearTimeout(recentTimer);
	recentTimer = null;
	if (endedTimer) clearTimeout(endedTimer);
	endedTimer = null;
}

function quickChatSettings() {
	return useSettingsStore.getState().quickChatSettings;
}

function findSession(sessionId: string | null): Session | null {
	return getSessionById(sessionId) ?? null;
}

/**
 * Terminal-only agents have no AI tab to chat in, and a dormant Pianola (flag
 * off) cannot be chatted with at all.
 */
function canChat(session: Session): boolean {
	return (
		session.toolType !== 'terminal' &&
		!isAgentDormant(session, useSettingsStore.getState().encoreFeatures)
	);
}

/**
 * The agent the chat runs on: the one a started chat is on, else the configured
 * agent, else the Primary Agent, else the agent active in the main window, else
 * the first that can chat.
 */
function resolveAgent(): Session | null {
	const { sessions, activeSessionId } = useSessionStore.getState();
	const byId = (id: string | null | undefined) =>
		id ? sessions.find((s) => s.id === id && canChat(s)) : undefined;
	return (
		// A chat in progress stays on its agent even if the setting changes.
		byId(chat.turns.length > 0 ? chat.sessionId : null) ??
		byId(quickChatSettings().agentId) ??
		byId(useSettingsStore.getState().primaryAgentId) ??
		byId(activeSessionId) ??
		sessions.find(canChat) ??
		null
	);
}

/** Whether the Default Tab setting is Daily tab. */
function isDailyMode(): boolean {
	return quickChatSettings().defaultTab === 'daily';
}

/** When a tab last had anything in its log, parked or not; null for an empty tab. */
function lastActivityAt(tab: AITab): number | null {
	return tabLastLogAt(tab) ?? null;
}

/**
 * Daily tab mode: what the next message with no choice does about the day. Null
 * when the rule does not apply (another mode, a choice made, no open home tab).
 * The day is only read here, when a message is sent or the window is drawn,
 * never on a timer.
 */
function dailyDecision(
	c: Chat,
	session: Session | null,
	now: number = Date.now()
): { decision: DailyRolloverDecision; tab: AITab } | null {
	if (!isDailyMode() || c.choice || !session || session.id !== c.sessionId) return null;
	const tab = c.homeTabId ? session.aiTabs.find((t) => t.id === c.homeTabId) : undefined;
	if (!tab) return null;
	const decision = decideDailyRollover({
		tabName: tab.name,
		lastActivityAt: lastActivityAt(tab),
		busy: tab.state === 'busy',
		answeredDay: c.answeredDay,
		now,
	});
	return { decision, tab };
}

/** The new-day banner the window shows, when the chat's tab is an older day's and still active. */
function dailyRollover(session: Session | null): QuickChatDailyRollover | null {
	const now = Date.now();
	const found = dailyDecision(chat, session, now);
	if (found?.decision !== 'ask') return null;
	return {
		fromTabId: found.tab.id,
		fromDay: parseQuickChatDailyTabDay(found.tab.name) ?? '',
		toDay: quickChatDay(now),
		toName: quickChatDailyTabName(now),
	};
}

function isPersistent(c: Chat = chat): boolean {
	return c.persistent ?? quickChatSettings().persistent;
}

/** The day's tab a chat lives in, when it lives in one that is open. */
function dailyHomeTab(session: Session | null, c: Chat = chat): AITab | undefined {
	const tab = currentTab(session, c);
	return tab && isQuickChatDailyTab(tab) ? tab : undefined;
}

/**
 * Whether the window shows the chat as kept. A day's tab is shared by every chat
 * of its day, so for one the answer is the tab itself: does it have a chip?
 */
function isShownAsTab(session: Session | null): boolean {
	const daily = dailyHomeTab(session);
	return daily ? !isAiTabHidden(daily) : isPersistent();
}

/** Whether the window shows the agent's reasoning. A setting, so it outlives the chat. */
function thinkingMode(): ThinkingMode {
	return quickChatSettings().thinking;
}

/**
 * Make a tab record the reasoning the window is set to show. A tab only keeps
 * thinking in its log while its own chip is on, so this is what lets the window
 * show it at all.
 *
 * A tab this chat created takes the window's mode exactly. A tab that is the
 * user's own is only ever raised, never lowered: turning its chip down would
 * delete the reasoning already in its log (see setShowThinkingFields). The
 * window applies its own mode on top (logsToQuickChatMessages), so a tab whose
 * chip is set higher still shows only what the window asks for.
 */
function applyThinking(c: Chat, sessionId: string, tabId: string, mode: ThinkingMode): void {
	const owned = c.ownedTabIds.has(tabId);
	const tab = getSessionAiTab(sessionId, tabId);
	if (!tab) return;
	const current = tab.showThinking ?? 'off';
	const raise = THINKING_MODES.indexOf(mode) > THINKING_MODES.indexOf(current);
	if (current === mode || (!owned && !raise)) return;
	// The one write every Thinking control goes through: it also tells a hosted agent's host.
	setTabThinkingMode(sessionId, tabId, mode);
}

/** Remember the mode, and apply it to every tab the chat has sent into. */
function setThinking(requested: ThinkingMode | 'cycle'): void {
	const mode = requested === 'cycle' ? nextThinkingMode(thinkingMode()) : requested;
	const settings = useSettingsStore.getState();
	settings.setQuickChatSettings({ ...settings.quickChatSettings, thinking: mode });
	if (!chat.sessionId) return;
	const tabIds = new Set(chat.turns.map((turn) => turn.tabId).filter((id): id is string => !!id));
	for (const tabId of tabIds) applyThinking(chat, chat.sessionId, tabId, mode);
}

/** History rule for a tab Quick Chat creates, in the given mode. */
function saveToHistoryFor(persistent: boolean): boolean {
	return persistent
		? useSettingsStore.getState().defaultSaveToHistory
		: quickChatSettings().ephemeralHistory;
}

/** A turn's tab, wherever it is: open, hidden, or closed while still replying. */
function findTab(session: Session | null, tabId: string | null): AITab | undefined {
	if (!session || !tabId) return undefined;
	return (
		session.aiTabs.find((t) => t.id === tabId) ??
		session.orphanedThinkingTabs?.find((t) => t.id === tabId)
	);
}

/** The tabs a chat put on its agent that still exist there. */
function ownedTabs(session: Session | null, c: Chat = chat): AITab[] {
	return session ? session.aiTabs.filter((t) => c.ownedTabIds.has(t.id)) : [];
}

/** The tab the chat's latest delivered message went to, when it is still open. One run beside it is not it. */
function currentTab(session: Session | null, c: Chat = chat): AITab | undefined {
	if (!session || session.id !== c.sessionId) return undefined;
	for (let i = c.turns.length - 1; i >= 0; i--) {
		const turn = c.turns[i];
		if (turn.phase !== 'delivered' || turn.besideTabId) continue;
		return session.aiTabs.find((t) => t.id === turn.tabId);
	}
	return undefined;
}

/**
 * When a tab's running turn started. The tab's own stamp, else the agent's, but
 * only while this is the agent's ONLY busy tab: with two turns running, the
 * agent's stamp may be the other one's, and no time beats a wrong one.
 */
function tabBusySince(session: Session, tab: AITab): number | null {
	if (tab.thinkingStartTime) return tab.thinkingStartTime;
	const busyTabs = session.aiTabs.filter((t) => t.state === 'busy').length;
	return busyTabs === 1 ? (session.thinkingStartTime ?? null) : null;
}

/**
 * The name a turn's pill reads. A tab Quick Chat just created has no name until
 * the namer answers, and its provider session id is not something to show.
 */
function pillName(tab: AITab, origin: QuickChatRouteOrigin | null): string {
	if (tab.name) return tab.name;
	return origin === 'new' ? 'New tab' : getTabDisplayName(tab);
}

/** What a tab is called in the tab picker and the header. */
function tabLabel(tab: AITab): string {
	return pillName(tab, chat.ownedTabIds.has(tab.id) ? 'new' : 'open');
}

/**
 * The tabs a message can be sent to: the agent's visible tabs, plus the hidden
 * ones it put there, and the day's tab it is in. Any other hidden tab (a consult,
 * another day's tab) is out of sight on purpose and stays that way.
 */
function choosableTabs(session: Session | null): AITab[] {
	const dailyId = dailyHomeTab(session)?.id;
	return session
		? session.aiTabs.filter(
				(t) => !isAiTabHidden(t) || chat.ownedTabIds.has(t.id) || t.id === dailyId
			)
		: [];
}

/**
 * Where the next message goes: the user's choice, else the chat's tab, else the
 * Default Tab setting.
 */
function nextTarget(session: Session | null): QuickChatNextTarget {
	const choice = chat.choice;
	if (choice?.kind === 'new' || choice?.kind === 'auto') return { kind: choice.kind };
	const today = { kind: 'daily', name: quickChatDailyTabName(Date.now()) } as const;
	if (choice?.kind === 'daily') return { kind: 'daily', name: dailyChoiceTabName(choice) };
	if (dailyDecision(chat, session)?.decision === 'roll') return today;
	const tabId = choice?.kind === 'tab' ? choice.tabId : chat.homeTabId;
	const tab = tabId ? session?.aiTabs.find((t) => t.id === tabId) : undefined;
	if (!tab) {
		if (choice) return { kind: 'auto' };
		const { defaultTab } = quickChatSettings();
		return defaultTab === 'daily' ? today : { kind: defaultTab };
	}
	return { kind: 'tab', tabId: tab.id, name: tabLabel(tab), chosen: choice !== null };
}

/**
 * Choose where the next message goes. Choosing the tab the chat is already in
 * clears the choice: that is where the message was going anyway. Except while it
 * is mid-reply: then the choice stands, and is how a message is made to wait for
 * (or steer) that reply instead of running beside it.
 */
function setTab(choice: QuickChatTabChoice): string | null {
	const session = resolveAgent();
	if (!session) return 'No agent to chat with. Create an agent first.';
	if (choice.kind === 'tab' && !choosableTabs(session).some((t) => t.id === choice.tabId)) {
		return `No open tab ${choice.tabId} on ${session.name}`;
	}
	// Only today's tab is ever made; an earlier day's must still exist to go back to.
	if (choice.kind === 'daily' && choice.day && choice.day !== quickChatDay(Date.now())) {
		const name = dailyChoiceTabName(choice);
		if (!hasDailyTab(session, name)) return `No tab ${name} on ${session.name}`;
	}
	// Any choice settles the new-day question: the user said where the chat goes.
	if (isDailyMode()) chat.answeredDay = quickChatDay(Date.now());
	const stays =
		choice.kind === 'tab' &&
		choice.tabId === chat.homeTabId &&
		!chat.resumeRefusal &&
		!isTabTaken(chat, session, choice.tabId);
	chat.choice = stays ? null : choice;
	return null;
}

/**
 * Where a turn stands, and the reply it has so far, read off the store.
 *
 * The turn's card in its tab carries the queue item's id, so the reply is the
 * tab's log from that card to the next thing the user sent there. Whatever the
 * tab held before, and whatever is typed into it later from the main window,
 * belongs to the tab and not to this thread.
 *
 * Remembers what it read on the turn (`started`, `tabName`, `reply`), so the
 * thread stays whole after a tab is closed.
 */
/**
 * Whether a queued turn can be steered into the reply running in its tab. The
 * same rule as the queue card's Steer button: commands are prompt templates
 * Maestro expands, not text to type, so they wait.
 */
function canSteerTurn(session: Session, turn: Turn): boolean {
	const item = session.executionQueue.find((i) => i.id === turn.queuedItemId);
	return !!item && item.type !== 'command' && getSteerEligibility(session, item).canSteer;
}

function turnView(
	session: Session | null,
	turn: Turn
): { route: QuickChatRoute; reply: QuickChatMessage[] } {
	const route = (
		status: QuickChatRoute['status'],
		tab?: AITab,
		since: number | null = null
	): QuickChatRoute => ({
		status,
		tabId: turn.tabId,
		tabName: turn.tabName,
		origin: turn.origin,
		// A tab closed mid-reply is still answering, but there is no chip to jump to.
		tabOpen: !!tab && !!session?.aiTabs.some((t) => t.id === tab.id),
		since,
		...(turn.besideTabId && { parallel: true }),
	});

	if (turn.phase !== 'delivered') {
		return { route: route(turn.phase === 'searching' ? 'searching' : turn.phase), reply: [] };
	}
	let tab = findTab(session, turn.tabId);
	if (
		tab &&
		session &&
		((turn.selectionKey !== undefined &&
			requiresNativeOwnership(session.toolType, turn.nativeSessionBinding) &&
			resumeSelectionKey(session) !== turn.selectionKey) ||
			(turn.nativeSessionBinding !== undefined &&
				!matchesNativeSessionBinding(turn.nativeSessionBinding, liveTabBinding(session, tab))) ||
			(turn.agentSessionId && turn.agentSessionId !== tab.agentSessionId) ||
			(session.toolType === 'grok' && !turn.selectionKey && !turn.nativeSessionBinding))
	)
		tab = undefined;
	if (session && tab) {
		turn.tabName = pillName(tab, turn.origin);
		turn.agentSessionId = tab.agentSessionId ?? turn.agentSessionId;
		const binding = liveTabBinding(session, tab);
		if (binding) turn.nativeSessionBinding = structuredClone(binding);
	}
	const waitsForHost = !!turn.queuedItemId && !!queuedItemHostSend(turn.queuedItemId);
	const waits = !!session?.executionQueue?.some((item) => item.id === turn.queuedItemId);
	// Nothing of a host turn is in its tab yet while it waits, so its card comes after this.
	if (turn.host && tab && (waits || waitsForHost))
		turn.host = { anchor: lastLogId(tab), since: Date.now() };
	if (waitsForHost && session) {
		return { route: { ...route('queued', tab), canSteer: false }, reply: [] };
	}
	if (waits && session) {
		// In the queue for one of two reasons. Waiting: it has not run. Or held:
		// it ran, the provider refused it, and an automatic recovery parked it
		// here until the resend. That one is still the agent's turn.
		return isHeldByRecovery(turn.queuedItemId)
			? {
					route: route('running', tab, tab && session ? tabBusySince(session, tab) : null),
					reply: [],
				}
			: { route: { ...route('queued', tab), canSteer: canSteerTurn(session, turn) }, reply: [] };
	}
	if (!session || !tab) return { route: route('done'), reply: turn.reply };

	const card = turn.host
		? hostCardIndex(tab.logs, turn.host.anchor)
		: tab.logs.findIndex((log) => log.queuedItemId === turn.queuedItemId);
	if (card === -1) {
		// Its card scrolled out of the tab's log buffer: show what was last read.
		if (turn.started) return { route: route('done', tab), reply: turn.reply };
		// Out of the queue with no card yet. A slash command is in that state from
		// the moment it is dequeued until its prompt is expanded, with the tab
		// already marked busy. A host turn is in it until the host's transcript
		// reaches this machine. Otherwise someone took it out of the queue.
		return tab.state === 'busy' || (turn.host && Date.now() - turn.host.since < HOST_CARD_GRACE_MS)
			? { route: route('running', tab, tabBusySince(session, tab)), reply: [] }
			: { route: route('cancelled', tab), reply: [] };
	}
	turn.started = true;
	const next = tab.logs.findIndex((log, index) => index > card && log.source === 'user');
	// A host turn's message is drawn here at send (`sentToHost`), before the host
	// reports its tab busy. Until the host's own copy replaces it, the turn runs.
	const awaitingHost =
		!!turn.host && !!tab.logs[card].sentToHost && Date.now() - turn.host.since < HOST_CARD_GRACE_MS;
	// Still its turn only while nothing was sent to the tab after it. An Agent
	// Resilience retry counting down reads idle, but the turn will run again.
	const running =
		next === -1 && (tab.state === 'busy' || awaitingHost || hasPendingRetry(session.id, tab.id));
	turn.reply = logsToQuickChatMessages(tab.logs.slice(card + 1, next === -1 ? undefined : next), {
		thinking: thinkingMode(),
		running,
	});
	return {
		route: route(running ? 'running' : 'done', tab, running ? tabBusySince(session, tab) : null),
		reply: turn.reply,
	};
}

/** Whether a turn is still in motion: a tab being found, queued, or being answered. */
function isActive(status: QuickChatRoute['status']): boolean {
	return status === 'searching' || status === 'queued' || status === 'running';
}

/**
 * Whether a tab has work ahead of a message sent to it now: a reply being
 * written, a message waiting, an automatic retry, or a turn of this chat still on
 * its way to the agent's host.
 */
function isTabTaken(c: Chat, session: Session, tabId: string): boolean {
	return (
		findTab(session, tabId)?.state === 'busy' ||
		(session.executionQueue ?? []).some((item) => item.tabId === tabId) ||
		hasPendingRetry(session.id, tabId) ||
		c.turns.some((turn) => turn.tabId === tabId && isActive(turnView(session, turn).route.status))
	);
}

/** A slash command acts on the conversation it is typed into, exactly as typed. */
function isSlashCommand(turn: Turn): boolean {
	return turn.text.trimStart().startsWith('/');
}

/** Whether a turn is in a tab of its own beside the chat's tab, not (yet) moved into it. */
function isBeside(turn: Turn): boolean {
	return !!turn.besideTabId && turn.tabId !== turn.besideTabId;
}

/**
 * Whether a message bound for `tabId` runs beside it instead of waiting for it.
 *
 * Only a tab Quick Chat put on the agent is stepped around: it holds quick
 * questions. In a tab of the user's own work, a message sent mid-reply is about
 * that work, so it queues there and can be steered in. So does a slash command,
 * which acts on the conversation it is typed into.
 */
function runsBeside(c: Chat, session: Session, turn: Turn, tabId: string): boolean {
	return (
		isQuickChatTab(findTab(session, tabId)) &&
		!isSlashCommand(turn) &&
		isTabTaken(c, session, tabId)
	);
}

/**
 * The background a turn's tab is missing: `turns`, as agent-only text. A turn that
 * never got a reply (stopped, failed) has nothing to tell and is left out.
 */
function chatContext(session: Session, turns: Turn[]): string | undefined {
	return buildQuickChatContext(
		turns.flatMap((turn) => {
			const { route, reply } = turnView(session, turn);
			const pending = isActive(route.status);
			const answer = reply
				.filter((m) => m.role === 'assistant')
				.map((m) => m.text)
				.join('\n\n');
			if (!pending && !answer) return [];
			return [
				{
					question: turn.text,
					imageCount: turn.images.length,
					answer: pending ? null : answer,
				},
			];
		})
	);
}

export function buildQuickChatSnapshot(error: string | null = null): QuickChatSnapshot {
	const session = resolveAgent();
	const { sessions, groups, activeSessionId } = useSessionStore.getState();
	const settings = useSettingsStore.getState();
	const groupNames = new Map(groups.map((g) => [g.id, g.name]));
	// The Left Bar's order and membership: no worktree children, no hidden groups.
	const agents = leftBarAgentOrder({
		sessions,
		groups,
		nestedGroups: selectGroupsPlusEnabled(settings),
		pianolaEnabled: settings.encoreFeatures?.pianola === true,
		showHiddenGroups: settings.showHiddenGroups,
		activeSessionId,
	}).filter(canChat);

	const chatSession = findSession(chat.sessionId);
	const messages: QuickChatMessage[] = [];
	let busy = false;
	let busySince: number | null = null;
	for (const turn of chat.turns) {
		const { route, reply } = turnView(chatSession, turn);
		messages.push({
			id: turn.id,
			role: 'user',
			text: turn.text,
			timestamp: turn.timestamp,
			route,
			...(turn.previews.length > 0 && { images: turn.previews }),
		});
		messages.push(...reply);
		if (turn.error) {
			messages.push({
				id: `${turn.id}-error`,
				role: 'error',
				text: turn.error,
				timestamp: turn.timestamp,
			});
		}
		busy ||= isActive(route.status);
		if (route.since !== null) busySince = Math.min(busySince ?? route.since, route.since);
	}

	return {
		...EMPTY_QUICK_CHAT_SNAPSHOT,
		chatId: chat.id,
		agentId: session?.id ?? null,
		agentName: session?.name ?? null,
		tabId: currentTab(session)?.id ?? null,
		next: nextTarget(session),
		tabs: choosableTabs(session).map(
			(t): QuickChatTabOption => ({
				id: t.id,
				name: tabLabel(t),
				busy: t.state === 'busy',
				inChat: t.id === chat.homeTabId,
			})
		),
		persistent: isShownAsTab(session),
		thinking: thinkingMode(),
		dailyRollover: dailyRollover(chatSession),
		yesterdayTab: yesterdayTab(session),
		busy,
		busySince,
		messages:
			messages.length > QUICK_CHAT_MAX_MESSAGES
				? messages.slice(-QUICK_CHAT_MAX_MESSAGES)
				: messages,
		agents: agents.map((s) => ({
			id: s.id,
			name: s.name,
			groupName: (s.groupId && groupNames.get(s.groupId)) || undefined,
			provider: getAgentDisplayName(projectTabProvider(s, currentTab(s)).agent.toolType),
		})),
		error,
	};
}

/**
 * Create a tab for `message` on `session`, in the background, hidden unless the
 * chat is kept. A hosted agent's tabs are its host's: the tab opens there, and
 * only this record hides it, so the host runs every turn the chat sends to it.
 *
 * `passing` is for a tab that goes away once its answer moves into the chat's tab:
 * always hidden, and not worth a model call to name.
 */
async function createChatTab(
	c: Chat,
	session: Session,
	message: string,
	{ dailyName = null, passing = false }: { dailyName?: string | null; passing?: boolean } = {}
): Promise<string | null> {
	const hidden = passing || !isPersistent(c);
	const autoName = !passing && useSettingsStore.getState().automaticTabNamingEnabled;
	const name = dailyName ?? (autoName ? null : QUICK_CHAT_TAB_NAME);
	// A day's tab outlives the chat even while it is hidden, so it follows the normal history rule.
	const saveToHistory = saveToHistoryFor(!hidden || dailyName !== null);
	let tabId: string | null = null;
	if (hostedTargetOf(session)) {
		tabId = await openHostedTab(session, {
			background: true,
			fields: { name, saveToHistory, quickChat: true, hidden },
		});
		if (tabId && name) renameHostedTab(session, tabId, name);
	} else {
		updateSessionWith(session.id, (s) => {
			const created = createTab(s, { name, saveToHistory, activate: false });
			if (!created) return s;
			tabId = created.tab.id;
			return {
				...created.session,
				aiTabs: created.session.aiTabs.map((t) =>
					t.id === created.tab.id ? { ...t, quickChat: true, hidden } : t
				),
			};
		});
	}
	if (!tabId) return null;
	// A day's tab belongs to its day, not to this chat: ending the chat never
	// deletes it. Its name is the day, so it is never auto-named.
	if (dailyName !== null) return tabId;
	c.ownedTabIds.add(tabId);
	if (passing) return tabId;
	// This tab's name is how the chat's next message finds it and what its pill
	// reads, so it is named here, at creation, rather than waiting for the send.
	const live = findSession(session.id);
	if (live) {
		requestTabAutoName({
			session: live,
			tabId,
			prompt: collectNamingPrompt([], message),
			label: 'quick-chat',
		});
	}
	return tabId;
}

/**
 * Take in a tab that was reopened for the chat. The user closed it and has not
 * asked for it back as a tab, so it comes back the way a created one does: hidden
 * unless the chat is kept, and gone again when the chat ends. A day's tab stays.
 */
function adoptReopenedTab(c: Chat, sessionId: string, tabId: string): void {
	const tab = getSessionAiTab(sessionId, tabId);
	if (!tab) return;
	const daily = parseQuickChatDailyTabDay(tab.name) !== null;
	const persistent = isPersistent(c);
	if (!daily) c.ownedTabIds.add(tabId);
	updateAiTab(sessionId, tabId, (t) => ({
		...t,
		quickChat: true,
		hidden: !persistent,
		saveToHistory: saveToHistoryFor(persistent || daily),
	}));
}

/**
 * Hide or reveal one of the chat's tabs. Hiding the tab the main window is
 * showing first moves the view to another visible tab, so the user is never
 * left looking at a tab with no chip.
 */
function applyPersistence(session: Session, tab: AITab, persistent: boolean): string | null {
	if (persistent) {
		updateSessionWith(session.id, (s) => {
			const revealed = revealAiTab(s, tab.id);
			return {
				...revealed,
				aiTabs: mapSessionTab(revealed.aiTabs, tab.id, { saveToHistory: saveToHistoryFor(true) }),
			};
		});
		return null;
	}
	const fallback = visibleAiTabs(session.aiTabs).find((t) => t.id !== tab.id);
	if (session.activeTabId === tab.id && !fallback) {
		return "This is the agent's only open tab, so it cannot be hidden";
	}
	updateSessionWith(session.id, (s) => ({
		...s,
		...(s.activeTabId === tab.id && fallback ? aiTabFocusFields(fallback.id) : {}),
		aiTabs: mapSessionTab(s.aiTabs, tab.id, {
			hidden: true,
			saveToHistory: saveToHistoryFor(isQuickChatDailyTab(tab)),
		}),
	}));
	return null;
}

/**
 * Keep or un-keep the chat: every tab it put on the agent, and the day's tab it
 * is in. Not a tab whose answer is about to move into the chat's tab. Stops at
 * the first that refuses.
 */
function setChatPersistence(persistent: boolean): string | null {
	const home = findSession(chat.sessionId);
	const daily = dailyHomeTab(home);
	const passing = new Set(
		home && canMerge(home) ? chat.turns.filter(isBeside).map((turn) => turn.tabId) : []
	);
	const owned = ownedTabs(home).filter((tab) => !passing.has(tab.id));
	for (const tab of [...owned, ...(daily ? [daily] : [])]) {
		// Read fresh each time: hiding one tab can move the view onto the next.
		const session = findSession(chat.sessionId);
		if (!session) break;
		const error = applyPersistence(session, tab, persistent);
		if (error) return error;
	}
	chat.persistent = persistent;
	return null;
}

/**
 * End the chat in the window and give the window a fresh one.
 *
 * The ended chat's work is NOT stopped: a message still being routed, queued,
 * or answered goes through out of sight, and its reply lands in the recent
 * chats list, which is how the chat comes back. Once nothing of it is in
 * motion, a tab it created that is still hidden is deleted (see
 * settleEndedChats). Messages for the user's own tabs are that tab's business.
 */
function endChat(): void {
	const ended = chat;
	chat = newChat();
	saveRecentNow(ended);
	if (ended.turns.length === 0) return;
	endedChats.add(ended);
	settleEndedChats();
}

/** End the chat in the window, and send the next chat's first message to a new tab. */
function startNewTabChat(): null {
	endChat();
	chat.choice = { kind: 'new' };
	return null;
}

/**
 * The newest chat in the recent chats list that lives in the agent's daily tab
 * named `dailyTabName`, other than the chat in the window. Null when none does.
 */
async function dailyTabChatId(agentId: string, dailyTabName: string): Promise<string | null> {
	const recents = await window.maestro.quickChat.getRecents();
	const found = recents.find(
		(r) => r.agentId === agentId && r.tabName === dailyTabName && r.id !== chat.id
	);
	return found?.id ?? null;
}

/**
 * New chat (`Cmd+N`, the pencil, `maestro-cli quick-chat new`). Outside Daily tab
 * mode it ends the chat. In Daily tab mode it steps between today's tab and a new
 * tab, so pressing it again and again goes: today's chat, a new tab, today's chat.
 *
 * - The chat is in today's tab: end it, and send the next chat to a new tab.
 * - Anything else: bring back the newest chat in today's tab. With none to bring
 *   back, a blank chat already headed to today's tab moves on to a new tab, and
 *   any other chat ends, so the next chat goes to today's tab.
 */
async function startNextChat(): Promise<string | null> {
	if (!isDailyMode()) {
		endChat();
		return null;
	}
	const session = resolveAgent();
	const today = quickChatDailyTabName(Date.now());
	const next = nextTarget(session);
	const headedToday = (next.kind === 'daily' || next.kind === 'tab') && next.name === today;
	if (headedToday && chat.turns.length > 0) return startNewTabChat();
	const current = chat;
	const todaysChatId = session ? await dailyTabChatId(session.id, today) : null;
	// Another command replaced the chat while the list was read: it wins.
	if (chat !== current) return null;
	if (todaysChatId) return recall(todaysChatId);
	if (headedToday) return startNewTabChat();
	endChat();
	return null;
}

/** Whether any of a chat's work is still going: a message routed, queued, or answered. */
function isInMotion(session: Session, c: Chat): boolean {
	return (
		c.turns.some((turn) => isActive(turnView(session, turn).route.status)) ||
		ownedTabs(session, c).some((t) => isAiTabHidden(t) && t.state === 'busy')
	);
}

/**
 * Bring the ended chats up to date: write each one's replies to the recent
 * chats list, and retire each one that has nothing left in motion, deleting
 * the hidden tabs it created along with anything still queued for them.
 */
function settleEndedChats(): void {
	if (endedTimer) clearTimeout(endedTimer);
	endedTimer = null;
	for (const ended of endedChats) {
		mergeFinishedTurns(ended);
		saveRecentNow(ended);
		const session = findSession(ended.sessionId);
		if (session && (isInMotion(session, ended) || awaitsMerge(session, ended))) continue;
		endedChats.delete(ended);
		for (const tab of ownedTabs(session, ended).filter(isAiTabHidden)) {
			if (session) removeHiddenTab(session, tab.id);
		}
	}
}

/** Delete a hidden tab Quick Chat made, along with anything still queued for it. */
function removeHiddenTab(session: Session, tabId: string): void {
	// A hosted agent's tab is the host's too; left there, its update brings it back.
	closeHostedTab(session, tabId);
	updateSessionWith(session.id, (s) => {
		// Skip the closed-tab undo stack: a hidden tab reopened by Cmd+Shift+T
		// would come back as a chip the user never saw.
		const result = closeTab(s, tabId, undefined, { skipHistory: true });
		const next = result ? result.session : s;
		return {
			...next,
			executionQueue: (next.executionQueue ?? []).filter((item) => item.tabId !== tabId),
		};
	});
}

/**
 * Whether answers given beside a chat's tab can move into it. A hosted agent's
 * transcripts are its host's, which would undo a change made only here: there the
 * answers stay in their own tabs, and the chat's agent is told about them.
 */
function canMerge(session: Session): boolean {
	return !hostedTargetOf(session);
}

/**
 * The chat's tab a finished turn can move into now. Undefined while that tab is
 * mid-reply (a question put into it would cut the running reply in two), while the
 * turn's own tab is still writing (a steered message shares its rows), and when
 * either tab is gone.
 */
function mergeTarget(session: Session, turn: Turn): AITab | undefined {
	if (!isBeside(turn) || turn.phase !== 'delivered') return undefined;
	const home = session.aiTabs.find((t) => t.id === turn.besideTabId);
	if (!home || home.state === 'busy' || hasPendingRetry(session.id, home.id)) return undefined;
	const from = session.aiTabs.find((t) => t.id === turn.tabId);
	if (!from || from.state === 'busy' || isTranscriptParked(home)) return undefined;
	return turnView(session, turn).route.status === 'done' ? home : undefined;
}

/** Whether a finished answer of the chat is only waiting for the chat's tab to come free. */
function awaitsMerge(session: Session, c: Chat): boolean {
	return (
		canMerge(session) &&
		c.turns.some((turn) => {
			const home = isBeside(turn) && session.aiTabs.find((t) => t.id === turn.besideTabId);
			return (
				!!home &&
				(home.state === 'busy' || hasPendingRetry(session.id, home.id)) &&
				!!turnRows(session, turn)
			);
		})
	);
}

/** A turn's rows in the tab it ran in: its question and everything up to the next one. */
function turnRows(session: Session, turn: Turn): LogEntry[] | undefined {
	const logs = findTab(session, turn.tabId)?.logs ?? [];
	const card = logs.findIndex((log) => log.queuedItemId === turn.queuedItemId);
	if (!turn.queuedItemId || card === -1) return undefined;
	const next = logs.findIndex((log, index) => index > card && isUserTurnStart(log));
	return logs.slice(card, next === -1 ? undefined : next);
}

/**
 * `rows` put into `logs` where their question was asked: ahead of the first one asked
 * after it. That is one of the chat's own later messages (`laterItemIds`), or, for a
 * message the main window sent, one written later.
 */
function withTurnRows(
	logs: LogEntry[],
	rows: LogEntry[],
	laterItemIds: ReadonlySet<string>
): LogEntry[] {
	const held = new Set(logs.map((log) => log.id));
	const added = rows.filter((row) => !held.has(row.id));
	const later = logs.findIndex(
		(log) =>
			isUserTurnStart(log) &&
			(log.timestamp > rows[0].timestamp ||
				(!!log.queuedItemId && laterItemIds.has(log.queuedItemId)))
	);
	const at = later === -1 ? logs.length : later;
	return [...logs.slice(0, at), ...added, ...logs.slice(at)];
}

/**
 * Move every finished answer given beside the chat's tab into that tab, each under
 * its own question, in the order they were asked, and delete the tab it came from
 * once that is empty. A tab the user opened in the main window is left open.
 *
 * The chat's agent never saw these exchanges, only its transcript now shows them.
 * They wait on the tab as its pending context, which goes ahead of the next message
 * sent there, from Quick Chat or the main window, once.
 */
function mergeFinishedTurns(c: Chat): void {
	const sessionId = c.sessionId;
	const start = findSession(sessionId);
	if (!sessionId || !start || !canMerge(start)) return;
	const untold = new Map<string, Turn[]>();
	for (const turn of c.turns) {
		const session = findSession(sessionId);
		const home = session && mergeTarget(session, turn);
		const rows = home && turnRows(session, turn);
		if (!home || !rows || !turn.tabId) continue;
		const from = turn.tabId;
		const laterItemIds = new Set(
			c.turns.slice(c.turns.indexOf(turn) + 1).flatMap((t) => t.queuedItemId ?? [])
		);
		updateAiTab(sessionId, home.id, (t) => ({
			...t,
			logs: withTurnRows(t.logs, rows, laterItemIds),
		}));
		if (!turn.caughtUp) untold.set(home.id, [...(untold.get(home.id) ?? []), turn]);
		// It is the chat's tab's now. Its origin stays `new`: no tab was picked for it.
		const binding = liveTabBinding(session, home);
		turn.tabId = home.id;
		turn.tabName = pillName(home, 'open');
		turn.selectionKey = resumeSelectionKey(session);
		turn.agentSessionId = home.agentSessionId ?? null;
		turn.nativeSessionBinding = binding && structuredClone(binding);

		const live = findSession(sessionId);
		const left = live?.aiTabs.find((t) => t.id === from);
		if (
			live &&
			left &&
			isAiTabHidden(left) &&
			live.activeTabId !== from &&
			c.ownedTabIds.has(from) &&
			!isTabTaken(c, live, from) &&
			!c.turns.some((t) => t.tabId === from)
		) {
			removeHiddenTab(live, from);
			c.ownedTabIds.delete(from);
		}
	}
	for (const [homeTabId, turns] of untold) {
		const session = findSession(sessionId);
		const context = session && chatContext(session, turns);
		if (!context) continue;
		updateAiTab(sessionId, homeTabId, (t) => ({
			...t,
			pendingMergedContext: prependMergedContext(context, t.pendingMergedContext),
			// The rows are in the tab's log, so a merge of the tab need not repeat them.
			pendingContextInLogs: t.pendingMergedContext ? t.pendingContextInLogs : true,
		}));
		for (const turn of turns) turn.caughtUp = true;
	}
}

let endedTimer: ReturnType<typeof setTimeout> | null = null;

/** Settle the ended chats soon. A reply streaming in is checked once per interval, not per chunk. */
function scheduleEndedChatsCheck(): void {
	if (endedChats.size === 0 || endedTimer) return;
	endedTimer = setTimeout(settleEndedChats, RECENT_SAVE_INTERVAL_MS);
}

/** Forget the conversation a turn was bound to, before it starts one of its own in a new tab. */
function detachTurn(turn: Turn): void {
	turn.selectionKey = undefined;
	turn.nativeSessionBinding = undefined;
	turn.agentSessionId = null;
}

function fail(turn: Turn, error: string): string {
	turn.phase = 'failed';
	turn.error = error;
	return error;
}

/**
 * The model and effort a message runs at when its tab picks none: Quick Chat's own
 * in a tab it made, the agent's in a tab of the user's. A closed conversation
 * reopened for the chat was the user's work too, and may be too long for a light
 * model. A model picked by hand on the tab always wins (see QueuedPromptOptions).
 */
function turnDefaults(c: Chat, turn: Turn, session: Session, tab: AITab) {
	const reopened = (t: Turn) => t.tabId === tab.id && t.origin === 'reopened';
	const resumesWork =
		!isQuickChatDailyTab(tab) && (turn.origin === 'reopened' || c.turns.some(reopened));
	return isQuickChatTab(tab) && !resumesWork
		? resolveQuickChatTurnSettings(session.toolType, quickChatSettings())
		: undefined;
}

/** Bind a turn to the conversation a tab holds, as the chat's latest turn there knows it. */
function followTab(c: Chat, turn: Turn, tabId: string): void {
	const previous = [...c.turns].reverse().find((t) => t !== turn && t.tabId === tabId);
	turn.nativeSessionBinding = previous?.nativeSessionBinding;
	turn.agentSessionId = previous?.agentSessionId ?? null;
}

/**
 * Put a turn's message into its tab's queue, and run it at once when the tab is
 * free (see isTabFreeFor). Otherwise it stays queued, and runs when the tab
 * comes free (see runFreedTurns).
 */
function deliverToTab(
	c: Chat,
	turn: Turn,
	sessionId: string,
	tabId: string,
	origin: QuickChatRouteOrigin,
	agentContext?: string
): string | null {
	const session = findSession(sessionId);
	const tab = session?.aiTabs.find((t) => t.id === tabId);
	if (!session || !tab) return fail(turn, 'The selected conversation is no longer open');
	const binding = liveTabBinding(session, tab);
	if (
		(turn.selectionKey && turn.selectionKey !== resumeSelectionKey(session)) ||
		(turn.nativeSessionBinding &&
			!matchesNativeSessionBinding(turn.nativeSessionBinding, binding)) ||
		(turn.agentSessionId && turn.agentSessionId !== tab.agentSessionId)
	) {
		c.resumeRefusal = 'The selected conversation changed before delivery.';
		return fail(turn, c.resumeRefusal);
	}
	turn.selectionKey = resumeSelectionKey(session);
	turn.agentSessionId = tab.agentSessionId;
	turn.nativeSessionBinding = binding && structuredClone(binding);
	c.homeSelectionKey = turn.selectionKey;
	c.recalledHome = undefined;
	// Before it runs, so its reasoning is recorded from the first chunk.
	applyThinking(c, sessionId, tabId, thinkingMode());
	turn.origin = origin;
	const item = enqueuePromptForTab({
		sessionId,
		tabId,
		text: turn.text,
		...(turn.typed && { typed: turn.text }),
		images: turn.images,
		// A message that is a slash command runs as that command, which takes no
		// images: one sent with images stays a message, so they reach the agent.
		expandCommands: turn.images.length === 0,
		agentContext,
		turnDefaults: turnDefaults(c, turn, session, tab),
	});
	if (!item) return fail(turn, 'Could not reach the agent');
	if (item.tabId !== tabId) {
		// The tab closed under us and the queue fell back to the active tab.
		// The message was never meant for that one.
		removeQueuedItem(sessionId, item.id);
		return fail(turn, 'The tab this message was sent to is no longer open');
	}
	turn.phase = 'delivered';
	turn.error = null;
	turn.tabId = tabId;
	turn.queuedItemId = item.id;
	turn.started = false;
	turn.reply = [];
	turn.host = undefined;

	// A hosted agent's queue handed the item to its host (see hostedQueuedTurn). The host runs it,
	// and its receipt says how: a message it queued is followed by the host's queue item id, and
	// one of Maestro's own commands (`ran`) starts no turn, so there is no reply to wait for.
	const hostSend = queuedItemHostSend(item.id);
	if (hostSend) {
		turn.host = { anchor: lastLogId(tab), since: Date.now() };
		const settle = (receipt: Awaited<typeof hostSend> | undefined) => {
			if (turn.queuedItemId === item.id && turn.host) {
				if (receipt?.status === 'queued') turn.queuedItemId = receipt.itemId;
				else if (receipt?.status === 'ran') turn.started = true;
				turn.host = { ...turn.host, since: Date.now() };
			}
			notifyChanged();
		};
		hostSend.then(settle, () => settle(undefined));
		return null;
	}

	if (isTabFreeFor(findSession(sessionId), tabId, item.id)) sendQueuedItemNow(sessionId, item.id);
	return null;
}

/**
 * Whether a tab can take this queued item right now.
 *
 * More than idle. The item has to be the first one waiting for that tab, so
 * messages reach a tab in the order they were sent, and it has to be one the
 * queue itself would run: not paused, not held for a consult or a connection.
 * A tab with an Agent Resilience retry counting down is not free either, and an
 * agent stopped on an error a human has to clear takes nothing.
 *
 * Deliberately NOT asked: whether another tab of the agent is busy, and whether
 * Forced Parallel Execution is on. That setting gates the composer's Force Send
 * in the main window. Quick Chat has never waited on the agent's other tabs (it
 * used to send with `force: true` for exactly this reason), and "Send to a new
 * tab" exists so a message does not have to: gating on the setting would make
 * every message wait whenever any tab is working. The cost is the one the
 * setting guards against, two turns writing in one working directory, and the
 * docs say so.
 */
function isTabFreeFor(session: Session | null, tabId: string, itemId: string): boolean {
	const tab = session?.aiTabs.find((t) => t.id === tabId);
	if (!session || !tab || tab.state === 'busy') return false;
	if (session.state === 'error' && session.agentError) return false;
	if (hasPendingRetry(session.id, tabId)) return false;
	// Its last dispatch was refused because the tab's previous process had not
	// let go yet. A refused dispatch puts back exactly the state runFreedTurns
	// fires on, so without this wait it would dispatch into the same refusal on
	// every store change. The queue's own poll honours the same back-off.
	if (spawnCollisionCooldownMs(itemId) > 0) return false;
	const queue = session.executionQueue ?? [];
	if (queue.some((item) => item.waitingForConnection)) return false;
	const forTab = queue.filter((item) => item.tabId === tabId);
	return forTab[0]?.id === itemId && nextRunnableQueueItem(forTab)?.id === itemId;
}

/**
 * Run a chat's queued messages whose tab has come free.
 *
 * The agent's queue is one line for the whole agent: a message that writes
 * waits while ANY other tab is mid-turn. That is right for the composer, and it
 * would leave a Quick Chat message waiting on tabs it has nothing to do with.
 * This chat's rule is per tab: a message waits only for the tab it belongs in.
 * So when that tab finishes and the queue still holds the message back, it is
 * run from here, beside the other tabs, the same way a message for a free tab
 * is run when it is sent.
 *
 * One per pass. Running it changes the store, which brings this back for the
 * next.
 */
function runFreedTurns(c: Chat): void {
	const session = findSession(c.sessionId);
	if (!session) return;
	for (const turn of c.turns) {
		if (turn.phase !== 'delivered' || !turn.tabId || !turn.queuedItemId) continue;
		if (!isTabFreeFor(session, turn.tabId, turn.queuedItemId)) continue;
		sendQueuedItemNow(session.id, turn.queuedItemId);
		return;
	}
}

/**
 * Run a turn beside the chat's tab, which is mid-reply: in a new tab, told what
 * the chat has said so far and set as that tab is, so a read-only chat stays
 * read-only and a model picked there still answers. The chat stays in its tab,
 * and the answer moves there later (see mergeFinishedTurns). False when no tab
 * could be opened, so the message can wait for the chat's tab instead of being lost.
 */
async function deliverBeside(
	c: Chat,
	turn: Turn,
	sessionId: string,
	homeTabId: string
): Promise<boolean> {
	const session = findSession(sessionId);
	const passing = !!session && canMerge(session);
	const tabId = session ? await createChatTab(c, session, turn.text, { passing }) : null;
	// Stop pressed while a hosted agent's tab opened: the message goes nowhere.
	if (turn.phase !== 'searching') return true;
	const live = findSession(sessionId);
	if (!tabId || !live) return false;
	const earlier = c.turns
		.slice(0, c.turns.indexOf(turn))
		.filter((t) => t.tabId === homeTabId || t.besideTabId === homeTabId);
	const home = findTab(live, homeTabId);
	// Written right before the message is queued, which freezes these onto it: a
	// hosted agent's host is given them with the turn.
	updateAiTab(sessionId, tabId, (t) => ({
		...t,
		readOnlyMode: home?.readOnlyMode,
		permissionMode: home?.permissionMode,
		customModel: home?.customModel,
		customEffort: home?.customEffort,
		cyberAccessProgram: home?.cyberAccessProgram,
		// Its turn ends up in the chat's tab, so History treats it as one of that tab's.
		...(passing && home && { saveToHistory: home.saveToHistory }),
	}));
	detachTurn(turn);
	turn.besideTabId = homeTabId;
	deliverToTab(c, turn, sessionId, tabId, 'new', chatContext(live, earlier));
	return true;
}

/** One of the chat's questions, and what a follow-up check is shown of it. */
interface AskedTurn {
	turn: Turn;
	pending: boolean;
	candidate: RouteCandidate;
}

/** The chat's latest questions before `turn`, in the chat's tab and beside it, oldest first. */
function askedBefore(c: Chat, turn: Turn, session: Session, homeTabId: string): AskedTurn[] {
	const asked = c.turns
		.slice(0, c.turns.indexOf(turn))
		.filter((t) => t.tabId === homeTabId || t.besideTabId === homeTabId)
		.slice(-ROUTE_SHORTLIST_SIZE);
	return asked.map((t, index) => {
		const { route, reply } = turnView(session, t);
		const said = reply.filter((m) => m.role === 'assistant');
		return {
			turn: t,
			pending: isActive(route.status),
			candidate: {
				key: t.id,
				kind: 'open',
				title: '',
				text: collectRouteText([
					{ source: 'user', text: t.text },
					...said.map((m) => ({ source: 'ai', text: m.text })),
				]),
				lastActiveAt: said.at(-1)?.timestamp ?? t.timestamp,
				current: index === asked.length - 1,
			},
		};
	});
}

/**
 * Place a message that may follow up on an answer still being written. The routing
 * model says which question it is about. When that one is unanswered, the message
 * waits for it, in its tab, where it can be steered in or sent off on its own. In
 * every other case (another subject, an answer already given, no word from the
 * model) it starts now.
 */
async function deliverFollowUp(
	c: Chat,
	turn: Turn,
	sessionId: string,
	homeTabId: string,
	origin: QuickChatRouteOrigin
): Promise<void> {
	try {
		const session = findSession(sessionId);
		const asked = session ? askedBefore(c, turn, session, homeTabId) : [];
		const answer =
			session && turn.phase === 'searching' && asked.some((a) => a.pending)
				? await askRoutingModel(
						session,
						turn.text,
						asked.map((a) => a.candidate),
						FOLLOW_UP_MODEL_TIMEOUT_MS
					)
				: null;
		// Stop pressed meanwhile.
		if (turn.phase !== 'searching') return;
		const live = findSession(sessionId);
		if (!live) {
			fail(turn, 'The agent is no longer available');
			return;
		}
		// Read again: answers may have finished while the model was asked.
		if (runsBeside(c, live, turn, homeTabId)) {
			const about = typeof answer === 'number' ? asked[answer]?.turn : undefined;
			const waitsIn = about && isActive(turnView(live, about).route.status) ? about.tabId : null;
			if (waitsIn && waitsIn !== homeTabId) {
				turn.besideTabId = homeTabId;
				followTab(c, turn, waitsIn);
				deliverToTab(c, turn, sessionId, waitsIn, 'new');
				return;
			}
			if (!waitsIn && (await deliverBeside(c, turn, sessionId, homeTabId))) return;
		}
		followTab(c, turn, homeTabId);
		deliverHome(c, turn, sessionId, homeTabId, origin);
	} catch (error) {
		// The model has a fallback, so this is a bug. The message must not hang on "searching".
		captureException(error, { extra: { operation: 'quick-chat-follow-up' } });
		if (turn.phase === 'searching') fail(turn, 'Could not send this message');
	} finally {
		notifyChanged();
		scheduleEndedChatsCheck();
	}
}

/**
 * Send a turn to the chat's tab, telling it what was asked beside it since its
 * last message. A reply still being written there is mentioned now and told in
 * full with a later message. A message that has to wait carries nothing, so it can
 * still be steered; a slash command carries nothing, so it runs exactly as typed.
 */
function deliverHome(
	c: Chat,
	turn: Turn,
	sessionId: string,
	tabId: string,
	origin: QuickChatRouteOrigin
): string | null {
	// Answers that can move into this tab go first, so the message comes after them.
	mergeFinishedTurns(c);
	const session = findSession(sessionId);
	const quiet = !session || isSlashCommand(turn) || isTabTaken(c, session, tabId);
	const beside = quiet ? [] : c.turns.filter((t) => t.besideTabId === tabId && !t.caughtUp);
	const told = beside.filter((t) => !isActive(turnView(session, t).route.status));
	const context = session ? chatContext(session, beside) : undefined;
	const error = deliverToTab(c, turn, sessionId, tabId, origin, context);
	if (!error) for (const t of told) t.caughtUp = true;
	return error;
}

/**
 * Send a turn to the chat's tab, finding that tab first when the chat has none.
 * Runs after `send` has returned. Resolves to the chat's tab afterwards: the one
 * this turn went to, else the one it already had.
 *
 * Routing happens ONCE per chat, for the message that starts it. A follow-up
 * goes where the conversation is, even when its words would match another tab
 * better: "and when does it arrive?" names no subject, and routing it on its own
 * sent it to a stranger. The user moves the chat by choosing (`choice`): a tab,
 * a new tab, or `auto` to have the message routed as if it started the chat.
 * The chat's tab being gone (the user closed it) routes the message too. A
 * message with no choice and no tab follows the Default Tab setting: routed
 * (`auto`), or straight to a new tab (`new`).
 *
 * A Quick Chat tab that is mid-reply does not hold a message up: the message runs
 * beside it (see runsBeside), and the chat stays where it was. Only a tab the user
 * chose by hand for this message is waited for, and an answer the message follows
 * up on. Telling whether it does can take a model call, which this does not wait
 * for: the next message may stand on its own and start at once.
 */
async function routeAndDeliver(
	c: Chat,
	sessionId: string,
	turn: Turn,
	home: Promise<string | null> | null,
	choice: QuickChatTabChoice | null
): Promise<string | null> {
	// The user can press Stop while a tab is being found. Ending the chat is not
	// a stop: the message still goes through (see endChat).
	const stillWanted = () => turn.phase === 'searching';
	const isOpen = (tabId: string) => !!findSession(sessionId)?.aiTabs.some((t) => t.id === tabId);
	let homeTabId: string | null = null;
	try {
		// Even a message for another tab waits here: messages are delivered in
		// the order they were sent, and the chat's tab is decided in that order.
		homeTabId = home ? await home : null;
		if (!stillWanted()) return homeTabId;
		if (choice?.kind === 'new' || choice?.kind === 'tab') {
			c.resumeRefusal = null;
			c.recalledHome = undefined;
			c.homeSelectionKey = undefined;
		} else if (c.resumeRefusal) throw new SessionResumeRefusedError(c.resumeRefusal);
		const previous = [...c.turns].reverse().find((t) => t !== turn && t.tabId === homeTabId);
		const live = findSession(sessionId);
		if (!choice && live && requiresNativeOwnership(live.toolType, previous?.nativeSessionBinding)) {
			const changed =
				(c.homeSelectionKey && describeSelectionChange(c.homeSelectionKey, live)) ||
				(previous?.nativeSessionBinding &&
				!matchesNativeSessionBinding(
					previous.nativeSessionBinding,
					liveTabBinding(live, findTab(live, homeTabId))
				)
					? 'conversation owner'
					: null);
			if (changed) {
				throw new SessionResumeRefusedError(
					`${live.name}'s ${changed} changed since this chat's last message, so Quick Chat ` +
						'will not continue that conversation on its own. Pick its tab to continue there, ' +
						'or start a new chat.'
				);
			}
		}
		if (!findSession(sessionId)) {
			fail(turn, 'The agent is no longer available');
			return homeTabId;
		}

		let tabId: string | null = null;
		let origin: QuickChatRouteOrigin = 'open';
		// With no choice and no tab to follow, the Default Tab setting decides
		// whether Maestro looks for a tab, starts a new one, or uses the day's tab.
		// Images alone name no subject to find a tab by, so they start a new one.
		const daily = choice ? choice.kind === 'daily' : isDailyMode();
		const fresh =
			(choice ? choice.kind === 'new' : quickChatSettings().defaultTab === 'new') ||
			!turn.text.trim();
		// Daily mode: the chat's tab may be an older day's. The day is read now,
		// at send, and an active conversation keeps going (the banner's default).
		const now = Date.now();
		const day = !choice ? dailyDecision(c, findSession(sessionId), now) : null;
		if (day?.decision === 'ask') c.answeredDay = quickChatDay(now);
		const rollsOver = day?.decision === 'roll';
		if (choice?.kind === 'tab') {
			if (!isOpen(choice.tabId)) {
				fail(turn, 'The tab you chose for this message is no longer open');
				return homeTabId;
			}
			tabId = choice.tabId;
		} else if (!choice && homeTabId && isOpen(homeTabId) && !rollsOver) {
			tabId = homeTabId;
			followTab(c, turn, homeTabId);
		} else if (daily) {
			const chosenDay = choice?.kind === 'daily' ? choice.day : undefined;
			const resolved = await resolveDailyTab(c, sessionId, turn, now, chosenDay);
			if (!stillWanted()) return homeTabId;
			if (!resolved) {
				fail(turn, `Could not open ${dailyChoiceTabName({ day: chosenDay }, now)} on this agent`);
				return homeTabId;
			}
			({ tabId, origin } = resolved);
		} else if (!fresh) {
			const routed = await routeToTab(c, sessionId, turn);
			if (!stillWanted()) return homeTabId;
			if (routed) ({ tabId, origin } = routed);
		}
		if (!tabId) {
			// A new tab was asked for, or nothing to continue could be reached.
			const live = findSession(sessionId);
			if (live && turn.selectionKey && turn.selectionKey !== resumeSelectionKey(live)) {
				throw new SessionResumeRefusedError('The agent selection changed before opening a tab.');
			}
			tabId = live ? await createChatTab(c, live, turn.text) : null;
			origin = 'new';
			// Stop pressed while a hosted agent's tab opened. The tab is the chat's and goes with it.
			if (!stillWanted()) return homeTabId;
		}
		if (!tabId) {
			fail(turn, 'Could not open a tab on this agent');
			return homeTabId;
		}
		// These take their place in line behind a message still being checked.
		if (c.followUpCheck && (choice?.kind === 'tab' || isSlashCommand(turn))) {
			await c.followUpCheck;
			if (!stillWanted()) return homeTabId;
		}
		const target = findSession(sessionId);
		if (choice?.kind !== 'tab' && target && runsBeside(c, target, turn, tabId)) {
			const pending = askedBefore(c, turn, target, tabId).filter((a) => a.pending);
			// Images alone say nothing a reader could place, and a tab busy with something
			// else has no question of the chat's to follow up on.
			const mayDepend =
				!!turn.text.trim() &&
				(!!c.followUpCheck || pending.length > 0) &&
				mayFollowUp(
					turn.text,
					pending.map((a) => a.turn.text)
				);
			if (mayDepend) {
				const home = tabId;
				const check = (c.followUpCheck ?? Promise.resolve()).then(() =>
					deliverFollowUp(c, turn, sessionId, home, origin)
				);
				c.followUpCheck = check;
				void check.then(() => {
					if (c.followUpCheck === check) c.followUpCheck = null;
				});
				return home;
			}
			if (await deliverBeside(c, turn, sessionId, tabId)) return tabId;
		}
		// A tab that did not take the message is not the conversation's home.
		return deliverHome(c, turn, sessionId, tabId, origin) ? homeTabId : tabId;
	} catch (error) {
		if (error instanceof SessionResumeRefusedError) {
			if (stillWanted()) {
				c.resumeRefusal = error.message;
				fail(turn, error.message);
			}
			return homeTabId;
		}
		// Routing has a fallback for every failure it expects, so this is a bug.
		// The message must not hang on "searching": say so, and report it.
		captureException(error, { extra: { operation: 'quick-chat-route' } });
		if (stillWanted()) fail(turn, 'Could not send this message');
		return homeTabId;
	} finally {
		notifyChanged();
		scheduleEndedChatsCheck();
	}
}

/** The name of the daily tab a `daily` choice stands for: its day's, else today's. */
function dailyChoiceTabName(choice: { day?: string }, now: number = Date.now()): string {
	return choice.day ? quickChatDailyTabNameForDay(choice.day) : quickChatDailyTabName(now);
}

/**
 * A daily tab by name: the open one, hidden or not, else the newest closed one
 * (both absent when it is gone).
 */
function findDailyTab(session: Session, name: string) {
	const open = session.aiTabs.find(
		(t) => t.name === name && (!isAiTabHidden(t) || isQuickChatDailyTab(t))
	);
	const closed = open
		? undefined
		: (session.unifiedClosedTabHistory ?? []).find(
				(entry) => entry.type === 'ai' && entry.tab.name === name
			);
	return { open, closed };
}

/** Whether a daily tab can be reached: open, or closed and reopenable. */
function hasDailyTab(session: Session, name: string): boolean {
	const { open, closed } = findDailyTab(session, name);
	return Boolean(open || closed);
}

/** Yesterday's daily tab on the agent, open or closed, for the window's tab picker. */
function yesterdayTab(session: Session | null): QuickChatDailyTabRef | null {
	if (!session) return null;
	const day = quickChatYesterday(Date.now());
	const name = quickChatDailyTabNameForDay(day);
	return hasDailyTab(session, name) ? { day, name } : null;
}

/**
 * A day's tab, `Quick Chat <local YYYY-MM-DD>`: the open one, else the newest
 * closed one reopened, else (today's only) a new one. Never a second tab for the
 * same day while one can be reached. `day` picks an earlier day; absent, today.
 */
async function resolveDailyTab(
	c: Chat,
	sessionId: string,
	turn: Turn,
	now: number,
	day?: string
): Promise<{ tabId: string; origin: QuickChatRouteOrigin } | null> {
	const name = dailyChoiceTabName({ day }, now);
	const session = findSession(sessionId);
	if (!session) return null;
	const { open, closed } = findDailyTab(session, name);
	if (open) {
		turn.agentSessionId = open.agentSessionId ?? null;
		const binding = liveTabBinding(session, open);
		turn.nativeSessionBinding = binding && structuredClone(binding);
		return { tabId: open.id, origin: 'open' };
	}
	if (closed) {
		const result = await runRemoteClosedTabCommand({
			action: 'reopen',
			sessionId,
			tabId: closed.tab.id,
			background: true,
		});
		if (result.success && result.tabId && result.tabType === 'ai') {
			adoptReopenedTab(c, sessionId, result.tabId);
			const tab = findTab(findSession(sessionId), result.tabId);
			const binding = liveTabBinding(session, tab);
			turn.agentSessionId = tab?.agentSessionId ?? null;
			turn.nativeSessionBinding = binding && structuredClone(binding);
			return { tabId: result.tabId, origin: 'reopened' };
		}
		// A tab that cannot come back is no reason to drop the message: start the day's tab fresh.
	}
	// An earlier day's tab is gone for good; never make one dated in the past.
	if (day && day !== quickChatDay(now)) return null;
	if (turn.phase !== 'searching') return null;
	const live = findSession(sessionId);
	if (!live) return null;
	const tabId = await createChatTab(c, live, turn.text, { dailyName: name });
	return tabId ? { tabId, origin: 'new' } : null;
}

/**
 * Ask the router which existing conversation a message continues: an open tab,
 * or a closed one reopened for it. Null when it starts something new, or the
 * conversation chosen could not be reached.
 */
async function routeToTab(
	c: Chat,
	sessionId: string,
	turn: Turn
): Promise<{ tabId: string; origin: QuickChatRouteOrigin } | null> {
	const session = findSession(sessionId);
	if (!session) return null;
	const selectionKey = resumeSelectionKey(session);
	turn.selectionKey = selectionKey;
	const target = await routeQuickChatMessage(session, turn.text, {
		currentTabId: currentTab(session, c)?.id ?? null,
		// A copy: the decision is about the chat as it stood when this was sent.
		ownedTabIds: new Set(c.ownedTabIds),
	});
	const current = findSession(sessionId);
	if (!current || resumeSelectionKey(current) !== selectionKey) {
		throw new SessionResumeRefusedError(
			'The agent selection changed while finding this conversation.'
		);
	}
	if (turn.phase !== 'searching') return null;
	if (target.kind === 'open') {
		const before = findTab(session, target.tabId);
		const after = findTab(current, target.tabId);
		const beforeBinding = liveTabBinding(session, before);
		const afterBinding = liveTabBinding(current, after);
		if (!after && session.toolType !== 'grok' && !beforeBinding) return null;
		if (
			!after ||
			before?.agentSessionId !== after.agentSessionId ||
			((beforeBinding || afterBinding) && !matchesNativeSessionBinding(beforeBinding, afterBinding))
		) {
			throw new SessionResumeRefusedError(
				'The selected tab changed while finding this conversation.'
			);
		}
		turn.agentSessionId = before?.agentSessionId ?? null;
		turn.nativeSessionBinding = beforeBinding && structuredClone(beforeBinding);
		return { tabId: target.tabId, origin: 'open' };
	}
	if (target.kind === 'closed') {
		const tabId = await reopenClosedConversation(
			sessionId,
			target,
			() => turn.phase === 'searching',
			(id) => adoptReopenedTab(c, sessionId, id)
		);
		const afterRead = findSession(sessionId);
		if (!afterRead || resumeSelectionKey(afterRead) !== selectionKey) {
			throw new SessionResumeRefusedError(
				'The agent selection changed while reopening this conversation.'
			);
		}
		if (
			tabId &&
			(session.toolType === 'grok' || target.nativeSessionBinding !== undefined) &&
			!matchesNativeSessionBinding(
				target.nativeSessionBinding,
				findTab(afterRead, tabId)?.nativeSessionBinding
			)
		) {
			throw new SessionResumeRefusedError(
				'The selected tab ownership changed while reopening this conversation.'
			);
		}
		turn.nativeSessionBinding = target.nativeSessionBinding;
		turn.agentSessionId = tabId ? (findTab(afterRead, tabId)?.agentSessionId ?? null) : null;
		return tabId ? { tabId, origin: 'reopened' } : null;
	}
	return null;
}

function send(text: string, images: string[], typed: boolean): string | null {
	const session = resolveAgent();
	if (!session) return 'No agent to chat with. Create an agent first.';
	chat.sessionId = session.id;
	if (!chat.id) {
		chat.id = generateId();
		chat.createdAt = Date.now();
	}
	const turn: Turn = {
		id: generateId(),
		text,
		typed,
		images: [...images],
		previews: [],
		timestamp: Date.now(),
		phase: 'searching',
		error: null,
		tabId: null,
		origin: null,
		queuedItemId: null,
		started: false,
		tabName: null,
		reply: [],
		agentSessionId: null,
	};
	chat.turns.push(turn);
	if (images.length > 0) void drawPreviews(turn);
	// Not awaited: the window shows the message as "searching" at once, and the
	// route arrives in a later snapshot. The chat's tab is chained here, before
	// anything awaits, so the next message waits for this one's answer. A tab the
	// user chose is this message's alone to take.
	const c = chat;
	const choice = c.choice;
	c.choice = null;
	const home = routeAndDeliver(c, session.id, turn, c.home, choice);
	c.home = home;
	void home.then((tabId) => {
		// Only the latest message's answer is the chat's tab.
		if (c.home === home) c.homeTabId = tabId;
		notifyChanged();
	});
	return null;
}

/**
 * Draw the window's previews of a turn's images. Snapshots carry these rather
 * than the images, which can be megabytes each and would be resent with every
 * update of the reply. An image that cannot be drawn smaller is shown as it is.
 */
async function drawPreviews(turn: Turn): Promise<void> {
	const previews = await Promise.all(
		turn.images.map((image) =>
			downscaleImageDataUrl(image, QUICK_CHAT_IMAGE_PREVIEW_EDGE).catch(() => image)
		)
	);
	turn.previews = previews;
	notifyChanged();
}

/**
 * Stop the chat's work: interrupt every reply in progress, and withdraw every
 * message that has not started. A tab that is busy with a turn this chat did
 * NOT send (the one a queued message is waiting behind) is left alone.
 *
 * A turn the provider refused may have an automatic recovery waiting to resend
 * it. That recovery resends from its own copy of the prompt, so taking the
 * message out of the queue is not enough: the recovery is ended too, for that
 * tab only.
 */
async function stop(): Promise<void> {
	if (!findSession(chat.sessionId)) return;
	// A message still on its way to a host has no queue item to take back yet. Once the host
	// answers, a queued one is withdrawn from the host's queue below, a running one interrupted.
	await settleHostSends(chat);
	const session = findSession(chat.sessionId);
	if (!session) return;
	const interrupt = new Set<string>();
	for (const turn of chat.turns) {
		if (turn.phase === 'searching') {
			turn.phase = 'cancelled';
			continue;
		}
		if (turn.phase !== 'delivered' || !turn.queuedItemId || !turn.tabId) continue;
		const { status } = turnView(session, turn).route;
		if (status === 'queued') {
			// False means the queue started it in the meantime: it is running now.
			if (removeQueuedItem(session.id, turn.queuedItemId)) turn.phase = 'cancelled';
			else interrupt.add(turn.tabId);
			continue;
		}
		if (status !== 'running') continue;
		if (hasPendingRetry(session.id, turn.tabId)) {
			// What the recovery parked in the queue, if it did, goes with it.
			// Ending a retry already releases its held prompt (`cancelRetry`), so
			// look before cancelling; the remove below covers a recovery that
			// leaves the item behind.
			const parked = !!findSession(session.id)?.executionQueue?.some(
				(item) => item.id === turn.queuedItemId
			);
			cancelRecoveryForTab(session.id, turn.tabId);
			if (removeQueuedItem(session.id, turn.queuedItemId) || parked) turn.phase = 'cancelled';
		}
		interrupt.add(turn.tabId);
	}
	// A reply that finished on its own a moment ago has no process left to
	// interrupt. That is the outcome asked for, not a failed Stop.
	await Promise.all([...interrupt].map((tabId) => interruptTab(session, tabId)));
}

/**
 * Send a message to a new tab instead of the one it went to: the user disagrees
 * with the tab it was routed to, or does not want to wait on it.
 *
 * A message still queued leaves the queue. One that already started is stopped
 * where it is, so it never runs in both tabs, and is sent again in the new tab.
 * One that finished is sent again. One that was waiting in a Quick Chat tab only
 * skips the wait: it runs beside the chat's tab, and the chat stays where it is.
 * Whatever a message left in the old tab stays there:
 * that tab is the user's own, and its transcript is not ours to edit.
 *
 * Without `messageId`, the latest queued message moves.
 */
async function moveToNewTab(messageId: string | undefined): Promise<string | null> {
	// A message on its way to a host is withdrawn or stopped by the id the host gives it.
	await settleHostSends(chat);
	const session = findSession(chat.sessionId);
	const queued = (turn: Turn) => !!session && turnView(session, turn).route.status === 'queued';
	const turn = messageId
		? chat.turns.find((t) => t.id === messageId)
		: [...chat.turns].reverse().find(queued);
	if (!session || !turn) {
		return messageId ? 'That message is not in this chat' : 'No message is waiting in the queue';
	}
	if (turn.phase === 'searching') return 'A tab is still being found for that message';
	if (turn.phase === 'failed' || !turn.tabId) return 'That message did not reach a tab';
	if (
		turn.origin === 'new' &&
		(chat.ownedTabIds.has(turn.tabId) || turn.besideTabId) &&
		!queued(turn)
	) {
		return 'That message is already in a new tab';
	}

	const oldTabId = turn.tabId;
	// A message an automatic recovery holds in the queue already ran once.
	const held = isHeldByRecovery(turn.queuedItemId);
	// One store update decides it: a message taken out of the queue here, and
	// not held, never ran. Anything else may be running in the old tab now.
	const withdrawn = !!turn.queuedItemId && removeQueuedItem(session.id, turn.queuedItemId);
	if (!withdrawn || held) {
		// A recovery resends from its own copy of the prompt. End it, or the
		// message would run again in the old tab after it moved.
		cancelRecoveryForTab(session.id, oldTabId);
		const fresh = findSession(session.id);
		if (fresh && turnView(fresh, turn).route.status === 'running') {
			// A reply that finished on its own a moment ago has nothing to interrupt.
			await interruptTab(fresh, oldTabId);
		}
		// The chat can end while the interrupt is awaited.
		if (!chat.turns.includes(turn)) return null;
	}

	const homeTabId = turn.besideTabId ?? oldTabId;
	const live = findSession(session.id);
	if (
		withdrawn &&
		!held &&
		live &&
		!isSlashCommand(turn) &&
		isQuickChatTab(findTab(live, homeTabId))
	) {
		turn.phase = 'searching';
		if (!(await deliverBeside(chat, turn, live.id, homeTabId))) {
			fail(turn, 'Could not open a tab on this agent');
		}
		return turn.error;
	}
	const tabId = live ? await createChatTab(chat, live, turn.text) : null;
	if (!tabId) return fail(turn, 'Could not open a tab on this agent');
	if (!chat.turns.includes(turn)) return null;
	detachTurn(turn);
	turn.besideTabId = undefined;
	const error = deliverToTab(chat, turn, session.id, tabId, 'new');
	// The conversation moves with it: the next message follows it to the new tab.
	if (!error) {
		chat.home = Promise.resolve(tabId);
		chat.homeTabId = tabId;
	}
	return error;
}

/**
 * Steer a queued message into the reply running in its tab: the queue card's
 * Steer, so it never loses the message or sends it twice (see
 * steerQueuedItem). Without `messageId`, the latest steerable message goes.
 */
async function steer(messageId: string | undefined): Promise<string | null> {
	const session = findSession(chat.sessionId);
	const turn = messageId
		? chat.turns.find((t) => t.id === messageId)
		: session
			? [...chat.turns].reverse().find((t) => turnView(session, t).route.canSteer)
			: undefined;
	if (!session || !turn) {
		return messageId ? 'That message is not in this chat' : 'No queued message can be steered';
	}
	const route = turnView(session, turn).route;
	if (route.status !== 'queued' || !turn.queuedItemId) {
		return 'That message is not waiting in the queue';
	}
	if (!route.canSteer) {
		const item = session.executionQueue.find((i) => i.id === turn.queuedItemId);
		return item?.type === 'command'
			? 'A command cannot be steered. It runs when the current reply ends.'
			: describeSteerBlocked(item && getSteerEligibility(session, item).blockedReason);
	}

	const result = await steerQueuedItem(session.id, turn.queuedItemId);
	switch (result.outcome) {
		case 'delivered':
		case 'settled':
			return null;
		case 'not-steerable':
			return describeSteerBlocked(result.blockedReason);
		case 'not-found':
			return 'That message is no longer in the queue';
		case 'refused':
			return `${steerRefusalSentence(result, 'The agent could not take the message right now.')} It stays queued.`;
		case 'unconfirmed':
			return 'The agent may or may not have the message, so it is paused rather than sent twice.';
		case 'unavailable':
			return 'This client cannot steer a running turn';
	}
}

/**
 * Open a turn's tab in the main window. Keeps the chat if the tab was hidden.
 * `background` gives the tab its chip and leaves this window where it is.
 */
function reveal(messageId: string | undefined, background: boolean): string | null {
	const session = findSession(chat.sessionId);
	const turn = messageId
		? chat.turns.find((t) => t.id === messageId)
		: [...chat.turns].reverse().find((t) => t.phase === 'delivered' && !isBeside(t));
	if (!session || !turn || !turn.tabId) return 'There is no chat to open yet';
	const tab = session.aiTabs.find((t) => t.id === turn.tabId);
	if (!tab) return 'That tab is no longer open';
	if (isAiTabHidden(tab)) {
		// Showing a tab the chat put there means the chat is now kept, so its other
		// tabs come along rather than being deleted later. A day's tab is shown alone,
		// and so is one that answered a single message beside the chat's tab.
		const error =
			isQuickChatDailyTab(tab) || isBeside(turn)
				? applyPersistence(session, tab, true)
				: setChatPersistence(true);
		if (error) return error;
	}
	if (!background) jumpToAgent(session.id, { tabId: tab.id });
	return null;
}

// --- Recent chats ---------------------------------------------------------

/** How often a chat in motion is written to the recent chats list, at most. */
const RECENT_SAVE_INTERVAL_MS = 1_000;
let recentTimer: ReturnType<typeof setTimeout> | null = null;

/** A chat as the recent chats list keeps it; null before its first message. */
function buildRecent(c: Chat): QuickChatRecent | null {
	if (!c.id || !c.sessionId || c.turns.length === 0) return null;
	const session = findSession(c.sessionId);
	let updatedAt = c.createdAt;
	const turns = c.turns.map((turn): QuickChatRecentTurn => {
		// Read through turnView, so the copy is the reply the window shows.
		const reply = turnView(session, turn).reply.filter((m) => m.role !== 'thinking');
		for (const m of [turn, ...reply]) updatedAt = Math.max(updatedAt, m.timestamp);
		return {
			id: turn.id,
			text: turn.text,
			timestamp: turn.timestamp,
			// A message still looking for a tab has none to come back to.
			phase: turn.phase === 'searching' ? 'cancelled' : turn.phase,
			error: turn.error,
			tabId: turn.tabId,
			agentSessionId: turn.agentSessionId,
			nativeSessionBinding: turn.nativeSessionBinding,
			tabName: turn.tabName,
			origin: turn.origin,
			queuedItemId: turn.queuedItemId,
			reply,
			...(turn.besideTabId && { besideTabId: turn.besideTabId }),
			...(turn.caughtUp && { caughtUp: true }),
		};
	});
	const home = [...c.turns].reverse().find((t) => t.tabId && t.tabId === c.homeTabId);
	return {
		id: c.id,
		agentId: c.sessionId,
		agentName: session?.name ?? '',
		persistent: isPersistent(c),
		createdAt: c.createdAt,
		updatedAt,
		homeTabId: c.homeTabId ?? c.recalledHome?.homeTabId ?? null,
		homeAgentSessionId: home?.agentSessionId ?? c.recalledHome?.homeAgentSessionId ?? null,
		homeNativeSessionBinding:
			home?.nativeSessionBinding ?? c.recalledHome?.homeNativeSessionBinding,
		homeTabName: home?.tabName ?? c.recalledHome?.homeTabName ?? null,
		ownedTabIds: [...c.ownedTabIds],
		turns,
	};
}

/** Write a chat (by default the one in the window) to the recent chats list now, when it changed. */
function saveRecentNow(c: Chat = chat): void {
	if (c === chat) {
		if (recentTimer) clearTimeout(recentTimer);
		recentTimer = null;
	}
	const recent = buildRecent(c);
	if (!recent) return;
	const key = JSON.stringify(recent);
	if (key === c.savedRecent) return;
	c.savedRecent = key;
	window.maestro.quickChat.saveRecent(recent);
}

/** Write the chat soon. A reply streaming in is written once per interval, not per chunk. */
function scheduleRecentSave(): void {
	if (!chat.id || recentTimer) return;
	recentTimer = setTimeout(() => saveRecentNow(), RECENT_SAVE_INTERVAL_MS);
}

/** A remembered message, as the thread holds it again. */
function restoreTurn(turn: QuickChatRecentTurn): Turn {
	return {
		id: turn.id,
		text: turn.text,
		images: [],
		previews: [],
		timestamp: turn.timestamp,
		phase: turn.phase,
		error: turn.error,
		tabId: turn.tabId,
		origin: turn.origin,
		queuedItemId: turn.queuedItemId,
		// Its reply is read live while the tab holds its card, and from the copy
		// once it does not (see turnView): it ran, it was not withdrawn.
		started: true,
		tabName: turn.tabName,
		reply: turn.reply,
		agentSessionId: turn.agentSessionId,
		nativeSessionBinding: turn.nativeSessionBinding && structuredClone(turn.nativeSessionBinding),
		besideTabId: turn.besideTabId,
		caughtUp: turn.caughtUp,
	};
}

/**
 * The tab a recalled chat continues in: its tab when still open (or another tab
 * holding its conversation), else its conversation reopened, hidden unless the
 * chat is kept (see adoptReopenedTab). Messages that went to the old tab are
 * pointed at the one found, so their pills open it.
 */
async function restoreHome(sessionId: string, recent: QuickChatRecent): Promise<string | null> {
	const session = findSession(sessionId);
	if (!session) return null;
	const recalled = chat;
	const selectionKey = resumeSelectionKey(session);
	const scoped = session.toolType === 'grok' || recent.homeNativeSessionBinding !== undefined;
	const open =
		session.aiTabs.find((t) => t.id === recent.homeTabId) ??
		(recent.homeAgentSessionId
			? session.aiTabs.find(
					(t) =>
						t.agentSessionId === recent.homeAgentSessionId &&
						(!scoped ||
							matchesNativeSessionBinding(t.nativeSessionBinding, recent.homeNativeSessionBinding))
				)
			: undefined);
	let tabId = open?.id ?? null;
	if (scoped && (recent.homeTabId || recent.homeAgentSessionId) && !recent.homeAgentSessionId) {
		throw new SessionResumeRefusedError(
			'The remembered conversation has no verified native identity.'
		);
	}
	if (
		scoped &&
		open &&
		(open.agentSessionId !== recent.homeAgentSessionId ||
			!matchesNativeSessionBinding(open.nativeSessionBinding, recent.homeNativeSessionBinding))
	) {
		throw new SessionResumeRefusedError('The remembered conversation no longer owns this tab.');
	}
	if ((!tabId || scoped) && recent.homeAgentSessionId) {
		let createdTabId: string | null = null;
		tabId = await reopenClosedConversation(
			sessionId,
			{
				agentSessionId: recent.homeAgentSessionId,
				name: recent.homeTabName,
				ownerAgentId: recent.agentId,
				nativeSessionBinding: recent.homeNativeSessionBinding,
			},
			() => chat === recalled,
			(id) => {
				createdTabId = id;
			}
		);
		const current = findSession(sessionId);
		if (!current || resumeSelectionKey(current) !== selectionKey) {
			throw new SessionResumeRefusedError(
				'The agent selection changed while reopening this conversation.'
			);
		}
		// Another chat took the window while the conversation was being read.
		if (!tabId || chat !== recalled) return null;
		if (
			scoped &&
			!matchesNativeSessionBinding(
				recent.homeNativeSessionBinding,
				findTab(current, tabId)?.nativeSessionBinding
			)
		) {
			throw new SessionResumeRefusedError(
				'The remembered conversation ownership changed while reopening.'
			);
		}
		if (createdTabId === tabId) {
			adoptReopenedTab(recalled, sessionId, tabId);
		} else if (recent.homeTabId === tabId && recent.ownedTabIds.includes(tabId)) {
			recalled.ownedTabIds.add(tabId);
		}
	}
	if (!tabId) return null;
	recalled.homeSelectionKey = selectionKey;
	for (const turn of chat.turns) {
		if (turn.besideTabId === recent.homeTabId) turn.besideTabId = tabId;
		if (
			turn.tabId === recent.homeTabId &&
			(!scoped ||
				matchesNativeSessionBinding(turn.nativeSessionBinding, recent.homeNativeSessionBinding))
		)
			turn.tabId = tabId;
	}
	applyThinking(chat, sessionId, tabId, thinkingMode());
	return tabId;
}

/** Make a chat's agent Quick Chat's agent, as picking it would. */
function adoptAgent(sessionId: string): void {
	const settings = useSettingsStore.getState();
	if (settings.quickChatSettings.agentId !== sessionId) {
		settings.setQuickChatSettings({ ...settings.quickChatSettings, agentId: sessionId });
	}
}

/**
 * Bring back a chat from the recent chats list, in place of the chat in
 * progress (which is saved to the list and ended, as `new` ends it). The chat's
 * agent becomes Quick Chat's agent, as picking it would make it.
 *
 * A chat that is still finishing out of sight comes back as it is, live: its
 * messages still being routed or answered carry on in the window.
 */
async function recall(chatId: string): Promise<string | null> {
	const generation = ++recallGeneration;
	const currentChat = chat;
	if (chatId === chat.id) return null;
	const live = [...endedChats].find((c) => c.id === chatId);
	const liveSession = live && findSession(live.sessionId);
	if (live && liveSession && canChat(liveSession)) {
		endedChats.delete(live);
		endChat();
		chat = live;
		adoptAgent(liveSession.id);
		return null;
	}
	const recent = await window.maestro.quickChat.getRecent(chatId);
	// New chat / agent changes replace the chat; another recall may still be reading.
	if (chat !== currentChat || generation !== recallGeneration) return null;
	if (!recent) return 'That chat is no longer in the recent chats list';
	const session = findSession(recent.agentId);
	if (!session || !canChat(session)) {
		return `The agent this chat was on (${recent.agentName || recent.agentId}) no longer exists`;
	}
	endChat();
	adoptAgent(session.id);
	chat.id = recent.id;
	chat.createdAt = recent.createdAt;
	chat.sessionId = session.id;
	chat.persistent = recent.persistent;
	chat.recalledHome = recent;
	chat.ownedTabIds = new Set(
		recent.ownedTabIds.filter((id) =>
			session.aiTabs.some(
				(t) => t.id === id && session.toolType !== 'grok' && !recent.homeNativeSessionBinding
			)
		)
	);
	chat.turns = recent.turns.map(restoreTurn);
	// Recalling a chat is choosing it: an older day's chat keeps going where it was.
	if (isDailyMode()) chat.answeredDay = quickChatDay(Date.now());
	// A message sent while the tab is being reopened waits for it, like any home.
	const recalled = chat;
	const home = restoreHome(session.id, recent).catch((error: unknown) => {
		if (!(error instanceof SessionResumeRefusedError)) throw error;
		recalled.resumeRefusal = error.message;
		return null;
	});
	recalled.home = home;
	try {
		const tabId = await home;
		if (chat === recalled && recalled.home === home) recalled.homeTabId = tabId;
		return recalled.resumeRefusal;
	} finally {
		notifyChanged();
	}
}

/** Run one command and report the state it leaves behind. */
export async function runQuickChatCommand(
	command: QuickChatCommand
): Promise<QuickChatCommandResult> {
	let error: string | null = null;
	switch (command.type) {
		case 'send': {
			const images = command.images ?? [];
			error =
				command.text.trim() || images.length > 0
					? send(command.text, images, command.typed === true)
					: 'Message cannot be empty';
			break;
		}
		case 'new':
			error = await startNextChat();
			break;
		case 'setPersistent':
			error = setChatPersistence(command.persistent);
			break;
		case 'setTab':
			error = setTab(command.choice);
			break;
		case 'setThinking':
			if (command.mode !== 'cycle' && !THINKING_MODES.includes(command.mode)) {
				error = `Unknown thinking mode: ${String(command.mode)}`;
				break;
			}
			setThinking(command.mode);
			break;
		case 'setAgent': {
			const target = getSessionById(command.agentId);
			if (!target || !canChat(target)) {
				error = `Agent not found: ${command.agentId}`;
				break;
			}
			endChat();
			adoptAgent(target.id);
			break;
		}
		case 'reveal':
			error = reveal(command.messageId, command.background === true);
			break;
		case 'stop':
			await stop();
			break;
		case 'moveToNewTab':
			error = await moveToNewTab(command.messageId);
			break;
		case 'steer':
			error = await steer(command.messageId);
			break;
		case 'recall':
			error = await recall(command.chatId);
			break;
		case 'sync':
			break;
	}
	scheduleRecentSave();
	const snapshot = buildQuickChatSnapshot(error);
	lastPushed = snapshotKey(snapshot);
	return error ? { ok: false, error, snapshot } : { ok: true, snapshot };
}

/** Whether a tab belongs to Quick Chat. Its replies never raise a toast. */
export function isQuickChatTab(tab: Pick<AITab, 'quickChat'> | undefined): boolean {
	return tab?.quickChat === true;
}

// --- Snapshot streaming ---------------------------------------------------

/** Coalesce bursts of streamed output into one push per frame-ish. */
const PUSH_THROTTLE_MS = 120;
let lastPushed = '';
let pushTimer: ReturnType<typeof setTimeout> | null = null;
/** Set while the engine is running; schedules a push after an engine-side change. */
let schedulePush: (() => void) | null = null;

/**
 * Tell the window something changed that no store write announces: a tab was
 * found for a message, or finding one failed.
 */
function notifyChanged(): void {
	schedulePush?.();
}

/** Cheap identity for "did anything the window shows change?". */
function snapshotKey(snapshot: QuickChatSnapshot): string {
	return [
		snapshot.chatId,
		snapshot.agentId,
		snapshot.agentName,
		snapshot.tabId,
		JSON.stringify(snapshot.next),
		snapshot.tabs.map((t) => `${t.id}:${t.name}:${t.busy}:${t.inChat}`).join(','),
		snapshot.persistent,
		snapshot.thinking,
		JSON.stringify(snapshot.dailyRollover),
		snapshot.busy,
		snapshot.busySince,
		snapshot.messages
			.map((m) => {
				const r = m.route;
				const route = r
					? `${r.status}:${r.tabId}:${r.tabName}:${r.tabOpen}:${r.since}:${r.canSteer ?? ''}`
					: '';
				return `${m.id}:${m.role}:${m.text.length}:${m.images?.length ?? 0}:${route}`;
			})
			.join(','),
		snapshot.agents
			.map((a) => `${a.id}:${a.name}:${a.groupName ?? ''}:${a.provider ?? ''}`)
			.join(','),
	].join('|');
}

function pushIfChanged(): void {
	pushTimer = null;
	const snapshot = buildQuickChatSnapshot();
	const key = snapshotKey(snapshot);
	if (key === lastPushed) return;
	lastPushed = key;
	window.maestro.quickChat.pushSnapshot(snapshot);
}

/**
 * Answer commands and stream snapshots until the returned function is called.
 * Snapshots start flowing only once this window has received a command, so in
 * a multi-window setup only the window running the chat reports on it.
 */
export function startQuickChatEngine(): () => void {
	let owner = false;
	const offCommand = window.maestro.quickChat.onCommand((command) => {
		owner = true;
		return runQuickChatCommand(command);
	});
	schedulePush = () => {
		if (!owner || pushTimer) return;
		pushTimer = setTimeout(pushIfChanged, PUSH_THROTTLE_MS);
	};
	const push = schedulePush;
	// The picker follows the Left Bar (see leftBarAgentOrder), so anything that
	// reorders or hides a row there is news too: groups, the active agent (whose
	// hidden group is exempt), Show Hidden, and the Groups+ / Pianola features.
	let freedCheck = false;
	const offSessions = useSessionStore.subscribe((state, previous) => {
		if (
			state.sessions !== previous.sessions ||
			state.groups !== previous.groups ||
			state.activeSessionId !== previous.activeSessionId
		) {
			push();
		}
		// The chat's replies arrive as changes to its agent: keep its list entry current.
		if (state.sessions !== previous.sessions && chat.sessionId) {
			const id = chat.sessionId;
			const changed = (list: Session[]) => list.find((s) => s.id === id);
			if (changed(state.sessions) !== changed(previous.sessions)) scheduleRecentSave();
		}
		// A tab finishing its reply is a session change. Checked after the update
		// that announced it has settled, never from inside it. Ended chats still
		// finishing out of sight are checked too: their messages go through.
		if (state.sessions !== previous.sessions) {
			scheduleEndedChatsCheck();
			if ((chat.turns.length > 0 || endedChats.size > 0) && !freedCheck) {
				freedCheck = true;
				queueMicrotask(() => {
					freedCheck = false;
					for (const c of [chat, ...endedChats]) {
						mergeFinishedTurns(c);
						runFreedTurns(c);
					}
				});
			}
		}
	});
	const offSettings = useSettingsStore.subscribe((state, previous) => {
		if (
			state.showHiddenGroups !== previous.showHiddenGroups ||
			state.encoreFeatures !== previous.encoreFeatures ||
			// The thinking mode, changed from another window or Settings.
			state.quickChatSettings !== previous.quickChatSettings
		) {
			push();
		}
	});
	return () => {
		offCommand();
		offSessions();
		offSettings();
		if (schedulePush === push) schedulePush = null;
		if (pushTimer) clearTimeout(pushTimer);
		pushTimer = null;
		// What the list has not been told yet is not lost with the window.
		if (recentTimer) saveRecentNow();
		if (endedTimer) settleEndedChats();
	};
}

/**
 * Search service (internally Recall): the store side of the all-agents search.
 * The Search modal and `maestro-cli search` both come through here, so the
 * corpus, the search, the jump and the tab open exist once. The pure core is
 * `utils/recallSearch.ts`; the design record is `docs/recall-spec.md`.
 */
import type { LogEntry, Session } from '../types';
import type { SshRemoteConfig } from '../../shared/types';
import type { HistoryTabSummary } from '../../shared/history';
import { filterLiveAgents } from '../../shared/agentVisibility';
import { isExpectedBridgeError } from '../../shared/bridgeError';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { buildSessionDeepLink } from '../../shared/deep-link-urls';
import { mergeDeferredLogs } from '../../shared/deferredSessionContent';
import {
	RECALL_DEFAULT_CLI_LIMIT,
	type RecallCommandRequest,
	type RecallCommandResult,
	type RecallOpenTabOutcome,
	type RecallWireHit,
	type RecallWireRecentTab,
	type RecallWireTabHit,
} from '../../shared/recallCommands';
import { selectActiveSession, updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { getSessionSshRemoteId, isSessionRemote } from '../utils/sessionHelpers';
import { outputSearchKeyFor } from '../utils/outputSearch';
import { noteDesktopAiTabSelection } from '../utils/desktopTabSelectionSync';
import { isWebDesktop } from '../utils/runtimeContext';
import { clearRecentSearches, readRecentSearches } from '../utils/recentSearches';
import { captureException } from '../utils/sentry';
import { revealAiTab } from '../utils/tabHelpers';
import {
	RECALL_LOCAL_HOST,
	RECALL_SPEAKER_LABELS,
	buildRecallCorpus,
	recentRecallTabs,
	resolveRecallWireFilters,
	searchRecall,
	searchableAiTabs,
	type RecallCorpusAgent,
	type RecallHit,
	type RecallHostInfo,
	type RecallRecentTab,
	type RecallTabHit,
} from '../utils/recallSearch';
import { jumpToAgent } from './agentNavigation';
import { runRemoteClosedTabCommand } from './closedTabCommands';
import { ipcCache } from './ipcWrapper';
import { getSessionResumer } from './sessionResumer';

/** SSH remote id to its display name, filled by `refreshRecallHostNames()`. */
const sshRemoteNames = new Map<string, string>();

/**
 * Load SSH remote names for the Host facet. Shares the 30 s cache key with
 * `useSshRemotes()`, so opening Recall after Settings costs no IPC call. A
 * failed read leaves the facet showing remote ids, which is still usable.
 */
export async function refreshRecallHostNames(): Promise<void> {
	try {
		const result = await ipcCache.getOrFetch(
			'ssh-configs',
			() => window.maestro.sshRemote.getConfigs(),
			30000
		);
		if (!result?.success || !result.configs) return;
		sshRemoteNames.clear();
		for (const config of result.configs as SshRemoteConfig[]) {
			sshRemoteNames.set(config.id, config.name || config.id);
		}
	} catch {
		// Expected when the bridge is down (web-desktop reconnecting): keep the ids.
	}
}

/** Where an agent's conversation runs: Local, an SSH remote, or a Federation host. */
export function recallHostInfoFor(session: Session): RecallHostInfo {
	const lifted = readLiftedTo(session.liftedTo);
	if (lifted) {
		const peer = usePeerMirrorStore.getState().peers[lifted.peer];
		return { key: `peer:${lifted.peer}`, label: peer?.name || lifted.peer };
	}
	if (isSessionRemote(session)) {
		const remoteId = getSessionSshRemoteId(session) ?? 'ssh';
		return { key: `ssh:${remoteId}`, label: sshRemoteNames.get(remoteId) ?? remoteId };
	}
	return RECALL_LOCAL_HOST;
}

export type DeferredRecallTabLogs = ReadonlyMap<string, ReadonlyMap<string, LogEntry[]>>;

/**
 * On web-desktop/Lite, inactive or MRU-dehydrated sessions omit transcript logs
 * (`deferredContent.tabIds`). Load current owning-renderer transcripts via
 * `getDeferredContent` one tab at a time into a temporary lookup map so
 * dehydrated tabs remain searchable (including messages beyond the 100-row
 * persistence cap) without piling multiple large replies into the host's
 * 8 MiB `sendBounded` WebSocket backlog or permanently inflating the live store.
 */
export async function loadDeferredRecallSessions(options?: {
	isCancelled?: () => boolean;
}): Promise<Map<string, Map<string, LogEntry[]>>> {
	const result = new Map<string, Map<string, LogEntry[]>>();
	if (!isWebDesktop()) return result;
	const getDeferredContent = window.maestro?.sessions?.getDeferredContent;
	if (!getDeferredContent) return result;
	const { sessions } = useSessionStore.getState();
	const live = filterLiveAgents(sessions, useSettingsStore.getState().encoreFeatures);
	const targets: Array<{ sessionId: string; tabId: string }> = [];
	for (const session of live) {
		const deferredTabIds = session.deferredContent?.tabIds;
		if (!deferredTabIds?.length) continue;
		const deferredSet = new Set(deferredTabIds);
		for (const tab of searchableAiTabs(session.aiTabs)) {
			if (deferredSet.has(tab.id)) {
				targets.push({ sessionId: session.id, tabId: tab.id });
			}
		}
	}
	if (targets.length === 0) return result;

	let reportedUnexpected = false;
	for (const target of targets) {
		if (options?.isCancelled?.()) break;
		try {
			const content = await getDeferredContent(target.sessionId, target.tabId, false);
			if (options?.isCancelled?.()) break;
			if (content?.logs?.length) {
				let byTab = result.get(target.sessionId);
				if (!byTab) {
					byTab = new Map<string, LogEntry[]>();
					result.set(target.sessionId, byTab);
				}
				byTab.set(target.tabId, content.logs as LogEntry[]);
			}
		} catch (err) {
			if (!isExpectedBridgeError(err) && !reportedUnexpected) {
				reportedUnexpected = true;
				captureException(err, {
					extra: {
						operation: 'recall.loadDeferredContent',
						sessionId: target.sessionId,
						tabId: target.tabId,
					},
				});
			}
		}
	}
	return result;
}

export type RecallHistoryTabs = ReadonlyMap<string, readonly HistoryTabSummary[]>;

/**
 * Every named conversation each live agent's History remembers, for tab hits
 * on tabs long gone from the closed-tab stack. One IPC call per agent, folded
 * in the main process. A failed read leaves that agent's History tabs out:
 * open and closed tabs still match.
 */
export async function loadRecallHistoryTabs(options?: {
	isCancelled?: () => boolean;
}): Promise<Map<string, HistoryTabSummary[]>> {
	const result = new Map<string, HistoryTabSummary[]>();
	const listTabNames = window.maestro?.history?.listTabNames;
	if (!listTabNames) return result;
	const { sessions } = useSessionStore.getState();
	const live = filterLiveAgents(sessions, useSettingsStore.getState().encoreFeatures);
	let reportedUnexpected = false;
	await Promise.all(
		live.map(async (session) => {
			try {
				const summaries = await listTabNames(session.id);
				if (options?.isCancelled?.()) return;
				if (Array.isArray(summaries) && summaries.length) result.set(session.id, summaries);
			} catch (err) {
				if (!isExpectedBridgeError(err) && !reportedUnexpected) {
					reportedUnexpected = true;
					captureException(err, {
						extra: { operation: 'recall.loadHistoryTabs', sessionId: session.id },
					});
				}
			}
		})
	);
	return result;
}

/** The corpus as it stands right now: every live agent's searchable tabs. */
export function gatherRecallCorpus(
	deferredHydrated?: DeferredRecallTabLogs,
	historyTabs?: RecallHistoryTabs
): RecallCorpusAgent[] {
	const { sessions, groups } = useSessionStore.getState();
	const live = filterLiveAgents(sessions, useSettingsStore.getState().encoreFeatures);
	const merged =
		deferredHydrated && deferredHydrated.size > 0
			? live.map((session) => {
					const deferredTabIds = session.deferredContent?.tabIds;
					if (!deferredTabIds?.length) return session;
					const storedByTab = deferredHydrated.get(session.id);
					if (!storedByTab?.size) return session;
					const deferredSet = new Set(deferredTabIds);
					const aiTabs = (session.aiTabs ?? []).map((tab) => {
						if (!deferredSet.has(tab.id)) return tab;
						const storedLogs = storedByTab.get(tab.id);
						if (!storedLogs?.length) return tab;
						return {
							...tab,
							logs: tab.logs.length > 0 ? mergeDeferredLogs(storedLogs, tab.logs) : storedLogs,
						};
					});
					return { ...session, aiTabs };
				})
			: live;
	return buildRecallCorpus(
		merged,
		groups,
		recallHostInfoFor,
		(agentId) => historyTabs?.get(agentId) ?? []
	);
}

/** The tabs Search offers before anything is typed, without the one on screen. */
export function gatherRecentRecallTabs(corpus: RecallCorpusAgent[]): RecallRecentTab[] {
	const active = selectActiveSession(useSessionStore.getState());
	return recentRecallTabs(corpus, {
		except: active?.activeTabId ? { agentId: active.id, tabId: active.activeTabId } : undefined,
	});
}

export interface RecallJumpTarget {
	agentId: string;
	tabId: string;
	logId: string;
	/** Seeds the tab's Find bar; absent leaves the Find bar alone. */
	query?: string;
	regex?: boolean;
}

export type RecallJumpOutcome =
	| { ok: true; tabId: string; reopened: boolean }
	| { ok: false; error: string };

/** Show a tab in its agent. A hidden one (a Quick Chat daily tab) gets its chip: the user opened it. */
function showTab(agentId: string, tabId: string): boolean {
	updateSessionWith(agentId, (s) => revealAiTab(s, tabId));
	return jumpToAgent(agentId, { tabId });
}

/**
 * Take the user to one message: reopen its tab if it is closed, switch to the
 * agent and the tab, seed the tab's Find bar with the query, and leave a jump
 * request the transcript consumes to scroll to the message and flash it.
 */
export async function jumpToRecallHit(target: RecallJumpTarget): Promise<RecallJumpOutcome> {
	const session = useSessionStore.getState().sessions.find((s) => s.id === target.agentId);
	if (!session) return { ok: false, error: `Agent not found: ${target.agentId}` };

	let tabId = target.tabId;
	let reopened = false;
	if (!session.aiTabs?.some((t) => t.id === tabId)) {
		const closed = session.unifiedClosedTabHistory?.some(
			(entry) => entry.type === 'ai' && entry.tab.id === tabId
		);
		if (!closed) return { ok: false, error: `Tab not found: ${tabId}` };
		// Background: this function does the navigation itself, once the tab is back.
		const result = await runRemoteClosedTabCommand({
			action: 'reopen',
			sessionId: target.agentId,
			tabId,
			background: true,
		});
		if (!result.success || !result.tabId) {
			return { ok: false, error: result.error ?? `Could not reopen tab ${tabId}` };
		}
		tabId = result.tabId;
		reopened = true;
	}

	if (!showTab(target.agentId, tabId)) {
		return { ok: false, error: `Agent not found: ${target.agentId}` };
	}
	if (!isWebDesktop()) noteDesktopAiTabSelection(target.agentId, tabId);

	const ui = useUIStore.getState();
	if (target.query) {
		const searchKey = outputSearchKeyFor(target.agentId, tabId);
		ui.setOutputSearchQuery(searchKey, target.query);
		ui.setOutputSearchRegex(searchKey, target.regex === true);
		ui.setOutputSearchOpen(searchKey, true);
	}
	ui.setPendingLogJump({ sessionId: target.agentId, tabId, logId: target.logId });
	ui.setActiveFocus('main');
	return { ok: true, tabId, reopened };
}

export type RecallOpenTabResult =
	| ({ ok: true } & RecallOpenTabOutcome)
	| { ok: false; error: string };

/**
 * Take the user to one tab: switch to it when open, reopen it from the
 * closed-tab stack, or resume it from its provider session when only History
 * remembers it. `tab` is a tab id or, for a History-only tab, the provider
 * session id.
 */
export async function openRecallTab(target: {
	agentId: string;
	tab: string;
	/** The name History knew it by, for a tab resumed from History. */
	tabName?: string;
}): Promise<RecallOpenTabResult> {
	const { agentId, tab } = target;
	const session = useSessionStore.getState().sessions.find((s) => s.id === agentId);
	if (!session) return { ok: false, error: `Agent not found: ${agentId}` };

	const goTo = (tabId: string, via: RecallOpenTabOutcome['via']): RecallOpenTabResult => {
		if (!showTab(agentId, tabId)) return { ok: false, error: `Agent not found: ${agentId}` };
		if (!isWebDesktop()) noteDesktopAiTabSelection(agentId, tabId);
		useUIStore.getState().setActiveFocus('main');
		return { ok: true, agentId, tabId, via };
	};

	const openTab = session.aiTabs?.find((t) => t.id === tab || t.agentSessionId === tab);
	if (openTab) return goTo(openTab.id, 'open');

	const closed = session.unifiedClosedTabHistory?.find(
		(entry) => entry.type === 'ai' && (entry.tab.id === tab || entry.tab.agentSessionId === tab)
	);
	if (closed && closed.type === 'ai') {
		// Background: this function does the navigation itself, once the tab is back.
		const result = await runRemoteClosedTabCommand({
			action: 'reopen',
			sessionId: agentId,
			tabId: closed.tab.id,
			background: true,
		});
		if (!result.success || !result.tabId) {
			return { ok: false, error: result.error ?? `Could not reopen tab ${closed.tab.id}` };
		}
		return goTo(result.tabId, 'reopened');
	}

	// Known only from History: resume the provider session into a new tab.
	const resume = getSessionResumer();
	if (!resume) return { ok: false, error: 'This window cannot reopen conversations' };
	const resumed = await resume(tab, undefined, target.tabName, undefined, undefined, undefined, {
		targetSessionId: agentId,
	});
	if (!resumed) return { ok: false, error: `Could not reopen the conversation ${tab}` };
	const reopened = useSessionStore
		.getState()
		.sessions.find((s) => s.id === agentId)
		?.aiTabs?.find((t) => t.agentSessionId === tab);
	if (!reopened) return { ok: false, error: `Could not reopen the conversation ${tab}` };
	return goTo(reopened.id, 'resumed');
}

/** `maestro://session/<agent>/tab/<tab>` for a hit, the actions menu's Copy deep link. */
export function recallHitDeepLink(hit: Pick<RecallHit, 'agentId' | 'tabId'>): string {
	return buildSessionDeepLink(hit.agentId, hit.tabId);
}

export function toRecallWireHit(hit: RecallHit): RecallWireHit {
	return {
		agentId: hit.agentId,
		agentName: hit.agentName,
		tabId: hit.tabId,
		tabName: hit.tabName,
		logId: hit.logId,
		timestamp: hit.timestamp,
		speaker: RECALL_SPEAKER_LABELS[hit.speaker],
		snippet: hit.snippet,
		closed: hit.closed,
		group: hit.groupLabel,
		provider: hit.providerLabel,
		host: hit.hostLabel,
		agentSessionId: hit.agentSessionId,
		deepLink: recallHitDeepLink(hit),
	};
}

export function toRecallWireTabHit(hit: RecallTabHit): RecallWireTabHit {
	return {
		agentId: hit.agentId,
		agentName: hit.agentName,
		tabId: hit.tabId,
		tabName: hit.tabName,
		state: hit.tabState,
		agentSessionId: hit.agentSessionId,
		firstActivity: hit.firstTimestamp,
		lastActivity: hit.timestamp,
		turnCount: hit.turnCount,
		group: hit.groupLabel,
		provider: hit.providerLabel,
		host: hit.hostLabel,
	};
}

function toRecallWireRecentTab(tab: RecallRecentTab): RecallWireRecentTab {
	return {
		agentId: tab.agentId,
		agentName: tab.agentName,
		tabId: tab.tabId,
		tabName: tab.tabName,
		state: tab.tabState,
		agentSessionId: tab.agentSessionId,
		lastActivity: tab.timestamp,
	};
}

/** Run one `maestro-cli search` command in this window. */
export async function runRemoteRecallCommand(
	request: RecallCommandRequest
): Promise<RecallCommandResult> {
	if (request.action === 'search') {
		const [, deferredHydrated, historyTabs] = await Promise.all([
			refreshRecallHostNames(),
			loadDeferredRecallSessions(),
			request.scope === 'messages' ? Promise.resolve(undefined) : loadRecallHistoryTabs(),
		]);
		const corpus = gatherRecallCorpus(deferredHydrated, historyTabs);
		const resolved = resolveRecallWireFilters(corpus, request.filters);
		if (!resolved.ok) return { success: false, error: resolved.error };
		const result = searchRecall(corpus, request.query, {
			regex: request.regex,
			caseSensitive: request.caseSensitive,
			agentIds: request.agentIds,
			filters: resolved.filters,
			scope: request.scope,
			since: request.since,
			until: request.until,
			limit: request.limit ?? RECALL_DEFAULT_CLI_LIMIT,
			tabLimit: request.limit ?? RECALL_DEFAULT_CLI_LIMIT,
		});
		if (result.error) return { success: false, error: result.error };
		return {
			success: true,
			hits: result.hits.map(toRecallWireHit),
			totalMatches: result.totalMatches,
			tabHits: result.tabHits.map(toRecallWireTabHit),
			totalTabMatches: result.totalTabMatches,
			truncated: result.truncated,
			agentCount: result.agentCount,
		};
	}

	if (request.action === 'recent') {
		if (request.clear) clearRecentSearches();
		const corpus = gatherRecallCorpus(undefined, await loadRecallHistoryTabs());
		return {
			success: true,
			recentSearches: readRecentSearches(),
			recentTabs: gatherRecentRecallTabs(corpus).map(toRecallWireRecentTab),
		};
	}

	if (request.action === 'openTab') {
		const opened = await openRecallTab({ agentId: request.agentId, tab: request.tab });
		if (!opened.ok) return { success: false, error: opened.error };
		return {
			success: true,
			openedTab: { agentId: opened.agentId, tabId: opened.tabId, via: opened.via },
		};
	}

	const outcome = await jumpToRecallHit(request);
	if (!outcome.ok) return { success: false, error: outcome.error };
	return {
		success: true,
		opened: {
			agentId: request.agentId,
			tabId: outcome.tabId,
			logId: request.logId,
			reopened: outcome.reopened,
		},
	};
}

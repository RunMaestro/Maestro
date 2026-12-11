/**
 * Recall service: the store side of the all-agents search. The Recall modal and
 * `maestro-cli recall` both come through here, so the corpus, the search and the
 * jump exist once. The pure core is `utils/recallSearch.ts`; the design record is
 * `docs/recall-spec.md`.
 */
import type { LogEntry, Session } from '../types';
import type { SshRemoteConfig } from '../../shared/types';
import { filterLiveAgents } from '../../shared/agentVisibility';
import { isExpectedBridgeError } from '../../shared/bridgeError';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { buildSessionDeepLink } from '../../shared/deep-link-urls';
import { mergeDeferredLogs } from '../../shared/deferredSessionContent';
import {
	RECALL_DEFAULT_CLI_LIMIT,
	type RecallCommandRequest,
	type RecallCommandResult,
	type RecallWireHit,
} from '../../shared/recallCommands';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { getSessionSshRemoteId, isSessionRemote } from '../utils/sessionHelpers';
import { outputSearchKeyFor } from '../utils/outputSearch';
import { noteDesktopAiTabSelection } from '../utils/desktopTabSelectionSync';
import { isWebDesktop } from '../utils/runtimeContext';
import { captureException } from '../utils/sentry';
import { visibleAiTabs } from '../utils/unifiedTabOrderUtils';
import {
	RECALL_LOCAL_HOST,
	RECALL_SPEAKER_LABELS,
	buildRecallCorpus,
	resolveRecallWireFilters,
	searchRecall,
	type RecallCorpusAgent,
	type RecallHit,
	type RecallHostInfo,
} from '../utils/recallSearch';
import { jumpToAgent } from './agentNavigation';
import { runRemoteClosedTabCommand } from './closedTabCommands';
import { ipcCache } from './ipcWrapper';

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

const DEFERRED_RECALL_READ_CONCURRENCY = 6;

export type DeferredRecallTabLogs = ReadonlyMap<string, ReadonlyMap<string, LogEntry[]>>;

/**
 * On web-desktop/Lite, inactive or MRU-dehydrated sessions omit transcript logs
 * (`deferredContent.tabIds`). Load current owning-renderer transcripts via
 * `getDeferredContent` with bounded concurrency into a temporary lookup map so
 * dehydrated tabs remain searchable (including messages beyond the 100-row
 * persistence cap) without permanently inflating the live session store.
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
		for (const tab of visibleAiTabs(session.aiTabs)) {
			if (deferredSet.has(tab.id)) {
				targets.push({ sessionId: session.id, tabId: tab.id });
			}
		}
	}
	if (targets.length === 0) return result;

	let cursor = 0;
	let reportedUnexpected = false;
	const worker = async (): Promise<void> => {
		while (cursor < targets.length) {
			if (options?.isCancelled?.()) return;
			const target = targets[cursor++];
			try {
				const content = await getDeferredContent(target.sessionId, target.tabId, false);
				if (options?.isCancelled?.()) return;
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
	};
	const workerCount = Math.min(DEFERRED_RECALL_READ_CONCURRENCY, targets.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return result;
}

/** The corpus as it stands right now: every live agent's searchable tabs. */
export function gatherRecallCorpus(deferredHydrated?: DeferredRecallTabLogs): RecallCorpusAgent[] {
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
	return buildRecallCorpus(merged, groups, recallHostInfoFor);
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

	if (!jumpToAgent(target.agentId, { tabId })) {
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

/**
 * Run one `maestro-cli recall` command in this window. Refuses while Recall is
 * off, so a stale CLI or a raw bridge message cannot reach a disabled feature.
 */
export async function runRemoteRecallCommand(
	request: RecallCommandRequest
): Promise<RecallCommandResult> {
	if (!useSettingsStore.getState().encoreFeatures.recall) {
		return {
			success: false,
			error:
				'Recall is off. Turn it on in Settings > Encore Features (maestro-cli encore enable recall).',
		};
	}

	if (request.action === 'search') {
		const [, deferredHydrated] = await Promise.all([
			refreshRecallHostNames(),
			loadDeferredRecallSessions(),
		]);
		const corpus = gatherRecallCorpus(deferredHydrated);
		const resolved = resolveRecallWireFilters(corpus, request.filters);
		if (!resolved.ok) return { success: false, error: resolved.error };
		const result = searchRecall(corpus, request.query, {
			regex: request.regex,
			caseSensitive: request.caseSensitive,
			agentIds: request.agentIds,
			filters: resolved.filters,
			limit: request.limit ?? RECALL_DEFAULT_CLI_LIMIT,
		});
		if (result.error) return { success: false, error: result.error };
		return {
			success: true,
			hits: result.hits.map(toRecallWireHit),
			totalMatches: result.totalMatches,
			truncated: result.truncated,
			agentCount: result.agentCount,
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

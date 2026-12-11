/**
 * Recall service: the store side of the all-agents search. The Recall modal and
 * `maestro-cli recall` both come through here, so the corpus, the search and the
 * jump exist once. The pure core is `utils/recallSearch.ts`; the design record is
 * `docs/recall-spec.md`.
 */
import type { Session } from '../types';
import type { SshRemoteConfig } from '../../shared/types';
import { filterLiveAgents } from '../../shared/agentVisibility';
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

/**
 * On web-desktop/Lite, inactive or MRU-dehydrated sessions omit transcript logs
 * (`deferredContent.tabIds`). Load the host's full session transcripts into a
 * temporary lookup map for Recall so dehydrated sessions remain searchable
 * without permanently inflating the live session store.
 */
export async function loadDeferredRecallSessions(): Promise<Map<string, Session>> {
	if (!isWebDesktop()) return new Map();
	const { sessions } = useSessionStore.getState();
	const live = filterLiveAgents(sessions, useSettingsStore.getState().encoreFeatures);
	if (!live.some((session) => (session.deferredContent?.tabIds?.length ?? 0) > 0)) {
		return new Map();
	}
	try {
		const loaded = await window.maestro.sessions.getAll();
		if (!Array.isArray(loaded)) return new Map();
		const byId = new Map<string, Session>();
		for (const session of loaded) {
			if (session?.id) byId.set(session.id, session as Session);
		}
		return byId;
	} catch {
		// Expected when the bridge is down (web-desktop reconnecting): search in-memory logs only.
		return new Map();
	}
}

/** The corpus as it stands right now: every live agent's searchable tabs. */
export function gatherRecallCorpus(
	deferredHydrated?: ReadonlyMap<string, Session>
): RecallCorpusAgent[] {
	const { sessions, groups } = useSessionStore.getState();
	const live = filterLiveAgents(sessions, useSettingsStore.getState().encoreFeatures);
	const merged =
		deferredHydrated && deferredHydrated.size > 0
			? live.map((session) => {
					const deferredTabIds = session.deferredContent?.tabIds;
					if (!deferredTabIds?.length) return session;
					const stored = deferredHydrated.get(session.id);
					if (!stored) return session;
					const deferredSet = new Set(deferredTabIds);
					const storedTabsById = new Map((stored.aiTabs ?? []).map((t) => [t.id, t]));
					const aiTabs = (session.aiTabs ?? []).map((tab) => {
						if (!deferredSet.has(tab.id)) return tab;
						const storedTab = storedTabsById.get(tab.id);
						if (!storedTab?.logs?.length) return tab;
						return {
							...tab,
							logs:
								tab.logs.length > 0 ? mergeDeferredLogs(storedTab.logs, tab.logs) : storedTab.logs,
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

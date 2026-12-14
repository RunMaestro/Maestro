/**
 * Browser bootstrap projection and the merge that makes it safe to persist.
 *
 * A web-desktop client boots from `sessions:getBootstrap`, which strips every
 * AI tab transcript, the legacy session-level logs, and command history so a
 * phone does not have to parse the whole sessions file before the agent list
 * appears. The projected record carries a `deferredContent` marker naming what
 * was left behind. The browser loads those pieces on demand
 * (`readDeferredContent`), and every browser save goes back through
 * `mergeDeferredSessionContent`, which restores whatever is still unloaded from
 * the full stored record before the write reaches disk.
 *
 * Pure functions over `StoredSession`: the IPC handlers in
 * `ipc/handlers/persistence.ts` own the store and the write queue.
 */

import type { StoredSession } from './types';
import type { SessionRuntimeSnapshot } from '../../shared/sessionTranscript';
import { unloadedFileTreeState } from '../../shared/fileTreeCache';
import { canonicalJson } from '../../shared/canonicalJson';
import { isSparseRow } from '../../shared/sessionPersistenceMerge';
import {
	MAX_PERSISTED_AI_COMMAND_HISTORY,
	mergeDeferredItems,
	mergeDeferredLogs,
	trimPersistedTabLogs,
	type DeferredSessionContent,
} from '../../shared/deferredSessionContent';

type StoredAiTab = {
	id: string;
	logs: { id?: string; timestamp?: number; source?: string; shellCommand?: unknown }[];
	documentOrigin?: { path: string };
};

/** What `sessions:getDeferredContent` returns for one agent. */
export interface DeferredContentPayload {
	logs?: StoredAiTab['logs'];
	shellLogs?: unknown[];
	agentCommands?: unknown[];
	agentCommandsScope?: string;
	aiCommandHistory?: string[];
	transcriptSnapshots?: SessionRuntimeSnapshot[];
}

/**
 * Map every AI tab an agent holds, open or snoozed (alone or inside a snoozed
 * group). Returning `undefined` drops the tab; a snoozed group left with no
 * members is dropped with it.
 */
function mapStoredAiTabs(
	session: StoredSession,
	mapTab: (tab: StoredAiTab, isSparse: boolean) => StoredAiTab | undefined
): StoredSession {
	return {
		...session,
		aiTabs: session.aiTabs?.flatMap((tab: StoredAiTab) => {
			const mapped = mapTab(tab, isSparseRow(tab));
			return mapped ? [mapped] : [];
		}),
		snoozedTabs: session.snoozedTabs?.flatMap((entry: StoredSession) => {
			const entrySparse = Boolean(isSparseRow(entry));
			if (entry.type === 'group') {
				if (entrySparse && entry.members === undefined) return [entry];
				const members = entry.members?.flatMap((member: StoredSession) => {
					if (member.type !== 'ai') return [member];
					const memberSparse = Boolean(isSparseRow(member));
					if ((entrySparse || memberSparse) && member.tab === undefined) return [member];
					const tabSparse = Boolean(isSparseRow(member.tab));
					const tab = mapTab(member.tab, entrySparse || memberSparse || tabSparse);
					return tab ? [{ ...member, tab }] : [];
				});
				return members?.length || !entry.members?.length ? [{ ...entry, members }] : [];
			}
			if (entry.type !== 'ai') return [entry];
			if (entrySparse && entry.tab === undefined) return [entry];
			const tabSparse = Boolean(isSparseRow(entry.tab));
			const tab = mapTab(entry.tab, entrySparse || tabSparse);
			return tab ? [{ ...entry, tab }] : [];
		}),
	};
}

/** Find an AI tab by id, whether it is open or parked in a snooze. */
export function findStoredAiTab(session: StoredSession, tabId: string): StoredAiTab | undefined {
	const open = (session.aiTabs as StoredAiTab[] | undefined)?.find((tab) => tab.id === tabId);
	if (open) return open;
	for (const entry of session.snoozedTabs ?? []) {
		if (entry.type === 'ai' && entry.tab?.id === tabId) return entry.tab;
		if (entry.type === 'group') {
			const member = entry.members?.find(
				(item: StoredSession) => item.type === 'ai' && item.tab?.id === tabId
			);
			if (member) return member.tab;
		}
	}
	return undefined;
}

/** The thin record a browser client boots from. */
export function projectWebSession(session: StoredSession): StoredSession {
	const tabIds: string[] = [];
	const projected = mapStoredAiTabs(session, (tab) => {
		tabIds.push(tab.id);
		return { ...tab, logs: [] };
	});
	// A legacy agent without createdAt must retain its historical age even though
	// the browser never receives the log timestamps used by renderer restoration.
	let createdAt = session.createdAt;
	if (!createdAt) {
		let earliest = Infinity;
		for (const tab of session.aiTabs ?? []) {
			if (tab.createdAt) earliest = Math.min(earliest, tab.createdAt);
			for (const log of tab.logs ?? []) {
				if (log.timestamp) earliest = Math.min(earliest, log.timestamp);
			}
		}
		for (const item of session.workLog ?? []) {
			if (item.timestamp) earliest = Math.min(earliest, item.timestamp);
		}
		createdAt = earliest === Infinity ? Date.now() : earliest;
	}
	// Closed-tab stacks belong to each client: a browser keeps its own in memory
	// and never sees or writes the host's. Oversized cached gitBranches/gitTags
	// lists (>12 entries) can add 300KB+ to bootstrap across dozens of repos, so
	// strip only large lists while preserving small host git metadata intact.
	const {
		closedTabHistory: _closedTabHistory,
		unifiedClosedTabHistory: _unifiedClosedTabHistory,
		gitBranches,
		gitTags,
		gitRefsCacheTime,
		...withoutClosedTabs
	} = projected;
	const keepGitBranches =
		Array.isArray(gitBranches) && gitBranches.length <= 12 ? gitBranches : undefined;
	const keepGitTags = Array.isArray(gitTags) && gitTags.length <= 12 ? gitTags : undefined;
	const keepGitRefsCacheTime =
		keepGitBranches !== undefined || keepGitTags !== undefined ? gitRefsCacheTime : undefined;
	return {
		...withoutClosedTabs,
		...(keepGitBranches !== undefined ? { gitBranches: keepGitBranches } : {}),
		...(keepGitTags !== undefined ? { gitTags: keepGitTags } : {}),
		...(keepGitRefsCacheTime !== undefined ? { gitRefsCacheTime: keepGitRefsCacheTime } : {}),
		// The browser scans its own tree on activation; a stored one is megabytes
		// a phone would download, and a write that kept it is not this read's fault.
		...unloadedFileTreeState(),
		createdAt,
		aiLogs: [],
		shellLogs: [],
		agentCommands: undefined,
		aiCommandHistory: undefined,
		deferredContent: { tabIds, commands: true } satisfies DeferredSessionContent,
	};
}

/**
 * The deferred pieces of one stored agent: a tab's transcript, the
 * session-level command content, or both. Throws when the agent or the tab is
 * gone, so the browser keeps its marker and can retry instead of treating
 * "no longer exists" as "empty".
 */
export function readDeferredContent(
	session: StoredSession | undefined,
	sessionId: string,
	tabId: string | null,
	includeCommands: boolean
): DeferredContentPayload {
	if (!session) throw new Error(`Agent ${sessionId} no longer exists`);
	const tab = tabId ? findStoredAiTab(session, tabId) : undefined;
	if (tabId && !tab) throw new Error(`Tab ${tabId} no longer exists`);
	return {
		...(tab ? { logs: tab.logs ?? [] } : {}),
		...(includeCommands
			? {
					shellLogs: session.shellLogs ?? [],
					agentCommands: session.agentCommands ?? [],
					agentCommandsScope: session.agentCommandsScope,
					aiCommandHistory: session.aiCommandHistory ?? [],
				}
			: {}),
	};
}

/**
 * A browser save does not write conversation history. The owning desktop
 * renderer records every turn itself: the prompt through `process:user-input`,
 * the reply through `process:data`. A phone that slept still holds rows the host
 * has since trimmed, and saving them put stale rows into the transcript. So each
 * tab the host already has keeps the host's rows, minus the
 * rows this browser loaded and then removed (a message it deleted; the merge
 * after this one decides that removal exactly as before). The one row only a
 * browser records is a `!command` card it ran itself (`services/shellCommand.ts`),
 * so its cards are kept, with three limits. A card older than every row the
 * host holds is a leftover and is dropped. A card the host has too is taken
 * from the browser only when the browser changed it since its last save: a copy
 * it merely loaded must not put a card the host has finished back to running.
 * And a card this browser last saved that the host no longer has was removed on
 * the host, and stays removed, as any other row does.
 */
export function keepHostTabLogs(
	incoming: StoredSession,
	stored: StoredSession | undefined,
	baseline: StoredSession | undefined
): StoredSession {
	if (!stored) return incoming;
	return mapStoredAiTabs(incoming, (tab, isSparse) => {
		const hostTab = findStoredAiTab(stored, tab.id);
		const hostLogs = hostTab?.logs;
		if (!hostLogs) return tab;
		const sent = new Set((tab.logs ?? []).map((log) => log.id));
		const seen = new Map(
			((baseline && findStoredAiTab(baseline, tab.id)?.logs) ?? []).map((log) => [log.id, log])
		);
		const hasIncomingAgentSessionId = Object.prototype.hasOwnProperty.call(tab, 'agentSessionId');
		const effectiveAgentSessionId =
			hasIncomingAgentSessionId || !isSparse
				? (tab as { agentSessionId?: string | null }).agentSessionId
				: (hostTab as { agentSessionId?: string | null }).agentSessionId;
		// Allow a browser to persist initial transcript hydration for a bound
		// external CLI session whose host copy is still empty (e.g. imported before
		// history hydration or refreshed on mobile).
		if (
			hostLogs.length === 0 &&
			seen.size === 0 &&
			Boolean(effectiveAgentSessionId) &&
			(tab.logs?.length ?? 0) > 0
		) {
			return tab;
		}
		const held = new Set(hostLogs.map((log) => log.id));
		// Not hostLogs[0]: a transcript a stale phone already scrambled is out of order.
		const oldest = hostLogs.length ? Math.min(...hostLogs.map((log) => log.timestamp ?? 0)) : 0;
		const commands = (tab.logs ?? []).filter((log) => {
			if (!log.shellCommand || (log.timestamp ?? 0) < oldest) return false;
			const before = seen.get(log.id);
			// New to both sides: this browser's own new card. Saved by this browser
			// before and gone from the host since: the host removed it.
			if (!held.has(log.id)) return !before;
			return !!before && canonicalJson(before) !== canonicalJson(log);
		});
		return {
			...tab,
			logs: mergeDeferredLogs(
				hostLogs.filter((log) => sent.has(log.id) || !seen.has(log.id)),
				commands
			),
		};
	});
}

/**
 * Fold a browser write back into the full stored record.
 *
 * A record without a marker is complete and passes through untouched. For a
 * marked record, every still-deferred tab takes its stored transcript plus
 * whatever the browser appended, a deferred tab main no longer holds (closed by
 * another client) is dropped rather than resurrected, and the session-level
 * logs and command history are merged the same way. The marker never reaches
 * disk. Callers must run `dropResurrections` first: a marked record with no
 * stored counterpart is refused here.
 */
export function mergeDeferredSessionContent(
	incoming: StoredSession,
	stored: StoredSession | undefined
): StoredSession {
	const deferred = incoming.deferredContent as DeferredSessionContent | undefined;
	if (!deferred) return incoming;
	if (
		!stored ||
		!Array.isArray(deferred.tabIds) ||
		deferred.tabIds.some((id) => typeof id !== 'string')
	) {
		throw new Error(`Refusing to persist invalid deferred content for agent ${incoming.id}`);
	}
	const tabIds = new Set(deferred.tabIds);
	const removedTabIds = new Set<string>();
	const merged = mapStoredAiTabs(incoming, (tab) => {
		if (!tabIds.has(tab.id)) return tab;
		const previousTab = findStoredAiTab(stored, tab.id);
		if (!previousTab) {
			removedTabIds.add(tab.id);
			return undefined;
		}
		return {
			...tab,
			logs: trimPersistedTabLogs(tab, mergeDeferredLogs(previousTab.logs, tab.logs)),
		};
	});
	const { deferredContent: _deferredContent, ...complete } = merged;
	if (removedTabIds.size) {
		complete.unifiedTabOrder = complete.unifiedTabOrder?.filter(
			(ref: { type: string; id: string }) => ref.type !== 'ai' || !removedTabIds.has(ref.id)
		);
		if (removedTabIds.has(complete.activeTabId)) {
			complete.activeTabId = complete.aiTabs?.[0]?.id ?? '';
		}
	}
	if (deferred.commands) {
		// This marker also protects legacy session-level logs omitted from the bootstrap.
		complete.aiLogs = mergeDeferredItems(
			stored.aiLogs,
			incoming.aiLogs,
			(log: { id?: string }) => log.id
		);
		complete.shellLogs = mergeDeferredItems(
			stored.shellLogs,
			incoming.shellLogs,
			(log: { id?: string }) => log.id
		);
		complete.agentCommands =
			stored.agentCommandsScope === incoming.agentCommandsScope
				? mergeDeferredItems(
						stored.agentCommands,
						incoming.agentCommands,
						(command: { command: string }) => command.command
					)
				: (incoming.agentCommands ?? []);
		complete.aiCommandHistory = mergeDeferredItems(
			stored.aiCommandHistory,
			incoming.aiCommandHistory,
			(command: string) => command,
			MAX_PERSISTED_AI_COMMAND_HISTORY
		);
	}
	if (!incoming.gitBranches && stored.gitBranches) {
		complete.gitBranches = stored.gitBranches;
	}
	if (!incoming.gitTags && stored.gitTags) {
		complete.gitTags = stored.gitTags;
	}
	if (!incoming.gitRefsCacheTime && stored.gitRefsCacheTime) {
		complete.gitRefsCacheTime = stored.gitRefsCacheTime;
	}
	return complete;
}

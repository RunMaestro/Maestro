import { canonicalJson } from './canonicalJson';

/** Content omitted from a browser bootstrap but still present in the main store. */
export interface DeferredSessionContent {
	tabIds: string[];
	commands?: true;
	/** Cached metadata must not be treated as authoritative deletion evidence. */
	ownerUnavailable?: true;
	/** Time of the last omitted log row, so the browser can date and sort the agent. */
	lastActivityAt?: number;
}

export const MAX_PERSISTED_SESSION_LOGS = 100;

/**
 * Log sources a save drops first when a tab's transcript is over the cap. One
 * long turn with Show Thinking on emits dozens of these rows; a plain tail cut
 * let them push the user's prompts and the agent's replies out of the store.
 */
const EVICT_FIRST_LOG_SOURCES: ReadonlySet<string> = new Set(['tool', 'thinking']);

/**
 * Cut a tab's transcript to `limit` rows for storage. The oldest tool and
 * thinking rows go first; only when none are left do the oldest of the other
 * rows go. The rows that stay keep their order.
 */
export function trimPersistedLogs<T extends { source?: string }>(
	logs: T[],
	limit: number = MAX_PERSISTED_SESSION_LOGS
): T[] {
	let excess = logs.length - limit;
	if (excess <= 0) return logs;
	const dropped = new Set<number>();
	for (let i = 0; i < logs.length && excess > 0; i++) {
		const source = logs[i]?.source;
		if (source !== undefined && EVICT_FIRST_LOG_SOURCES.has(source)) {
			dropped.add(i);
			excess--;
		}
	}
	for (let i = 0; i < logs.length && excess > 0; i++) {
		if (!dropped.has(i)) {
			dropped.add(i);
			excess--;
		}
	}
	return logs.filter((_, i) => !dropped.has(i));
}

/**
 * Cut one AI tab's transcript for storage with {@link trimPersistedLogs}. A
 * document chat (`documentOrigin`) keeps its whole transcript: reopening the
 * chat reads its history from this saved copy, so the ordinary tab budget must
 * not discard its earlier turns.
 */
export function trimPersistedTabLogs<T extends { source?: string }>(
	tab: { documentOrigin?: unknown },
	logs: T[]
): T[] {
	return tab.documentOrigin ? logs : trimPersistedLogs(logs);
}

/** Newest composer commands kept per agent (`Session.aiCommandHistory`). */
export const MAX_PERSISTED_AI_COMMAND_HISTORY = 50;

/** Keep stored entries while folding in work that arrived before a deferred read finished. */
export function mergeDeferredItems<T>(
	stored: T[] | undefined,
	incoming: T[] | undefined,
	keyOf: (item: T) => string | undefined,
	limit?: number
): T[] {
	const merged = [...(stored ?? [])];
	const positions = new Map<string, number>();
	merged.forEach((item, index) => {
		const key = keyOf(item);
		if (key) positions.set(key, index);
	});
	for (const item of incoming ?? []) {
		const key = keyOf(item);
		const position = key ? positions.get(key) : undefined;
		if (position !== undefined) {
			merged[position] = item;
		} else {
			if (key) positions.set(key, merged.length);
			merged.push(item);
		}
	}
	return limit === undefined ? merged : merged.slice(-limit);
}

/**
 * Merge two copies of one tab's transcript, matched by log id, in time order.
 * A phone that slept still holds rows OLDER than the host window it merges
 * into; appending them put that stale tail after the newest turn, and a later
 * `limit` cut dropped real rows instead.
 */
export function mergeDeferredLogs<T extends { id?: string; timestamp?: number }>(
	stored: T[] | undefined,
	incoming: T[] | undefined,
	limit?: number
): T[] {
	const merged = mergeDeferredItems(stored, incoming, (log) => log.id);
	// Stable sort: rows sharing a timestamp keep their merge order.
	merged.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
	return limit === undefined ? merged : merged.slice(-limit);
}

interface WireLogEntry {
	id?: string;
	shellCommand?: unknown;
	__logStub?: boolean;
	[key: string]: unknown;
}

interface WireAiTab {
	id: string;
	logs?: WireLogEntry[];
	[key: string]: unknown;
}

interface WireSessionLike {
	id: string;
	aiTabs?: WireAiTab[];
	snoozedTabs?: Array<Record<string, unknown>>;
	aiLogs?: WireLogEntry[];
	shellLogs?: WireLogEntry[];
	[key: string]: unknown;
}

function findAiTabInSession(
	session: WireSessionLike | undefined,
	tabId: string
): WireAiTab | undefined {
	if (!session) return undefined;
	const open = session.aiTabs?.find((tab) => tab.id === tabId);
	if (open) return open;
	for (const entry of session.snoozedTabs ?? []) {
		if (entry.type === 'ai' && (entry.tab as WireAiTab | undefined)?.id === tabId) {
			return entry.tab as WireAiTab;
		}
		if (entry.type === 'group' && Array.isArray(entry.members)) {
			for (const member of entry.members as Array<Record<string, unknown>>) {
				if (member.type === 'ai' && (member.tab as WireAiTab | undefined)?.id === tabId) {
					return member.tab as WireAiTab;
				}
			}
		}
	}
	return undefined;
}

function mapSessionAiTabLogs<T extends WireSessionLike>(
	session: T,
	transformTabLogs: (tabId: string, logs: WireLogEntry[]) => WireLogEntry[]
): T {
	const mapTab = (tab: WireAiTab): WireAiTab =>
		Array.isArray(tab.logs) ? { ...tab, logs: transformTabLogs(tab.id, tab.logs) } : tab;
	return {
		...session,
		...(Array.isArray(session.aiTabs) ? { aiTabs: session.aiTabs.map(mapTab) } : {}),
		...(Array.isArray(session.snoozedTabs)
			? {
					snoozedTabs: session.snoozedTabs.map((entry) => {
						if (entry.type === 'ai' && entry.tab) {
							return { ...entry, tab: mapTab(entry.tab as WireAiTab) };
						}
						if (entry.type === 'group' && Array.isArray(entry.members)) {
							return {
								...entry,
								members: (entry.members as Array<Record<string, unknown>>).map((member) =>
									member.type === 'ai' && member.tab
										? { ...member, tab: mapTab(member.tab as WireAiTab) }
										: member
								),
							};
						}
						return entry;
					}),
				}
			: {}),
	};
}

function sameCanonicalJson(a: unknown, b: unknown): boolean {
	try {
		return canonicalJson(a) === canonicalJson(b);
	} catch {
		return false;
	}
}

function stubKnownLogs(logs: WireLogEntry[], knownIds: ReadonlySet<string>): WireLogEntry[] {
	return logs.map((log) =>
		typeof log?.id === 'string' && !log.shellCommand && knownIds.has(log.id)
			? { id: log.id, __logStub: true }
			: log
	);
}

/**
 * Strip bulky host-owned transcript bodies to lightweight `{ id, __logStub: true }`
 * stubs before a web-desktop/Lite client uploads `sessions:setMany` (`dirty` + `baselines`).
 *
 * The host owns non-`shellCommand` transcripts (`keepHostTabLogs`), so uploading full
 * markdown/code/tool-output arrays twice per debounced edit wastes megabytes on the wire.
 * `hydrateRemoteSessionLogs` restores full rows from the host store before three-way merge.
 */
export function compactRemoteSessionPairForWire<T extends WireSessionLike>(
	incoming: T,
	baseline: T | undefined
): { incoming: T; baseline: T | undefined } {
	if (!baseline) return { incoming, baseline };
	const collectTabIds = (session: T): Map<string, Set<string>> => {
		const byTab = new Map<string, Set<string>>();
		const visit = (tab: WireAiTab) => {
			if (!Array.isArray(tab.logs) || tab.logs.length === 0) return;
			const ids = new Set<string>();
			for (const log of tab.logs) {
				if (typeof log?.id === 'string' && !log.shellCommand) ids.add(log.id);
			}
			if (ids.size > 0) byTab.set(tab.id, ids);
		};
		for (const tab of session.aiTabs ?? []) visit(tab);
		for (const entry of session.snoozedTabs ?? []) {
			if (entry.type === 'ai' && entry.tab) visit(entry.tab as WireAiTab);
			if (entry.type === 'group' && Array.isArray(entry.members)) {
				for (const member of entry.members as Array<Record<string, unknown>>) {
					if (member.type === 'ai' && member.tab) visit(member.tab as WireAiTab);
				}
			}
		}
		return byTab;
	};
	// Only stub tab log IDs present in BOTH incoming and baseline. Baseline-only rows represent
	// client deletions and must keep their original observed bodies so the three-way merge on the
	// host preserves concurrent edits made to those rows after this client loaded them.
	const incomingIdsByTab = collectTabIds(incoming);
	const baselineIdsByTab = collectTabIds(baseline);
	const stubIdsByTab = new Map<string, Set<string>>();
	for (const [tabId, baseIds] of baselineIdsByTab) {
		const incIds = incomingIdsByTab.get(tabId);
		if (!incIds) continue;
		const shared = new Set<string>();
		for (const id of baseIds) {
			if (incIds.has(id)) shared.add(id);
		}
		if (shared.size > 0) stubIdsByTab.set(tabId, shared);
	}
	const stubUnchangedList = (
		incomingList: WireLogEntry[] | undefined,
		baselineList: WireLogEntry[] | undefined
	): { incomingList: WireLogEntry[] | undefined; baselineList: WireLogEntry[] | undefined } => {
		if (!Array.isArray(incomingList) || !Array.isArray(baselineList) || baselineList.length === 0) {
			return { incomingList, baselineList };
		}
		const baseById = new Map<string, WireLogEntry>();
		for (const row of baselineList) {
			if (typeof row?.id === 'string' && !row.shellCommand) baseById.set(row.id, row);
		}
		if (baseById.size === 0) return { incomingList, baselineList };
		const unchangedIds = new Set<string>();
		for (const row of incomingList) {
			if (typeof row?.id !== 'string' || row.shellCommand) continue;
			const prev = baseById.get(row.id);
			if (prev && (prev === row || sameCanonicalJson(prev, row))) {
				unchangedIds.add(row.id);
			}
		}
		if (unchangedIds.size === 0) return { incomingList, baselineList };
		return {
			incomingList: stubKnownLogs(incomingList, unchangedIds),
			baselineList: stubKnownLogs(baselineList, unchangedIds),
		};
	};
	const aiLogs = stubUnchangedList(incoming.aiLogs, baseline.aiLogs);
	const shellLogs = stubUnchangedList(incoming.shellLogs, baseline.shellLogs);
	const compactTabs = (session: T): T =>
		stubIdsByTab.size === 0
			? session
			: mapSessionAiTabLogs(session, (tabId, logs) => {
					const ids = stubIdsByTab.get(tabId);
					return ids ? stubKnownLogs(logs, ids) : logs;
				});
	return {
		incoming: compactTabs({
			...incoming,
			...(aiLogs.incomingList !== incoming.aiLogs ? { aiLogs: aiLogs.incomingList } : {}),
			...(shellLogs.incomingList !== incoming.shellLogs
				? { shellLogs: shellLogs.incomingList }
				: {}),
		}),
		baseline: compactTabs({
			...baseline,
			...(aiLogs.baselineList !== baseline.aiLogs ? { aiLogs: aiLogs.baselineList } : {}),
			...(shellLogs.baselineList !== baseline.shellLogs
				? { shellLogs: shellLogs.baselineList }
				: {}),
		}),
	};
}

function hydrateLogList(
	logs: WireLogEntry[] | undefined,
	storedLogs: WireLogEntry[] | undefined
): WireLogEntry[] | undefined {
	if (!Array.isArray(logs) || !logs.some((row) => row?.__logStub === true)) return logs;
	const byId = new Map<string, WireLogEntry>();
	for (const row of storedLogs ?? []) {
		if (typeof row?.id === 'string') byId.set(row.id, row);
	}
	const hydrated: WireLogEntry[] = [];
	for (const row of logs) {
		if (row?.__logStub === true) {
			const full = typeof row.id === 'string' ? byId.get(row.id) : undefined;
			if (full) hydrated.push(full);
		} else {
			hydrated.push(row);
		}
	}
	return hydrated;
}

/**
 * Resolve any `{ id, __logStub: true }` entries uploaded by a remote client back to
 * their full stored rows before `keepHostTabLogs` and `mergeSessionPersistenceChanges`.
 * Never lets a stub marker reach disk.
 */
export function hydrateRemoteSessionLogs<T extends WireSessionLike>(
	session: T | undefined,
	stored: T | undefined
): T | undefined {
	if (!session) return session;
	const hydratedTabs = mapSessionAiTabLogs(session, (tabId, logs) => {
		const storedTab = findAiTabInSession(stored, tabId);
		return hydrateLogList(logs, storedTab?.logs) ?? logs;
	});
	const nextAiLogs = hydrateLogList(hydratedTabs.aiLogs, stored?.aiLogs);
	const nextShellLogs = hydrateLogList(hydratedTabs.shellLogs, stored?.shellLogs);
	if (nextAiLogs === hydratedTabs.aiLogs && nextShellLogs === hydratedTabs.shellLogs) {
		return hydratedTabs;
	}
	return {
		...hydratedTabs,
		...(nextAiLogs !== hydratedTabs.aiLogs ? { aiLogs: nextAiLogs } : {}),
		...(nextShellLogs !== hydratedTabs.shellLogs ? { shellLogs: nextShellLogs } : {}),
	};
}

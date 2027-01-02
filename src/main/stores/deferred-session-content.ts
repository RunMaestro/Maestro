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

import { createHash } from 'crypto';
import type { StoredSession } from './types';
import type { SessionRuntimeSnapshot } from '../../shared/sessionTranscript';
import { unloadedFileTreeState } from '../../shared/fileTreeCache';
import { canonicalJson } from '../../shared/canonicalJson';
import { isSparseRow } from '../../shared/sessionPersistenceMerge';
import {
	PARKED_TRANSCRIPT_UNREADABLE,
	isTranscriptParked,
	readParkedTranscript,
	tabLastLogAt,
} from '../../shared/parkedTranscript';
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
	/** Where the rows are while the tab is idle and hidden (`src/shared/parkedTranscript.ts`). */
	parkedTranscript?: unknown;
};

type StoredFileTab = {
	id: string;
	path?: string;
	content?: string;
	editMode?: boolean;
	editContent?: string;
	lastModified?: number;
	contentEvicted?: boolean;
	projectedContentHash?: string;
	[key: string]: unknown;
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

/** What `sessions:getFileTabContent` returns for one stored file tab. */
export interface DeferredFileTabContentPayload {
	content: string;
	editContent?: string;
	lastModified?: number;
	path?: string;
}

function isProtocolPointerUrl(content: string): boolean {
	return content.startsWith('maestro-media://') || content.startsWith('maestro-image://');
}

function hashProjectedFileContent(content: string): string {
	return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function stripProjectedContentHash(tab: StoredFileTab): StoredFileTab {
	if (!Object.prototype.hasOwnProperty.call(tab, 'projectedContentHash')) return tab;
	const copy: StoredFileTab = { ...tab };
	delete copy.projectedContentHash;
	return copy;
}

function isProjectedFileTab(tab: StoredFileTab, isSparse: boolean): boolean {
	if (tab.editContent !== undefined) return false;
	if (
		isSparse &&
		!Object.prototype.hasOwnProperty.call(tab, 'content') &&
		tab.contentEvicted !== true
	) {
		return false;
	}
	const isProjectedEmpty =
		tab.contentEvicted === true && (tab.content === '' || tab.content === undefined);
	const isOmittedContent = !isSparse && tab.content === undefined;
	return isProjectedEmpty || isOmittedContent;
}

function restoreHostFileTabBody(tab: StoredFileTab, hostTab: StoredFileTab): StoredFileTab {
	const restored: StoredFileTab = {
		...tab,
		content: hostTab.content,
	};
	delete restored.projectedContentHash;
	if (hostTab.contentEvicted === undefined) {
		delete restored.contentEvicted;
	} else {
		restored.contentEvicted = hostTab.contentEvicted;
	}
	return restored;
}

/**
 * Map every file preview tab an agent holds, open or snoozed (alone or inside a
 * snoozed group). Returns the original `session` reference when no tab changes.
 */
function mapStoredFileTabs(
	session: StoredSession,
	mapTab: (tab: StoredFileTab, isSparse: boolean) => StoredFileTab
): StoredSession {
	let fileTabsChanged = false;
	const nextFilePreviewTabs = Array.isArray(session.filePreviewTabs)
		? session.filePreviewTabs.map((tab: StoredFileTab) => {
				if (!tab || typeof tab !== 'object') return tab;
				const mapped = mapTab(tab, isSparseRow(tab));
				if (mapped !== tab) fileTabsChanged = true;
				return mapped;
			})
		: session.filePreviewTabs;

	let snoozedChanged = false;
	const nextSnoozedTabs = Array.isArray(session.snoozedTabs)
		? session.snoozedTabs.map((entry: StoredSession) => {
				if (!entry || typeof entry !== 'object') return entry;
				const entrySparse = Boolean(isSparseRow(entry));
				if (entry.type === 'group') {
					if (entrySparse && entry.members === undefined) return entry;
					if (!Array.isArray(entry.members)) return entry;
					let membersChanged = false;
					const members = entry.members.map((member: StoredSession) => {
						if (!member || typeof member !== 'object' || member.type !== 'file') return member;
						const memberSparse = Boolean(isSparseRow(member));
						if ((entrySparse || memberSparse) && member.tab === undefined) return member;
						if (!member.tab || typeof member.tab !== 'object') return member;
						const tabSparse = Boolean(isSparseRow(member.tab));
						const tab = mapTab(
							member.tab as StoredFileTab,
							entrySparse || memberSparse || tabSparse
						);
						if (tab === member.tab) return member;
						membersChanged = true;
						return { ...member, tab };
					});
					if (!membersChanged) return entry;
					snoozedChanged = true;
					return { ...entry, members };
				}
				if (entry.type !== 'file') return entry;
				if (entrySparse && entry.tab === undefined) return entry;
				if (!entry.tab || typeof entry.tab !== 'object') return entry;
				const tabSparse = Boolean(isSparseRow(entry.tab));
				const tab = mapTab(entry.tab as StoredFileTab, entrySparse || tabSparse);
				if (tab === entry.tab) return entry;
				snoozedChanged = true;
				return { ...entry, tab };
			})
		: session.snoozedTabs;

	if (!fileTabsChanged && !snoozedChanged) return session;
	return {
		...session,
		...(fileTabsChanged ? { filePreviewTabs: nextFilePreviewTabs } : {}),
		...(snoozedChanged ? { snoozedTabs: nextSnoozedTabs } : {}),
	};
}

function findStoredFileTabWithSparse(
	session: StoredSession | undefined,
	tabId: string
): { tab: StoredFileTab; isSparse: boolean } | undefined {
	if (!session) return undefined;
	const open = (session.filePreviewTabs as StoredFileTab[] | undefined)?.find(
		(tab) => tab?.id === tabId
	);
	if (open) return { tab: open, isSparse: Boolean(isSparseRow(open)) };
	for (const entry of session.snoozedTabs ?? []) {
		const entrySparse = Boolean(isSparseRow(entry));
		if (entry?.type === 'file' && entry.tab?.id === tabId) {
			const tab = entry.tab as StoredFileTab;
			return { tab, isSparse: entrySparse || Boolean(isSparseRow(tab)) };
		}
		if (entry?.type === 'group' && Array.isArray(entry.members)) {
			const member = entry.members.find(
				(item: StoredSession) => item?.type === 'file' && item.tab?.id === tabId
			);
			if (member?.tab) {
				const tab = member.tab as StoredFileTab;
				return {
					tab,
					isSparse: entrySparse || Boolean(isSparseRow(member)) || Boolean(isSparseRow(tab)),
				};
			}
		}
	}
	return undefined;
}

/** Find a file preview tab by id, whether it is open or parked in a snooze. */
export function findStoredFileTab(
	session: StoredSession | undefined,
	tabId: string
): StoredFileTab | undefined {
	return findStoredFileTabWithSparse(session, tabId)?.tab;
}

function collectStoredFileTabIds(session: StoredSession): Set<string> {
	const ids = new Set<string>();
	if (Array.isArray(session.filePreviewTabs)) {
		for (const tab of session.filePreviewTabs as StoredFileTab[]) {
			if (tab && typeof tab === 'object' && typeof tab.id === 'string') {
				ids.add(tab.id);
			}
		}
	}
	if (Array.isArray(session.snoozedTabs)) {
		for (const entry of session.snoozedTabs) {
			if (!entry || typeof entry !== 'object') continue;
			if (entry.type === 'file' && typeof entry.tab?.id === 'string') {
				ids.add(entry.tab.id);
			} else if (entry.type === 'group' && Array.isArray(entry.members)) {
				for (const member of entry.members) {
					if (member?.type === 'file' && typeof member.tab?.id === 'string') {
						ids.add(member.tab.id);
					}
				}
			}
		}
	}
	return ids;
}

/**
 * Strip clean persisted file-tab bodies to `{ content: '', contentEvicted: true }`
 * so launch IPC (`sessions:getAll` and `sessions:getBootstrap`) does not clone
 * megabytes of cached file text. Dirty/editing tabs, untitled tabs without a
 * disk path, empty tabs, and tiny protocol URL pointers stay intact.
 */
function projectFileTabForTransport(tab: StoredFileTab, includeContentHash = true): StoredFileTab {
	if (
		typeof tab.path !== 'string' ||
		tab.path.length === 0 ||
		tab.editMode === true ||
		tab.editContent !== undefined ||
		typeof tab.content !== 'string' ||
		tab.content.length === 0 ||
		isProtocolPointerUrl(tab.content)
	) {
		return tab;
	}
	const projected: StoredFileTab = {
		...tab,
		content: '',
		contentEvicted: true,
	};
	if (includeContentHash) {
		projected.projectedContentHash = hashProjectedFileContent(tab.content);
	} else {
		delete projected.projectedContentHash;
	}
	return projected;
}

/**
 * Desktop launch projection for `sessions:getAll`. Strips clean file preview tab
 * contents (open and snoozed) using the renderer's `contentEvicted` dehydration
 * contract so visible tabs hydrate lazily on show while inactive tabs stay tiny.
 * Returns the original session reference when no file tab needs projection.
 */
export function projectDesktopSession(session: StoredSession): StoredSession {
	return mapStoredFileTabs(session, (tab) => projectFileTabForTransport(tab, true));
}

/**
 * Map every AI tab an agent holds: open, closed with messages still queued, or
 * snoozed (alone or inside a snoozed group). Returning `undefined` drops the tab; a snoozed group left with no
 * members is dropped with it.
 */
function mapStoredAiTabs(
	session: StoredSession,
	mapTab: (tab: StoredAiTab, isSparse: boolean) => StoredAiTab | undefined
): StoredSession {
	const mapTabs = (tabs: StoredAiTab[] | undefined) =>
		tabs?.flatMap((tab) => {
			const mapped = mapTab(tab, isSparseRow(tab));
			return mapped ? [mapped] : [];
		});
	return {
		...session,
		aiTabs: mapTabs(session.aiTabs),
		...(session.orphanedThinkingTabs && {
			orphanedThinkingTabs: mapTabs(session.orphanedThinkingTabs),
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

/**
 * `session` with one stored tab's parked transcript loaded into it. The same record when the tab is
 * not parked. A load that fails rejects, so nobody reads the tab as an empty conversation.
 */
export async function withStoredTabTranscript(
	session: StoredSession | undefined,
	tabId: string | null,
	unpark: (tab: StoredAiTab) => Promise<StoredAiTab>
): Promise<StoredSession | undefined> {
	const tab = session && tabId ? findStoredAiTab(session, tabId) : undefined;
	if (!session || !tab || !isTranscriptParked(tab)) return session;
	const whole = await unpark(tab);
	return mapStoredAiTabs(session, (held) => (held === tab ? whole : held));
}

/** A client's tab with the host's parked marker put back: clients never see it, so never send it. */
function keepHostParkedMarker<T extends StoredAiTab>(tab: T, hostTab: StoredAiTab | undefined): T {
	if (!hostTab || !isTranscriptParked(hostTab) || isTranscriptParked(tab)) return tab;
	return { ...tab, parkedTranscript: hostTab.parkedTranscript };
}

/** Find an AI tab by id: open, closed with messages still queued, or snoozed. */
export function findStoredAiTab(session: StoredSession, tabId: string): StoredAiTab | undefined {
	const held: StoredAiTab[] = [...(session.aiTabs ?? []), ...(session.orphanedThinkingTabs ?? [])];
	const found = held.find((tab) => tab.id === tabId);
	if (found) return found;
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

function projectWebSessionCore(
	session: StoredSession,
	shouldIncludeFileContentHash: (tab: StoredFileTab) => boolean
): StoredSession {
	const tabIds: string[] = [];
	let lastActivityAt = 0;
	const projected = mapStoredFileTabs(
		mapStoredAiTabs(session, (tab) => {
			tabIds.push(tab.id);
			lastActivityAt = Math.max(lastActivityAt, tabLastLogAt(tab) ?? 0);
			// Where the host keeps the rows is the host's business: a client loads them from its
			// owning window either way, and must not write a marker back.
			const { parkedTranscript: _parkedTranscript, ...clientTab } = tab;
			return { ...clientTab, logs: [] };
		}),
		(tab) => projectFileTabForTransport(tab, shouldIncludeFileContentHash(tab))
	);
	// A legacy agent without createdAt must retain its historical age even though
	// the browser never receives the log timestamps used by renderer restoration.
	let createdAt = session.createdAt;
	if (!createdAt) {
		let earliest = Infinity;
		for (const tab of session.aiTabs ?? []) {
			if (tab.createdAt) earliest = Math.min(earliest, tab.createdAt);
			const parkedFrom = readParkedTranscript(tab)?.firstAt;
			if (parkedFrom) earliest = Math.min(earliest, parkedFrom);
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
		deferredContent: {
			tabIds,
			commands: true,
			...(lastActivityAt ? { lastActivityAt } : {}),
		} satisfies DeferredSessionContent,
	};
}

/** The thin record a browser client boots from. */
export function projectWebSession(session: StoredSession): StoredSession {
	return projectWebSessionCore(session, () => true);
}

/**
 * The thin record broadcast to connected browser clients on lifecycle updates.
 * Omits `projectedContentHash` on file tabs already present in `previousSession`
 * (or on all file tabs when `previousSession` is omitted) so a browser that
 * already hydrated an older copy does not adopt the host's newer hash into its
 * observed baseline without actually loading the newer body. Brand-new file
 * tabs absent from `previousSession` include `projectedContentHash` so the
 * browser has a usable save baseline before opening and hydrating the tab.
 */
export function projectWebSessionForBroadcast(
	session: StoredSession,
	previousSession?: StoredSession
): StoredSession {
	if (!previousSession) {
		return projectWebSessionCore(session, () => false);
	}
	const existingFileTabIds = collectStoredFileTabIds(previousSession);
	return projectWebSessionCore(session, (tab) => !existingFileTabIds.has(tab.id));
}

/**
 * The deferred pieces of one stored agent: a tab's transcript, the
 * session-level command content, or both. Throws when the agent or the tab is
 * gone, so the browser keeps its marker and can retry instead of treating
 * "no longer exists" as "empty". Throws for the same reason when the tab's rows
 * are still parked: the caller loads them first (`withStoredTabTranscript()`).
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
	if (isTranscriptParked(tab)) throw new Error(PARKED_TRANSCRIPT_UNREADABLE);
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
 * Read one stored file tab's persisted content for fallback hydration when a
 * projected/evicted file tab cannot be re-read from disk.
 */
export function readDeferredFileTabContent(
	session: StoredSession | undefined,
	tabId: string
): DeferredFileTabContentPayload | null {
	const tab = findStoredFileTab(session, tabId);
	if (!tab) return null;
	return {
		content: typeof tab.content === 'string' ? tab.content : '',
		...(tab.editContent !== undefined ? { editContent: tab.editContent } : {}),
		...(tab.lastModified !== undefined ? { lastModified: tab.lastModified } : {}),
		...(tab.path !== undefined ? { path: tab.path } : {}),
	};
}

/**
 * Restore stored host `filePreviewTabs[].content` when an incoming or baseline
 * session carries a projected/evicted clean file tab (`contentEvicted: true` with
 * empty/omitted `content`, or non-sparse omitted `content`).
 *
 * Explicit edits (including a user clearing a file to `content: ''` with
 * `contentEvicted: false`), dirty drafts (`editContent !== undefined`), path
 * changes, and sparse deltas that do not touch `content`/`contentEvicted` pass
 * through untouched.
 */
export function keepHostFileTabContent(
	incoming: StoredSession,
	stored: StoredSession | undefined
): StoredSession {
	return mapStoredFileTabs(incoming, (tab, isSparse) => {
		if (!stored || !isProjectedFileTab(tab, isSparse)) {
			return stripProjectedContentHash(tab);
		}

		const hostTab = findStoredFileTab(stored, tab.id);
		if (!hostTab || typeof hostTab.content !== 'string' || hostTab.content.length === 0) {
			return stripProjectedContentHash(tab);
		}
		const effectivePath = Object.prototype.hasOwnProperty.call(tab, 'path')
			? tab.path
			: hostTab.path;
		if (hostTab.path !== undefined && effectivePath !== hostTab.path) {
			return stripProjectedContentHash(tab);
		}
		return restoreHostFileTabBody(tab, hostTab);
	});
}

/**
 * Reconcile projected file tabs inside an observed save `baseline` against the
 * current `stored` host record without allowing a delayed client hydration to
 * overwrite a newer peer preview body.
 *
 * - When `incoming` also leaves the tab projected (or omits `content`/`contentEvicted`
 *   in a sparse delta, or removes the tab), restore host content into `baseline` to
 *   match `keepHostFileTabContent(incoming, stored)` so non-content edits merge cleanly.
 * - When `incoming` carries hydrated/edited content for the same path, only copy host
 *   content into `baseline` when `baseline.projectedContentHash` proves the host body
 *   is still the exact version that was projected.
 * - Otherwise, omit `content` from `baseline` so three-way merge sees a conflict with
 *   `stored.content` and preserves the newer host body (including an explicit peer clear
 *   to `''`).
 */
export function keepHostFileTabBaseline(
	baseline: StoredSession,
	stored: StoredSession | undefined,
	incoming: StoredSession
): StoredSession {
	return mapStoredFileTabs(baseline, (baseTab, baseIsSparse) => {
		if (!stored || !isProjectedFileTab(baseTab, baseIsSparse)) {
			return stripProjectedContentHash(baseTab);
		}

		const hostTab = findStoredFileTab(stored, baseTab.id);
		if (!hostTab || typeof hostTab.content !== 'string') {
			return stripProjectedContentHash(baseTab);
		}
		const effectiveBasePath = Object.prototype.hasOwnProperty.call(baseTab, 'path')
			? baseTab.path
			: hostTab.path;
		if (hostTab.path !== undefined && effectiveBasePath !== hostTab.path) {
			return stripProjectedContentHash(baseTab);
		}

		const incomingMatch = findStoredFileTabWithSparse(incoming, baseTab.id);
		const incomingTab = incomingMatch?.tab;
		const incomingIsSparse = incomingMatch?.isSparse ?? false;
		const incomingTouchesContent =
			incomingTab !== undefined &&
			(!incomingIsSparse ||
				Object.prototype.hasOwnProperty.call(incomingTab, 'content') ||
				incomingTab.contentEvicted === true);
		const incomingStillProjected =
			!incomingTab || !incomingTouchesContent || isProjectedFileTab(incomingTab, incomingIsSparse);

		if (incomingStillProjected) {
			if (hostTab.content.length === 0) {
				return stripProjectedContentHash(baseTab);
			}
			return restoreHostFileTabBody(baseTab, hostTab);
		}

		const effectiveIncomingPath = Object.prototype.hasOwnProperty.call(incomingTab, 'path')
			? incomingTab.path
			: hostTab.path;
		if (hostTab.path !== undefined && effectiveIncomingPath !== hostTab.path) {
			if (hostTab.content.length === 0) {
				return stripProjectedContentHash(baseTab);
			}
			return restoreHostFileTabBody(baseTab, hostTab);
		}

		if (hostTab.contentEvicted === true && hostTab.content.length === 0) {
			return stripProjectedContentHash(baseTab);
		}

		if (
			hostTab.content.length > 0 &&
			typeof baseTab.projectedContentHash === 'string' &&
			baseTab.projectedContentHash === hashProjectedFileContent(hostTab.content)
		) {
			return restoreHostFileTabBody(baseTab, hostTab);
		}

		const conflictBaseline: StoredFileTab = { ...baseTab };
		delete conflictBaseline.projectedContentHash;
		delete conflictBaseline.content;
		return conflictBaseline;
	});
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
			!isTranscriptParked(hostTab) &&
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
			...keepHostParkedMarker(tab, hostTab),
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
			...keepHostParkedMarker(tab, previousTab),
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

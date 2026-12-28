/**
 * Helpers for Studio's lightweight single-conversation threads and project-based
 * thread grouping, plus mid-thread CLI handoff context formatting.
 *
 * Single conversations are regular `Session` records with `sessionKind: 'conversation'`
 * so they inherit Maestro's full git, diff, file preview, SSH, and provider-swap
 * plumbing without requiring a heavy upfront agent configuration modal.
 */

import type { AgentConfig, LogEntry, Session, ToolType } from '../types';
import { AGENT_AUTOSELECT_ORDER, getAgentDisplayName } from '../../shared/agentMetadata';
import { getBasename, truncateAtWordBoundary } from '../../shared/formatters';
import { humanizeDuration } from '../../shared/duration';
import { normalizeWorktreePath } from '../../shared/worktreePaths';
import { tabHasTranscript, tabLastLogAt } from '../../shared/parkedTranscript';
import { isSessionRemote } from './sessionHelpers';
import { safeStorageGet, safeStorageSet } from './safeLocalStorage';

const DEFAULT_CLI_STORAGE_KEY = 'maestro:studio:defaultCli';
const PROJECT_FOLDERS_STORAGE_KEY = 'maestro:studio:projectFolders';
const COLLAPSED_PROJECTS_STORAGE_KEY = 'maestro:studio:collapsedProjects';

export const DEFAULT_CONVERSATION_NAME = 'New thread';
const DEFAULT_CONVERSATION_NAME_RE = /^New thread(?: \d+)?$/i;

export interface ProjectFolderOption {
	/** Normalized key for deduplication (case-folded on Windows). */
	key: string;
	/** Original display path. */
	path: string;
	/** Folder basename (or path root). */
	name: string;
	/** A checkout managed as a branch of another agent or thread. */
	isWorktree?: boolean;
	/** Number of single conversations in this folder. */
	threadCount: number;
	/** Number of long-lasting agents in this folder. */
	agentCount: number;
	/** Most recent activity timestamp across threads/agents in this folder. */
	lastActivityAt: number;
	/** True when explicitly saved/pinned as a Studio project folder. */
	saved: boolean;
}

export interface ProjectThreadGroup {
	key: string;
	path: string;
	name: string;
	threads: Session[];
	lastActivityAt: number;
	saved: boolean;
	/** SSH remote id when this group represents threads on a remote host. */
	sshRemoteId?: string;
	/** Host machine id when this group represents hosted peer threads. */
	hostedHostId?: string;
	/** True when the `+` quick-thread action can create a thread in this group's location. */
	canCreateQuickThread: boolean;
}

/** True when a session is a lightweight single-conversation thread. */
export function isConversationSession(
	session: Pick<Session, 'sessionKind'> | null | undefined
): boolean {
	return session?.sessionKind === 'conversation';
}

/** Worktrees belong under the thread. Only an explicit group changes its placement. */
export function isStudioProjectThread(session: Session): boolean {
	return isConversationSession(session) && !session.groupId && !session.parentSessionId;
}

/** True when a lightweight single-conversation thread has been archived. */
export function isArchivedConversation(
	session: Pick<Session, 'sessionKind' | 'archivedAt'> | null | undefined
): boolean {
	return isConversationSession(session) && typeof session?.archivedAt === 'number';
}

/** True while a thread still has its auto-generated placeholder name. */
export function isDefaultConversationName(name: string): boolean {
	return DEFAULT_CONVERSATION_NAME_RE.test(name.trim());
}

/** Stable comparison key for grouping folders (case-insensitive on Windows paths). */
export function projectFolderKey(folderPath: string): string {
	const normalized = normalizeWorktreePath(folderPath.trim());
	if (!normalized) return '';
	// Windows drive paths (C:/...) and UNC paths (//host/share) fold case.
	return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//')
		? normalized.toLowerCase()
		: normalized;
}

export function projectFolderDisplayName(folderPath: string): string {
	const trimmed = folderPath.trim().replace(/[\\/]+$/, '');
	if (!trimmed) return 'Workspace';
	return getBasename(trimmed) || trimmed;
}

/** The project a session belongs to: its folder, the machine that has it, and the key Studio lists it by. */
export function projectPlacement(session: Session): {
	key: string;
	path: string;
	sshRemoteId?: string;
	hostedHostId?: string;
} {
	const path = session.worktreeOf || session.projectRoot || session.cwd || '';
	const baseKey = projectFolderKey(path) || '__workspace__';
	const hostedHostId = session.liftedTo?.peer;
	if (hostedHostId) return { key: `hosted:${hostedHostId}:${baseKey}`, path, hostedHostId };
	const sshRemoteId =
		session.sessionSshRemoteConfig?.enabled || session.sshRemoteId
			? (session.sessionSshRemoteConfig?.remoteId ?? session.sshRemoteId)
			: undefined;
	if (sshRemoteId) return { key: `ssh:${sshRemoteId}:${baseKey}`, path, sshRemoteId };
	return { key: baseKey, path };
}

/** Compact ages share the same column for project threads and agents. */
export function studioActivityAge(timestamp: number): string {
	return humanizeDuration(Math.max(0, Date.now() - timestamp), {
		units: ['year', 'month', 'week', 'day', 'hour', 'minute'],
		maxUnits: 1,
		fallback: 'now',
	});
}

/** Most recent activity timestamp for a session (last log message or creation time). */
export function getSessionActivityTimestamp(session: Session): number {
	// A browser client boots without transcripts; the host sends their last time.
	let latest = Math.max(session.createdAt || 0, session.deferredContent?.lastActivityAt ?? 0);
	for (const tab of session.aiTabs ?? []) {
		if (tab.createdAt && tab.createdAt > latest) latest = tab.createdAt;
		latest = Math.max(latest, tabLastLogAt(tab) ?? 0);
	}
	return latest;
}

/**
 * What the list sorts by: a running turn counts from its start, so a row moves
 * when work begins and when it ends, never with each line it writes.
 */
export function getSessionOrderTimestamp(session: Session): number {
	if (session.state !== 'busy') return getSessionActivityTimestamp(session);
	let latest = session.createdAt || 0;
	for (const tab of session.aiTabs) {
		const at =
			tab.state === 'busy'
				? (tab.thinkingStartTime ?? session.thinkingStartTime ?? 0)
				: (tabLastLogAt(tab) ?? 0);
		if (at > latest) latest = at;
	}
	return latest;
}

/** Rows a project shows before the rest wait behind "N older". */
const PROJECT_ROWS = 8;

/**
 * A project's newest threads, and any older one that `keep` still wants on
 * screen. One thread too many is drawn rather than hidden behind a line.
 */
export function recentProjectThreads(
	threads: readonly Session[],
	keep: (thread: Session) => boolean
): Session[] {
	if (threads.length <= PROJECT_ROWS + 1) return [...threads];
	return threads.filter((thread, index) => index < PROJECT_ROWS || keep(thread));
}

/** Produce a unique name not colliding (case-insensitively) with any existing session. */
export function makeUniqueConversationName(
	existingSessions: ReadonlyArray<Pick<Session, 'id' | 'name'>>,
	baseName: string = DEFAULT_CONVERSATION_NAME,
	excludeId?: string
): string {
	const trimmedBase = baseName.trim() || DEFAULT_CONVERSATION_NAME;
	const taken = new Set(
		existingSessions.filter((s) => s.id !== excludeId).map((s) => s.name.trim().toLowerCase())
	);
	if (!taken.has(trimmedBase.toLowerCase())) return trimmedBase;
	for (let i = 2; i < 10_000; i++) {
		const candidate = `${trimmedBase} ${i}`;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
	return `${trimmedBase} ${Date.now()}`;
}

/**
 * Derive a crisp, readable thread title from the user's first prompt.
 * Returns null when the prompt has no usable text (e.g. image-only send).
 */
export function deriveConversationTitle(
	firstPrompt: string,
	existingSessions: ReadonlyArray<Pick<Session, 'id' | 'name'>>,
	excludeId?: string
): string | null {
	const firstLine = firstPrompt
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return null;
	const trimmed = firstLine.trim();
	// Never auto-title from slash commands (e.g. /help, /history, /clear).
	if (trimmed.startsWith('/')) return null;
	// Strip leading markdown heading / list / quote markers and collapse spaces.
	const cleaned = trimmed
		.replace(/^[#>*`\-•\s]+/, '')
		.replace(/\s+/g, ' ')
		.trim();
	if (!cleaned) return null;
	const truncated = truncateAtWordBoundary(cleaned, 48);
	return makeUniqueConversationName(existingSessions, truncated, excludeId);
}

/**
 * Pick the CLI to launch a new zero-config thread with.
 * Honors the user's saved default CLI if installed; otherwise picks the best
 * available installed AI CLI (never terminal). Returns `null` once detection
 * has completed and no AI CLI is available so callers can report it honestly.
 */
export function resolveDefaultConversationProvider(
	preferred: ToolType | null | undefined,
	availableAgents: ReadonlyArray<Pick<AgentConfig, 'id' | 'available'>>,
	detected: boolean = true
): ToolType | null {
	const installed = availableAgents.filter(
		(a) => a.available && a.id !== 'terminal' && !a.id.startsWith('__')
	);
	if (installed.length === 0) {
		if (detected) return null;
		return preferred && preferred !== 'terminal' ? preferred : 'claude-code';
	}
	if (preferred && installed.some((a) => a.id === preferred)) {
		return preferred;
	}
	for (const id of AGENT_AUTOSELECT_ORDER) {
		if (installed.some((a) => a.id === id)) return id;
	}
	return installed[0].id as ToolType;
}

/**
 * A thread nobody has used: never sent to, and holding nothing a person typed,
 * attached, opened, pinned or named. Studio leaves it out of its lists until it
 * is opened again, and "New thread" in its folder takes it up instead of adding
 * another. It is never deleted for being empty.
 */
export function isUntouchedThread(s: Session): boolean {
	if (!isConversationSession(s) || !isDefaultConversationName(s.name)) return false;
	if (s.archivedAt !== undefined || s.bookmarked || s.groupId || s.parentSessionId) return false;
	// Somebody gave it a worktree of its own, which would be lost from sight with it.
	if (s.worktreeOf) return false;
	if (s.state !== 'idle' || s.executionQueue.length > 0 || s.agentError) return false;
	if (
		(s.filePreviewTabs?.length ?? 0) > 0 ||
		(s.terminalTabs?.length ?? 0) > 0 ||
		(s.browserTabs?.length ?? 0) > 0 ||
		(s.tabGroups?.length ?? 0) > 0
	) {
		return false;
	}
	// A browser may not have read this thread's transcript yet; the host says when
	// it was last used, and says nothing for a thread that never was.
	if (s.deferredContent?.lastActivityAt || s.deferredContent?.ownerUnavailable) return false;
	// A chat closed in this thread can still be reopened from it.
	if (s.closedTabHistory?.length || s.unifiedClosedTabHistory?.length) return false;
	if (s.aiTabs.length !== 1) return false;
	const tab = s.aiTabs[0];
	return (
		tab.state === 'idle' &&
		!tab.agentSessionId &&
		!tab.name &&
		!tab.starred &&
		!tabHasTranscript(tab) &&
		tab.inputValue.trim().length === 0 &&
		tab.stagedImages.length === 0 &&
		!tab.stagedDesignPicks?.length &&
		!tab.pendingMergedContext &&
		!tab.pendingProviderHandoff
	);
}

/**
 * Find an existing unstarted empty thread in `workingDir` matching `sshRemoteId`
 * (or local when omitted) so repeated "+" clicks reuse it instead of piling up
 * "New thread 2", "New thread 3", etc.
 */
export function findReusableEmptyThread(
	sessions: ReadonlyArray<Session>,
	workingDir: string,
	isOwnedHere?: (sessionId: string) => boolean,
	sshRemoteId?: string
): Session | undefined {
	const targetKey = projectFolderKey(workingDir);
	if (!targetKey) return undefined;
	return sessions.find((s) => {
		if (!isUntouchedThread(s) || s.liftedTo) return false;
		const sessionRemoteId = s.sessionSshRemoteConfig?.enabled
			? s.sessionSshRemoteConfig.remoteId
			: s.sshRemoteId;
		if (sshRemoteId) {
			if (sessionRemoteId !== sshRemoteId) return false;
		} else if (isSessionRemote(s) || sessionRemoteId) {
			return false;
		}
		if (isOwnedHere && !isOwnedHere(s.id)) return false;
		return projectFolderKey(s.cwd) === targetKey;
	});
}

/**
 * Collect deduplicated project folders from saved Studio projects, existing threads,
 * and existing local long-lasting agents, sorted by most recent activity.
 */
export function collectProjectFolders(
	sessions: ReadonlyArray<Session>,
	savedPaths: ReadonlyArray<string>
): ProjectFolderOption[] {
	const byKey = new Map<string, ProjectFolderOption>();

	const ensureEntry = (rawPath: string, saved: boolean): ProjectFolderOption | null => {
		const trimmed = rawPath.trim();
		if (!trimmed) return null;
		const key = projectFolderKey(trimmed);
		if (!key) return null;
		const existing = byKey.get(key);
		if (existing) {
			if (saved) existing.saved = true;
			return existing;
		}
		const entry: ProjectFolderOption = {
			key,
			path: trimmed,
			name: projectFolderDisplayName(trimmed),
			threadCount: 0,
			agentCount: 0,
			lastActivityAt: 0,
			saved,
		};
		byKey.set(key, entry);
		return entry;
	};

	for (const savedPath of savedPaths) {
		ensureEntry(savedPath, true);
	}

	for (const session of sessions) {
		// Skip remote-only SSH agents whose local path isn't a local project folder
		if (session.sessionSshRemoteConfig?.enabled || session.sshRemoteId || session.liftedTo) {
			continue;
		}
		const root = session.worktreeOf || session.projectRoot || session.cwd;
		if (!root) continue;
		const entry = ensureEntry(root, false);
		if (!entry) continue;
		if (session.parentSessionId) entry.isWorktree = true;
		if (isConversationSession(session)) {
			if (!isArchivedConversation(session)) {
				entry.threadCount += 1;
			}
		} else {
			entry.agentCount += 1;
		}
		const ts = getSessionActivityTimestamp(session);
		if (ts > entry.lastActivityAt) entry.lastActivityAt = ts;
	}

	return [...byKey.values()].sort((a, b) => {
		if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
		if (a.saved !== b.saved) return a.saved ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
}

/**
 * Group single-conversation threads under their project folders for Studio's Left Bar.
 * Explicitly saved project folders stay visible (even with 0 threads) so their 1-click `+`
 * button is always reachable.
 */
export function groupConversationsByProject(
	conversations: ReadonlyArray<Session>,
	savedPaths: ReadonlyArray<string>,
	orderTime: (session: Session) => number = getSessionOrderTimestamp
): ProjectThreadGroup[] {
	const groups = new Map<string, ProjectThreadGroup>();

	for (const savedPath of savedPaths) {
		const key = projectFolderKey(savedPath);
		if (!key || groups.has(key)) continue;
		groups.set(key, {
			key,
			path: savedPath.trim(),
			name: projectFolderDisplayName(savedPath),
			threads: [],
			lastActivityAt: 0,
			saved: true,
			canCreateQuickThread: true,
		});
	}

	for (const thread of conversations) {
		if (isArchivedConversation(thread)) continue;
		const { key, path: rawPath, sshRemoteId, hostedHostId } = projectPlacement(thread);
		let group = groups.get(key);
		if (!group) {
			group = {
				key,
				path: rawPath,
				name: projectFolderDisplayName(rawPath),
				threads: [],
				lastActivityAt: 0,
				saved: false,
				...(sshRemoteId ? { sshRemoteId } : {}),
				...(hostedHostId ? { hostedHostId } : {}),
				canCreateQuickThread: !hostedHostId,
			};
			groups.set(key, group);
		}
		group.threads.push(thread);
		const ts = orderTime(thread);
		if (ts > group.lastActivityAt) group.lastActivityAt = ts;
	}

	const result = [...groups.values()];
	for (const group of result) {
		group.threads.sort((a, b) => orderTime(b) - orderTime(a));
	}
	result.sort((a, b) => {
		if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
		return a.name.localeCompare(b.name);
	});
	return result;
}

/** The line that opens a conversation handed from one provider to another as plain text. */
export function providerHandoffHeader(fromProvider: ToolType, toProvider: ToolType): string {
	return `[Conversation handoff from ${getAgentDisplayName(fromProvider)} to ${getAgentDisplayName(toProvider)}. Continue seamlessly from the prior turns below.]`;
}

/**
 * Format recent turns from a tab's transcript into a compact handoff context when
 * switching CLIs mid-thread. Delivered once via `AITab.pendingProviderHandoff` so
 * the visible user message stays clean and `pendingMergedContext` is untouched.
 */
export function buildProviderHandoffContext(
	logs: ReadonlyArray<LogEntry>,
	fromProvider: ToolType,
	toProvider: ToolType,
	maxChars: number = 12_000
): string | null {
	const conversational = logs.filter(
		(entry) =>
			(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
			typeof entry.text === 'string' &&
			entry.text.trim().length > 0
	);
	if (conversational.length === 0) return null;

	const header = providerHandoffHeader(fromProvider, toProvider);
	const lines: string[] = [];
	let budget = maxChars - header.length - 64;

	// Walk backwards from most recent turns so the newest context is never lost.
	for (let i = conversational.length - 1; i >= 0 && budget > 120; i--) {
		const entry = conversational[i];
		const speaker = entry.source === 'user' ? 'User' : 'Assistant';
		const raw = entry.text.trim();
		const text = raw.length > 2400 ? `${raw.slice(0, 2400)}\n...[truncated]` : raw;
		const block = `${speaker}:\n${text}`;
		if (block.length + 2 > budget && lines.length > 0) break;
		lines.unshift(block);
		budget -= block.length + 2;
	}

	if (lines.length === 0) return null;
	return `${header}\n\n${lines.join('\n\n')}`;
}

export function readStudioDefaultCli(): ToolType | null {
	const raw = safeStorageGet(DEFAULT_CLI_STORAGE_KEY);
	if (!raw || raw === 'terminal') return null;
	return raw as ToolType;
}

export function writeStudioDefaultCli(provider: ToolType): void {
	if (!provider || provider === 'terminal') return;
	safeStorageSet(DEFAULT_CLI_STORAGE_KEY, provider);
}

export function readStudioProjectFolders(): string[] {
	const raw = safeStorageGet(PROJECT_FOLDERS_STORAGE_KEY);
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is string => typeof item === 'string' && item.trim().length > 0
		);
	} catch {
		return [];
	}
}

export function writeStudioProjectFolders(folders: ReadonlyArray<string>): string[] {
	const seen = new Set<string>();
	const deduped: string[] = [];
	for (const folder of folders) {
		const trimmed = folder.trim();
		const key = projectFolderKey(trimmed);
		if (!trimmed || !key || seen.has(key)) continue;
		seen.add(key);
		deduped.push(trimmed);
	}
	safeStorageSet(PROJECT_FOLDERS_STORAGE_KEY, JSON.stringify(deduped));
	return deduped;
}

export function addStudioProjectFolder(folderPath: string): string[] {
	const existing = readStudioProjectFolders();
	return writeStudioProjectFolders([folderPath, ...existing]);
}

export function removeStudioProjectFolder(folderPath: string): string[] {
	const targetKey = projectFolderKey(folderPath);
	const existing = readStudioProjectFolders();
	return writeStudioProjectFolders(existing.filter((p) => projectFolderKey(p) !== targetKey));
}

export function readCollapsedStudioProjects(): Set<string> {
	const raw = safeStorageGet(COLLAPSED_PROJECTS_STORAGE_KEY);
	if (!raw) return new Set();
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return new Set();
		return new Set(parsed.filter((item): item is string => typeof item === 'string'));
	} catch {
		return new Set();
	}
}

export function writeCollapsedStudioProjects(keys: ReadonlySet<string>): void {
	safeStorageSet(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify([...keys]));
}

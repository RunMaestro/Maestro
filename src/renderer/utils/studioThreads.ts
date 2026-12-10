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
import { normalizeWorktreePath } from '../../shared/worktreePaths';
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

/**
 * Resolve a session's effective SSH remote id. An explicit
 * `sessionSshRemoteConfig` (including `enabled: false` after
 * `update-agent --ssh-remote none`) always takes precedence over a stale
 * runtime `sshRemoteId`; legacy records with no explicit config still fall
 * back to `sshRemoteId`. Hosted mirrors execute on their Federation peer, not
 * an SSH remote on this machine.
 */
export function effectiveSessionSshRemoteId(
	session: Pick<Session, 'sshRemoteId' | 'sessionSshRemoteConfig' | 'liftedTo'> | null | undefined
): string | undefined {
	if (!session || session.liftedTo) return undefined;
	if (session.sessionSshRemoteConfig !== undefined) {
		return session.sessionSshRemoteConfig.enabled
			? (session.sessionSshRemoteConfig.remoteId ?? undefined)
			: undefined;
	}
	return session.sshRemoteId || undefined;
}

/**
 * Resolve a session's effective working directory for Studio thread grouping
 * and empty-thread reuse. For enabled SSH threads, `workingDirOverride` takes
 * precedence over the local/initial `projectRoot` and `cwd`.
 */
export function effectiveSessionWorkingDir(
	session: Pick<
		Session,
		'cwd' | 'projectRoot' | 'sshRemoteId' | 'sessionSshRemoteConfig' | 'liftedTo'
	>,
	preferProjectRoot = true
): string {
	const sshOverride = session.sessionSshRemoteConfig?.workingDirOverride;
	if (
		!session.liftedTo &&
		session.sessionSshRemoteConfig?.enabled &&
		typeof sshOverride === 'string' &&
		sshOverride.trim().length > 0
	) {
		return sshOverride;
	}
	return preferProjectRoot ? session.projectRoot || session.cwd || '' : session.cwd || '';
}

/** Stable comparison key for grouping folders (case-insensitive on local Windows paths; POSIX-preserving for SSH). */
export function projectFolderKey(folderPath: string, posix = false): string {
	if (!folderPath.trim()) return '';
	const raw = posix ? folderPath : folderPath.trim();
	const normalized = normalizeWorktreePath(raw, posix);
	if (!normalized) return '';
	// Windows drive paths (C:/...) and UNC paths (//host/share) fold case locally,
	// while POSIX/SSH paths preserve case, literal backslashes, and literal spaces.
	return !posix && (/^[a-z]:\//i.test(normalized) || normalized.startsWith('//'))
		? normalized.toLowerCase()
		: normalized;
}

export function projectFolderDisplayName(folderPath: string): string {
	const trimmed = folderPath.trim().replace(/[\\/]+$/, '');
	if (!trimmed) return 'Workspace';
	return getBasename(trimmed) || trimmed;
}

/** Most recent activity timestamp for a session (last log message or creation time). */
export function getSessionActivityTimestamp(session: Session): number {
	let latest = session.createdAt || 0;
	for (const tab of session.aiTabs ?? []) {
		if (tab.createdAt && tab.createdAt > latest) latest = tab.createdAt;
		const lastLog = tab.logs?.[tab.logs.length - 1];
		if (lastLog?.timestamp && lastLog.timestamp > latest) latest = lastLog.timestamp;
	}
	return latest;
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
	const isPosixPath = Boolean(sshRemoteId);
	const targetKey = projectFolderKey(workingDir, isPosixPath);
	if (!targetKey) return undefined;
	return sessions.find((s) => {
		if (!isConversationSession(s)) return false;
		if (s.archivedAt !== undefined) return false;
		if (s.liftedTo) return false;
		const sessionRemoteId = effectiveSessionSshRemoteId(s);
		if (sshRemoteId) {
			if (sessionRemoteId !== sshRemoteId) return false;
		} else if (sessionRemoteId || s.sessionSshRemoteConfig?.enabled) {
			return false;
		}
		if (isOwnedHere && !isOwnedHere(s.id)) return false;
		if (!isDefaultConversationName(s.name)) return false;
		if (projectFolderKey(effectiveSessionWorkingDir(s, false), isPosixPath) !== targetKey)
			return false;
		if (s.state !== 'idle' || s.executionQueue.length > 0) return false;
		if (
			(s.filePreviewTabs?.length ?? 0) > 0 ||
			(s.terminalTabs?.length ?? 0) > 0 ||
			(s.browserTabs?.length ?? 0) > 0 ||
			(s.tabGroups?.length ?? 0) > 0
		) {
			return false;
		}
		if (s.deferredContent) return false;
		const visibleTabs = s.aiTabs.filter((t) => !t.hidden);
		if (visibleTabs.length !== 1) return false;
		const tab = visibleTabs[0];
		return (
			tab.state === 'idle' &&
			!tab.agentSessionId &&
			tab.logs.length === 0 &&
			tab.inputValue.trim().length === 0 &&
			tab.stagedImages.length === 0 &&
			!tab.pendingMergedContext &&
			!tab.pendingProviderHandoff
		);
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
		// Skip remote-only SSH agents and hosted mirrors whose path isn't a local folder
		if (effectiveSessionSshRemoteId(session) || session.liftedTo) {
			continue;
		}
		const root = session.projectRoot || session.cwd;
		if (!root) continue;
		const entry = ensureEntry(root, false);
		if (!entry) continue;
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
	savedPaths: ReadonlyArray<string>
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
		const rawPath = effectiveSessionWorkingDir(thread);
		const hostedHostId = thread.liftedTo?.peer;
		const sshRemoteId = effectiveSessionSshRemoteId(thread);
		const baseKey = projectFolderKey(rawPath, Boolean(sshRemoteId)) || '__workspace__';
		const key = hostedHostId
			? `hosted:${hostedHostId}:${baseKey}`
			: sshRemoteId
				? `ssh:${sshRemoteId}:${baseKey}`
				: baseKey;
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
		const ts = getSessionActivityTimestamp(thread);
		if (ts > group.lastActivityAt) group.lastActivityAt = ts;
	}

	const result = [...groups.values()];
	for (const group of result) {
		group.threads.sort((a, b) => getSessionActivityTimestamp(b) - getSessionActivityTimestamp(a));
	}
	result.sort((a, b) => {
		if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
		return a.name.localeCompare(b.name);
	});
	return result;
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

	const header = `[Conversation handoff from ${getAgentDisplayName(fromProvider)} to ${getAgentDisplayName(toProvider)}. Continue seamlessly from the prior turns below.]`;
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

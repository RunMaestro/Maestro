// Storage service for CLI
// Reads Electron Store JSON files directly from disk

import * as fs from 'fs';
import * as path from 'path';
import { resolveUserDataDir } from '../../shared/userDataDir';
import {
	readSessionsStoreFile,
	SESSIONS_STORE_FILENAME,
	type SessionsStoreFile,
} from '../../main/stores/sessions-store-file';
import {
	readAgentConfigsStoreFile,
	AGENT_CONFIGS_STORE_FILENAME,
	type AgentConfigsStoreFile,
} from '../../main/stores/agent-configs-store-file';
import type { Group, SessionInfo, HistoryEntry, SshRemoteConfig } from '../../shared/types';
import {
	HISTORY_JSONL_EXT,
	HISTORY_LEGACY_JSON_EXT,
	parseHistoryJsonl,
	serializeHistoryEntryLine,
	HistoryFileData,
	sanitizeSessionId,
	sortEntriesByTimestamp,
	normalizeHistoryEntries,
} from '../../shared/history';
import {
	parseLocalModelEndpoints,
	type LocalModelEndpoint,
} from '../../shared/local-models/endpoints';
import {
	parseLocalModelAssignments,
	type LocalModelAssignments,
} from '../../shared/local-models/tasks';
import { setUserLocalModels } from '../../shared/local-models/model-catalog';
import { readModelMap, type ModelMap } from '../../shared/local-models/model-map';
import { parseHarnessTierDefaults, type HarnessTierDefaults } from '../../shared/modelTiers';
import {
	USER_LOCAL_MODELS_FILE,
	parseUserLocalModels,
} from '../../shared/local-models/user-models';
import { resolveSyncDir } from '../../shared/syncPath';
import { resolveMaestroPaths } from '../../shared/maestro-lib/paths/resolve';
import { PRIMARY_AGENT_SETTING_KEY } from '../../shared/primaryAgent';
import { withFederationHostingDefaultOff } from '../../shared/federationAuto';
import type { ReadJourneyOptions, UserJourneyEntry } from '../../shared/userJourney';
import { journeyFilePath, readJourneyFile } from '../../shared/maestro-lib/store/read-journey';
import {
	DORMANT_PIANOLA_MESSAGE,
	filterLiveAgents,
	isAgentDormant,
} from '../../shared/agentVisibility';

// Get the Maestro config directory path. Delegates to the shared resolver
// (`src/shared/userDataDir.ts`) so this CLI and the standalone Cue engine
// runner can never disagree on where Maestro's data lives - see that module's
// doc comment for how `MAESTRO_USER_DATA` and the platform fallback agree with
// the desktop app.
export function getConfigDir(): string {
	return resolveUserDataDir();
}

/**
 * The directory the desktop keeps its SYNCED stores in: the custom Storage
 * Location when one is set (Settings -> General), else the config directory.
 * Agents, groups, settings and pasted images live here; history, playbooks,
 * agent configs and the CLI server discovery file stay in the config directory
 * on every machine.
 */
export function getSyncDir(): string {
	return resolveSyncDir(getConfigDir());
}

/**
 * Why `getSyncDir()` is NOT the Storage Location the settings name, as a
 * sentence ready to print, or undefined when it is (or no location is set).
 *
 * `resolveSyncDir()` answers the config directory, without a word, when the
 * named folder is missing (an unmounted drive, a renamed folder) or is one the
 * desktop refuses. Every agent, group and setting this module reads then comes
 * from the config directory's own copy, which is empty or out of date. A
 * command that DELETES on the strength of that list must check this first.
 * Read-only: it creates nothing.
 */
export function getSyncDirFallbackReason(): string | undefined {
	return resolveMaestroPaths().customSyncPathRejection;
}

/**
 * Resolve the sync directory, any custom Storage Location fallback reason, and
 * the session list in one pass so callers that guard destructive cleanup
 * against a stale fallback list judge the exact resolution that produced the
 * list (not a second resolution later).
 */
export function readSessionsWithSyncResolution(): {
	sessions: SessionInfo[];
	syncDir: string;
	fallbackReason: string | undefined;
} {
	const resolved = resolveMaestroPaths();
	const syncDir = resolved.syncDir;
	return {
		sessions: readCachedSessionsStoreFile(syncDir).sessions,
		syncDir,
		fallbackReason: resolved.customSyncPathRejection,
	};
}

/**
 * Store files the desktop opens under the sync directory. Must match the
 * stores `initializeStores()` (src/main/stores/instances.ts) gives
 * `cwd: _syncPath`, for every one of them the CLI reads; anything not listed
 * is read from the config directory. `maestro-agent-session-origins` is synced
 * too, but nothing in the CLI reads it yet: list it here when something does.
 */
const SYNCED_STORE_FILES: ReadonlySet<string> = new Set([
	'maestro-sessions.json',
	'maestro-groups.json',
	'maestro-settings.json',
	'maestro-claude-session-origins.json',
]);

const SETTINGS_FILE = 'maestro-settings.json';

/**
 * Directory a store file lives in. `forWrite` resolves a missing custom Storage
 * Location the way the desktop does at startup (create it and use it), so a
 * write lands in the file the app will read rather than the stale copy in the
 * config directory (issue #2082). Reads never create the folder.
 */
function getStoreFileDir(filename: string, forWrite = false): string {
	if (!SYNCED_STORE_FILES.has(filename)) return getConfigDir();
	return forWrite ? resolveSyncDir(getConfigDir(), { create: true }) : getSyncDir();
}

/**
 * Absolute path of a desktop store file, in the directory the desktop keeps
 * it in (see `SYNCED_STORE_FILES`). For readers outside this module that need
 * their own error handling around the read.
 */
export function getStoreFilePath(filename: string): string {
	return path.join(getStoreFileDir(filename), filename);
}

interface StatSignature {
	mtimeMs: number;
	size: number;
	ino: number;
}

interface CachedStoreEntry<T> {
	sig: StatSignature;
	value: T;
}

// Stat-validated in-process caches keyed by normalized absolute file path.
// Avoids re-reading and re-parsing multi-megabyte store files (like
// `maestro-sessions.json` and `maestro-settings.json`) multiple times during a
// single CLI command while staying coherent with external writes via (mtimeMs, size, ino).
const jsonStoreCache = new Map<string, CachedStoreEntry<unknown>>();
const sessionsStoreCache = new Map<string, CachedStoreEntry<SessionsStoreFile>>();
const agentConfigsStoreCache = new Map<string, CachedStoreEntry<AgentConfigsStoreFile>>();

function readStatSignature(filePath: string): StatSignature | null {
	try {
		const stat = fs.statSync(filePath);
		if (
			!stat ||
			typeof stat.mtimeMs !== 'number' ||
			typeof stat.size !== 'number' ||
			typeof stat.ino !== 'number'
		) {
			return null;
		}
		return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
	} catch {
		return null;
	}
}

function statSignatureMatches(a: StatSignature, b: StatSignature): boolean {
	return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

function cloneStoreContainer<T>(value: T): T {
	if (Array.isArray(value)) {
		return [...value] as unknown as T;
	}
	if (value && typeof value === 'object') {
		const copy: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (Array.isArray(v)) {
				copy[k] = [...v];
			} else if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
				copy[k] = { ...(v as Record<string, unknown>) };
			} else {
				copy[k] = v;
			}
		}
		return copy as T;
	}
	return value;
}

function invalidateCachePath(filePath: string): void {
	const key = path.resolve(filePath);
	jsonStoreCache.delete(key);
	sessionsStoreCache.delete(key);
	agentConfigsStoreCache.delete(key);
}

/** Clear all in-process CLI store caches (primarily for tests). */
export function clearStorageCache(): void {
	jsonStoreCache.clear();
	sessionsStoreCache.clear();
	agentConfigsStoreCache.clear();
}

function readCachedSessionsStoreFile(syncDir: string): SessionsStoreFile {
	const filePath = path.join(syncDir, SESSIONS_STORE_FILENAME);
	const key = path.resolve(filePath);
	const sig = readStatSignature(filePath);
	if (sig) {
		const cached = sessionsStoreCache.get(key);
		if (cached && statSignatureMatches(cached.sig, sig)) {
			return {
				data: cached.value.data ? { ...cached.value.data } : undefined,
				sessions: [...cached.value.sessions],
			};
		}
	} else {
		sessionsStoreCache.delete(key);
	}

	const fresh = readSessionsStoreFile(syncDir);
	if (sig && fresh.data !== undefined) {
		sessionsStoreCache.set(key, {
			sig,
			value: {
				data: { ...fresh.data },
				sessions: [...fresh.sessions],
			},
		});
	}
	return fresh;
}

function readCachedAgentConfigsStoreFile(configDir: string): AgentConfigsStoreFile {
	const filePath = path.join(configDir, AGENT_CONFIGS_STORE_FILENAME);
	const key = path.resolve(filePath);
	const sig = readStatSignature(filePath);
	if (sig) {
		const cached = agentConfigsStoreCache.get(key);
		if (cached && statSignatureMatches(cached.sig, sig)) {
			const configsCopy: Record<string, Record<string, unknown>> = {};
			for (const [k, v] of Object.entries(cached.value.configs)) {
				configsCopy[k] = { ...v };
			}
			return {
				data: cached.value.data ? { ...cached.value.data } : undefined,
				configs: configsCopy,
			};
		}
	} else {
		agentConfigsStoreCache.delete(key);
	}

	const fresh = readAgentConfigsStoreFile(configDir);
	if (sig && fresh.data !== undefined) {
		const configsCopy: Record<string, Record<string, unknown>> = {};
		for (const [k, v] of Object.entries(fresh.configs)) {
			configsCopy[k] = { ...v };
		}
		agentConfigsStoreCache.set(key, {
			sig,
			value: {
				data: { ...fresh.data },
				configs: configsCopy,
			},
		});
	}
	return fresh;
}

/**
 * Read and parse an Electron Store JSON file
 * Returns undefined if file doesn't exist
 */
function readStoreFile<T>(filename: string, dir = getStoreFileDir(filename)): T | undefined {
	const filePath = path.join(dir, filename);
	const key = path.resolve(filePath);
	const sig = readStatSignature(filePath);

	if (sig) {
		const cached = jsonStoreCache.get(key);
		if (cached && statSignatureMatches(cached.sig, sig)) {
			return cloneStoreContainer(cached.value as T);
		}
	} else {
		jsonStoreCache.delete(key);
	}

	try {
		const content = fs.readFileSync(filePath, 'utf-8');
		const parsed = JSON.parse(content) as T;
		if (sig) {
			jsonStoreCache.set(key, { sig, value: cloneStoreContainer(parsed) });
		}
		return parsed;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			jsonStoreCache.delete(key);
			return undefined;
		}
		throw error;
	}
}

/**
 * Write a JSON value back to an Electron Store JSON file.
 * Creates the file (and parent directory) if it doesn't exist.
 */
function writeStoreFile<T>(
	filename: string,
	data: T,
	dirPath = getStoreFileDir(filename, true)
): void {
	if (!fs.existsSync(dirPath)) {
		fs.mkdirSync(dirPath, { recursive: true });
	}
	const filePath = path.join(dirPath, filename);
	invalidateCachePath(filePath);
	fs.writeFileSync(filePath, JSON.stringify(data, null, '\t'), 'utf-8');
}

// Store file structures (as used by Electron Store)
interface GroupsStore {
	groups: Group[];
}

interface HistoryStore {
	entries: HistoryEntry[];
}

interface SettingsStore {
	activeThemeId?: string;
	[key: string]: unknown;
}

interface AgentConfigsStore {
	configs: Record<string, Record<string, unknown>>;
}

/**
 * Read all sessions from storage
 */
export function readSessions(): SessionInfo[] {
	return readCachedSessionsStoreFile(getSyncDir()).sessions;
}

/**
 * Every LIVE agent: `readSessions()` minus agents whose Encore Feature is
 * switched off (a dormant Pianola). Anything that lists, resolves, or acts on
 * agents reads this; only persistence and pruning read the full list. See
 * `src/shared/agentVisibility.ts`.
 */
export function readLiveSessions(): SessionInfo[] {
	return filterLiveAgents(readSessions(), readSettingValue('encoreFeatures'));
}

/**
 * True when `ref` (an id, id prefix, or name) points at a DORMANT agent, so a
 * resolver that came up empty can say why instead of a bare "not found".
 */
function refersToDormantAgent(ref: string): boolean {
	const encoreFeatures = readSettingValue('encoreFeatures');
	const lower = ref.toLowerCase();
	const readable = readableAgentName(ref);
	return readSessions().some(
		(s) =>
			isAgentDormant(s, encoreFeatures) &&
			(s.id.startsWith(ref) ||
				s.name.toLowerCase() === lower ||
				(readable !== '' && readableAgentName(s.name) === readable))
	);
}

/**
 * The agent the desktop UI currently has selected, or null when the app has
 * never recorded one. Lives in the sessions store file next to the agents
 * themselves, so this is the same read `readSessions` already does.
 */
export function readActiveAgentId(): string | null {
	const id = readCachedSessionsStoreFile(getSyncDir()).data?.activeSessionId;
	return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * The Primary Agent's id (Settings > General > Primary Agent), or null when
 * none is set. The stored id is not checked against the agent list here.
 */
export function readPrimaryAgentId(): string | null {
	const id = readSettingValue(PRIMARY_AGENT_SETTING_KEY);
	return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Read all groups from storage
 */
export function readGroups(): Group[] {
	const data = readStoreFile<GroupsStore>('maestro-groups.json');
	return data?.groups || [];
}

// ============================================================================
// Per-Session History Helpers
// ============================================================================

/**
 * Check if migration to per-session history format has been completed
 */
function hasMigrated(): boolean {
	const markerPath = path.join(getConfigDir(), 'history-migrated.json');
	return fs.existsSync(markerPath);
}

/**
 * Get the history directory path
 */
function getHistoryDir(): string {
	return path.join(getConfigDir(), 'history');
}

/**
 * Get file path for a session's history file
 */
function getSessionHistoryPath(sessionId: string): string {
	const safeId = sanitizeSessionId(sessionId);
	return path.join(getHistoryDir(), `${safeId}${HISTORY_JSONL_EXT}`);
}

/**
 * Get file path for a session's legacy single-object history file. Present
 * only until the desktop app migrates that session to JSONL.
 */
function getLegacySessionHistoryPath(sessionId: string): string {
	const safeId = sanitizeSessionId(sessionId);
	return path.join(getHistoryDir(), `${safeId}${HISTORY_LEGACY_JSON_EXT}`);
}

/**
 * Read history entries for a specific session, newest first.
 *
 * Reads JSONL when present and falls back to the legacy object otherwise. The
 * CLI deliberately does NOT migrate: the desktop app owns that conversion, and
 * having two processes race to rewrite the same file is what this format change
 * exists to eliminate. Reading both means the CLI stays correct either way.
 */
function readSessionHistory(sessionId: string): HistoryEntry[] {
	const jsonlPath = getSessionHistoryPath(sessionId);
	if (fs.existsSync(jsonlPath)) {
		try {
			// File order is oldest-first; callers expect newest-first.
			return normalizeHistoryEntries(
				parseHistoryJsonl(fs.readFileSync(jsonlPath, 'utf-8')).entries.reverse()
			);
		} catch {
			return [];
		}
	}

	const legacyPath = getLegacySessionHistoryPath(sessionId);
	if (!fs.existsSync(legacyPath)) {
		return [];
	}
	try {
		const data: HistoryFileData = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'));
		// Re-map legacy cross-agent consults (written as AUTO before the AGENT type
		// existed), matching HistoryManager.getEntries in the app.
		return normalizeHistoryEntries(data.entries || []);
	} catch {
		return [];
	}
}

/**
 * List all sessions that have history files, in either format.
 */
function listSessionsWithHistory(): string[] {
	const historyDir = getHistoryDir();
	if (!fs.existsSync(historyDir)) {
		return [];
	}
	const sessionIds = new Set<string>();
	for (const file of fs.readdirSync(historyDir)) {
		if (file.endsWith(HISTORY_JSONL_EXT)) {
			sessionIds.add(file.slice(0, -HISTORY_JSONL_EXT.length));
		} else if (file.endsWith(HISTORY_LEGACY_JSON_EXT)) {
			sessionIds.add(file.slice(0, -HISTORY_LEGACY_JSON_EXT.length));
		}
	}
	return Array.from(sessionIds);
}

/**
 * Read history entries from storage
 * Supports both legacy single-file and new per-session format.
 * Optionally filter by project path or session ID.
 */
export function readHistory(projectPath?: string, sessionId?: string): HistoryEntry[] {
	// If migrated and sessionId provided, use new per-session format
	if (hasMigrated()) {
		if (sessionId) {
			// Direct lookup for specific session
			return readSessionHistory(sessionId);
		}

		if (projectPath) {
			// Get all entries for sessions in this project
			const sessions = listSessionsWithHistory();
			const entries: HistoryEntry[] = [];
			for (const sid of sessions) {
				const sessionEntries = readSessionHistory(sid);
				// Check if this session belongs to the project (first entry has projectPath)
				if (sessionEntries.length > 0 && sessionEntries[0].projectPath === projectPath) {
					entries.push(...sessionEntries);
				}
			}
			return sortEntriesByTimestamp(entries);
		}

		// Return all entries (global view)
		const sessions = listSessionsWithHistory();
		const allEntries: HistoryEntry[] = [];
		for (const sid of sessions) {
			allEntries.push(...readSessionHistory(sid));
		}
		return sortEntriesByTimestamp(allEntries);
	}

	// Fall back to legacy format
	const data = readStoreFile<HistoryStore>('maestro-history.json');
	let entries = data?.entries || [];

	if (projectPath) {
		entries = entries.filter((e) => e.projectPath === projectPath);
	}

	if (sessionId) {
		entries = entries.filter((e) => e.sessionId === sessionId);
	}

	return entries;
}

// ============================================================================
// User Journey
// ============================================================================

/**
 * Absolute path of an agent's User Journey file. Lives in the config directory
 * (never the sync directory), next to `history/`, matching
 * `getJourneyFilePath()` in `src/main/user-journey-manager.ts`.
 */
export function getJourneyFilePath(agentId: string): string {
	return journeyFilePath(getConfigDir(), agentId);
}

/**
 * An agent's User Journey, oldest first, inside retention and the entry cap,
 * with the same filters the desktop's `journey:read` applies. Read-only: the
 * desktop app owns every write and prune. A missing or unreadable file reads
 * as no entries.
 */
export function readJourney(agentId: string, options: ReadJourneyOptions = {}): UserJourneyEntry[] {
	return readJourneyFile(getJourneyFilePath(agentId), options);
}

// ============================================================================
// Timeline
// ============================================================================

/**
 * The data directories `readTimeline()` reads: history and journey files and
 * the Computer History store all live in the config directory, never the sync
 * directory.
 */
export function getTimelinePaths(): { userDataDir: string; historyDir: string } {
	return { userDataDir: getConfigDir(), historyDir: getHistoryDir() };
}

/**
 * Read settings from storage
 */
export function readSettings(): SettingsStore {
	const data = readStoreFile<SettingsStore>('maestro-settings.json');
	// Before the desktop's first launch of this version, an old default's `true` is not an opt-in.
	return withFederationHostingDefaultOff(data || {});
}

/**
 * Read a single setting value, supporting dot-notation for nested keys.
 * E.g., readSettingValue('encoreFeatures.directorNotes') traverses into the object.
 * Returns undefined if the key doesn't exist.
 */
export function readSettingValue(key: string): unknown {
	const settings = readSettings();
	return getNestedValue(settings, key);
}

/**
 * Write a single setting value, supporting dot-notation for nested keys.
 * Returns true on success.
 */
export function writeSettingValue(key: string, value: unknown): boolean {
	// Read and write the same directory, resolved for a write, so the merge
	// starts from the file the desktop reads and never from a stale copy.
	writeSettingValueIn(getStoreFileDir(SETTINGS_FILE, true), key, value);
	return true;
}

/** `writeSettingValue` against a settings directory the caller already resolved. */
export function writeSettingValueIn(dir: string, key: string, value: unknown): void {
	const settings = readStoreFile<SettingsStore>(SETTINGS_FILE, dir) || {};
	setNestedValue(settings, key, value);
	writeStoreFile(SETTINGS_FILE, settings, dir);
}

/**
 * Delete a setting key (reset to default by removing from store).
 * Supports dot-notation for nested keys.
 * Returns true if the key existed and was removed.
 */
export function deleteSettingValue(key: string): boolean {
	const dir = getStoreFileDir(SETTINGS_FILE, true);
	const settings = readStoreFile<SettingsStore>(SETTINGS_FILE, dir) || {};
	const removed = deleteNestedValue(settings, key);
	if (removed) {
		writeStoreFile(SETTINGS_FILE, settings, dir);
	}
	return removed;
}

// --- Nested key helpers ---

function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
	const parts = path.split('.');
	let current: unknown = obj;
	for (const part of parts) {
		if (current === null || current === undefined || typeof current !== 'object') {
			return undefined;
		}
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

function setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): void {
	const parts = path.split('.');
	let current: Record<string, unknown> = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i];
		if (
			current[part] === undefined ||
			current[part] === null ||
			typeof current[part] !== 'object'
		) {
			current[part] = {};
		}
		current = current[part] as Record<string, unknown>;
	}
	current[parts[parts.length - 1]] = value;
}

function deleteNestedValue(obj: Record<string, unknown>, path: string): boolean {
	const parts = path.split('.');
	let current: Record<string, unknown> = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i];
		if (current[part] === undefined || typeof current[part] !== 'object') {
			return false;
		}
		current = current[part] as Record<string, unknown>;
	}
	const lastKey = parts[parts.length - 1];
	if (lastKey in current) {
		delete current[lastKey];
		return true;
	}
	return false;
}

/**
 * Read agent configurations from storage
 * This includes custom paths set by the user in the desktop app
 */
export function readAgentConfigs(): Record<string, Record<string, unknown>> {
	return readCachedAgentConfigsStoreFile(getConfigDir()).configs;
}

/**
 * Get the custom path for a specific agent (e.g., 'claude-code')
 * Returns undefined if no custom path is configured
 */
export function getAgentCustomPath(agentId: string): string | undefined {
	const configs = readAgentConfigs();
	const agentConfig = configs[agentId];
	if (agentConfig && typeof agentConfig.customPath === 'string' && agentConfig.customPath) {
		return agentConfig.customPath;
	}
	return undefined;
}

/**
 * Read the full config for a specific agent.
 * Returns an empty object if no config exists for this agent.
 */
export function readAgentConfig(agentId: string): Record<string, unknown> {
	const configs = readAgentConfigs();
	return configs[agentId] || {};
}

/**
 * Read a single agent config value.
 */
export function readAgentConfigValue(agentId: string, key: string): unknown {
	const config = readAgentConfig(agentId);
	return config[key];
}

/**
 * Write a single agent config value.
 */
export function writeAgentConfigValue(agentId: string, key: string, value: unknown): boolean {
	const file = readCachedAgentConfigsStoreFile(getConfigDir());
	const data: AgentConfigsStore = { ...file.data, configs: file.configs };
	if (!data.configs[agentId]) {
		data.configs[agentId] = {};
	}
	data.configs[agentId][key] = value;
	writeStoreFile('maestro-agent-configs.json', data);
	return true;
}

/**
 * Delete a single agent config key.
 * Returns true if the key existed and was removed.
 */
export function deleteAgentConfigValue(agentId: string, key: string): boolean {
	const file = readCachedAgentConfigsStoreFile(getConfigDir());
	const data: AgentConfigsStore = { ...file.data, configs: file.configs };
	if (!data.configs[agentId] || !(key in data.configs[agentId])) {
		return false;
	}
	delete data.configs[agentId][key];
	// Clean up empty agent config objects
	if (Object.keys(data.configs[agentId]).length === 0) {
		delete data.configs[agentId];
	}
	writeStoreFile('maestro-agent-configs.json', data);
	return true;
}

/**
 * Resolve a partial ID to a full ID
 * Returns: { id, ambiguous, matches }
 * - If exact match found, returns that ID
 * - If single prefix match found, returns that ID
 * - If multiple matches, returns ambiguous: true with all matches
 * - If no match, returns undefined id
 */
export interface IdResolution {
	id?: string;
	ambiguous: boolean;
	matches: string[];
}

function resolveId(partialId: string, allIds: string[]): IdResolution {
	// First try exact match
	if (allIds.includes(partialId)) {
		return { id: partialId, ambiguous: false, matches: [partialId] };
	}

	// Try prefix match
	const matches = allIds.filter((id) => id.startsWith(partialId));

	if (matches.length === 1) {
		return { id: matches[0], ambiguous: false, matches };
	} else if (matches.length > 1) {
		return { id: undefined, ambiguous: true, matches };
	}

	return { id: undefined, ambiguous: false, matches: [] };
}

/**
 * Resolve an agent ID (partial or full)
 * Throws if ambiguous or not found
 *
 * `sessions` defaults to the LIVE agents in Maestro's data directory (a dormant
 * Pianola never resolves; naming it throws a "turned off" error); pass a list
 * read from somewhere else (`bundle export --data-dir`, a Federation peer's host)
 * to resolve against it. Only `id` and `name` are read.
 */
export function resolveAgentId(
	partialId: string,
	sessionList?: ReadonlyArray<Pick<SessionInfo, 'id' | 'name'>>
): string {
	const sessions = sessionList ?? readLiveSessions();
	const allIds = sessions.map((s) => s.id);
	const resolution = resolveId(partialId, allIds);

	if (resolution.ambiguous) {
		const matchList = resolution.matches
			.map((id) => {
				const session = sessions.find((s) => s.id === id);
				return `  ${id.slice(0, 8)}  ${session?.name || 'Unknown'}`;
			})
			.join('\n');
		throw new Error(`Ambiguous agent ID '${partialId}'. Matches:\n${matchList}`);
	}

	if (resolution.id) {
		return resolution.id;
	}

	// Fall back to an exact, case-insensitive display-name match so callers can
	// pass an agent's name and not just its ID. Group-chat participants know
	// their own name (via {{PARTICIPANT_NAME}}) but not their session ID, so
	// `--agent "<name>"` must work for them.
	const lower = partialId.toLowerCase();
	const byName = sessions.filter((s) => s.name.toLowerCase() === lower);
	if (byName.length === 1) {
		return byName[0].id;
	}
	if (byName.length > 1) {
		const matchList = byName.map((s) => `  ${s.id.slice(0, 8)}  ${s.name}`).join('\n');
		throw new Error(`Ambiguous agent name '${partialId}'. Matches:\n${matchList}`);
	}

	// Last resort: match on the READABLE name, ignoring leading/trailing
	// decoration. Users prefix agent names with an emoji far more often than not
	// ("📜 Substrate PedTome"), and both a human and an agent will type the name
	// they READ, which is the part after the glyph. Without this the exact match
	// above fails on a name that is on screen, and the caller concludes the agent
	// does not exist.
	const readable = readableAgentName(partialId);
	if (readable) {
		const byReadable = sessions.filter((s) => readableAgentName(s.name) === readable);
		if (byReadable.length === 1) {
			return byReadable[0].id;
		}
		if (byReadable.length > 1) {
			const matchList = byReadable.map((s) => `  ${s.id.slice(0, 8)}  ${s.name}`).join('\n');
			throw new Error(`Ambiguous agent name '${partialId}'. Matches:\n${matchList}`);
		}
	}

	if (!sessionList && refersToDormantAgent(partialId)) {
		throw new Error(DORMANT_PIANOLA_MESSAGE);
	}
	throw Object.assign(new Error(`Agent not found: ${partialId}`), { code: 'AGENT_NOT_FOUND' });
}

/**
 * An agent name reduced to what a person would read aloud: lowercased, with
 * leading and trailing non-alphanumerics (emoji, symbols, whitespace) removed.
 * Returns '' for a name that is nothing but decoration, which never matches -
 * two emoji-only names are not the same agent.
 */
function readableAgentName(name: string): string {
	return name
		.toLowerCase()
		.replace(/^[^\p{L}\p{N}]+/u, '')
		.replace(/[^\p{L}\p{N}]+$/u, '')
		.trim();
}

/**
 * Resolve a group ID (partial or full)
 * Throws if ambiguous or not found
 */
export function resolveGroupId(partialId: string): string {
	const groups = readGroups();
	const allIds = groups.map((g) => g.id);
	const resolution = resolveId(partialId, allIds);

	if (resolution.ambiguous) {
		const matchList = resolution.matches
			.map((id) => {
				const group = groups.find((g) => g.id === id);
				return `  ${id}  ${group?.name || 'Unknown'}`;
			})
			.join('\n');
		throw new Error(`Ambiguous group ID '${partialId}'. Matches:\n${matchList}`);
	}

	if (!resolution.id) {
		throw new Error(`Group not found: ${partialId}`);
	}

	return resolution.id;
}

/**
 * Returns the mtime (ms since epoch) of a session's history file as a cheap
 * recency proxy. Returns 0 when the file doesn't exist or can't be stat'd, so
 * sessions that have never been used sort below ones that have.
 */
export function getSessionHistoryMtimeMs(sessionId: string): number {
	try {
		return fs.statSync(getSessionHistoryPath(sessionId)).mtimeMs;
	} catch {
		return 0;
	}
}

/**
 * Absolute path of a session's existing history file, for the system prompt's
 * `{{AGENT_HISTORY_PATH}}`. Prefers the JSONL file and falls back to a legacy
 * `.json` one the desktop app has not migrated yet (the CLI never migrates; see
 * `readSessionHistory`). Undefined when neither exists, e.g. a brand-new agent.
 */
export function resolveSessionHistoryFilePath(sessionId: string): string | undefined {
	for (const filePath of [
		getSessionHistoryPath(sessionId),
		getLegacySessionHistoryPath(sessionId),
	]) {
		try {
			fs.accessSync(filePath, fs.constants.R_OK);
			return filePath;
		} catch {
			// Not there (or unreadable); try the next format.
		}
	}
	return undefined;
}

/**
 * Get a LIVE session by ID (supports partial IDs). A dormant Pianola is not
 * returned; see `readLiveSessions`.
 */
export function getSessionById(sessionId: string): SessionInfo | undefined {
	const sessions = readLiveSessions();

	// First try exact match
	const exact = sessions.find((s) => s.id === sessionId);
	if (exact) return exact;

	// Try prefix match
	const matches = sessions.filter((s) => s.id.startsWith(sessionId));
	if (matches.length === 1) {
		return matches[0];
	}

	return undefined;
}

/**
 * The identity fields every persisted AI tab carries. `SessionInfo` does not
 * declare `aiTabs` (the CLI reads a narrowed agent shape), so readers that need
 * more of a stored tab widen this through {@link readStoredAiTabs}'s type
 * parameter. Persisted `state` is always `idle`: busy state is runtime-only and
 * stripped on save, so ask the desktop (`listDesktopTabs`) for that.
 */
export interface StoredAiTabRef {
	id: string;
	/** Provider session id (Claude `session_id`, Codex thread id) of the tab. */
	agentSessionId?: string | null;
	name?: string | null;
}

/** The AI tabs persisted for one agent, in stored order. Empty when unknown. */
export function readStoredAiTabs<T extends StoredAiTabRef = StoredAiTabRef>(agentId: string): T[] {
	const agent = readSessions().find((s) => s.id === agentId);
	return ((agent as { aiTabs?: T[] } | undefined)?.aiTabs ?? []) as T[];
}

/**
 * Resolve a tab id (exact, or a unique prefix) among an agent's persisted AI
 * tabs. `null` when nothing matches; throws when a prefix is ambiguous.
 */
export function resolveStoredAiTabId(agentId: string, tabId: string): string | null {
	const tabs = readStoredAiTabs(agentId);
	if (tabs.some((tab) => tab.id === tabId)) return tabId;
	const matches = tabs.filter((tab) => tab.id.startsWith(tabId));
	if (matches.length === 1) return matches[0].id;
	if (matches.length > 1) {
		throw new Error(
			`Ambiguous tab identifier "${tabId}" - matches ${matches.map((tab) => tab.id.slice(0, 8)).join(', ')}`
		);
	}
	return null;
}

/**
 * Get the LIVE sessions in a group (supports partial IDs)
 */
export function getSessionsByGroup(groupId: string): SessionInfo[] {
	const sessions = readLiveSessions();
	const groups = readGroups();

	// Resolve group ID
	const allGroupIds = groups.map((g) => g.id);

	// Exact match first
	if (allGroupIds.includes(groupId)) {
		return sessions.filter((s) => s.groupId === groupId);
	}

	// Prefix match
	const matches = allGroupIds.filter((id) => id.startsWith(groupId));
	if (matches.length === 1) {
		return sessions.filter((s) => s.groupId === matches[0]);
	}

	return [];
}

/**
 * Get the config directory path (exported for playbooks service)
 */
export function getConfigDirectory(): string {
	return getConfigDir();
}

/**
 * Add a history entry
 * Supports both legacy single-file and new per-session format.
 */
export function addHistoryEntry(entry: HistoryEntry): void {
	try {
		if (hasMigrated()) {
			// Use new per-session format - skip entries without sessionId
			if (!entry.sessionId) {
				// Cannot store entries without a sessionId in per-session format
				return;
			}
			const sessionId = entry.sessionId;
			const historyDir = getHistoryDir();

			// Ensure history directory exists
			if (!fs.existsSync(historyDir)) {
				fs.mkdirSync(historyDir, { recursive: true });
			}

			// Append one line. `appendFileSync` opens with O_APPEND, so the
			// kernel seeks to EOF as part of the write and this cannot overwrite
			// bytes the desktop app is writing concurrently. Critically there is
			// no read-modify-write here any more: the old version read the whole
			// file, unshifted, and rewrote it, which could silently drop an entry
			// the app added in between (a cross-process lost update the in-process
			// write queue could not prevent).
			//
			// Trimming is deliberately NOT done here. Rotation is the one
			// remaining whole-file rewrite and the desktop app owns it; a second
			// process trimming the same file is exactly the destructive race this
			// format change removes.
			fs.appendFileSync(
				getSessionHistoryPath(sessionId),
				serializeHistoryEntryLine(entry),
				'utf-8'
			);
		} else {
			// Use legacy format
			const filePath = path.posix.join(getConfigDir(), 'maestro-history.json');
			const data = readStoreFile<HistoryStore>('maestro-history.json') || { entries: [] };

			data.entries.unshift(entry); // Add to beginning (most recent first)

			invalidateCachePath(filePath);
			fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
		}
	} catch (error) {
		// Log error but don't throw - history writing shouldn't break playbook execution
		console.error(
			`[WARNING] Failed to write history entry: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

// ============================================================================
// Local Models Endpoint Helpers
// ============================================================================

/**
 * The configured model-server endpoints, read through the same validator the
 * desktop reads them with, so the CLI never lists a record the app would drop.
 */
export function readLocalModelEndpoints(): LocalModelEndpoint[] {
	return parseLocalModelEndpoints(readSettings().localModelEndpoints);
}

/** Write the endpoint list back; the settings watcher reloads every window. */
export function writeLocalModelEndpoints(endpoints: LocalModelEndpoint[]): void {
	writeSettingValue('localModelEndpoints', endpoints);
}

/**
 * The stored task assignments, read through the same parser the desktop reads
 * them with (unknown tasks and unusable entries dropped, defaults elided), so
 * the CLI never reports or rewrites an entry the app would ignore.
 */
export function readLocalModelAssignments(): LocalModelAssignments {
	return parseLocalModelAssignments(readSettings().localModelAssignments);
}

/** Write the assignments back; the settings watcher reloads every window. */
export function writeLocalModelAssignments(assignments: LocalModelAssignments): void {
	writeSettingValue('localModelAssignments', assignments);
}

/**
 * The Model Map, read by the same reader the desktop uses, so an install that
 * still has the old Utility source keys reads its Housekeeping slot from them.
 */
export function readStoredModelMap(): ModelMap {
	return readModelMap(readSettingValue);
}

/** Write the whole map back; the settings watcher reloads every window. */
export function writeModelMap(map: ModelMap): void {
	writeSettingValue('modelMap', map);
}

/**
 * Read the harness tier defaults (Settings -> Models -> Tier defaults), through
 * the parser the desktop reads them with, so a CLI Auto Run resolves a tier to
 * the same target the desktop does.
 */
export function readHarnessTierDefaults(): HarnessTierDefaults {
	return parseHarnessTierDefaults(readSettings().harnessTierDefaults);
}

/**
 * Write the harness tier defaults back, in the one form every reader parses;
 * the settings watcher reloads every window. An empty record removes nothing
 * else: absent and empty both mean the built-in table.
 */
export function writeHarnessTierDefaults(defaults: HarnessTierDefaults): void {
	writeSettingValue('harnessTierDefaults', parseHarnessTierDefaults(defaults));
}

/**
 * Put the models the user added from Hugging Face into this process's catalog,
 * so every `models` verb knows their ids and names the way the desktop does.
 *
 * The file is machine-local and written only by the desktop. It is read through
 * the same parser, so the CLI never knows a record the app would drop. No file,
 * or one that is not JSON (the desktop moves that aside at its next start),
 * means no added models.
 */
export function loadUserLocalModels(): void {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(path.join(getConfigDir(), USER_LOCAL_MODELS_FILE), 'utf-8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
			setUserLocalModels([]);
			return;
		}
		throw error;
	}
	setUserLocalModels(parseUserLocalModels(raw).entries);
}

// ============================================================================
// SSH Remote Helpers
// ============================================================================

/**
 * Read all SSH remote configurations from settings.
 */
export function readSshRemotes(): SshRemoteConfig[] {
	const settings = readSettings();
	return (settings.sshRemotes as SshRemoteConfig[]) || [];
}

/** An SSH remote list read for an edit, with the settings directory it came from. */
export interface SshRemotesEdit {
	remotes: SshRemoteConfig[];
	/** `defaultSshRemoteId` from the same settings file as `remotes`. */
	defaultId: string | null;
	dir: string;
}

/**
 * Read the SSH remote list for an edit. Resolves the settings file the way a
 * write does (creating a missing custom Storage Location), so the edit starts
 * from the list the desktop reads (issue #2082). Pass the returned `dir` to
 * `writeSshRemotes()` (and `writeSettingValueIn()` for the default remote) so
 * every write lands in the same store even if a later resolution would pick a
 * different directory.
 */
export function readSshRemotesForEdit(): SshRemotesEdit {
	const dir = getStoreFileDir(SETTINGS_FILE, true);
	const settings = readStoreFile<SettingsStore>(SETTINGS_FILE, dir) || {};
	return {
		remotes: (settings.sshRemotes as SshRemoteConfig[]) || [],
		defaultId: (settings.defaultSshRemoteId as string | null | undefined) ?? null,
		dir,
	};
}

/**
 * Write SSH remotes array back to settings. `dir` is the directory
 * `readSshRemotesForEdit()` returned; without it the directory is resolved for
 * a write.
 */
export function writeSshRemotes(remotes: SshRemoteConfig[], dir?: string): void {
	writeSettingValueIn(dir ?? getStoreFileDir(SETTINGS_FILE, true), 'sshRemotes', remotes);
}

/**
 * Resolve an SSH remote by its ID (full or a prefix) or its name.
 * Throws if ambiguous or not found.
 *
 * An exact ID wins, then an exact (case-insensitive) name, then an ID prefix.
 * The name comes before the prefix: `create-agent --ssh-remote durable` once
 * stored the NAME as the remote ID, and every spawn on that agent was refused,
 * so a name a person reads in `list-ssh-remotes` must resolve to the remote it
 * names, never to a remote whose ID merely starts with the same letters.
 */
export function resolveSshRemoteId(partialId: string): string {
	const remotes = readSshRemotes();
	const allIds = remotes.map((r) => r.id);
	if (allIds.includes(partialId)) return partialId;

	const lower = partialId.trim().toLowerCase();
	const byName = remotes.filter((r) => (r.name ?? '').trim().toLowerCase() === lower);
	if (byName.length === 1) return byName[0].id;
	if (byName.length > 1) {
		const matchList = byName.map((r) => `  ${r.id.slice(0, 8)}  ${r.name}`).join('\n');
		throw new Error(`Ambiguous SSH remote name '${partialId}'. Matches:\n${matchList}`);
	}

	const resolution = resolveId(partialId, allIds);

	if (resolution.ambiguous) {
		const matchList = resolution.matches
			.map((id) => {
				const remote = remotes.find((r) => r.id === id);
				return `  ${id.slice(0, 8)}  ${remote?.name || 'Unknown'}`;
			})
			.join('\n');
		throw new Error(`Ambiguous SSH remote ID '${partialId}'. Matches:\n${matchList}`);
	}

	if (!resolution.id) {
		throw new Error(`SSH remote not found: ${partialId}`);
	}

	return resolution.id;
}

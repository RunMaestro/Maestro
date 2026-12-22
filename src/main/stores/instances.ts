/**
 * Store Instances
 *
 * Manages store instance lifecycle:
 * - Store instance variables (private)
 * - Initialization function
 * - Path caching
 *
 * The actual getter functions are in getters.ts to keep this file focused
 * on initialization logic only.
 */

import path from 'path';
import { app } from 'electron';
import Store from 'electron-store';
import { createStoreDeserializer } from './corrupt-store-recovery';

import type {
	BootstrapSettings,
	MaestroSettings,
	SessionsData,
	GroupsData,
	AgentConfigsData,
	AgentCapabilitiesData,
	WindowState,
	ClaudeSessionOriginsData,
	AgentSessionOriginsData,
} from './types';

import {
	SETTINGS_DEFAULTS,
	SESSIONS_DEFAULTS,
	GROUPS_DEFAULTS,
	AGENT_CONFIGS_DEFAULTS,
	AGENT_CAPABILITIES_DEFAULTS,
	WINDOW_STATE_DEFAULTS,
	CLAUDE_SESSION_ORIGINS_DEFAULTS,
	AGENT_SESSION_ORIGINS_DEFAULTS,
} from './defaults';

import { getCustomSyncPath } from './utils';
import { migrateWindowStateToMultiWindow } from './migrations/multi-window-state';
import { readExistingAgentIds } from '../window-state-persistence';
import { trackStoreWrites } from './write-tracker';
import { cacheStoreReads } from './cached-reads';
import { deferStoreWrites, type DeferredWriteStore } from './deferred-writes';

/**
 * `deserialize` hook for the store named `name` under `cwd`.
 *
 * The path has to be rebuilt here rather than read off the Store, because conf
 * calls `deserialize` from inside its own constructor - there is no instance to
 * ask yet. It mirrors conf's own `path.resolve(cwd, `${name}.json`)`.
 *
 * See `stores/corrupt-store-recovery.ts` for why this is not a bare JSON.parse.
 */
function deserializeStoreJson<T = Record<string, unknown>>(
	name: string,
	cwd: string
): (value: string) => T {
	return createStoreDeserializer<T>(path.resolve(cwd, `${name}.json`));
}

/**
 * Construct an `electron-store` instance while capturing the parsed document
 * from conf's constructor `deserialize` pass so the single-writer deferred
 * sessions store can seed its in-memory document without reading and
 * JSON-parsing the file a second time on cold boot.
 */
function createCapturedStore<T extends Record<string, any>>(
	options: {
		name: string;
		cwd?: string;
		defaults: T;
	},
	storeDir: string
): { store: Store<T>; initialDocument: Record<string, unknown> } {
	const baseDeserialize = deserializeStoreJson<T>(options.name, storeDir);
	let capturedParsed: Record<string, unknown> | null = null;
	let captureActive = true;
	const deserialize = (value: string): T => {
		const parsed = baseDeserialize(value);
		if (captureActive) {
			capturedParsed = parsed as Record<string, unknown>;
		}
		return parsed;
	};
	const store = new Store<T>({
		...options,
		deserialize,
	});
	captureActive = false;

	// Mirror conf's constructor merge (`Object.assign(plain, defaults, fileStore)`),
	// cloning nested default values so read-only deepFreeze never freezes shared
	// defaults constants, and skipping `undefined` defaults (which JSON.stringify drops).
	const initialDocument: Record<string, unknown> = {};
	for (const [key, defaultValue] of Object.entries(options.defaults)) {
		if (defaultValue === undefined) continue;
		if (!capturedParsed || !(key in capturedParsed)) {
			initialDocument[key] =
				defaultValue !== null && typeof defaultValue === 'object'
					? structuredClone(defaultValue)
					: defaultValue;
		}
	}
	if (capturedParsed) {
		Object.assign(initialDocument, capturedParsed);
	}

	return { store, initialDocument };
}

// ============================================================================
// Store Instance Variables
// ============================================================================

let _bootstrapStore: Store<BootstrapSettings> | null = null;
let _settingsStore: Store<MaestroSettings> | null = null;
let _sessionsStore: Store<SessionsData> | null = null;
let _sessionsWriter: DeferredWriteStore<SessionsData> | null = null;
let _groupsStore: Store<GroupsData> | null = null;
let _agentConfigsStore: Store<AgentConfigsData> | null = null;
let _agentCapabilitiesStore: Store<AgentCapabilitiesData> | null = null;
let _windowStateStore: Store<WindowState> | null = null;
let _claudeSessionOriginsStore: Store<ClaudeSessionOriginsData> | null = null;
let _agentSessionOriginsStore: Store<AgentSessionOriginsData> | null = null;

// Cached paths after initialization
let _syncPath: string | null = null;
let _productionDataPath: string | null = null;

// ============================================================================
// Initialization
// ============================================================================

export interface StoreInitOptions {
	/** The production userData path (before any dev mode modifications) */
	productionDataPath: string;
}

/**
 * Initialize all stores. Must be called once during app startup,
 * after app.setPath('userData', ...) has been configured.
 *
 * @returns Object containing syncPath and bootstrapStore for further initialization
 */
export function initializeStores(options: StoreInitOptions): {
	syncPath: string;
	bootstrapStore: Store<BootstrapSettings>;
} {
	const { productionDataPath } = options;
	_productionDataPath = productionDataPath;
	const userDataPath = app.getPath('userData');

	// 1. Initialize bootstrap store first (determines sync path)
	_bootstrapStore = new Store<BootstrapSettings>({
		name: 'maestro-bootstrap',
		cwd: userDataPath,
		defaults: {},
		deserialize: deserializeStoreJson('maestro-bootstrap', userDataPath),
	});

	// 2. Determine sync path
	_syncPath = getCustomSyncPath(_bootstrapStore) || userDataPath;

	// Log paths for debugging
	console.log(`[STARTUP] userData path: ${userDataPath}`);
	console.log(`[STARTUP] syncPath (sessions/settings): ${_syncPath}`);
	console.log(`[STARTUP] productionDataPath (agent configs): ${_productionDataPath}`);

	// 3. Initialize all other stores
	// Instrumented so the settings file watcher can tell our own writes from an
	// external edit (maestro-cli, an editor) - see stores/write-tracker.ts. Reads
	// are served from a stat-validated parse filled via the safe stamp-before-read
	// path: conf re-reads and re-parses the whole file on every get() otherwise -
	// see stores/cached-reads.ts.
	_settingsStore = cacheStoreReads(
		trackStoreWrites(
			new Store<MaestroSettings>({
				name: 'maestro-settings',
				cwd: _syncPath,
				defaults: SETTINGS_DEFAULTS,
				deserialize: deserializeStoreJson('maestro-settings', _syncPath),
			}),
			'maestro-settings.json'
		)
	);
	// Multiple main-process subsystems subscribe to settingsStore.onDidChange; raise
	// conf's internal EventEmitter limit so startup does not emit MaxListenersExceededWarning.
	const settingsEvents = (_settingsStore as unknown as { events?: NodeJS.EventEmitter }).events;
	if (settingsEvents && typeof settingsEvents.setMaxListeners === 'function') {
		settingsEvents.setMaxListeners(30);
	}

	// The sessions store is read and written far more than any other, and is the
	// only one that grows with agent count into the multi-megabyte range. Served
	// from an in-memory cache and flushed asynchronously so a streaming turn
	// can't block the UI thread that dispatches keyboard input (issue #1501).
	// Safe to cache: single-instance lock, no file watcher, and maestro-cli only
	// reads this file. See stores/deferred-writes.ts.
	const sessionsInit = createCapturedStore<SessionsData>(
		{
			name: 'maestro-sessions',
			cwd: _syncPath,
			defaults: SESSIONS_DEFAULTS,
		},
		_syncPath
	);
	const sessionsWriter = deferStoreWrites(
		sessionsInit.store,
		'sessions',
		sessionsInit.initialDocument,
		// Nearly all of an agent is its tabs: memoize them too, so a save that
		// touched one tab does not re-serialize the whole multi-megabyte agent.
		{ nestedMemoKey: 'aiTabs' }
	);
	_sessionsWriter = sessionsWriter;
	_sessionsStore = sessionsWriter.store;

	_groupsStore = cacheStoreReads(
		new Store<GroupsData>({
			name: 'maestro-groups',
			cwd: _syncPath,
			defaults: GROUPS_DEFAULTS,
			deserialize: deserializeStoreJson('maestro-groups', _syncPath),
		})
	);

	// Agent configs are ALWAYS stored in the production path, even in dev mode
	// This ensures agent paths, custom args, and env vars are shared between dev and prod
	_agentConfigsStore = cacheStoreReads(
		trackStoreWrites(
			new Store<AgentConfigsData>({
				name: 'maestro-agent-configs',
				cwd: _productionDataPath,
				defaults: AGENT_CONFIGS_DEFAULTS,
				deserialize: deserializeStoreJson('maestro-agent-configs', productionDataPath),
			}),
			'maestro-agent-configs.json'
		)
	);

	// Agent capability snapshots - keyed by `agentId` or `agentId:remoteUuid`.
	// Per-device because detection state (installed paths, auth status) is
	// inherently local to the machine, even when other agent settings sync.
	_agentCapabilitiesStore = cacheStoreReads(
		new Store<AgentCapabilitiesData>({
			name: 'maestro-agent-capabilities',
			cwd: _productionDataPath,
			defaults: AGENT_CAPABILITIES_DEFAULTS,
			deserialize: deserializeStoreJson('maestro-agent-capabilities', productionDataPath),
		})
	);

	// Window state is intentionally NOT synced - it's per-device
	_windowStateStore = cacheStoreReads(
		new Store<WindowState>({
			name: 'maestro-window-state',
			// No `cwd` - electron-store defaults it to userData.
			defaults: WINDOW_STATE_DEFAULTS,
			deserialize: deserializeStoreJson('maestro-window-state', userDataPath),
		})
	);

	// Fold any legacy single-window bounds into the multi-window schema. Runs
	// once (keyed on the persisted data), never throws - a window-state hiccup
	// must not block startup. The legacy build showed every agent in its lone
	// window, so the migrated primary inherits the agents that currently exist
	// and stays their catch-all owner.
	migrateWindowStateToMultiWindow(_windowStateStore, readExistingAgentIds(_sessionsStore));

	// Claude session origins - tracks which sessions were created by Maestro
	_claudeSessionOriginsStore = cacheStoreReads(
		new Store<ClaudeSessionOriginsData>({
			name: 'maestro-claude-session-origins',
			cwd: _syncPath,
			defaults: CLAUDE_SESSION_ORIGINS_DEFAULTS,
			deserialize: deserializeStoreJson('maestro-claude-session-origins', _syncPath),
		})
	);

	// Generic agent session origins - supports all agents (Codex, OpenCode, etc.)
	_agentSessionOriginsStore = cacheStoreReads(
		new Store<AgentSessionOriginsData>({
			name: 'maestro-agent-session-origins',
			cwd: _syncPath,
			defaults: AGENT_SESSION_ORIGINS_DEFAULTS,
			deserialize: deserializeStoreJson('maestro-agent-session-origins', _syncPath),
		})
	);

	return {
		syncPath: _syncPath,
		bootstrapStore: _bootstrapStore,
	};
}

// ============================================================================
// Internal Accessors (used by getters.ts)
// ============================================================================

/** Check if stores have been initialized */
export function isInitialized(): boolean {
	return _settingsStore !== null;
}

/** Get raw store instances (for getters.ts) */
export function getStoreInstances() {
	return {
		bootstrapStore: _bootstrapStore,
		settingsStore: _settingsStore,
		sessionsStore: _sessionsStore,
		groupsStore: _groupsStore,
		agentConfigsStore: _agentConfigsStore,
		agentCapabilitiesStore: _agentCapabilitiesStore,
		windowStateStore: _windowStateStore,
		claudeSessionOriginsStore: _claudeSessionOriginsStore,
		agentSessionOriginsStore: _agentSessionOriginsStore,
	};
}

/** Get cached paths (for getters.ts) */
export function getCachedPaths() {
	return {
		syncPath: _syncPath,
		productionDataPath: _productionDataPath,
	};
}

/**
 * Write any pending sessions document to disk synchronously.
 *
 * Sessions are normally flushed asynchronously behind a short coalescing timer
 * (see stores/deferred-writes.ts). On the quit path there is no later tick to
 * rely on - the process is force-exited shortly after cleanup - so the last
 * write has to land before we return. No-op when nothing is pending.
 */
export function flushPendingSessionWritesSync(): void {
	_sessionsWriter?.flushSync();
}

/**
 * Resolve after pending session changes pass through their bounded coalescing
 * window and become durable.
 *
 * Session persistence IPC handlers await this so their boolean acknowledgement
 * retains its original meaning: `true` means the update reached disk, while a
 * rejected write leaves the renderer's diff baseline dirty for a later retry.
 */
export async function flushPendingSessionWrites(): Promise<void> {
	await _sessionsWriter?.flushAsync();
}

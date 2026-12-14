import { pianolaPersistenceConsumer } from './pianola-persistence';
/**
 * Single-entry orchestrator for all IPC handler registrations plus a handful
 * of inline wiring blocks (group-chat mention/session callbacks, the
 * coworking bridge startup, window-registry persistence).
 *
 * Extracted verbatim out of main/index.ts's setupIpcHandlers() (Phase 5
 * refactoring) - same call order preserved exactly, including the
 * currently-dead-but-present raw `mainWindow` field passed alongside
 * `getMainWindow` into registerAutorunHandlers/registerPlaybooksHandlers
 * (only the getter is ever read; do not "clean this up", it's tracked as a
 * separate follow-up).
 */

import {
	registerGitHandlers,
	registerAutorunHandlers,
	registerPlaybooksHandlers,
	registerHistoryHandlers,
	registerAgentsHandlers,
	registerProcessHandlers,
	registerPersistenceHandlers,
	registerSystemHandlers,
	registerClaudeHandlers,
	registerAgentSessionsHandlers,
	registerGroupChatHandlers,
	registerDebugHandlers,
	registerSpeckitHandlers,
	registerOpenSpecHandlers,
	registerBmadHandlers,
	registerContextHandlers,
	registerMarketplaceHandlers,
	registerStatsHandlers,
	registerCueStatsHandlers,
	registerDocumentGraphHandlers,
	registerSshRemoteHandlers,
	registerFilesystemHandlers,
	registerParquetHandlers,
	registerSqliteHandlers,
	registerCodexVisualizationHandlers,
	registerAttachmentsHandlers,
	registerWebHandlers,
	registerWebLoginHandlers,
	registerComputerHistoryHandlers,
	registerFederationHandlers,
	registerMaestroRunHandlers,
	registerHarnessRulesHandlers,
	registerCurtainsHandlers,
	registerDataviewHandlers,
	registerPromptLinkHandlers,
	registerLeaderboardHandlers,
	registerNotificationsHandlers,
	registerNotificationHistoryHandlers,
	registerSymphonyHandlers,
	registerTabNamingHandlers,
	registerAiCommandHandlers,
	registerSideQuestionHandlers,
	registerAgentErrorHandlers,
	registerDirectorNotesHandlers,
	registerCrossAgentHandlers,
	registerCueHandlers,
	registerCuePolicyHandlers,
	registerCueBackupHandlers,
	registerCueBundleHandlers,
	registerWakatimeHandlers,
	registerFeedbackHandlers,
	registerMaestroCliHandlers,
	registerPromptsHandlers,
	registerMemoryHandlers,
	registerTerminalScrollbackHandlers,
	registerTabsHandlers,
	registerJourneyHandlers,
	registerContextTimelineHandlers,
	registerPianolaHandlers,
	registerACappellaHandlers,
	stopVoiceSessionForWindow,
	registerACappellaModelsHandlers,
	registerLocalModelsHandlers,
	registerPluginsHandlers,
	registerAgentRunHandlers,
	registerCoworkingHandlers,
	registerBrowserSessionHandlers,
	registerCotExportHandlers,
	registerWindowsHandlers,
	wireWindowRegistryBroadcast,
	wireEmptySecondaryWindowAutoClose,
	setupLoggerEventForwarding,
} from '../handlers';
import { registerOmpWorkbenchHandlers } from '../handlers/ompWorkbench';
import { wireMultiWindowTelemetry } from '../../stats';
import { saveWindowState } from '../../window-state-persistence';
import { getQuickChatController } from '../../quick-chat';
import { startCoworkingService } from '../../coworking/coworking-lifecycle';
import { isEncoreFeatureEnabled } from '../../../shared/encoreFeatureDefaults';
import { registerAutoRunRestartResumeHandlers } from '../../autorun-restart-resume';
import { initializeOutputParsers } from '../../parsers';
import { initializeSessionStorages } from '../../storage';
import { syncTokenProxy } from '../../local-models/proxy/service';
import { createCotStateKeyringAnchor } from '../../cot-export/config-store';
import { getSshRemoteById, flushPendingSessionWrites } from '../../stores';
import { createSshRemoteStoreAdapter } from '../../utils/ssh-remote-resolver';
import { tunnelManager } from '../../tunnel-manager';
import { hostingSettingOf, readHostingSwitches } from '../../federation/hosting-gate';
import { MAX_ENTRIES_PER_SESSION, resolveHistoryEntryLimit } from '../../../shared/history';
import {
	setGetSessionsCallback,
	setGetCustomEnvVarsCallback,
	setGetAgentConfigCallback,
	setGetModeratorSettingsCallback,
	setSshStore,
	setGetCustomShellPathCallback,
} from '../../group-chat/group-chat-router';
import { mapSessionsForMentions } from './session-mention-mapper';
import { withHostedAgentsNote } from './sessions-persisted';
import { resolveSessionWindow } from './session-window';
import { filterLiveAgents } from '../../../shared/agentVisibility';
import type { IpcBootstrapDependencies } from './types';

export type { IpcBootstrapDependencies } from './types';

type CueExecutorModule = typeof import('../../cue/cue-executor');
type CueStatsQueryModule = typeof import('../../cue/stats/cue-stats-query');
type FederationModule = typeof import('../../federation');

let federationModule: FederationModule | null = null;
function getLoadedFederationModule(): FederationModule | null {
	if (!federationModule) {
		// If the Federation module has not been loaded yet in this process, no
		// peer mirror or hosted-agent watcher exists; skip loading it on hot
		// session saves and group-chat mention lookups while Federation is off.
		try {
			const resolved = require.resolve('../../federation');
			const cached = require.cache?.[resolved];
			if (!cached) return null;
			federationModule = cached.exports as FederationModule;
		} catch {
			return null;
		}
	}
	return federationModule;
}
const getPeerMirrorService: FederationModule['getPeerMirrorService'] = () =>
	getLoadedFederationModule()?.getPeerMirrorService() ?? null;
const noteHostedAgentsChanged: FederationModule['noteHostedAgentsChanged'] = () => {
	getLoadedFederationModule()?.noteHostedAgentsChanged();
};

let cueExecutorModule: CueExecutorModule | null = null;
function getLoadedCueProcessList(): ReturnType<CueExecutorModule['getCueProcessList']> {
	if (!cueExecutorModule) {
		// If the Cue executor module has not been loaded yet in this process, no
		// Cue child processes can exist; avoid loading the executor on feature-off polls.
		try {
			const resolved = require.resolve('../../cue/cue-executor');
			const cached = require.cache?.[resolved];
			if (!cached) return [];
			cueExecutorModule = cached.exports as CueExecutorModule;
		} catch {
			cueExecutorModule = require('../../cue/cue-executor') as CueExecutorModule;
		}
	}
	return cueExecutorModule.getCueProcessList();
}

let cueStatsQueryModule: CueStatsQueryModule | null = null;
function loadCueStatsQuery(): CueStatsQueryModule {
	if (!cueStatsQueryModule) {
		cueStatsQueryModule = require('../../cue/stats/cue-stats-query') as CueStatsQueryModule;
	}
	return cueStatsQueryModule;
}
const getCueHistoryBuckets: CueStatsQueryModule['getCueHistoryBuckets'] = (...args) =>
	loadCueStatsQuery().getCueHistoryBuckets(...args);
const getCueHistoryEntries: CueStatsQueryModule['getCueHistoryEntries'] = (...args) =>
	loadCueStatsQuery().getCueHistoryEntries(...args);
const getCueHistoryFingerprint: CueStatsQueryModule['getCueHistoryFingerprint'] = (...args) =>
	loadCueStatsQuery().getCueHistoryFingerprint(...args);
const getCueHistoryGroupRuns: CueStatsQueryModule['getCueHistoryGroupRuns'] = (...args) =>
	loadCueStatsQuery().getCueHistoryGroupRuns(...args);
const getCueHistoryGroups: CueStatsQueryModule['getCueHistoryGroups'] = (...args) =>
	loadCueStatsQuery().getCueHistoryGroups(...args);

export function setupIpcHandlers(deps: IpcBootstrapDependencies): void {
	/** The name the person gave an agent, read from the stored agent list. */
	const getAgentName = (agentId: string): string | undefined => {
		const sessions = deps.sessionsStore.get('sessions', []) as Array<{
			id?: string;
			name?: string;
		}>;
		return sessions.find((s) => s.id === agentId)?.name;
	};

	// Settings, sessions, and groups persistence - extracted to src/main/ipc/handlers/persistence.ts

	// Web/Live handlers - extracted to src/main/ipc/handlers/web.ts
	registerWebHandlers({
		getWebServer: deps.getWebServer,
		setWebServer: deps.setWebServer,
		createWebServer: deps.createWebServer,
		settingsStore: deps.settingsStore,
		tunnelManager,
	});

	// Web Login account management - desktop-only, the bridge refuses every
	// `webLogin:*` channel. See src/main/ipc/handlers/webLogin.ts.
	registerWebLoginHandlers();

	// Computer History - desktop-only, the bridge refuses every
	// `computerHistory:*` channel (D15). See src/main/ipc/handlers/computerHistory.ts.
	registerComputerHistoryHandlers();

	// Federation peer mirror - reads and pushes of the desktop's mirror of its
	// Federation peers, input to them, and Move to Host (lift). Desktop-only.
	// See src/main/ipc/handlers/federation.ts.
	registerFederationHandlers({
		readSessions: () => deps.sessionsStore.get('sessions', []),
		readSshRemotes: () => deps.settingsStore.get('sshRemotes', []),
		readAgentConfigs: () => deps.agentConfigsStore.get('configs', {}),
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		// With hosted agents off, nothing moves onto a host on its own either. Both switches read
		// as the gate reads them: off until the default-off migration ran.
		readAutoMove: () => {
			const switches = readHostingSwitches(deps.settingsStore);
			return switches.federationAutoMove && switches.federationHostedAgents;
		},
		// Automatic Federation runs only while hosted agents are on; off, moved agents come home.
		hosting: hostingSettingOf(deps.settingsStore),
		watchSessions: (onChange) => deps.sessionsStore.onDidChange('sessions', () => onChange()),
		safeSend: deps.safeSend,
		// A hosted agent's Cue runs run here: its History panel lists them as a local agent's does.
		getCueHistoryEntries,
		getCueHistoryGroups,
		writeSshRemotes: (remotes) => deps.settingsStore.set('sshRemotes', remotes),
	});

	// MaestroRun - install, grant walkthrough, and the readiness that gates its
	// system-prompt section. See src/main/ipc/handlers/maestroRun.ts.
	registerMaestroRunHandlers();
	// Harness rules - signed Claude TUI dialog fixes from runmaestro.ai. See
	// src/main/harness-rules/harness-rules-service.ts.
	registerHarnessRulesHandlers();
	// Curtains - the one closed/open flag every window draws. See src/main/curtains.ts.
	registerCurtainsHandlers();

	// Dataview - DQL queries, index status and rebuild, and the `dataview:changed`
	// push to every window. See src/main/ipc/handlers/dataview.ts.
	registerDataviewHandlers({ safeSend: deps.safeSend });

	// Prompt Links (`maestro://run/<token>`) - desktop-only, the bridge refuses
	// every `promptLinks:*` channel. See src/main/ipc/handlers/promptLinks.ts.
	registerPromptLinkHandlers();

	// Git operations - extracted to src/main/ipc/handlers/git.ts
	registerGitHandlers({
		settingsStore: deps.settingsStore,
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentName,
	});

	// Auto Run operations - extracted to src/main/ipc/handlers/autorun.ts
	registerAutorunHandlers({
		mainWindow: deps.getMainWindow(),
		getMainWindow: deps.getMainWindow,
		app: deps.app,
	});

	// Auto Runs saved across an update restart - src/main/autorun-restart-resume.ts
	registerAutoRunRestartResumeHandlers(deps.app.getPath('userData'));

	// Playbook operations - extracted to src/main/ipc/handlers/playbooks.ts
	registerPlaybooksHandlers({
		mainWindow: deps.getMainWindow(),
		getMainWindow: deps.getMainWindow,
		app: deps.app,
	});

	// History operations - extracted to src/main/ipc/handlers/history.ts
	// Uses HistoryManager singleton for per-session storage
	const readSessionRecords = (): Array<Record<string, unknown>> =>
		(deps.sessionsStore.get('sessions', []) as Array<Record<string, unknown>>).filter(
			(s) => typeof s === 'object' && s !== null
		);
	registerHistoryHandlers({
		safeSend: deps.safeSend,
		emitPluginEvent: (event) => deps.getPluginEventBus()?.emit(event),
		getMaxEntries: () =>
			resolveHistoryEntryLimit(deps.settingsStore.get('maxLogBuffer', MAX_ENTRIES_PER_SESSION)),
		getSshRemoteById,
		getSessionById: (id: string) => readSessionRecords().find((s) => s.id === id),
		// Cue runs live in `cue_events`, not the JSONL file: without these the History panel of
		// every agent (local, SSH, or hosted) lists no Cue run at all.
		getAllSessions: readSessionRecords,
		getCueHistoryEntries,
		getCueHistoryGroups,
		getCueHistoryGroupRuns,
		getCueHistoryBuckets,
		getCueHistoryFingerprint,
	});

	// Director's Notes - unified history + synopsis generation
	registerDirectorNotesHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		getMainWindow: deps.getMainWindow,
		// Cue runs live in `cue_events`, never in the JSONL History. Without these
		// Director's Notes reports zero Cue activity and its graph has no CUE bars.
		getCueHistoryEntries,
		getCueHistoryBuckets,
		getCueHistoryFingerprint,
	});

	// Cross-agent @mention dispatch - streams a target agent's response back
	// into the source agent's transcript (Phase 03).
	registerCrossAgentHandlers({
		getWebServer: deps.getWebServer,
		getWindowForSession: (sessionId) => resolveSessionWindow(sessionId, deps),
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		sessionsStore: deps.sessionsStore,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		sshStore: createSshRemoteStoreAdapter(deps.settingsStore),
		getCustomEnvVars: deps.getCustomEnvVarsForAgent,
		safeSend: deps.safeSend,
	});

	// Cue - event-driven automation engine
	registerCueHandlers({
		getCueEngine: deps.getCueEngine,
		settingsStore: deps.settingsStore,
	});

	// Cue Policy & SusFactor quarantine - split remote-safe vs Desktop/CLI-only channels
	registerCuePolicyHandlers({
		settingsStore: deps.settingsStore,
	});

	// Cue Backup - snapshot / restore .maestro/cue.yaml + prompts (Cue modal Backup tab)
	registerCueBackupHandlers({
		sessionsStore: deps.sessionsStore,
	});
	// Cue bundles - export / import pipelines and agents (Export Agent and Import Agent modals)
	registerCueBundleHandlers({
		sessionsStore: deps.sessionsStore,
		getMainWindow: deps.getMainWindow,
	});

	// Agent management operations - extracted to src/main/ipc/handlers/agents.ts
	registerAgentsHandlers({
		getAgentDetector: deps.getAgentDetector,
		getProcessManager: deps.getProcessManager,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
	});

	// Process management operations - extracted to src/main/ipc/handlers/process.ts
	registerProcessHandlers({
		groupsStore: deps.groupsStore,
		getWebServer: deps.getWebServer,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		getMainWindow: deps.getMainWindow,
		getWindowForSession: (sessionId) => resolveSessionWindow(sessionId, deps),
		safeSend: deps.safeSend,
		sessionsStore: deps.sessionsStore,
		interactiveReplayController: deps.getInteractiveReplayController() ?? undefined,
		getCueProcesses: () => {
			// Always query the executor's active process map - processes may still be
			// running even if the engine has been disabled (in-flight runs complete
			// independently of engine state). Skips loading the executor module while
			// Cue has never been initialized in this process.
			const processList = getLoadedCueProcessList();
			if (processList.length === 0) return [];
			const activeRuns = deps.getCueEngine()?.getActiveRuns() ?? [];
			// Merge PID/command data from executor with metadata from run manager
			return processList.map((proc) => {
				const run = activeRuns.find((r) => r.runId === proc.runId);
				return {
					...proc,
					sessionName: run?.sessionName ?? '',
					subscriptionName: run?.subscriptionName ?? '',
					eventType: run?.event.type ?? '',
				};
			});
		},
	});

	// Persistence operations - extracted to src/main/ipc/handlers/persistence.ts
	const persistenceHandlers = registerPersistenceHandlers({
		getWindowForSession: (sessionId) => resolveSessionWindow(sessionId, deps),
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		groupsStore: deps.groupsStore,
		getWebServer: deps.getWebServer,
		// Metadata-only session/agent lifecycle -> subscribed plugins. Null-safe:
		// the bus is created during plugin init and re-authorizes every delivery
		// against live grants, so this is a no-op when plugins are disabled.
		emitPluginEvent: (event) => deps.getPluginEventBus()?.emit(event),
		// Sessions are written behind a coalescing timer so a streaming turn can't
		// block the UI thread. Await it here so the handlers' boolean
		// acknowledgement keeps meaning "this revision reached disk".
		flushSessionWrites: flushPendingSessionWrites,
		onSessionsPersisted: withHostedAgentsNote(async (added, current, removedIds) => {
			await pianolaPersistenceConsumer(deps.getPianolaSupervisor)(added, current, removedIds);
			void syncTokenProxy();
		}, noteHostedAgentsChanged),
	});
	// Wire the plugin focus verbs into the persistence layer's session.activated
	// dedupe so the two emit paths share one last-emitted id.
	deps.setNoteSessionActivated(persistenceHandlers.noteSessionActivated);
	deps.setReleaseQueueItem?.(persistenceHandlers.releaseQueueItem);
	deps.setConfirmQueueItem?.(persistenceHandlers.confirmQueueItem);

	// System operations - extracted to src/main/ipc/handlers/system.ts
	registerSystemHandlers({
		getMainWindow: deps.getMainWindow,
		app: deps.app,
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		bootstrapStore: deps.bootstrapStore, // For iCloud/sync settings
	});

	// Claude Code sessions - extracted to src/main/ipc/handlers/claude.ts
	registerClaudeHandlers({
		claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
		getMainWindow: deps.getMainWindow,
	});

	// Initialize output parsers for all agents (Codex, OpenCode, Claude Code)
	// This must be called before any agent output is processed
	initializeOutputParsers();

	// Initialize session storages and register generic agent sessions handlers
	// This provides the new window.maestro.agentSessions.* API
	// Pass the shared claudeSessionOriginsStore so session names/stars are consistent
	initializeSessionStorages({ claudeSessionOriginsStore: deps.claudeSessionOriginsStore });
	registerAgentSessionsHandlers({
		getMainWindow: deps.getMainWindow,
		agentSessionOriginsStore: deps.agentSessionOriginsStore,
		claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
	});

	// Register Group Chat handlers
	registerGroupChatHandlers({
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		getCustomEnvVars: deps.getCustomEnvVarsForAgent,
		getAgentConfig: deps.getAgentConfigForAgent,
	});

	// Register Debug Package handlers
	registerDebugHandlers({
		getMainWindow: deps.getMainWindow,
		...deps.debugPackageDeps,
	});

	// Register Spec Kit handlers (no dependencies needed)
	registerSpeckitHandlers();

	// Register OpenSpec handlers (no dependencies needed)
	registerOpenSpecHandlers();

	// Register BMAD handlers (no dependencies needed)
	registerBmadHandlers();

	// Register Core Prompts handlers (no dependencies needed)
	registerPromptsHandlers();

	// Register agent Memory handlers (Claude Code per project, Codex per account)
	registerMemoryHandlers();

	// Register terminal scrollback persistence (survives app restart)
	registerTerminalScrollbackHandlers();

	// Register tab lifecycle handlers (renderer -> main tab-close notification)
	registerTabsHandlers();

	// User Journey: per-agent log of what the user did inside Maestro (files
	// opened, saved, browsed). See src/main/user-journey-manager.ts.
	registerJourneyHandlers();

	// Register Context Timeline capture handlers (per-agent turn history backfill).
	// The renderer calls these on every panel open and timeline clear, so leaving
	// them out makes `contextTimeline:*` reject with "No handler registered"
	// (MAESTRO-YV) and the panel silently starts empty after a reload.
	registerContextTimelineHandlers();

	// Register Pianola handlers (autonomous manager: rules, decisions, and the
	// supervised daemon). The supervisor is constructed during core-service init
	// above, so it is available here; guard anyway to keep types honest.
	const pianolaSupervisor = deps.getPianolaSupervisor();
	if (pianolaSupervisor) {
		registerPianolaHandlers({
			settingsStore: deps.settingsStore,
			supervisor: pianolaSupervisor,
			getAppWindows: () => deps.windowRegistry.getAppWindows().map((entry) => entry.browserWindow),
			getWebServer: deps.getWebServer,
		});
	}

	// Register A Cappella handlers (voice sessions). Registration is free: the
	// session service, its providers, and the dispatch executor are all built
	// lazily on the first start-session, so an app with the Encore Feature off
	// pays nothing for these channels being present.
	registerACappellaHandlers({
		settingsStore: deps.settingsStore,
		getMainWindow: deps.getMainWindow,
		// Multi-window dispatch: a spoken instruction has to land in the window that
		// owns the agent. Sending it to whichever window is "main" would activate an
		// agent that window does not own, which is how a window ends up showing
		// "No agents".
		getWindowForSession: (agentSessionId: string) => {
			const windowId = deps.windowRegistry.getWindowForSession(agentSessionId);
			return windowId ? (deps.windowRegistry.get(windowId)?.browserWindow ?? null) : null;
		},
		// Which window's HUD a voice session belongs to. Voice events are broadcast
		// to every window like every other main -> renderer push, so this is what
		// keeps a session the user opened in one window from drawing a HUD in all of
		// them. A trigger with no window behind it (global hotkey, wake word, paired
		// phone) lands on the focused window.
		resolveVoiceWindowId: (sender) =>
			(sender
				? deps.windowRegistry.findBySender(sender)
				: deps.windowRegistry.getFocusedAppWindow()
			)?.id ?? null,
		// A session bound to Quick Chat is shown by its window and delivered by
		// its `send`. The controller is created after these handlers, so it is
		// read when a session asks for it.
		getQuickChat: getQuickChatController,
		safeSend: deps.safeSend,
		audioHostDeps: deps.acappellaAudioHostDeps,
		// The paired-device transport rides the web server's authenticated socket,
		// so the QR code cannot be produced without its token and port.
		getWebServer: deps.getWebServer,
		// What the `voiceCurrentAgent` hotkey binds to. The renderer is the only
		// thing that knows which agent is on screen, and it persists that here on
		// every switch, so main can answer without a round trip - which matters,
		// because a global hotkey handler cannot await one.
		getFocusedAgentSessionId: () =>
			(deps.sessionsStore.get('activeSessionId') as string | undefined) || null,
		// The event source for the agent-output tap. It is the SAME emitter the
		// desktop transcript listens to, which is what keeps what is spoken and what
		// is on screen from drifting apart.
		getProcessManager: () => deps.getProcessManager(),
		getAgentType: (agentSessionId: string) => {
			const sessions = (deps.sessionsStore.get('sessions', []) ?? []) as Array<{
				id?: string;
				agentType?: string;
			}>;
			return sessions.find((session) => session.id === agentSessionId)?.agentType;
		},
	});

	// Register A Cappella model handlers (catalog, download, verify, disk). Also
	// free: the catalog is a frozen constant and the downloader is built lazily, so
	// nothing here reaches the network until the user presses Download.
	registerACappellaModelsHandlers({
		settingsStore: deps.settingsStore,
		safeSend: deps.safeSend,
	});

	// Register the core Local Models handlers (`localModels:*`). Ungated, because
	// Local Models is a core service voice is only one consumer of; the A Cappella
	// channels above delegate to the same service. Equally free: nothing reaches
	// the network until the user presses Download or Install.
	registerLocalModelsHandlers({ safeSend: deps.safeSend });

	// Register Plugins handlers (community plugin subsystem, list-only in Phase 0).
	// The manager is constructed during core-service init above; guard for types.
	const pluginManager = deps.getPluginManager();
	const pluginAuthStore = deps.getPluginAuthStore();
	if (pluginManager && pluginAuthStore) {
		registerPluginsHandlers({
			settingsStore: deps.settingsStore,
			manager: pluginManager,
			sandboxHost: deps.getPluginSandboxHost() ?? undefined,
			authStore: pluginAuthStore,
			groupingRegistry: deps.getPluginGroupingRegistry() ?? undefined,
		});
	}

	// Register AgentRun control-plane handlers (neutral run/campaign ledger).
	registerAgentRunHandlers({
		getProcessManager: deps.getProcessManager,
		settingsStore: deps.settingsStore,
	});

	// Register Browser Session handlers (clear per-partition browsing data)
	registerBrowserSessionHandlers();

	// Per-agent turn log control. Desktop window only: every handler refuses a
	// caller that is not one. See src/main/ipc/handlers/cot-export.ts.
	registerCotExportHandlers({
		getAgentName,
		anchor: createCotStateKeyringAnchor(),
		isAppWindow: (window) =>
			deps.windowRegistry
				.getAll()
				.some((entry) => entry.browserWindow === window && entry.kind === 'app'),
	});

	// Register Coworking handlers, and start the IPC bridge socket + refresh the
	// bundled MCP-server script only while the coworking Encore flag is on. A flag
	// change after boot starts or stops the service through the Encore lifecycle
	// (src/main/encore-feature-lifecycle.ts); per-agent activation is opt-in via
	// the Coworking tile. Bridge startup is non-fatal (see coworking-lifecycle.ts).
	registerCoworkingHandlers({
		getMainWindow: deps.getMainWindow,
		settingsStore: deps.settingsStore,
	});
	if (isEncoreFeatureEnabled(deps.settingsStore, 'coworking')) {
		void startCoworkingService(deps.getProcessManager);
	}
	// Register multi-window handlers (windows:* channel surface). The registry
	// and window manager are module-scope instances; lazy getters resolve the
	// live instance at call time.
	registerWindowsHandlers({
		getWindowRegistry: () => deps.windowRegistry,
		getWindowManager: () => deps.windowManager,
	});
	// Push registry ownership moves out to every window so each renderer's
	// WindowContext can refresh which agents it surfaces (and the Left Bar's
	// cross-window badges). The registry is a module-scope instance, so pass it
	// directly rather than through the handlers' lazy getter.
	wireWindowRegistryBroadcast(deps.windowRegistry);
	// Close a secondary window as soon as its last agent moves out - an empty
	// secondary shell can surface nothing (every agent is owned by some window),
	// so the agent-level move flow tidies it up automatically.
	wireEmptySecondaryWindowAutoClose(deps.windowRegistry);
	// Persist a window rename or a panel-collapse toggle as soon as it happens
	// (rather than only on quit), so both survive even an abrupt exit. A panel
	// toggle fires no window move/resize, so without this its saved value would go
	// stale. saveWindowState snapshots the whole live registry, so passing the
	// affected window's id is enough.
	deps.windowRegistry.onChange((change) => {
		if ((change.type === 'name-changed' || change.type === 'panel-changed') && change.windowId) {
			saveWindowState(deps.windowStateStore, deps.windowRegistry, change.windowId);
		}
		// A voice session is shown by exactly one window, so closing that window
		// would otherwise leave an open microphone with no surface anywhere.
		if (change.type === 'removed' && change.windowId) {
			void stopVoiceSessionForWindow(change.windowId);
		}
	});

	// Record aggregate multi-window usage telemetry (secondary windows opened +
	// peak concurrent windows) as windows open. Gated on the user's
	// `statsCollectionEnabled` analytics setting; records nothing when off, and a
	// stats failure can never break window creation (see wireMultiWindowTelemetry).
	wireMultiWindowTelemetry(deps.windowRegistry, { settingsStore: deps.settingsStore });
	// Register Context Merge handlers for session context transfer and grooming
	registerContextHandlers({
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		// Grooming reads the Model Map at spawn time.
		settingsStore: deps.settingsStore,
	});

	// Register Marketplace handlers for fetching and importing playbooks
	registerMarketplaceHandlers({
		app: deps.app,
		getMainWindow: deps.getMainWindow,
	});

	// Register Stats handlers for usage tracking
	registerStatsHandlers({
		settingsStore: deps.settingsStore,
	});

	// Register Cue Stats handlers for the Cue Dashboard aggregation query.
	// Pass `getCueEngine` so the handler can fall back to the live cue config
	// when persisted `pipeline_id` is null (legacy events / events recorded
	// before lineage tracking was enabled).
	registerCueStatsHandlers({
		settingsStore: deps.settingsStore,
		getCueEngine: deps.getCueEngine,
	});

	// Register Document Graph handlers for file watching
	registerDocumentGraphHandlers({
		getMainWindow: deps.getMainWindow,
		app: deps.app,
	});

	// Register SSH Remote handlers for managing SSH configurations
	registerSshRemoteHandlers({
		settingsStore: deps.settingsStore,
	});

	// Set up callback for group chat router to lookup sessions for auto-add @mentions
	setGetSessionsCallback(() =>
		mapSessionsForMentions(
			// Live agents only: the moderator never lists or auto-adds a dormant Pianola.
			filterLiveAgents(
				deps.sessionsStore.get('sessions', []),
				deps.settingsStore.get('encoreFeatures')
			),
			getSshRemoteById,
			deps.getProcessManager(),
			{
				hostingEnabled: () => readHostingSwitches(deps.settingsStore).federationHostedAgents,
				peers: () => getPeerMirrorService()?.snapshot().peers ?? [],
			}
		)
	);

	// Set up callback for group chat router to lookup custom env vars for agents
	setGetCustomEnvVarsCallback(deps.getCustomEnvVarsForAgent);
	setGetAgentConfigCallback(deps.getAgentConfigForAgent);

	// Set up callback for group chat router to get moderator conductor profile
	setGetModeratorSettingsCallback(() => ({
		conductorProfile: (deps.settingsStore.get('conductorProfile', '') as string) || '',
	}));

	// Set up SSH store for group chat SSH remote execution support
	setSshStore(createSshRemoteStoreAdapter(deps.settingsStore));

	// Set up callback for group chat to get custom shell path (for Windows PowerShell preference)
	// This is used by both group-chat-router.ts and group-chat-agent.ts via the shared config module
	const getCustomShellPathFn = () =>
		deps.settingsStore.get('customShellPath', '') as string | undefined;
	setGetCustomShellPathCallback(getCustomShellPathFn);

	// Setup logger event forwarding to renderer
	setupLoggerEventForwarding(deps.getMainWindow);

	// Register filesystem handlers (extracted to handlers/filesystem.ts)
	registerFilesystemHandlers({ safeSend: deps.safeSend });

	// Parquet and SQLite preview handlers
	registerParquetHandlers();
	registerSqliteHandlers();

	// Codex `visualize` content references rendered inline in the transcript.
	registerCodexVisualizationHandlers();

	// System operations (dialog, fonts, shells, tunnel, devtools, updates, logger)
	// extracted to src/main/ipc/handlers/system.ts

	// Claude Code sessions - extracted to src/main/ipc/handlers/claude.ts

	// Agent Error Handling API - extracted to src/main/ipc/handlers/agent-error.ts
	registerAgentErrorHandlers();

	// Register notification handlers (extracted to handlers/notifications.ts)
	registerNotificationHistoryHandlers();
	registerNotificationsHandlers({
		getMainWindow: deps.getMainWindow,
		ensureMainWindow: deps.ensureMainWindow,
		getWindowRegistry: () => deps.windowRegistry,
	});

	// Register attachments handlers (extracted to handlers/attachments.ts)
	registerAttachmentsHandlers({ app: deps.app });

	// Register leaderboard handlers (extracted to handlers/leaderboard.ts)
	registerLeaderboardHandlers({
		app: deps.app,
		settingsStore: deps.settingsStore,
	});

	// Register Symphony handlers for token donation / open source contributions
	registerSymphonyHandlers({
		app: deps.app,
		getMainWindow: deps.getMainWindow,
		sessionsStore: deps.sessionsStore,
		settingsStore: deps.settingsStore,
	});

	// Register tab naming handlers for automatic tab naming
	registerTabNamingHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		safeSend: deps.safeSend,
	});

	// AI Command handlers (plain-English request -> one shell command line).
	// Same dependency shape as tab naming: both spawn a short-lived agent turn.
	registerAiCommandHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});

	// Side question handlers (`/btw`): a throwaway fork of the tab's session.
	registerSideQuestionHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});

	// Register WakaTime handlers (CLI check, API key validation)
	registerWakatimeHandlers(deps.wakatimeManager);

	// Register Maestro CLI handlers (status check + install/update)
	registerMaestroCliHandlers(deps.maestroCliManager);

	// Register feedback handlers (gh auth + feedback submission)
	registerFeedbackHandlers({
		getProcessManager: deps.getProcessManager,
		debugPackageDeps: deps.debugPackageDeps,
		// Lets the feedback conversation prompt say whether maestro-cli is installed.
		getMaestroCliManager: () => deps.maestroCliManager,
	});

	// Register OMP Workbench handlers (first-party experimental Encore plugin)
	registerOmpWorkbenchHandlers({
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		getAgentDetector: deps.getAgentDetector,
	});
}

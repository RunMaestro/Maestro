import { pianolaPersistenceConsumer } from './pianola-persistence';
/**
 * Two-phase orchestrator for all IPC handler registrations plus inline wiring
 * blocks (group-chat mention/session callbacks, coworking bridge startup,
 * window-registry persistence).
 *
 * All handler modules are required directly on demand (never through the
 * `../handlers` barrel at module top) so loading this file does not pull in ~60
 * handler modules before `app.whenReady()` and primary window shell creation.
 *
 * - `setupCriticalIpcHandlers(deps)` runs BEFORE `loadWindow()` calls `loadURL()`
 *   so the renderer's very first IPC calls never fail with "No handler registered".
 * - `setupDeferredIpcHandlers(deps)` runs right after `loadWindow()` yields one
 *   tick, registering modal / file-viewer / user-triggered handlers and starting
 *   non-blocking background services (e.g. coworking bridge) while Chromium
 *   fetches `index.html` and parses the renderer bundle.
 * - `setupIpcHandlers(deps)` runs both phases back-to-back for compatibility.
 */

import { mapSessionsForMentions } from './session-mention-mapper';
import { withHostedAgentsNote } from './sessions-persisted';
import { resolveSessionWindow } from './session-window';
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

/**
 * Register Pianola's handlers (rules, decisions, the supervised daemon) once it is there. At
 * startup that is only when it is enabled; otherwise when it is switched on while the app runs.
 */
export function registerPianolaIpc(deps: IpcBootstrapDependencies): void {
	const supervisor = deps.getPianolaSupervisor();
	if (!supervisor) return;
	const { registerPianolaHandlers } =
		require('../handlers/pianola') as typeof import('../handlers/pianola');
	registerPianolaHandlers({
		settingsStore: deps.settingsStore,
		supervisor,
		getAppWindows: () => deps.windowRegistry.getAppWindows().map((entry) => entry.browserWindow),
		getWebServer: deps.getWebServer,
	});
}

/**
 * Register all boot-critical IPC handlers required before `loadURL()` runs so
 * initial renderer IPC calls never race handler registration.
 */
export function setupCriticalIpcHandlers(deps: IpcBootstrapDependencies): void {
	const { getSshRemoteById, flushPendingSessionWrites } =
		require('../../stores') as typeof import('../../stores');
	const { createSshRemoteStoreAdapter } =
		require('../../utils/ssh-remote-resolver') as typeof import('../../utils/ssh-remote-resolver');
	const { tunnelManager } =
		require('../../tunnel-manager') as typeof import('../../tunnel-manager');
	const { hostingSettingOf, readHostingSwitches } =
		require('../../federation/hosting-gate') as typeof import('../../federation/hosting-gate');
	const { MAX_ENTRIES_PER_SESSION, resolveHistoryEntryLimit } =
		require('../../../shared/history') as typeof import('../../../shared/history');
	const { watchStoreValue } =
		require('../../stores/store-watch') as typeof import('../../stores/store-watch');
	const { filterLiveAgents } =
		require('../../../shared/agentVisibility') as typeof import('../../../shared/agentVisibility');
	const { saveWindowState } =
		require('../../window-state-persistence') as typeof import('../../window-state-persistence');

	/** The name the person gave an agent, read from the stored agent list. */
	const getAgentName = (agentId: string): string | undefined => {
		const sessions = deps.sessionsStore.get('sessions', []) as Array<{
			id?: string;
			name?: string;
		}>;
		return sessions.find((s) => s.id === agentId)?.name;
	};

	// Web/Live handlers - extracted to src/main/ipc/handlers/web.ts
	const { registerWebHandlers } = require('../handlers/web') as typeof import('../handlers/web');
	registerWebHandlers({
		getWebServer: deps.getWebServer,
		setWebServer: deps.setWebServer,
		createWebServer: deps.createWebServer,
		settingsStore: deps.settingsStore,
		tunnelManager,
		machineLocalStore: deps.bootstrapStore,
	});

	// Web Login account management - desktop-only, the bridge refuses every
	// `webLogin:*` channel. See src/main/ipc/handlers/webLogin.ts.
	const { registerWebLoginHandlers } =
		require('../handlers/webLogin') as typeof import('../handlers/webLogin');
	registerWebLoginHandlers();

	// Computer History - desktop-only, the bridge refuses every
	// `computerHistory:*` channel (D15). See src/main/ipc/handlers/computerHistory.ts.
	const { registerComputerHistoryHandlers } =
		require('../handlers/computerHistory') as typeof import('../handlers/computerHistory');
	registerComputerHistoryHandlers();

	// Federation peer mirror - reads and pushes of the desktop's mirror of its
	// Federation peers, input to them, and Move to Host (lift). Desktop-only.
	// See src/main/ipc/handlers/federation.ts.
	const { registerFederationHandlers } =
		require('../handlers/federation') as typeof import('../handlers/federation');
	const { getOrCreateHostInstanceId } =
		require('../../web-server/host-identity') as typeof import('../../web-server/host-identity');
	registerFederationHandlers({
		readSessions: () => deps.sessionsStore.get('sessions', []),
		readSshRemotes: () => deps.settingsStore.get('sshRemotes', []),
		readAgentConfigs: () => deps.agentConfigsStore.get('configs', {}),
		readShellEnvVars: () => deps.settingsStore.get('shellEnvVars', {}),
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
		watchAgents: (read, onChange) =>
			watchStoreValue({ store: deps.sessionsStore, key: 'sessions', read, onChange }),
		safeSend: deps.safeSend,
		// A hosted agent's Cue runs run here: its History panel lists them as a local agent's does.
		getCueHistoryEntries,
		getCueHistoryGroups,
		writeSshRemotes: (remotes) => deps.settingsStore.set('sshRemotes', remotes),
		getSelfInstanceId: () => getOrCreateHostInstanceId(deps.bootstrapStore),
		getWebServer: deps.getWebServer,
		getCueEngine: () => {
			const { isEncoreFeatureEnabled } =
				require('../../../shared/encoreFeatureDefaults') as typeof import('../../../shared/encoreFeatureDefaults');
			return isEncoreFeatureEnabled(deps.settingsStore, 'maestroCue') ? deps.getCueEngine() : null;
		},
		recordQuery: (event) => {
			const { isStatsCollectionEnabled } =
				require('../../stats/utils') as typeof import('../../stats/utils');
			if (!isStatsCollectionEnabled(deps.settingsStore)) return;
			const { getStatsDB } = require('../../stats') as typeof import('../../stats');
			const { recordQueryEvent } =
				require('../../stats/record-query') as typeof import('../../stats/record-query');
			recordQueryEvent(getStatsDB(), event);
		},
	});

	// MaestroRun - install, grant walkthrough, and the readiness that gates its
	// system-prompt section. See src/main/ipc/handlers/maestroRun.ts.
	const { registerMaestroRunHandlers } =
		require('../handlers/maestroRun') as typeof import('../handlers/maestroRun');
	registerMaestroRunHandlers();

	// Harness rules - signed Claude TUI dialog fixes from runmaestro.ai. See
	// src/main/harness-rules/harness-rules-service.ts.
	const { registerHarnessRulesHandlers } =
		require('../handlers/harnessRules') as typeof import('../handlers/harnessRules');
	registerHarnessRulesHandlers();

	// Curtains - the one closed/open flag every window draws. See src/main/curtains.ts.
	const { registerCurtainsHandlers } =
		require('../handlers/curtains') as typeof import('../handlers/curtains');
	registerCurtainsHandlers();

	// Agent modals - reports and forms from `maestro-cli modal`. See
	// src/main/agent-modals/controller.ts.
	const { registerAgentModalHandlers } =
		require('../handlers/agentModals') as typeof import('../handlers/agentModals');
	registerAgentModalHandlers({ agentName: getAgentName });

	// Dataview - DQL queries, index status and rebuild, and the `dataview:changed`
	// push to every window. See src/main/ipc/handlers/dataview.ts.
	const { registerDataviewHandlers } =
		require('../handlers/dataview') as typeof import('../handlers/dataview');
	registerDataviewHandlers({ safeSend: deps.safeSend, getMainWindow: deps.getMainWindow });

	// Sketch Book - the sketch store behind the Sketch tab and `maestro-cli sketch`,
	// gated on the `sketchBook` Encore Feature. Desktop-only: no `sketch:*`
	// channel is on the web bridge allowlist. See src/main/ipc/handlers/sketch.ts.
	const { registerSketchHandlers } =
		require('../handlers/sketch') as typeof import('../handlers/sketch');
	registerSketchHandlers({
		safeSend: deps.safeSend,
		// The CLI opens a sketch tab where its agent lives, like a voice dispatch.
		resolveWindow: (agentId) => {
			const windowId = agentId ? deps.windowRegistry.getWindowForSession(agentId) : null;
			const owner = windowId ? deps.windowRegistry.get(windowId) : deps.windowRegistry.getPrimary();
			return owner?.browserWindow ?? deps.getMainWindow();
		},
	});

	// Maestro Crew - Encore-gated first-party plugin IPC (`crew:*`) and throttled
	// state/setup progress pushes. See src/main/ipc/handlers/crew.ts.
	const { registerCrewHandlers } = require('../handlers/crew') as typeof import('../handlers/crew');
	registerCrewHandlers({
		settingsStore: deps.settingsStore,
		safeSend: deps.safeSend,
	});

	// Prompt Links (`maestro://run/<token>`) - desktop-only, the bridge refuses
	// every `promptLinks:*` channel. See src/main/ipc/handlers/promptLinks.ts.
	const { registerPromptLinkHandlers } =
		require('../handlers/promptLinks') as typeof import('../handlers/promptLinks');
	registerPromptLinkHandlers();

	// Sign in Everywhere: provider logins on SSH hosts. Desktop only as well.
	const { registerHostSignInHandlers } =
		require('../handlers/hostSignIn') as typeof import('../handlers/hostSignIn');
	registerHostSignInHandlers();

	// Git operations - extracted to src/main/ipc/handlers/git.ts
	const { registerGitHandlers } = require('../handlers/git') as typeof import('../handlers/git');
	registerGitHandlers({
		settingsStore: deps.settingsStore,
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentName,
	});

	// Auto Run operations - extracted to src/main/ipc/handlers/autorun.ts
	const { registerAutorunHandlers } =
		require('../handlers/autorun') as typeof import('../handlers/autorun');
	registerAutorunHandlers({
		mainWindow: deps.getMainWindow(),
		getMainWindow: deps.getMainWindow,
		app: deps.app,
	});

	// Auto Runs saved across an update restart - src/main/autorun-restart-resume.ts
	const { registerAutoRunRestartResumeHandlers } =
		require('../../autorun-restart-resume') as typeof import('../../autorun-restart-resume');
	registerAutoRunRestartResumeHandlers(deps.app.getPath('userData'));

	// Goal-run verify command - src/main/ipc/handlers/goalVerify.ts
	const { registerGoalVerifyHandlers } =
		require('../handlers/goalVerify') as typeof import('../handlers/goalVerify');
	registerGoalVerifyHandlers({
		settingsStore: deps.settingsStore,
		getCustomEnvVarsForAgent: deps.getCustomEnvVarsForAgent,
	});

	// Playbook operations - extracted to src/main/ipc/handlers/playbooks.ts
	const { registerPlaybooksHandlers } =
		require('../handlers/playbooks') as typeof import('../handlers/playbooks');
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
	const { registerHistoryHandlers } =
		require('../handlers/history') as typeof import('../handlers/history');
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

	// Cue - event-driven automation engine
	const { registerCueHandlers } = require('../handlers/cue') as typeof import('../handlers/cue');
	registerCueHandlers({
		getCueEngine: deps.getCueEngine,
		settingsStore: deps.settingsStore,
	});

	// Cue Policy & SusFactor quarantine - split remote-safe vs Desktop/CLI-only channels
	const { registerCuePolicyHandlers } =
		require('../handlers/cue-policy') as typeof import('../handlers/cue-policy');
	registerCuePolicyHandlers({
		settingsStore: deps.settingsStore,
		onPresetChanged: () => {
			deps.getCueEngine()?.drainAllQueues();
		},
	});

	// Agent management operations - extracted to src/main/ipc/handlers/agents.ts
	const { registerAgentsHandlers } =
		require('../handlers/agents') as typeof import('../handlers/agents');
	registerAgentsHandlers({
		getAgentDetector: deps.getAgentDetector,
		getProcessManager: deps.getProcessManager,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
	});

	// Process management operations - extracted to src/main/ipc/handlers/process.ts
	const { registerProcessHandlers } =
		require('../handlers/process') as typeof import('../handlers/process');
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
		isRestartCommitted: deps.isRestartCommitted,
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
	const { registerPersistenceHandlers } =
		require('../handlers/persistence') as typeof import('../handlers/persistence');
	const persistenceHandlers = registerPersistenceHandlers({
		getWindowForSession: (sessionId) => resolveSessionWindow(sessionId, deps),
		getProcessManager: deps.getProcessManager,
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
			void (
				require('../../local-models/proxy/service') as typeof import('../../local-models/proxy/service')
			).syncTokenProxy();
		}, noteHostedAgentsChanged),
	});
	// Wire the plugin focus verbs into the persistence layer's session.activated
	// dedupe so the two emit paths share one last-emitted id.
	deps.setNoteSessionActivated(persistenceHandlers.noteSessionActivated);
	deps.setReleaseQueueItem?.(persistenceHandlers.releaseQueueItem);
	deps.setConfirmQueueItem?.(persistenceHandlers.confirmQueueItem);

	// System operations - extracted to src/main/ipc/handlers/system.ts
	const { registerSystemHandlers, setupLoggerEventForwarding } =
		require('../handlers/system') as typeof import('../handlers/system');
	registerSystemHandlers({
		getMainWindow: deps.getMainWindow,
		app: deps.app,
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		bootstrapStore: deps.bootstrapStore, // For iCloud/sync settings
	});

	// Claude Code sessions - extracted to src/main/ipc/handlers/claude.ts
	const { registerClaudeHandlers } =
		require('../handlers/claude') as typeof import('../handlers/claude');
	registerClaudeHandlers({
		claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
		getMainWindow: deps.getMainWindow,
	});

	// Initialize output parsers for all agents (Codex, OpenCode, Claude Code)
	// This must be called before any agent output is processed
	const { initializeOutputParsers } = require('../../parsers') as typeof import('../../parsers');
	initializeOutputParsers();

	// Initialize session storages and register generic agent sessions handlers
	// This provides the new window.maestro.agentSessions.* API
	// Pass the shared claudeSessionOriginsStore so session names/stars are consistent
	const { initializeSessionStorages } = require('../../storage') as typeof import('../../storage');
	initializeSessionStorages({ claudeSessionOriginsStore: deps.claudeSessionOriginsStore });
	const { registerAgentSessionsHandlers } =
		require('../handlers/agentSessions') as typeof import('../handlers/agentSessions');
	registerAgentSessionsHandlers({
		getMainWindow: deps.getMainWindow,
		agentSessionOriginsStore: deps.agentSessionOriginsStore,
		claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
	});

	// Register Group Chat handlers
	const { registerGroupChatHandlers } =
		require('../handlers/groupChat') as typeof import('../handlers/groupChat');
	registerGroupChatHandlers({
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		getCustomEnvVars: deps.getCustomEnvVarsForAgent,
		getAgentConfig: deps.getAgentConfigForAgent,
	});

	// Register Core Prompts handlers (no dependencies needed)
	const { registerPromptsHandlers } =
		require('../handlers/prompts') as typeof import('../handlers/prompts');
	registerPromptsHandlers();

	// Register terminal scrollback persistence (survives app restart)
	const { registerTerminalScrollbackHandlers } =
		require('../handlers/terminalScrollback') as typeof import('../handlers/terminalScrollback');
	registerTerminalScrollbackHandlers();

	// Register tab lifecycle handlers (renderer -> main tab-close notification)
	const { registerTabsHandlers } = require('../handlers/tabs') as typeof import('../handlers/tabs');
	registerTabsHandlers();

	// User Journey: per-agent log of what the user did inside Maestro (files
	// opened, saved, browsed). See src/main/user-journey-manager.ts.
	const { registerJourneyHandlers } =
		require('../handlers/journey') as typeof import('../handlers/journey');
	registerJourneyHandlers();

	// Register Context Timeline capture handlers (per-agent turn history backfill).
	// The renderer calls these on every panel open and timeline clear, so leaving
	// them out makes `contextTimeline:*` reject with "No handler registered"
	// (MAESTRO-YV) and the panel silently starts empty after a reload.
	const { registerContextTimelineHandlers } =
		require('../handlers/context-timeline') as typeof import('../handlers/context-timeline');
	registerContextTimelineHandlers();

	registerPianolaIpc(deps);
	const { registerPianolaOffHandlers } =
		require('../handlers/pianola-off') as typeof import('../handlers/pianola-off');
	registerPianolaOffHandlers(() => {
		const { isEncoreFeatureEnabled } =
			require('../../../shared/encoreFeatureDefaults') as typeof import('../../../shared/encoreFeatureDefaults');
		return isEncoreFeatureEnabled(deps.settingsStore, 'pianola');
	});

	// Register A Cappella handlers (voice sessions). Registration is free: the
	// session service, its providers, and the dispatch executor are all built
	// lazily on the first start-session, so an app with the Encore Feature off
	// pays nothing for these channels being present.
	const { registerACappellaHandlers } =
		require('../handlers/acappella') as typeof import('../handlers/acappella');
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
		getQuickChat: () =>
			(require('../../quick-chat') as typeof import('../../quick-chat')).getQuickChatController(),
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
	const { registerACappellaModelsHandlers } =
		require('../handlers/acappella-models') as typeof import('../handlers/acappella-models');
	registerACappellaModelsHandlers({
		settingsStore: deps.settingsStore,
		safeSend: deps.safeSend,
	});

	// Register the core Local Models handlers (`localModels:*`). Ungated, because
	// Local Models is a core service voice is only one consumer of; the A Cappella
	// channels above delegate to the same service. Equally free: nothing reaches
	// the network until the user presses Download or Install.
	const { registerLocalModelsHandlers } =
		require('../handlers/local-models') as typeof import('../handlers/local-models');
	registerLocalModelsHandlers({ safeSend: deps.safeSend });

	// Register Plugins handlers (community plugin subsystem, list-only in Phase 0).
	// Guard to avoid loading when lazy plugin bootstrap handles IPC.
	const pluginManager = deps.getPluginManager();
	const pluginAuthStore = deps.getPluginAuthStore();
	if (pluginManager && pluginAuthStore) {
		const { registerPluginsHandlers } =
			require('../handlers/plugins') as typeof import('../handlers/plugins');
		registerPluginsHandlers({
			settingsStore: deps.settingsStore,
			manager: pluginManager,
			sandboxHost: deps.getPluginSandboxHost() ?? undefined,
			authStore: pluginAuthStore,
			groupingRegistry: deps.getPluginGroupingRegistry() ?? undefined,
		});
	}

	// Register AgentRun control-plane handlers (neutral run/campaign ledger).
	const { registerAgentRunHandlers } =
		require('../handlers/agent-run') as typeof import('../handlers/agent-run');
	registerAgentRunHandlers({
		getProcessManager: deps.getProcessManager,
		settingsStore: deps.settingsStore,
	});

	// Per-agent turn log control. Desktop window only: every handler refuses a
	// caller that is not one. See src/main/ipc/handlers/cot-export.ts.
	const { createCotStateKeyringAnchor } =
		require('../../cot-export/config-store') as typeof import('../../cot-export/config-store');
	const { registerCotExportHandlers } =
		require('../handlers/cot-export') as typeof import('../handlers/cot-export');
	registerCotExportHandlers({
		getAgentName,
		anchor: createCotStateKeyringAnchor(),
		isAppWindow: (window) =>
			deps.windowRegistry
				.getAll()
				.some((entry) => entry.browserWindow === window && entry.kind === 'app'),
	});

	// Register Coworking handlers (service startup is deferred to post-load phase).
	const { registerCoworkingHandlers } =
		require('../handlers/coworking') as typeof import('../handlers/coworking');
	registerCoworkingHandlers({
		getMainWindow: deps.getMainWindow,
		settingsStore: deps.settingsStore,
	});

	// Register multi-window handlers (windows:* channel surface). The registry
	// and window manager are module-scope instances; lazy getters resolve the
	// live instance at call time.
	const {
		registerWindowsHandlers,
		wireWindowRegistryBroadcast,
		wireEmptySecondaryWindowAutoClose,
	} = require('../handlers/windows') as typeof import('../handlers/windows');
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
			void (
				require('../handlers/acappella') as typeof import('../handlers/acappella')
			).stopVoiceSessionForWindow(change.windowId);
		}
	});

	// Record aggregate multi-window usage telemetry (secondary windows opened +
	// peak concurrent windows) as windows open. Gated on the user's
	// `statsCollectionEnabled` analytics setting; records nothing when off, and a
	// stats failure can never break window creation (see wireMultiWindowTelemetry).
	const { wireMultiWindowTelemetry } =
		require('../../stats/multi-window-telemetry') as typeof import('../../stats/multi-window-telemetry');
	wireMultiWindowTelemetry(deps.windowRegistry, { settingsStore: deps.settingsStore });

	// Register Stats handlers for usage tracking
	const { registerStatsHandlers } =
		require('../handlers/stats') as typeof import('../handlers/stats');
	registerStatsHandlers({
		settingsStore: deps.settingsStore,
	});

	// Register Cue Stats handlers for the Cue Dashboard aggregation query.
	// Pass `getCueEngine` so the handler can fall back to the live cue config
	// when persisted `pipeline_id` is null (legacy events / events recorded
	// before lineage tracking was enabled).
	const { registerCueStatsHandlers } =
		require('../handlers/cue-stats') as typeof import('../handlers/cue-stats');
	registerCueStatsHandlers({
		settingsStore: deps.settingsStore,
		getCueEngine: deps.getCueEngine,
	});

	// Register SSH Remote handlers for managing SSH configurations
	const { registerSshRemoteHandlers } =
		require('../handlers/ssh-remote') as typeof import('../handlers/ssh-remote');
	registerSshRemoteHandlers({
		settingsStore: deps.settingsStore,
	});

	// Set up callbacks for group chat router
	const {
		setGetSessionsCallback,
		setGetCustomEnvVarsCallback,
		setGetAgentConfigCallback,
		setGetModeratorSettingsCallback,
		setSshStore,
		setGetCustomShellPathCallback,
	} =
		require('../../group-chat/group-chat-router') as typeof import('../../group-chat/group-chat-router');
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
			},
			deps.groupsStore.get('groups', [])
		)
	);
	setGetCustomEnvVarsCallback(deps.getCustomEnvVarsForAgent);
	setGetAgentConfigCallback(deps.getAgentConfigForAgent);
	setGetModeratorSettingsCallback(() => ({
		conductorProfile: (deps.settingsStore.get('conductorProfile', '') as string) || '',
	}));
	setSshStore(createSshRemoteStoreAdapter(deps.settingsStore));
	const getCustomShellPathFn = () =>
		deps.settingsStore.get('customShellPath', '') as string | undefined;
	setGetCustomShellPathCallback(getCustomShellPathFn);

	// Setup logger event forwarding to renderer
	setupLoggerEventForwarding(deps.getMainWindow);

	// Register filesystem handlers (extracted to handlers/filesystem.ts)
	const { registerFilesystemHandlers } =
		require('../handlers/filesystem') as typeof import('../handlers/filesystem');
	registerFilesystemHandlers({ safeSend: deps.safeSend });

	// Agent Error Handling API - extracted to src/main/ipc/handlers/agent-error.ts
	const { registerAgentErrorHandlers } =
		require('../handlers/agent-error') as typeof import('../handlers/agent-error');
	registerAgentErrorHandlers();

	// Register notification handlers (extracted to handlers/notifications.ts)
	const { registerNotificationHistoryHandlers } =
		require('../handlers/notification-history') as typeof import('../handlers/notification-history');
	registerNotificationHistoryHandlers();
	const { registerNotificationsHandlers } =
		require('../handlers/notifications') as typeof import('../handlers/notifications');
	registerNotificationsHandlers({
		getMainWindow: deps.getMainWindow,
		ensureMainWindow: deps.ensureMainWindow,
		getWindowRegistry: () => deps.windowRegistry,
	});

	// Register WakaTime handlers (CLI check, API key validation)
	const { registerWakatimeHandlers } =
		require('../handlers/wakatime') as typeof import('../handlers/wakatime');
	registerWakatimeHandlers(deps.wakatimeManager);

	// Register Maestro CLI handlers (status check + install/update)
	const { registerMaestroCliHandlers } =
		require('../handlers/maestro-cli') as typeof import('../handlers/maestro-cli');
	registerMaestroCliHandlers(deps.maestroCliManager);

	// Register OMP Workbench handlers (first-party experimental Encore plugin)
	const { registerOmpWorkbenchHandlers } =
		require('../handlers/ompWorkbench') as typeof import('../handlers/ompWorkbench');
	registerOmpWorkbenchHandlers({
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		getAgentDetector: deps.getAgentDetector,
	});
}

/**
 * Register optional modal, viewer, and user-triggered IPC handlers after
 * `loadWindow()` begins loading the renderer, keeping their module-load cost
 * off the critical path to `loadURL()`.
 */
export function setupDeferredIpcHandlers(deps: IpcBootstrapDependencies): void {
	const { createSshRemoteStoreAdapter } =
		require('../../utils/ssh-remote-resolver') as typeof import('../../utils/ssh-remote-resolver');
	const { isEncoreFeatureEnabled } =
		require('../../../shared/encoreFeatureDefaults') as typeof import('../../../shared/encoreFeatureDefaults');

	// Director's Notes - unified history + synopsis generation
	const { registerDirectorNotesHandlers } =
		require('../handlers/director-notes') as typeof import('../handlers/director-notes');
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
	const { registerCrossAgentHandlers } =
		require('../handlers/cross-agent') as typeof import('../handlers/cross-agent');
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

	// Cue Backup - snapshot / restore .maestro/cue.yaml + prompts (Cue modal Backup tab)
	const { registerCueBackupHandlers } =
		require('../handlers/cue-backup') as typeof import('../handlers/cue-backup');
	registerCueBackupHandlers({
		sessionsStore: deps.sessionsStore,
	});

	// Cue bundles - export / import pipelines and agents (Export Agent and Import Agent modals)
	const { registerCueBundleHandlers } =
		require('../handlers/cue-bundle') as typeof import('../handlers/cue-bundle');
	registerCueBundleHandlers({
		sessionsStore: deps.sessionsStore,
		getMainWindow: deps.getMainWindow,
	});

	// Register Debug Package handlers
	const { registerDebugHandlers } =
		require('../handlers/debug') as typeof import('../handlers/debug');
	registerDebugHandlers({
		getMainWindow: deps.getMainWindow,
		...deps.debugPackageDeps,
	});

	// Register Spec Kit handlers (no dependencies needed)
	const { registerSpeckitHandlers } =
		require('../handlers/speckit') as typeof import('../handlers/speckit');
	registerSpeckitHandlers();

	// Register OpenSpec handlers (no dependencies needed)
	const { registerOpenSpecHandlers } =
		require('../handlers/openspec') as typeof import('../handlers/openspec');
	registerOpenSpecHandlers();

	// Register BMAD handlers (no dependencies needed)
	const { registerBmadHandlers } = require('../handlers/bmad') as typeof import('../handlers/bmad');
	registerBmadHandlers();

	// Register agent Memory handlers (Claude Code per project, Codex per account)
	const { registerMemoryHandlers } =
		require('../handlers/memory') as typeof import('../handlers/memory');
	registerMemoryHandlers();

	// Register Browser Session handlers (clear per-partition browsing data)
	const { registerBrowserSessionHandlers } =
		require('../handlers/browser-session') as typeof import('../handlers/browser-session');
	registerBrowserSessionHandlers({ safeSend: deps.safeSend });

	// Register Dev Server handlers (auto-detect/start/restart local dev sites)
	const { registerDevServerHandlers } =
		require('../handlers/devServer') as typeof import('../handlers/devServer');
	registerDevServerHandlers({ safeSend: deps.safeSend });

	// Register Recursive Self-Improvement Loop handlers
	const { registerSelfImproveHandlers } =
		require('../handlers/selfImprove') as typeof import('../handlers/selfImprove');
	registerSelfImproveHandlers({
		app: deps.app,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		settingsStore: deps.settingsStore,
		agentConfigsStore: deps.agentConfigsStore,
		sessionsStore: deps.sessionsStore,
		getMainWindow: deps.getMainWindow,
		getWindowRegistry: () => deps.windowRegistry,
		safeSend: deps.safeSend,
	});

	// Start the Coworking IPC bridge socket + refresh the bundled MCP-server
	// script only while the coworking Encore flag is on.
	if (isEncoreFeatureEnabled(deps.settingsStore, 'coworking')) {
		const { startCoworkingService } =
			require('../../coworking/coworking-lifecycle') as typeof import('../../coworking/coworking-lifecycle');
		void startCoworkingService(deps.getProcessManager);
	}

	// Register Context Merge handlers for session context transfer and grooming
	const { registerContextHandlers } =
		require('../handlers/context') as typeof import('../handlers/context');
	registerContextHandlers({
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		// Grooming reads the Model Map at spawn time.
		settingsStore: deps.settingsStore,
	});

	// Register Marketplace handlers for fetching and importing playbooks
	const { registerMarketplaceHandlers } =
		require('../handlers/marketplace') as typeof import('../handlers/marketplace');
	registerMarketplaceHandlers({
		app: deps.app,
		getMainWindow: deps.getMainWindow,
	});

	// Register Document Graph handlers for file watching
	const { registerDocumentGraphHandlers } =
		require('../handlers/documentGraph') as typeof import('../handlers/documentGraph');
	registerDocumentGraphHandlers({
		getMainWindow: deps.getMainWindow,
		app: deps.app,
	});

	// Parquet and SQLite preview handlers
	const { registerParquetHandlers } =
		require('../handlers/parquet') as typeof import('../handlers/parquet');
	registerParquetHandlers();
	const { registerSqliteHandlers } =
		require('../handlers/sqlite') as typeof import('../handlers/sqlite');
	registerSqliteHandlers();

	// Codex `visualize` content references rendered inline in the transcript.
	const { registerCodexVisualizationHandlers } =
		require('../handlers/codexVisualization') as typeof import('../handlers/codexVisualization');
	registerCodexVisualizationHandlers();

	// Register attachments handlers (extracted to handlers/attachments.ts)
	const { registerAttachmentsHandlers } =
		require('../handlers/attachments') as typeof import('../handlers/attachments');
	registerAttachmentsHandlers({ app: deps.app });

	// Register leaderboard handlers (extracted to handlers/leaderboard.ts)
	const { registerLeaderboardHandlers } =
		require('../handlers/leaderboard') as typeof import('../handlers/leaderboard');
	registerLeaderboardHandlers({
		app: deps.app,
		settingsStore: deps.settingsStore,
	});

	// Register Symphony handlers for token donation / open source contributions
	const { registerSymphonyHandlers } =
		require('../handlers/symphony') as typeof import('../handlers/symphony');
	registerSymphonyHandlers({
		app: deps.app,
		getMainWindow: deps.getMainWindow,
		sessionsStore: deps.sessionsStore,
		settingsStore: deps.settingsStore,
	});

	// Register tab naming handlers for automatic tab naming
	const { registerTabNamingHandlers } =
		require('../handlers/tabNaming') as typeof import('../handlers/tabNaming');
	registerTabNamingHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		safeSend: deps.safeSend,
	});

	// AI Command handlers (plain-English request -> one shell command line).
	// Same dependency shape as tab naming: both spawn a short-lived agent turn.
	const { registerAiCommandHandlers } =
		require('../handlers/aiCommand') as typeof import('../handlers/aiCommand');
	registerAiCommandHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});

	// Auto Drive handlers (a finished turn -> send one more message, or leave it).
	const { registerAutoDriveHandlers } =
		require('../handlers/autoDrive') as typeof import('../handlers/autoDrive');
	registerAutoDriveHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});

	// Refusal check handler (did the model decline a step in a finished turn).
	const { registerRefusalCheckHandlers } =
		require('../handlers/refusalCheck') as typeof import('../handlers/refusalCheck');
	registerRefusalCheckHandlers();

	// Delegation summary handler (the card that closes a chat's hand-offs).
	const { registerDelegationSummaryHandlers } =
		require('../handlers/delegationSummary') as typeof import('../handlers/delegationSummary');
	registerDelegationSummaryHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});

	// Side question handlers (`/btw`): a throwaway fork of the tab's session.
	const { registerSideQuestionHandlers } =
		require('../handlers/sideQuestion') as typeof import('../handlers/sideQuestion');
	registerSideQuestionHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});

	// Register feedback handlers (gh auth + feedback submission)
	const { registerFeedbackHandlers } =
		require('../handlers/feedback') as typeof import('../handlers/feedback');
	registerFeedbackHandlers({
		getProcessManager: deps.getProcessManager,
		debugPackageDeps: deps.debugPackageDeps,
		// Lets the feedback conversation prompt say whether maestro-cli is installed.
		getMaestroCliManager: () => deps.maestroCliManager,
		// A restart saves the Feedback draft open in every app window first.
		getAppWindows: () => deps.windowRegistry.getAppWindows(),
	});
}

/**
 * Convenience entry point that runs both critical and deferred IPC handler
 * registration phases synchronously in order.
 */
export function setupIpcHandlers(deps: IpcBootstrapDependencies): void {
	setupCriticalIpcHandlers(deps);
	setupDeferredIpcHandlers(deps);
}

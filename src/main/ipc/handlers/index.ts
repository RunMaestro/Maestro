/**
 * IPC Handler Registration Module
 *
 * This module consolidates all IPC handler registrations, extracted from the main index.ts
 * to improve code organization and maintainability.
 *
 * Each handler module exports a register function that sets up the relevant ipcMain.handle calls.
 */

import { BrowserWindow, App } from 'electron';
import Store from 'electron-store';
import type { AgentConfigsData, ClaudeSessionOriginsData } from '../../stores/types';
import { registerGitHandlers, GitHandlerDependencies } from './git';
import { registerAutorunHandlers } from './autorun';
import { registerPlaybooksHandlers } from './playbooks';
import { registerHistoryHandlers, HistoryHandlerDependencies } from './history';
import { registerAgentsHandlers, AgentsHandlerDependencies } from './agents';
import { registerProcessHandlers, ProcessHandlerDependencies } from './process';
import {
	registerPersistenceHandlers,
	PersistenceHandlerDependencies,
	MaestroSettings,
	SessionsData,
	GroupsData,
} from './persistence';
import {
	registerSystemHandlers,
	setupLoggerEventForwarding,
	SystemHandlerDependencies,
} from './system';
import { registerClaudeHandlers, ClaudeHandlerDependencies } from './claude';
import { registerAgentSessionsHandlers, AgentSessionsHandlerDependencies } from './agentSessions';
import { registerGroupChatHandlers, GroupChatHandlerDependencies } from './groupChat';
import { registerDebugHandlers, DebugHandlerDependencies } from './debug';
import { registerSpeckitHandlers } from './speckit';
import { registerOpenSpecHandlers } from './openspec';
import { registerBmadHandlers } from './bmad';
import { registerContextHandlers, ContextHandlerDependencies } from './context';
import { registerMarketplaceHandlers, MarketplaceHandlerDependencies } from './marketplace';
import { registerStatsHandlers, StatsHandlerDependencies } from './stats';
import { registerCueStatsHandlers, CueStatsHandlerDependencies } from './cue-stats';
import {
	getCueHistoryBuckets,
	getCueHistoryEntries,
	getCueHistoryFingerprint,
	getCueHistoryGroupRuns,
	getCueHistoryGroups,
} from '../../cue/stats/cue-stats-query';
import { registerDocumentGraphHandlers, DocumentGraphHandlerDependencies } from './documentGraph';
import { registerSshRemoteHandlers, SshRemoteHandlerDependencies } from './ssh-remote';
import {
	flushRemoteCopyWriteBack,
	pendingRemoteCopyWrites,
	registerFilesystemHandlers,
} from './filesystem';
import { registerParquetHandlers } from './parquet';
import { registerSqliteHandlers } from './sqlite';
import { registerCodexVisualizationHandlers } from './codexVisualization';
import { registerAttachmentsHandlers, AttachmentsHandlerDependencies } from './attachments';
import {
	registerWebHandlers,
	ensureCliServer,
	startCliDiscoveryWatchdog,
	stopCliDiscoveryWatchdog,
	WebHandlerDependencies,
} from './web';
import { registerWebLoginHandlers } from './webLogin';
import { registerComputerHistoryHandlers } from './computerHistory';
import { registerFederationHandlers } from './federation';
import { registerMaestroRunHandlers } from './maestroRun';
import { registerHarnessRulesHandlers } from './harnessRules';
import { registerDataviewHandlers, DataviewHandlerDependencies } from './dataview';
import { registerPromptLinkHandlers } from './promptLinks';
import { registerLeaderboardHandlers, LeaderboardHandlerDependencies } from './leaderboard';
import { registerNotificationHistoryHandlers } from './notification-history';
import { registerNotificationsHandlers } from './notifications';
import { registerSymphonyHandlers, SymphonyHandlerDependencies } from './symphony';
import { registerAgentErrorHandlers } from './agent-error';
import { registerTabNamingHandlers, TabNamingHandlerDependencies } from './tabNaming';
import { registerAiCommandHandlers } from './aiCommand';
import { registerSideQuestionHandlers } from './sideQuestion';
import { registerDirectorNotesHandlers, DirectorNotesHandlerDependencies } from './director-notes';
import { registerCrossAgentHandlers } from './cross-agent';
import { registerCueHandlers, CueHandlerDependencies } from './cue';
import { registerCuePolicyHandlers, CuePolicyHandlerDependencies } from './cue-policy';
import { registerCueBackupHandlers } from './cue-backup';
import { registerCueBundleHandlers } from './cue-bundle';
import { registerPianolaHandlers, PianolaHandlerDependencies } from './pianola';
import {
	registerACappellaHandlers,
	stopVoiceSessionForWindow,
	ACappellaHandlerDependencies,
} from './acappella';
import {
	registerACappellaModelsHandlers,
	ACappellaModelsHandlerDependencies,
} from './acappella-models';
import { registerLocalModelsHandlers, LocalModelsHandlerDependencies } from './local-models';
import { registerPluginsHandlers, PluginsHandlerDependencies } from './plugins';
import { registerWakatimeHandlers } from './wakatime';
import { registerCoworkingHandlers } from './coworking';
import { registerBrowserSessionHandlers } from './browser-session';
import { registerCotExportHandlers } from './cot-export';
import { registerFeedbackHandlers } from './feedback';
import { registerMaestroCliHandlers } from './maestro-cli';
import { registerPromptsHandlers } from './prompts';
import { registerMemoryHandlers } from './memory';
import { registerTabsHandlers } from './tabs';
import { registerJourneyHandlers } from './journey';
import { registerContextTimelineHandlers } from './context-timeline';
import { registerAgentRunHandlers } from './agent-run';
import {
	registerWindowsHandlers,
	wireWindowRegistryBroadcast,
	wireEmptySecondaryWindowAutoClose,
	WindowsHandlerDependencies,
} from './windows';
import { registerTerminalScrollbackHandlers } from './terminalScrollback';
import { AgentDetector } from '../../agents';
import { ProcessManager } from '../../process-manager';
import { WebServer } from '../../web-server';
import type { WindowRegistry } from '../../window-registry';
import type { WindowManager } from '../../app-lifecycle/window-manager';
import { tunnelManager as tunnelManagerInstance } from '../../tunnel-manager';
import { createSafeSend } from '../../utils/safe-send';
import { getSshRemoteById } from '../../stores/getters';
import { MAX_ENTRIES_PER_SESSION } from '../../../shared/history';

// Type for tunnel manager instance
type TunnelManagerType = typeof tunnelManagerInstance;

// Re-export individual handlers for selective registration
export { registerGitHandlers };
export { registerAutorunHandlers };
export { registerPlaybooksHandlers };
export { registerHistoryHandlers };
export type { HistoryHandlerDependencies };
export { registerAgentsHandlers };
export { registerProcessHandlers };
export { registerPersistenceHandlers };
export { registerSystemHandlers, setupLoggerEventForwarding };
export { registerClaudeHandlers };
export { registerAgentSessionsHandlers };
export { registerGroupChatHandlers };
export { registerCrossAgentHandlers };
export { registerDebugHandlers };
export { registerSpeckitHandlers };
export { registerOpenSpecHandlers };
export { registerBmadHandlers };
export { registerContextHandlers };
export { registerMarketplaceHandlers };
export type { MarketplaceHandlerDependencies };
export { registerStatsHandlers };
export { registerCueStatsHandlers };
export type { CueStatsHandlerDependencies };
export { registerDocumentGraphHandlers };
export { registerSshRemoteHandlers };
export { registerFilesystemHandlers, flushRemoteCopyWriteBack, pendingRemoteCopyWrites };
export { registerParquetHandlers };
export { registerSqliteHandlers };
export { registerCodexVisualizationHandlers };
export { registerAttachmentsHandlers };
export type { AttachmentsHandlerDependencies };
export {
	registerWebHandlers,
	ensureCliServer,
	startCliDiscoveryWatchdog,
	stopCliDiscoveryWatchdog,
};
export type { WebHandlerDependencies };
export { registerWebLoginHandlers };
export { registerComputerHistoryHandlers };
export { registerFederationHandlers };
export { registerMaestroRunHandlers };
export { registerHarnessRulesHandlers };
export { registerDataviewHandlers };
export type { DataviewHandlerDependencies };
export { registerPromptLinkHandlers };
export { registerLeaderboardHandlers };
export type { LeaderboardHandlerDependencies };
export { registerNotificationsHandlers, registerNotificationHistoryHandlers };
export { registerSymphonyHandlers };
export { registerAgentErrorHandlers };
export { registerTabNamingHandlers };
export { registerAiCommandHandlers };
export { registerSideQuestionHandlers };
export type { TabNamingHandlerDependencies };
export { registerDirectorNotesHandlers };
export type { DirectorNotesHandlerDependencies };
export { registerCueHandlers };
export type { CueHandlerDependencies };
export { registerCuePolicyHandlers };
export type { CuePolicyHandlerDependencies };
export { registerCueBackupHandlers };
export { registerCueBundleHandlers };
export { registerPianolaHandlers };
export type { PianolaHandlerDependencies };
export { registerACappellaHandlers, stopVoiceSessionForWindow };
export type { ACappellaHandlerDependencies };
export { registerACappellaModelsHandlers };
export type { ACappellaModelsHandlerDependencies };
export { registerLocalModelsHandlers };
export type { LocalModelsHandlerDependencies };
export { registerPluginsHandlers };
export type { PluginsHandlerDependencies };
export { registerWakatimeHandlers };
export { registerCoworkingHandlers };
export { registerBrowserSessionHandlers };
// Registered from setupIpcHandlers() only. See the header of ./cot-export.ts.
export { registerCotExportHandlers };
export { registerFeedbackHandlers };
export { registerMaestroCliHandlers };
export { registerPromptsHandlers };
export { registerMemoryHandlers };
export { registerTabsHandlers };
export { registerJourneyHandlers };
export { registerContextTimelineHandlers };
export { registerAgentRunHandlers };
export { registerWindowsHandlers };
export { wireWindowRegistryBroadcast };
export { wireEmptySecondaryWindowAutoClose };
export type { WindowsHandlerDependencies };
export { registerTerminalScrollbackHandlers };
export type { AgentsHandlerDependencies };
export type { ProcessHandlerDependencies };
export type { PersistenceHandlerDependencies };
export type { SystemHandlerDependencies };
export type { ClaudeHandlerDependencies };
export type { AgentSessionsHandlerDependencies };
export type { GroupChatHandlerDependencies };
export type { DebugHandlerDependencies };
export type { ContextHandlerDependencies };
export type { StatsHandlerDependencies };
export type { DocumentGraphHandlerDependencies };
export type { SshRemoteHandlerDependencies };
export type { GitHandlerDependencies };
export type { SymphonyHandlerDependencies };
export type { MaestroSettings, SessionsData, GroupsData };

// AgentConfigsData imported from stores/types

// ClaudeSessionOriginInfo and ClaudeSessionOriginsData imported from stores/types

/**
 * Dependencies required for handler registration
 */
export interface HandlerDependencies {
	mainWindow: BrowserWindow | null;
	getMainWindow: () => BrowserWindow | null;
	app: App;
	// Agents-specific dependencies
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	// Process-specific dependencies
	getProcessManager: () => ProcessManager | null;
	settingsStore: Store<MaestroSettings>;
	// Persistence-specific dependencies
	sessionsStore: Store<SessionsData>;
	/** Flush the writer that owns `sessionsStore` before acknowledging persistence. */
	flushSessionWrites: () => Promise<void>;
	groupsStore: Store<GroupsData>;
	getWebServer: () => WebServer | null;
	// System-specific dependencies
	tunnelManager: TunnelManagerType;
	// Claude-specific dependencies
	claudeSessionOriginsStore: Store<ClaudeSessionOriginsData>;
	// Multi-window dependencies. Optional during the phased rollout - the
	// registry and window manager are wired in main/index.ts at app-ready (a
	// later phase). Until then the windows:* handlers report "not initialized".
	getWindowRegistry?: () => WindowRegistry | null;
	getWindowManager?: () => WindowManager | null;
}

/**
 * Register all IPC handlers.
 * Call this once during app initialization.
 *
 * Note: registerWebHandlers is NOT called here because it requires access to
 * module-level webServer state with getter/setter functions for proper lifecycle
 * management (create, start, stop). The web handlers are registered separately
 * in main/index.ts where the webServer variable is defined.
 */
export function registerAllHandlers(deps: HandlerDependencies): void {
	registerGitHandlers({
		settingsStore: deps.settingsStore,
		getMainWindow: deps.getMainWindow,
	});
	registerAutorunHandlers(deps);
	registerPlaybooksHandlers(deps);
	const readSessionRecords = (): Array<Record<string, unknown>> =>
		(deps.sessionsStore.get('sessions', []) as Array<Record<string, unknown>>).filter(
			(s) => typeof s === 'object' && s !== null
		);
	registerHistoryHandlers({
		safeSend: createSafeSend(() => BrowserWindow.getAllWindows()),
		getMaxEntries: () => deps.settingsStore.get('maxLogBuffer', MAX_ENTRIES_PER_SESSION) as number,
		getSshRemoteById,
		getSessionById: (id: string) => readSessionRecords().find((s) => s.id === id),
		getAllSessions: readSessionRecords,
		getCueHistoryEntries,
		getCueHistoryGroups,
		getCueHistoryGroupRuns,
		getCueHistoryBuckets,
		getCueHistoryFingerprint,
	});
	registerAgentsHandlers({
		getAgentDetector: deps.getAgentDetector,
		getProcessManager: deps.getProcessManager,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
	});
	registerProcessHandlers({
		groupsStore: deps.groupsStore,
		getWebServer: deps.getWebServer,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		getMainWindow: deps.getMainWindow,
		safeSend: createSafeSend(() => BrowserWindow.getAllWindows()),
		sessionsStore: deps.sessionsStore,
	});
	registerPersistenceHandlers({
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		groupsStore: deps.groupsStore,
		getWebServer: deps.getWebServer,
		flushSessionWrites: deps.flushSessionWrites,
	});
	registerSystemHandlers({
		getMainWindow: deps.getMainWindow,
		app: deps.app,
		settingsStore: deps.settingsStore,
	});
	registerClaudeHandlers({
		claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
		getMainWindow: deps.getMainWindow,
	});
	registerGroupChatHandlers({
		getMainWindow: deps.getMainWindow,
		// ProcessManager is structurally compatible with the group chat's IProcessManager interface
		getProcessManager:
			deps.getProcessManager as unknown as GroupChatHandlerDependencies['getProcessManager'],
		getAgentDetector: deps.getAgentDetector,
	});
	registerDebugHandlers({
		getMainWindow: deps.getMainWindow,
		getAgentDetector: deps.getAgentDetector,
		getProcessManager: deps.getProcessManager,
		getWebServer: deps.getWebServer,
		settingsStore: deps.settingsStore,
		sessionsStore: deps.sessionsStore,
		groupsStore: deps.groupsStore,
		// bootstrapStore is optional - not available in HandlerDependencies
	});
	// Register spec-kit handlers (no dependencies needed)
	registerSpeckitHandlers();
	// Register OpenSpec handlers (no dependencies needed)
	registerOpenSpecHandlers();
	// Register BMAD handlers (no dependencies needed)
	registerBmadHandlers();
	registerContextHandlers({
		getMainWindow: deps.getMainWindow,
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
	});
	// Register marketplace handlers
	registerMarketplaceHandlers({
		app: deps.app,
	});
	// Register stats handlers for usage tracking
	registerStatsHandlers({
		settingsStore: deps.settingsStore,
	});
	// Register Cue Stats handlers for the Cue Dashboard aggregation query
	registerCueStatsHandlers({
		settingsStore: deps.settingsStore,
	});
	// Register document graph handlers for file watching
	registerDocumentGraphHandlers({
		getMainWindow: deps.getMainWindow,
		app: deps.app,
	});
	// Register SSH remote handlers
	registerSshRemoteHandlers({
		settingsStore: deps.settingsStore,
	});
	// Register filesystem handlers (no dependencies needed - uses stores directly)
	registerFilesystemHandlers();
	registerParquetHandlers();
	registerSqliteHandlers();
	// Register attachments handlers
	registerAttachmentsHandlers({
		app: deps.app,
	});
	// Register leaderboard handlers
	registerLeaderboardHandlers({
		app: deps.app,
		settingsStore: deps.settingsStore,
	});
	registerNotificationHistoryHandlers();
	// Register notification handlers (OS notifications and TTS). The window
	// registry getter lets a notification click focus the window that owns the
	// completing agent rather than always the primary window (multi-window).
	registerNotificationsHandlers({
		getMainWindow: deps.getMainWindow,
		getWindowRegistry: deps.getWindowRegistry,
	});
	// Register Symphony handlers for token donation / open source contributions
	registerSymphonyHandlers({
		app: deps.app,
		getMainWindow: deps.getMainWindow,
		sessionsStore: deps.sessionsStore,
		settingsStore: deps.settingsStore,
	});
	// Register agent error handlers (error state management)
	registerAgentErrorHandlers();
	// Register tab naming handlers for automatic tab naming
	registerTabNamingHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		settingsStore: deps.settingsStore,
		safeSend: createSafeSend(() => BrowserWindow.getAllWindows()),
	});
	// Register Director's Notes handlers (unified history + synopsis)
	registerDirectorNotesHandlers({
		getProcessManager: deps.getProcessManager,
		getAgentDetector: deps.getAgentDetector,
		agentConfigsStore: deps.agentConfigsStore,
		getMainWindow: deps.getMainWindow,
		getCueHistoryEntries,
		getCueHistoryBuckets,
		getCueHistoryFingerprint,
	});
	// Register Feedback handlers (gh auth + feedback submission)
	registerFeedbackHandlers({
		getProcessManager: deps.getProcessManager,
	});
	// Register Cue Backup handlers (Cue modal Backup tab)
	registerCuePolicyHandlers({
		settingsStore: deps.settingsStore,
	});
	registerCueBackupHandlers({
		sessionsStore: deps.sessionsStore,
	});
	// Cue bundles - export / import pipelines and agents (Export Agent and Import Agent modals)
	registerCueBundleHandlers({
		sessionsStore: deps.sessionsStore,
		getMainWindow: deps.getMainWindow,
	});
	// Register Core Prompts handlers (no dependencies needed)
	registerPromptsHandlers();
	// Register agent Memory handlers (Claude Code per project, Codex per account)
	registerMemoryHandlers();
	// Register tab lifecycle handlers (renderer -> main tab-close notification)
	registerTabsHandlers();
	// Register Context Timeline capture handlers (per-agent turn history backfill)
	registerContextTimelineHandlers();
	// Register AgentRun control-plane handlers (neutral run/campaign ledger)
	registerAgentRunHandlers({
		getProcessManager: deps.getProcessManager,
		settingsStore: deps.settingsStore,
	});
	// Register Coworking handlers (per-agent MCP installer + terminal registry sync)
	registerCoworkingHandlers({
		getMainWindow: deps.getMainWindow,
		settingsStore: deps.settingsStore,
	});
	// Register Browser Session handlers (clear per-partition browsing data)
	registerBrowserSessionHandlers();
	// Register multi-window handlers (windows:* channel surface). The registry
	// and window manager are injected in main/index.ts at app-ready; default to
	// null getters so the handlers compile and report "not initialized" until
	// that wiring lands.
	registerWindowsHandlers({
		getWindowRegistry: deps.getWindowRegistry ?? (() => null),
		getWindowManager: deps.getWindowManager ?? (() => null),
	});
	// Setup logger event forwarding to renderer
	setupLoggerEventForwarding(deps.getMainWindow);
}

/**
 * IPC Handler Registration Module
 *
 * This module consolidates all IPC handler registrations, extracted from the main index.ts
 * to improve code organization and maintainability.
 *
 * Each handler module exports a register function that sets up the relevant ipcMain.handle calls.
 */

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
import { registerAgentModalHandlers } from './agentModals';
import { registerCurtainsHandlers } from './curtains';
import { registerDataviewHandlers, DataviewHandlerDependencies } from './dataview';
import { registerSketchHandlers } from './sketch';
import { registerCrewHandlers, CrewHandlerDependencies } from './crew';
import { registerPromptLinkHandlers } from './promptLinks';
import { registerHostSignInHandlers } from './hostSignIn';
import { registerLeaderboardHandlers, LeaderboardHandlerDependencies } from './leaderboard';
import { registerNotificationHistoryHandlers } from './notification-history';
import { registerNotificationsHandlers } from './notifications';
import { registerSymphonyHandlers, SymphonyHandlerDependencies } from './symphony';
import { registerAgentErrorHandlers } from './agent-error';
import { registerTabNamingHandlers, TabNamingHandlerDependencies } from './tabNaming';
import { registerAiCommandHandlers } from './aiCommand';
import { registerAutoDriveHandlers } from './autoDrive';
import { registerRefusalCheckHandlers } from './refusalCheck';
import { registerDelegationSummaryHandlers } from './delegationSummary';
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
export { registerAgentModalHandlers };
export { registerCurtainsHandlers };
export { registerDataviewHandlers };
export type { DataviewHandlerDependencies };
export { registerSketchHandlers };
export { registerCrewHandlers };
export type { CrewHandlerDependencies };
export { registerPromptLinkHandlers };
export { registerHostSignInHandlers };
export { registerLeaderboardHandlers };
export type { LeaderboardHandlerDependencies };
export { registerNotificationsHandlers, registerNotificationHistoryHandlers };
export { registerSymphonyHandlers };
export { registerAgentErrorHandlers };
export { registerTabNamingHandlers };
export { registerAiCommandHandlers };
export { registerAutoDriveHandlers };
export { registerRefusalCheckHandlers };
export { registerDelegationSummaryHandlers };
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

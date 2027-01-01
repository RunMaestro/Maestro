/**
 * Electron Preload Script
 *
 * This script runs in the renderer process before any web content is loaded.
 * It exposes a safe subset of Electron and Node.js APIs to the renderer via contextBridge.
 *
 * All APIs are organized in modular files within this directory for maintainability.
 */

import { contextBridge } from 'electron';

// Import all factory functions for contextBridge exposure
import {
	createSettingsApi,
	createSessionsApi,
	createGroupsApi,
	createAgentErrorApi,
} from './settings';
import { createContextApi } from './context';
import { createWebApi, createWebserverApi, createRemoteAccessApi, createLiveApi } from './web';
import { createWebLoginApi } from './webLogin';
import { createComputerHistoryApi } from './computerHistory';
import { createFederationApi } from './federation';
import { createMaestroRunApi } from './maestroRun';
import { createHarnessRulesApi } from './harnessRules';
import { createDataviewApi } from './dataview';
import { createSketchApi } from './sketch';
import { createCrewApi } from './crew';
import { createPromptLinksApi } from './promptLinks';
import { createHostSignInApi } from './hostSignIn';
import { createAgentModalsApi } from './agentModals';
import { createCurtainsApi } from './curtains';
import {
	createDialogApi,
	createFontsApi,
	createShellsApi,
	createShellApi,
	createTunnelApi,
	createSyncApi,
	createDevtoolsApi,
	createPowerApi,
	createUpdatesApi,
	createAppApi,
} from './system';
import { createSshRemoteApi } from './sshRemote';
import { createLoggerApi } from './logger';
import { createClaudeApi, createAgentSessionsApi } from './sessions';
import { createTempfileApi, createHistoryApi, createCliApi } from './files';
import { createSpeckitApi, createOpenspecApi, createBmadApi } from './commands';
import { createAutorunApi, createPlaybooksApi, createMarketplaceApi } from './autorun';
import { createDebugApi, createDocumentGraphApi } from './debug';
import { createGroupChatApi } from './groupChat';
import { createCrossAgentApi } from './crossAgent';
import { createStatsApi } from './stats';
import { createCueStatsApi } from './cueStats';
import { createNotificationApi } from './notifications';
import { createLeaderboardApi } from './leaderboard';
import { createAttachmentsApi } from './attachments';
import { createProcessApi } from './process';
import { createGitApi } from './git';
import { createFeedbackApi } from './feedback';
import { createFsApi } from './fs';
import { createParquetApi } from './parquet';
import { createSqliteApi } from './sqlite';
import { createAgentsApi } from './agents';
import { createSymphonyApi } from './symphony';
import { createTabNamingApi } from './tabNaming';
import { createTabsApi } from './tabs';
import { createJourneyApi } from './journey';
import { createAiCommandApi } from './aiCommand';
import { createAutoDriveApi } from './autoDrive';
import { createRefusalCheckApi } from './refusalCheck';
import { createDelegationSummaryApi } from './delegationSummary';
import { createSideQuestionApi } from './sideQuestion';
import { createDirectorNotesApi } from './directorNotes';
import { createCueApi } from './cue';
import { createCuePolicyApi, createCueSusFactorApi } from './cuePolicy';
import { createCueBackupApi } from './cueBackup';
import { createCueBundleApi } from './cueBundle';
import { createPianolaApi } from './pianola';
import { createPluginsApi } from './plugins';
import { createWakatimeApi } from './wakatime';
import { createMaestroCliApi } from './maestroCli';
import { createPromptsApi } from './prompts';
import { createMemoryApi } from './memory';
import { createContextTimelineApi } from './contextTimeline';
import { createAgentRunApi } from './agentRun';
import { createCoworkingApi } from './coworking';
import { createBrowserSessionApi } from './browserSession';
import { createDevServerApi } from './devServer';
import { createSelfImproveApi } from './selfImprove';
import { createWindowsApi } from './windows';
import { createImagesApi } from './images';
import { createVoiceApi } from './acappella';
import { createVoiceAudioHostApi } from './acappellaAudio';
import { createLocalModelsApi } from './localModels';
import { createCotExportApi } from './cotExport';
import { createQuickChatApi } from './quickChat';
import { createFloatingWidgetsApi } from './floatingWidgets';
import { createTerminalScrollbackApi } from './terminalScrollback';
import { createCodexVisualizationApi } from './codexVisualization';
import { createOmpWorkbenchApi } from './ompWorkbench';
import { MAESTRO_CLI_PATH_ARG_PREFIX } from '../../shared/maestro-cli';

/**
 * The real on-disk maestro-cli.js path, handed in by the main process via an
 * additionalArguments flag (a sandboxed preload can't resolve it from fs).
 * Exposed as `window.maestro.maestroCliPath` so the shared template resolver
 * can point `{{MAESTRO_CLI_PATH}}` at a file that actually exists (dev vs
 * packaged). Null when the main process couldn't find a bundled CLI.
 */
const resolvedMaestroCliPath: string | null =
	process.argv
		.find((a) => a.startsWith(MAESTRO_CLI_PATH_ARG_PREFIX))
		?.slice(MAESTRO_CLI_PATH_ARG_PREFIX.length) ?? null;

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
export function createMaestroApi() {
	return {
		// Settings API
		settings: createSettingsApi(),

		// Sessions persistence API
		sessions: createSessionsApi(),

		// Groups persistence API
		groups: createGroupsApi(),

		// Process/Session API
		process: createProcessApi(),
		feedback: createFeedbackApi(),

		// Agent Error Handling API
		agentError: createAgentErrorApi(),

		// Context Merge API
		context: createContextApi(),

		// Web interface API
		web: createWebApi(),

		// Git API
		git: createGitApi(),

		// File System API
		fs: createFsApi(),
		parquet: createParquetApi(),
		sqlite: createSqliteApi(),

		// Web Server API
		webserver: createWebserverApi(),
		// Remote Desktop Access controls (desktop only)
		remoteAccess: createRemoteAccessApi(),

		// Live Session API
		live: createLiveApi(),

		// Web Login API (accounts for the web interface - desktop-only)
		webLogin: createWebLoginApi(),

		// Computer History API (desktop-only; the web bridge refuses these channels)
		computerHistory: createComputerHistoryApi(),

		// Federation peer mirror API (desktop-only; read-only mirror of Federation peers)
		federation: createFederationApi(),

		// MaestroRun API (macOS launcher install + Full Disk Access walkthrough)
		maestroRun: createMaestroRunApi(),
		// Harness rules (signed Claude TUI dialog fixes from runmaestro.ai)
		harnessRules: createHarnessRulesApi(),

		// Dataview API (DQL queries, index status and rebuild, change push)
		dataview: createDataviewApi(),

		// Sketch Book API (sketch store; desktop-only, gated on the sketchBook Encore Feature)
		sketch: createSketchApi(),

		// Maestro Crew API (first-party Encore plugin: live UML, dossiers, highlights, banter, setup)
		crew: createCrewApi(),

		// Prompt Links API (maestro://run/<token> - desktop-only)
		promptLinks: createPromptLinksApi(),

		// Sign in Everywhere: provider logins on SSH hosts
		hostSignIn: createHostSignInApi(),

		// Agent modals (reports and forms an agent opens with `maestro-cli modal`)
		agentModals: createAgentModalsApi(),

		// Curtains (one closed/open flag shared by every window and the CLI)
		curtains: createCurtainsApi(),

		// Agent API
		agents: createAgentsApi(),

		// Dialog API
		dialog: createDialogApi(),

		// Font API
		fonts: createFontsApi(),

		// Shells API (terminal shells)
		shells: createShellsApi(),

		// Shell API
		shell: createShellApi(),

		// Tunnel API (Cloudflare)
		tunnel: createTunnelApi(),

		// SSH Remote API
		sshRemote: createSshRemoteApi(),

		// Sync API
		sync: createSyncApi(),

		// DevTools API
		devtools: createDevtoolsApi(),

		// Power Management API
		power: createPowerApi(),

		// Updates API
		updates: createUpdatesApi(),

		// Logger API
		logger: createLoggerApi(),

		// Claude Code sessions API (DEPRECATED)
		claude: createClaudeApi(),

		// Agent Sessions API (preferred)
		agentSessions: createAgentSessionsApi(),

		// Temp file API
		tempfile: createTempfileApi(),

		// History API
		history: createHistoryApi(),

		// CLI activity API
		cli: createCliApi(),

		// Spec Kit API
		speckit: createSpeckitApi(),

		// OpenSpec API
		openspec: createOpenspecApi(),

		// BMAD API
		bmad: createBmadApi(),

		// Notification API
		notification: createNotificationApi(),

		// Attachments API
		attachments: createAttachmentsApi(),

		// Auto Run API
		autorun: createAutorunApi(),

		// Playbooks API
		playbooks: createPlaybooksApi(),

		// Marketplace API
		marketplace: createMarketplaceApi(),

		// Debug Package API
		debug: createDebugApi(),

		// Document Graph API
		documentGraph: createDocumentGraphApi(),

		// Group Chat API
		groupChat: createGroupChatApi(),

		// Cross-Agent Dispatch API (@mentions)
		crossAgent: createCrossAgentApi(),

		// App lifecycle API
		app: createAppApi(),

		// Synchronous platform string - process.platform never changes at runtime
		platform: process.platform,

		// Resolved on-disk maestro-cli.js path (dev vs packaged), or null. Used by
		// the shared template resolver for `{{MAESTRO_CLI_PATH}}`.
		maestroCliPath: resolvedMaestroCliPath,

		// Stats API
		stats: createStatsApi(),

		// Cue Stats API (Cue Dashboard aggregation query)
		cueStats: createCueStatsApi(),

		// Leaderboard API
		leaderboard: createLeaderboardApi(),

		// Symphony API (token donations / open source contributions)
		symphony: createSymphonyApi(),

		// Tab Naming API (automatic tab name generation)
		tabNaming: createTabNamingApi(),

		// Tab lifecycle API (renderer -> main tab-close notification)
		tabs: createTabsApi(),
		// User Journey API (per-agent log of user actions inside Maestro)
		journey: createJourneyApi(),
		// AI Command API (plain-English request -> one shell command line)
		aiCommand: createAiCommandApi(),

		// Auto Drive API - what to do about a turn that just ended
		autoDrive: createAutoDriveApi(),
		// Refusal check API - whether a finished turn declined a step
		refusalCheck: createRefusalCheckApi(),
		// Delegation summary API - the card that closes a chat's hand-offs
		delegationSummary: createDelegationSummaryApi(),
		// Side question API (`/btw`: ask about a tab without writing to it)
		sideQuestion: createSideQuestionApi(),

		// Director's Notes API (unified history + synopsis)
		directorNotes: createDirectorNotesApi(),

		// Cue API (event-driven automation)
		cue: createCueApi(),

		// Cue Policy & SusFactor quarantine APIs
		cuePolicy: createCuePolicyApi(),
		cueSusFactor: createCueSusFactorApi(),

		// Cue Backup API (Cue modal Backup tab - snapshot/restore cue.yaml + prompts)
		cueBackup: createCueBackupApi(),

		// Cue Bundle API (Export Agent and Import Agent modals - export / import pipelines and agents)
		cueBundle: createCueBundleApi(),

		// Pianola API (autonomous manager: rules + decision log)
		pianola: createPianolaApi(),

		// Plugins API (community plugin subsystem: list/toggle/install/uninstall)
		plugins: createPluginsApi(),

		// WakaTime API (CLI check, API key validation)
		wakatime: createWakatimeApi(),

		// Maestro CLI API (status + install/update)
		maestroCli: createMaestroCliApi(),
		// Core Prompts API (view, edit, reset system prompts)
		prompts: createPromptsApi(),
		// Agent memory API (Memory Viewer: Claude Code per project, Codex per account)
		memory: createMemoryApi(),
		// Context Timeline capture log (backfills the per-agent turn history)
		contextTimeline: createContextTimelineApi(),
		// AgentRun control-plane API (neutral run/campaign ledger)
		agentRun: createAgentRunApi(),
		// Coworking API (per-agent MCP installer + terminal registry sync)
		coworking: createCoworkingApi(),
		// Dev Server API (auto-detect/start/restart local dev sites)
		devServer: createDevServerApi(),
		// Recursive Self-Improvement Loop API
		selfImprove: createSelfImproveApi(),
		// Browser Session API (clear per-partition browsing data)
		browserSession: createBrowserSessionApi(),

		// Multi-window API (window.maestro.windows.* - enumerate/create/move windows)
		windows: createWindowsApi(),

		// Session Images API (resolve maestro-image:// refs back to data URLs)
		images: createImagesApi(),

		// A Cappella Voice API (headless voice session in main; this is one client)
		voice: createVoiceApi(),

		// A Cappella audio host control link (only the hidden audio window uses it)
		voiceAudioHost: createVoiceAudioHostApi(),

		// Local Models API (core model + native runtime manager; ungated, voice is one consumer)
		localModels: createLocalModelsApi(),

		// Chain of thought export (desktop-only; the handlers refuse every other sender)
		cotExport: createCotExportApi(),
		// Quick Chat API (hotkey-summoned floating chat window + its engine)
		quickChat: createQuickChatApi(),
		// Floating widgets (desktop-level widget windows + their state relay)
		floatingWidgets: createFloatingWidgetsApi(),
		// Codex `visualize` content references rendered inline
		codexVisualization: createCodexVisualizationApi(),
		// Terminal scrollback persistence (restored on app restart)
		terminalScrollback: createTerminalScrollbackApi(),
		// OMP Workbench (first-party experimental Encore plugin)
		ompWorkbench: createOmpWorkbenchApi(),
	};
}

export type PreloadMaestroApi = ReturnType<typeof createMaestroApi>;

contextBridge.exposeInMainWorld('maestro', createMaestroApi());

// Re-export factory functions for external consumers (e.g., tests)
export {
	// Settings and persistence
	createSettingsApi,
	createSessionsApi,
	createGroupsApi,
	createAgentErrorApi,
	// Context
	createContextApi,
	// Web interface
	createWebApi,
	createWebserverApi,
	createRemoteAccessApi,
	createLiveApi,
	// Web Login accounts
	createWebLoginApi,
	// Computer History
	createComputerHistoryApi,
	// Federation peer mirror
	createFederationApi,
	createMaestroRunApi,
	createHarnessRulesApi,
	// Dataview
	createDataviewApi,
	// Sketch Book
	createSketchApi,
	// Maestro Crew
	createCrewApi,
	// Prompt Links
	createPromptLinksApi,
	createHostSignInApi,
	// Agent modals
	createAgentModalsApi,
	// Curtains
	createCurtainsApi,
	// System utilities
	createDialogApi,
	createFontsApi,
	createShellsApi,
	createShellApi,
	createTunnelApi,
	createSyncApi,
	createDevtoolsApi,
	createPowerApi,
	createUpdatesApi,
	createAppApi,
	// SSH Remote
	createSshRemoteApi,
	// Logger
	createLoggerApi,
	// Sessions
	createClaudeApi,
	createAgentSessionsApi,
	// Files
	createTempfileApi,
	createHistoryApi,
	createCliApi,
	// Commands
	createSpeckitApi,
	createOpenspecApi,
	createBmadApi,
	// Auto Run
	createAutorunApi,
	createPlaybooksApi,
	createMarketplaceApi,
	// Debug
	createDebugApi,
	createDocumentGraphApi,
	// Group Chat
	createGroupChatApi,
	// Cross-Agent Dispatch (@mentions)
	createCrossAgentApi,
	// Stats
	createStatsApi,
	// Cue Stats (Phase 03 aggregation query)
	createCueStatsApi,
	// Notifications
	createNotificationApi,
	// Leaderboard
	createLeaderboardApi,
	// Attachments
	createAttachmentsApi,
	// Process
	createProcessApi,
	// Feedback
	createFeedbackApi,
	// Git
	createGitApi,
	// Filesystem
	createFsApi,
	createParquetApi,
	createSqliteApi,
	// Agents
	createAgentsApi,
	// Symphony
	createSymphonyApi,
	// Tab Naming
	createTabNamingApi,
	// Director's Notes
	createDirectorNotesApi,
	// Cue
	createCueApi,
	createCuePolicyApi,
	createCueSusFactorApi,
	// Cue Backup
	createCueBackupApi,
	// Cue Bundles
	createCueBundleApi,
	// Pianola
	createPianolaApi,
	// Plugins
	createPluginsApi,
	// WakaTime
	createWakatimeApi,
	// Maestro CLI
	createMaestroCliApi,
	// Core Prompts
	createPromptsApi,
	// Memory Viewer
	createMemoryApi,
	// User Journey
	createJourneyApi,
	// AgentRun
	createAgentRunApi,
	// Coworking
	createCoworkingApi,
	// Browser Session
	createBrowserSessionApi,
	// Multi-window
	createWindowsApi,
	// Session Images
	createImagesApi,
	// A Cappella Voice
	createVoiceApi,
	createVoiceAudioHostApi,
	// Local Models
	createLocalModelsApi,
	// Chain of thought export
	createCotExportApi,
	// Quick Chat
	createQuickChatApi,
	// Floating widgets
	createFloatingWidgetsApi,
	// Codex visualizations
	createCodexVisualizationApi,
};

// Re-export types for TypeScript consumers
export type {
	// From settings
	SettingsApi,
	SessionsApi,
	GroupsApi,
	AgentErrorApi,
} from './settings';
export type {
	// From context
	ContextApi,
	StoredMessage,
	StoredSessionResponse,
} from './context';
export type {
	// From web
	WebApi,
	WebserverApi,
	LiveApi,
	AutoRunState,
	AiTabState,
} from './web';
export type {
	// From system
	DialogApi,
	FontsApi,
	ShellsApi,
	ShellApi,
	TunnelApi,
	SyncApi,
	DevtoolsApi,
	PowerApi,
	UpdatesApi,
	AppApi,
	ShellInfo,
	UpdateStatus,
} from './system';
export type { ParsedDeepLink } from '../../shared/types';
export type {
	// From sshRemote
	SshRemoteApi,
	SshRemoteConfig,
	SshConfigHost,
} from './sshRemote';
export type {
	// From logger
	LoggerApi,
} from './logger';
export type {
	// From sessions
	ClaudeApi,
	AgentSessionsApi,
	NamedSessionEntry,
	NamedSessionEntryWithAgent,
	GlobalStatsUpdate,
} from './sessions';
export type {
	// From files
	TempfileApi,
	HistoryApi,
	CliApi,
	HistoryEntry,
} from './files';
export type {
	// From commands
	SpeckitApi,
	OpenspecApi,
	CommandMetadata,
	CommandDefinition,
} from './commands';
export type {
	// From autorun
	AutorunApi,
	PlaybooksApi,
	MarketplaceApi,
	Playbook,
	PlaybookDocument,
	WorktreeSettings,
} from './autorun';
export type {
	// From debug
	DebugApi,
	DocumentGraphApi,
	DebugPackageOptions,
	DocumentGraphChange,
} from './debug';
export type {
	// From groupChat
	GroupChatApi,
	ModeratorConfig,
	Participant,
	ChatMessage,
	GroupChatHistoryEntry,
	ModeratorUsage,
} from './groupChat';
export type {
	// From stats
	StatsApi,
	QueryEvent,
	AutoRunSession,
	AutoRunTask,
	SessionCreatedEvent,
	StatsAggregation,
} from './stats';
export type {
	// From cueStats (Phase 03)
	CueStatsApi,
	CueStatsAggregation,
	CueStatsTimeRange,
} from './cueStats';
export type {
	// From notifications
	NotificationApi,
	NotificationShowResponse,
	NotificationCommandResponse,
} from './notifications';
export type {
	// From leaderboard
	LeaderboardApi,
	LeaderboardSubmitData,
	LeaderboardSubmitResponse,
	AuthStatusResponse,
	ResendConfirmationResponse,
	LeaderboardEntry,
	LongestRunEntry,
	LeaderboardGetResponse,
	LongestRunsGetResponse,
	LeaderboardSyncResponse,
} from './leaderboard';
export type {
	// From attachments
	AttachmentsApi,
	AttachmentResponse,
	AttachmentLoadResponse,
	AttachmentListResponse,
	AttachmentPathResponse,
} from './attachments';
export type {
	// From feedback
	FeedbackApi,
	FeedbackAuthResponse,
	FeedbackSubmitResponse,
} from './feedback';
export type {
	// From process
	ProcessApi,
	ProcessConfig,
	ProcessSpawnResponse,
	RunCommandConfig,
	ActiveProcess,
	UsageStats,
	AgentError,
	ToolExecutionEvent,
	SshRemoteInfo,
} from './process';
export type {
	// From git
	GitApi,
	WorktreeInfo,
	WorktreeEntry,
	GitSubdirEntry,
	GitLogEntry,
	WorktreeDiscoveredData,
} from './git';
export type {
	// From fs
	FsApi,
	DirectoryEntry,
	FileStat,
	DirectorySizeInfo,
	ItemCountInfo,
} from './fs';
export type {
	// From agents
	AgentsApi,
	AgentCapabilities,
	AgentConfig,
	AgentRefreshResult,
} from './agents';
export type {
	// From symphony
	SymphonyApi,
	SymphonyRegistry,
	SymphonyRepository,
	SymphonyIssue,
	DocumentReference,
	ClaimedByPR,
	ActiveContribution,
	CompletedContribution,
	ContributorStats,
	ContributionProgress,
	ContributionTokenUsage,
	SymphonyState,
	GetRegistryResponse,
	GetIssuesResponse,
	GetStateResponse,
	StartContributionParams,
	StartContributionResponse,
	CreateDraftPRResponse,
	CompleteContributionResponse,
} from './symphony';
export type {
	// From tabNaming
	TabNamingApi,
	TabNamingConfig,
} from './tabNaming';
export type {
	// From tabs
	TabsApi,
} from './tabs';
export type {
	// From journey
	JourneyApi,
	JourneyReadOptions,
} from './journey';
export type {
	// From aiCommand
	AiCommandApi,
	AiCommandSuggestRequest,
	AiCommandSuggestResult,
} from './aiCommand';
export type {
	// From autoDrive
	AutoDriveApi,
	AutoDriveEvaluateRequest,
} from './autoDrive';
export type {
	// From refusalCheck
	RefusalCheckApi,
	RefusalCheckEvaluateRequest,
} from './refusalCheck';
export type {
	// From delegationSummary
	DelegationSummaryApi,
	DelegationSummaryWriteRequest,
} from './delegationSummary';
export type {
	// From sideQuestion
	SideQuestionApi,
	SideQuestionRequest,
	SideQuestionResult,
} from './sideQuestion';
export type {
	// From directorNotes
	DirectorNotesApi,
	UnifiedHistoryOptions,
	UnifiedHistoryEntry,
	SynopsisOptions,
	SynopsisResult,
	SynopsisStats,
} from './directorNotes';
export type {
	// From cue
	CueApi,
	CueRunResult,
	CueSessionStatus,
	CueEvent,
	CueEventType,
	CueRunStatus,
} from './cue';
export type {
	// From cuePolicy
	CuePolicyApi,
	CueSusFactorApi,
	CuePolicyGrantRequest,
	CuePolicyApproveEscalationInput,
	CuePolicyAbortEscalationInput,
	CueSusFactorAllowRequest,
	CueSusFactorDismissRequest,
	CueEscalationResolvedEvent,
} from './cuePolicy';
export type {
	// From pianola
	PianolaApi,
} from './pianola';
export type {
	// From wakatime
	WakatimeApi,
} from './wakatime';
export type {
	// From maestroCli
	MaestroCliApi,
} from './maestroCli';
export type {
	// From prompts
	PromptsApi,
	CorePromptData,
} from './prompts';

export type {
	// From agentRun
	AgentRunApi,
	AgentRunListOptions,
	AgentRunListResponse,
	AgentRunRecordResponse,
	AgentRunShowResponse,
	AgentRunEventsResponse,
	AgentRunEventRecordResponse,
	CampaignListOptions,
	CampaignListResponse,
	CampaignRecordResponse,
	CampaignShowResponse,
} from './agentRun';
export type {
	// From coworking
	CoworkingApi,
	CoworkingTerminalEntry,
	CoworkingTerminalRecord,
	CoworkingInstallStatus,
} from './coworking';
export type {
	// From browserSession
	BrowserSessionApi,
} from './browserSession';
export type {
	// From windows
	WindowsApi,
	WindowBounds,
} from './windows';
export type {
	// From images
	ImagesApi,
} from './images';
export type {
	// From acappella
	VoiceApi,
} from './acappella';
export type {
	// From acappellaAudio
	VoiceAudioHostApi,
} from './acappellaAudio';
export type {
	// From localModels
	LocalModelsApi,
} from './localModels';
export type {
	// From cotExport
	CotExportApi,
} from './cotExport';
export type {
	// From codexVisualization
	CodexVisualizationApi,
} from './codexVisualization';
export type {
	// From crew
	CrewApi,
} from './crew';
export type {
	// From terminalScrollback
	TerminalScrollbackApi,
} from './terminalScrollback';
export type {
	// From ompWorkbench
	OmpWorkbenchApi,
} from './ompWorkbench';

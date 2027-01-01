/**
 * Store type definitions
 *
 * Centralized type definitions for all electron-store instances.
 * These types are used across the main process for type-safe store access.
 */

import type { SshRemoteConfig, Group } from '../../shared/types';
import type { AgentCapabilitiesSnapshotMap } from '../../shared/agentCapabilities';
import type { MultiWindowState } from '../../shared/window-types';
import type { LocalModelEndpoint } from '../../shared/local-models/endpoints';
import type { TokenProxyMode } from '../../shared/local-models/token-proxy';
import type { LocalModelAssignments } from '../../shared/local-models/tasks';
import type { ModelMap } from '../../shared/local-models/model-map';
import type { DeclinedStepMode, RefusalContextMode } from '../../shared/refusalSideStep';
import type { HarnessTierDefaults } from '../../shared/modelTiers';
import type { SpokenNoticeMode } from '../../shared/spokenNotices';
import type { QuickChatSettings, QuickChatWindowBounds } from '../../shared/quickChat';
import type { FloatingWidgetBounds, FloatingWidgetId } from '../../shared/floatingWidgets';
import type { ThroughputGaugeSettings } from '../../shared/throughputGauge';
import type { OmpWorkbenchSettings } from '../../shared/ompWorkbench';
import type { MessagePin } from '../../shared/messagePins';
import type { NamedTunnelConfig } from '../../shared/liveMode';
import type { WebHttpsConfig } from '../../shared/webHttps';

// ============================================================================
// Stored Session Type (minimal interface for main process storage)
// ============================================================================

/**
 * Minimal session interface for main process storage.
 * The full Session type is defined in renderer/types/index.ts and has 60+ fields.
 * This interface captures the required fields that the main process needs to understand,
 * while allowing additional properties via index signature for forward compatibility.
 *
 * Note: We use `any` for the index signature instead of `unknown` to maintain
 * backward compatibility with existing code that accesses dynamic session properties.
 */
export interface StoredSession {
	id: string;
	groupId?: string;
	name: string;
	toolType: string;
	cwd: string;
	projectRoot: string;
	[key: string]: any; // Allow additional renderer-specific fields
}

// ============================================================================
// Bootstrap Store (local-only, determines sync path)
// ============================================================================

export interface BootstrapSettings {
	customSyncPath?: string;
	/** Stable identity for this local host, deliberately excluded from synchronized settings. */
	maestroRemoteInstanceId?: string;
	iCloudSyncEnabled?: boolean; // Legacy - kept for backwards compatibility during migration
	// Remote Control (the Cloudflare tunnel) was on when Maestro last ran on THIS
	// machine. Kept here, never in the synced settings: a shared Storage Location
	// must not open a public tunnel on a machine where no one turned it on.
	remoteControlWasOn?: boolean;
	// The user's own Cloudflare tunnel for Remote Control (fixed hostname). Kept
	// here for the same reason, and because the token is a secret and one tunnel
	// run from two machines would split its traffic between them.
	remoteControlNamedTunnel?: NamedTunnelConfig | null;
	// HTTPS for the web interface on this machine: it opens a port here, and the
	// certificate behind it is this machine's own.
	webInterfaceHttps?: WebHttpsConfig;
}

// ============================================================================
// Settings Store
// ============================================================================

export interface MaestroSettings {
	relayArchiveHours: number;
	activeThemeId: string;
	shortcuts: Record<string, any>;
	fontSize: number;
	fontFamily: string;
	terminalFontFamily: string;
	chatFontFamily: string;
	filePreviewFontFamily: string;
	fileEditorFontFamily: string;
	documentGraphFontFamily: string;
	chatFontSize: number;
	terminalFontSize: number;
	filePreviewFontSize: number;
	fileEditorFontSize: number;
	documentGraphFontSize: number;
	headingTypography: Record<string, { fontFamily: string; fontSize: number }>;
	fontZoom: number;
	typographySnapshot: unknown;
	typographyPromptSeen: boolean;
	themePromptSeen: boolean;
	updatesPromptSeen: boolean;
	agentPowersPromptSeen: boolean;
	// Set once, on the first boot where `installationId` already existed (i.e.
	// this is not the very first launch of this install ever). Distinguishes a
	// returning user who has deleted every agent from a genuinely new one, since
	// `sessions.length > 0` alone reads the former as new. See
	// useAppInitialization.ts's first-run series gate.
	hasPriorInstallation: boolean;
	customFonts: string[];
	mediaPlaybackRate: number;
	/**
	 * Floating player position plus its per-kind widths. Shape is owned by the
	 * renderer (`PersistedMediaFloat`); the main process only stores it.
	 */
	mediaPlayerFloatRect: unknown;
	/**
	 * Play queue, loaded item, and remembered positions. Shape is owned by the
	 * renderer (`PersistedMediaQueue`); the main process only stores it.
	 */
	mediaPlayerQueue: unknown;
	/** Provider profile key of the account that last carried a Send Feedback chat. */
	feedbackAccountKey: string | null;
	logLevel: 'debug' | 'info' | 'warn' | 'error';
	defaultShell: string;
	// Web interface authentication
	webAuthEnabled: boolean;
	webAuthToken: string | null;
	// Persistent web link (reuse token across restarts)
	persistentWebLink: boolean;
	// Persistent web link restart memory: Live Mode was on, and the port it held
	webInterfaceWasLive: boolean;
	webInterfaceLastPort: number | null;
	// Turn on the full web interface automatically when Maestro starts
	webInterfaceAutoStart: boolean;
	// Web interface custom port
	webInterfaceUseCustomPort: boolean;
	webInterfaceCustomPort: number;
	// SSH remote execution
	sshRemotes: SshRemoteConfig[];
	defaultSshRemoteId: string | null;
	// SSH Remote file indexing ignore patterns (glob patterns)
	sshRemoteIgnorePatterns: string[];
	// Whether to honor .gitignore files on remote hosts
	sshRemoteHonorGitignore: boolean;
	// Federation: move SSH agents onto their remote's host automatically
	federationAutoMove: boolean;
	/** Off: every hosted agent works as its SSH agent from this machine (`HOSTED_AGENTS_SETTING`). */
	federationHostedAgents: boolean;
	// Unique installation identifier (generated once on first run)
	installationId: string | null;
	// WakaTime integration
	wakatimeEnabled: boolean;
	wakatimeApiKey: string;
	wakatimeDetailedTracking: boolean;
	// Standalone hands-on time tracker (migrated from globalStats.totalActiveTimeMs)
	totalActiveTimeMs: number;
	// Highest delegation milestone ever unlocked (0 | 25 | 50 | 75 | 100).
	// A high-water mark, not the live score - see src/shared/delegation.ts.
	delegationMilestone: number;
	// Cost of history before Maestro tracked it, added to the lifetime total (About, stats-lifetime).
	lifetimeCostAdjustmentUsd: number;
	// Last prompt edited in Settings → Maestro Prompts (restored on reopen)
	lastSelectedPromptId: string | null;
	// Last choices in the Start Performance Profiling dialog (null until first used)
	profilingStartChoice: import('../../shared/profilingOptions').ProfilingStartChoice | null;
	// Spell check in input areas
	spellCheck: boolean;
	// Record the User Journey (src/main/user-journey-manager.ts). Off stops recording.
	userJourneyEnabled: boolean;
	// Ask before quitting or closing the main window while agents are working
	confirmQuitWhileBusy: boolean;
	// Usage Dashboard provider quota auto-refresh cadence, keyed by provider id
	// ('claude-code' | 'codex'); value is the interval in ms (0 = off). Read by
	// the main-process background scheduler (usage-refresh-scheduler.ts).
	usageRefreshIntervals: Record<string, number>;
	/** Add a supervised Pianola watch for each newly created top-level agent. */
	pianolaAutoWatchNewAgents: boolean;
	/**
	 * Peer consults and delegations one user message may spend, counted across
	 * the whole chain (0 = off). Read by main and the CLI at every consult. See
	 * src/shared/consultBudget.ts.
	 */
	maxConsultationsPerTurn: number;
	pianolaAutoFixEnabled: boolean;
	/** The judge may answer questions no rule fits, from a saved decision profile. */
	pianolaJudgeAnswers: boolean;
	/** Minimum independent matching human samples for a proposal; default three. */
	pianolaLearningMinSamples?: number;
	/** Owner binding for learning; absent defaults to verified native desktop ownership. */
	pianolaLearningIdentity?: {
		desktopIsOwner?: boolean;
		ownerWebUserId?: string;
		/** Legacy fields are read without migration. */
		desktopOwnerIsChris?: boolean;
		chrisWebUserId?: string;
	};
	// System-wide hotkey to summon the Maestro window (key array, e.g. ['Meta','Shift','M']).
	// Empty array disables it. Stored in the same format as `shortcuts` so the UI can reuse
	// the existing capture helpers; converted to an Electron Accelerator at registration time.
	globalShowHotkey: string[];
	// Quick Chat (Encore Feature): its own system-wide hotkey, target agent, and
	// ephemeral/persistent defaults. See src/shared/quickChat.ts.
	quickChatSettings: QuickChatSettings;
	// Throughput Gauge (Encore Feature): scope, metric, layout, style, and rate
	// window. See src/shared/throughputGauge.ts.
	throughputGaugeSettings: ThroughputGaugeSettings;
	// A chat message the model refused is deleted and asked again on the Model Map's
	// Refusal model. See src/shared/refusalSideStep.ts.
	refusalSideStepEnabled: boolean;
	refusalSideStepContext: RefusalContextMode;
	refusalDeclinedStep: DeclinedStepMode;
	// Model Map: the Agent and Housekeeping models System Two tasks point at, and
	// the Refusal model.
	// Null until first saved; `readModelMap()` then builds it from the old
	// `utilitySource` / `utilityAgentId` / `utilityModelId` keys, which nothing
	// writes any more.
	modelMap: ModelMap | null;
	// OMP Workbench (Encore Feature): granular toggles for warm OMP RPC, lean wrapper,
	// power status bar, editable todos, delete path guards, and large transcript streaming.
	ompWorkbenchSettings: OmpWorkbenchSettings;
	// The Primary Agent (#2050): default receiver of the user's input when a
	// feature has no agent of its own. Null = none. See src/shared/primaryAgent.ts.
	primaryAgentId: string | null;
	// Days of Maestro Cue run history kept in cue.db. Read by the Cue engine's
	// prune pass at startup; declared explicitly (rather than left to the index
	// signature) so main-process readers get `number` instead of `any`.
	cueHistoryRetentionDays: number;
	// Hold Cue agent work on battery. Read by the engine on every event.
	cueSaveBattery: boolean;
	// Ask System One about a local prompt-injection hit before Cue stops the run.
	// Read on every hit: the flagged text goes to that engine.
	cueInjectionSecondOpinion: boolean;
	// Collapse repeated Cue runs in the History panel into one row per trigger.
	// Declared explicitly for the same reason as the retention days above.
	groupCueEntries: boolean;
	// Local Models endpoints (Ollama, LM Studio, OpenAI-compatible servers the
	// user runs). API keys are referenced by env-var name, never stored here.
	localModelEndpoints: LocalModelEndpoint[];
	defaultTokenProxyMode: TokenProxyMode;
	tokenProxyDefaultApplied: TokenProxyMode | null;
	// The token proxy's holdout test (shared/local-models/token-proxy-holdout.ts)
	tokenProxyHoldout: boolean;
	// Where Local Models downloads model files from (a mirror of Hugging Face
	// for networks that block it). See shared/local-models/download-base.ts.
	localModelsDownloadBase: string;
	// Which source each Local Models task runs on. Sparse: a task with no entry
	// uses its registry default. See shared/local-models/tasks.ts.
	localModelAssignments: LocalModelAssignments;
	// Where each harness launches a model tier (low, medium, high) for an agent
	// that does not set the tier itself. Sparse: an absent tier uses the
	// built-in table. See resolveTierTarget in shared/modelTiers.ts.
	harnessTierDefaults: HarnessTierDefaults;
	// Include Cue runs in the semantic index. Declared explicitly because the
	// main process reads it (local-models/semantic-index-startup.ts).
	semanticIndexCue: boolean;
	// Hold background local model work while on battery (local-models/battery-hold.ts).
	localModelsHoldOnBattery: boolean;
	// When a finished turn is spoken about (off, unfocused, always). Declared
	// explicitly because the main process reads it (local-models/spoken-notices.ts).
	spokenNotices: SpokenNoticeMode;
	// Active host-level Cue boundary preset ('strict' | 'balanced' | 'power-user' | 'custom').
	cueBoundaryPreset?: import('../../shared/cue/policy-contracts').CueBoundaryPreset;
	// Share browser cookies/logins across agents by default (opt-out in Settings -> Browser)
	shareBrowserSession: boolean;
	// Recursive Self-Improvement Loop (Auto-Optimize) mode and refinement cap
	selfImproveMode: import('../../shared/selfImprove').SelfImproveMode;
	selfImproveMaxRefinements: number;
	// Base folder where new agents auto-create their workspace directory (default ~/Maestro).
	defaultWorkingFolder: string;
	// Last agent provider id selected when creating a new agent.
	lastUsedAgentId: string | null;
	// Last model id chosen per agent provider when creating a new agent.
	lastUsedAgentModel: Record<string, string>;
	// Allow dynamic settings keys (electron-store is a key-value store
	// with many settings not explicitly declared above)
	[key: string]: any;
}

// ============================================================================
// Sessions Store
// ============================================================================

export interface SessionsData {
	sessions: StoredSession[];
	activeSessionId?: string;
}

// ============================================================================
// Groups Store
// ============================================================================

export interface GroupsData {
	groups: Group[];
}

// ============================================================================
// Agent Configs Store
// ============================================================================

export interface AgentConfigsData {
	configs: Record<string, Record<string, any>>; // agentId -> config key-value pairs
}

// ============================================================================
// Agent Capabilities Store (per-device snapshot of detected agent state)
// ============================================================================

export interface AgentCapabilitiesData {
	/** Map of snapshot key -> snapshot. Key is `agentId` or `agentId:remoteUuid`. */
	snapshots: AgentCapabilitiesSnapshotMap;
}

// ============================================================================
// Window State Store (local-only, per-device)
// ============================================================================

export interface WindowState {
	x?: number;
	y?: number;
	width: number;
	height: number;
	isMaximized: boolean;
	isFullScreen: boolean;
	/**
	 * Multi-window persistence (see `MultiWindowState` in
	 * `src/shared/window-types.ts`). Backfilled once by the migration in
	 * `instances.ts` from the legacy flat fields above. During this phase the
	 * flat `x/y/width/height/isMaximized/isFullScreen` fields remain the
	 * single-window source of truth read by `window-manager.ts`; this field
	 * becomes the source of truth once windows are created through the registry.
	 */
	multiWindow?: MultiWindowState;
	/** Where the user left the Quick Chat window (see `QuickChatWindowBounds`). */
	quickChat?: QuickChatWindowBounds;
	/** Where the user left each floating widget window (see `FloatingWidgetBounds`). */
	floatingWidgets?: Partial<Record<FloatingWidgetId, FloatingWidgetBounds>>;
}

// ============================================================================
// Claude Session Origins Store
// ============================================================================

export type ClaudeSessionOrigin = 'user' | 'auto' | 'relay';

export interface ClaudeSessionOriginInfo {
	origin: ClaudeSessionOrigin;
	sessionName?: string; // User-defined session name from Maestro
	starred?: boolean; // Whether the session is starred
	contextUsage?: number; // Last known context window usage percentage (0-100)
	pinnedMessages?: MessagePin[]; // Messages pinned in the tab (see shared/messagePins.ts)
}

export interface ClaudeSessionOriginsData {
	// Map of projectPath -> { agentSessionId -> origin info }
	origins: Record<string, Record<string, ClaudeSessionOrigin | ClaudeSessionOriginInfo>>;
}

// ============================================================================
// Agent Session Origins Store (generic, for non-Claude agents)
// ============================================================================

/** One provider session's record in the generic origins store. */
export interface AgentSessionOriginRecord {
	origin?: 'user' | 'auto' | 'relay';
	sessionName?: string;
	starred?: boolean;
	/** Messages pinned in the tab (see shared/messagePins.ts). */
	pinnedMessages?: MessagePin[];
}

export interface AgentSessionOriginsData {
	// Structure: { [agentId]: { [projectPath]: { [sessionId]: AgentSessionOriginRecord } } }
	origins: Record<string, Record<string, Record<string, AgentSessionOriginRecord>>>;
}

// ============================================================================
// Shared Store Interfaces (used across main process modules)
// ============================================================================

/** Generic read/write store interface for settings */
export interface SettingsStoreInterface {
	get<T>(key: string, defaultValue?: T): T;
	/** Type-safe set for known settings keys */
	set<K extends keyof MaestroSettings>(key: K, value: MaestroSettings[K]): void;
	/** Fallback for dynamic keys - used by the generic settings:set IPC handler
	 *  in persistence.ts which accepts arbitrary key/value pairs from the renderer */
	set(key: string, value: unknown): void;
}

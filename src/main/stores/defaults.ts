/**
 * Store Default Values
 *
 * Centralized default values for all stores.
 * Separated for easy modification and testing.
 */

import path from 'path';
import { isWindows } from '../../shared/platformDetection';
import { MAESTRO_FONT_STACK } from '../../shared/fontStack';
import { ENCORE_FEATURE_DEFAULTS } from '../../shared/encoreFeatureDefaults';
import { DEFAULT_CUE_HISTORY_RETENTION_DAYS } from '../../shared/cue/retention';
import { DEFAULT_QUICK_CHAT_SETTINGS } from '../../shared/quickChat';
import { DEFAULT_THROUGHPUT_GAUGE_SETTINGS } from '../../shared/throughputGauge';
import { DEFAULT_OMP_WORKBENCH_SETTINGS } from '../../shared/ompWorkbench';

import type {
	MaestroSettings,
	SessionsData,
	GroupsData,
	AgentConfigsData,
	AgentCapabilitiesData,
	WindowState,
	ClaudeSessionOriginsData,
	AgentSessionOriginsData,
} from './types';

// ============================================================================
// Utility Functions for Defaults
// ============================================================================

/**
 * Get the default shell based on the current platform.
 */
export function getDefaultShell(): string {
	// Windows: $SHELL doesn't exist; default to PowerShell
	if (isWindows()) {
		return 'powershell';
	}
	// Unix: Respect user's configured login shell from $SHELL
	const shellPath = process.env.SHELL;
	if (shellPath) {
		const shellName = path.basename(shellPath);
		// Valid Unix shell IDs from shellDetector.ts
		if (['bash', 'zsh', 'fish', 'sh', 'tcsh'].includes(shellName)) {
			return shellName;
		}
	}
	// Fallback to the platform's default shell
	return process.platform === 'darwin' ? 'zsh' : 'bash';
}

/** The settings shape `resolveConfiguredShell` needs. Kept structural so both
 * the real electron-store and a test double satisfy it. */
export interface ShellSettingsReader {
	get(key: 'defaultShell', defaultValue: string): string;
	get(key: 'customShellPath', defaultValue: string): string;
}

/**
 * The shell a one-off command actually runs in: the user's explicit custom
 * shell path when they set one, otherwise their selected shell, otherwise the
 * platform default.
 *
 * Shared because `process:runCommand` and AI command mode must agree. The
 * suggestion prompt names this shell to the model, so if the two ever resolved
 * differently the model would be told `zsh` while the command ran under
 * PowerShell - and the answer would be syntactically wrong through no fault of
 * the model.
 */
export function resolveConfiguredShell(store: ShellSettingsReader): string {
	const customShellPath = store.get('customShellPath', '');
	if (customShellPath && customShellPath.trim()) return customShellPath.trim();
	return store.get('defaultShell', getDefaultShell());
}

// ============================================================================
// Store Defaults
// ============================================================================

export const SETTINGS_DEFAULTS: MaestroSettings = {
	relayArchiveHours: 24,
	activeThemeId: 'dracula',
	shortcuts: {},
	fontSize: 14,
	fontFamily: MAESTRO_FONT_STACK,
	terminalFontFamily: '',
	chatFontFamily: '',
	filePreviewFontFamily: '',
	fileEditorFontFamily: '',
	documentGraphFontFamily: '',
	chatFontSize: 0,
	terminalFontSize: 0,
	filePreviewFontSize: 0,
	fileEditorFontSize: 0,
	documentGraphFontSize: 0,
	// Per-level H1-H6 overrides. Sparse; empty means every heading keeps its
	// stylesheet's look. See HeadingTypography in shared/typography.ts.
	headingTypography: {},
	fontZoom: 1,
	// The user's own saved fonts and sizes, so the Factory Reset presets are
	// safe to try. Null until they save one. See shared/typographySnapshot.ts.
	typographySnapshot: null,
	typographyPromptSeen: false,
	themePromptSeen: false,
	updatesPromptSeen: false,
	agentPowersPromptSeen: false,
	hasPriorInstallation: false,
	customFonts: [],
	mediaModelDirectory: '',
	mediaPlaybackRate: 1,
	mediaPlayerFloatRect: null,
	mediaPlayerQueue: null,
	feedbackAccountKey: null,
	logLevel: 'info',
	defaultShell: getDefaultShell(),
	webAuthEnabled: false,
	webAuthToken: null,
	persistentWebLink: false,
	webInterfaceWasLive: false,
	webInterfaceLastPort: null,
	webInterfaceAutoStart: false,
	webInterfaceUseCustomPort: false,
	webInterfaceCustomPort: 8080,
	sshRemotes: [],
	defaultSshRemoteId: null,
	sshRemoteIgnorePatterns: ['.git', '.*cache*'],
	sshRemoteHonorGitignore: false,
	federationAutoMove: false,
	federationHostedAgents: false,
	installationId: null,
	wakatimeEnabled: false,
	wakatimeApiKey: '',
	wakatimeDetailedTracking: false,
	totalActiveTimeMs: 0,
	delegationMilestone: 0,
	lifetimeCostAdjustmentUsd: 0,
	lastSelectedPromptId: null,
	profilingStartChoice: null,
	modalSizes: {},
	concertoStageFloating: false,
	concertoStagePosition: null,
	spellCheck: false,
	userJourneyEnabled: true,
	confirmQuitWhileBusy: true,
	usageRefreshIntervals: {},
	pianolaAutoWatchNewAgents: false,
	pianolaAutoFixEnabled: false,
	pianolaJudgeAnswers: true,
	annotatorPenColor: '#9146FF',
	annotatorPenSize: 10,
	annotatorThinning: 0.5,
	annotatorSmoothing: 0.5,
	annotatorStreamline: 0.5,
	annotatorTaperStart: 0,
	annotatorTaperEnd: 0,
	annotatorTextColor: '#9146FF',
	annotatorTextSize: 24,
	annotatorTextFont: 'sans-serif',
	annotatorTextBgColor: '',
	globalShowHotkey: [],
	// Quick Chat: the floating window's hotkey (Opt+Space), agent, and modes
	quickChatSettings: {
		...DEFAULT_QUICK_CHAT_SETTINGS,
		hotkey: [...DEFAULT_QUICK_CHAT_SETTINGS.hotkey],
	},
	// Throughput Gauge: scope, metric, layout, style, and rate window
	throughputGaugeSettings: { ...DEFAULT_THROUGHPUT_GAUGE_SETTINGS },
	// OMP Workbench: experimental warm RPC, lean wrapper, power status, editable todos, safety guards
	ompWorkbenchSettings: { ...DEFAULT_OMP_WORKBENCH_SETTINGS },
	// Utility agent for auxiliary tasks (tab naming, context grooming); null = use session agent
	utilityAgentId: null,
	utilityModelId: null,
	// Primary Agent (#2050): null until the user picks one (or the seed migration does)
	primaryAgentId: null,
	// Coworking: agent ids allowed to use browser interaction tools (empty = all off)
	coworkingBrowserInteraction: [],
	// Coworking: per-agent browser-interaction per-call confirm policy (off|dangerous|all; default dangerous)
	coworkingBrowserInteractionConfirm: {},
	coworkingBrowserTypingWithoutConfirmation: [],
	// Coworking: opt-in background webview host for cross-session browser access + LRU cap
	coworkingBackgroundBrowsers: false,
	coworkingBackgroundBrowsersLimit: 2,
	// Dataview: DataviewJS is off until switched on, and no vault root is trusted
	dataviewJsEnabled: false,
	dataviewJsTrustedRoots: [],
	// Auto-resume agents that paused on a token/API/credit limit
	autoResumeOnLimit: true,
	autoResumeCheckIntervalHours: 2,
	autoResumeGiveUpDays: 7,
	// Main-side gates (Cue engine boot start, stats recording) read this raw, so
	// it must match the renderer's defaults. See shared/encoreFeatureDefaults.ts.
	encoreFeatures: { ...ENCORE_FEATURE_DEFAULTS },
	cueHistoryRetentionDays: DEFAULT_CUE_HISTORY_RETENTION_DAYS,
	groupCueEntries: true,
};

export const SESSIONS_DEFAULTS: SessionsData = {
	sessions: [],
};

export const GROUPS_DEFAULTS: GroupsData = {
	groups: [],
};

export const AGENT_CONFIGS_DEFAULTS: AgentConfigsData = {
	configs: {},
};

export const AGENT_CAPABILITIES_DEFAULTS: AgentCapabilitiesData = {
	snapshots: {},
};

export const WINDOW_STATE_DEFAULTS: WindowState = {
	width: 1400,
	height: 900,
	isMaximized: false,
	isFullScreen: false,
};

export const CLAUDE_SESSION_ORIGINS_DEFAULTS: ClaudeSessionOriginsData = {
	origins: {},
};

export const AGENT_SESSION_ORIGINS_DEFAULTS: AgentSessionOriginsData = {
	origins: {},
};

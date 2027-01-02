/**
 * settingsStore - Zustand store for all persistent application settings
 *
 * Replaces the 2,088-line useSettings hook with a centralized Zustand store.
 * All settings are loaded once from electron-store via loadAllSettings() and
 * persisted back on each mutation via window.maestro.settings.set().
 *
 * Key advantages:
 * - Selector-based subscriptions: components only re-render when their slice changes
 * - No refs needed: store.getState() gives current state synchronously
 * - Works outside React: services can read/write via useSettingsStore.getState()
 * - Single batch load on startup eliminates ~60 individual IPC calls
 *
 * Can be used outside React via useSettingsStore.getState() / useSettingsStore.setState().
 */

import { create } from 'zustand';
import { markTipSeen } from '../../shared/didYouKnow';
import {
	parseProfilingStartChoice,
	type ProfilingStartChoice,
} from '../../shared/profilingOptions';
import type { BrowserConfirmPolicy } from '../../shared/coworkingBrowser';
import {
	HARNESS_RULE_UPDATES_DEFAULT,
	HARNESS_RULE_UPDATES_SETTING,
} from '../../shared/harness-rules/status';
import { isWindowsPlatform } from '../utils/platformUtils';
import { isWebDesktop } from '../utils/runtimeContext';
import type {
	CustomAICommand,
	AchievementTimeSource,
	AutoRunStats,
	MaestroUsageStats,
	OnboardingStats,
	LeaderboardRegistration,
	ContextManagementSettings,
	KeyboardMasteryStats,
	ThinkingMode,
	DirectorNotesSettings,
	EncoreFeatureFlags,
} from '../types';
import { FIXED_SHORTCUTS } from '../constants/shortcuts';
import {
	DEFAULT_DOWNLOAD_BASE,
	resolveDownloadBase,
} from '../../shared/local-models/download-base';
import {
	parseLocalModelEndpoints,
	type LocalModelEndpoint,
} from '../../shared/local-models/endpoints';
import {
	parseLocalModelAssignments,
	type LocalModelAssignments,
} from '../../shared/local-models/tasks';
import {
	DEFAULT_MODEL_MAP,
	parseModelMap,
	readModelMap,
	type ModelMap,
} from '../../shared/local-models/model-map';
import {
	asDeclinedStepMode,
	asRefusalContextMode,
	DEFAULT_REFUSAL_CONTEXT_MODE,
	type DeclinedStepMode,
	type RefusalContextMode,
} from '../../shared/refusalSideStep';
import { parseHarnessTierDefaults, type HarnessTierDefaults } from '../../shared/modelTiers';
import { asTokenProxyMode, type TokenProxyMode } from '../../shared/local-models/token-proxy';
import {
	DEFAULT_MAX_CONSULTATIONS_PER_TURN,
	MAX_CONSULTATIONS_PER_TURN_SETTING,
	normalizeMaxConsultationsPerTurn,
} from '../../shared/consultBudget';
import {
	QUICK_CHAT_SETTINGS_KEY,
	resolveQuickChatSettings,
	type QuickChatSettings,
} from '../../shared/quickChat';
import {
	THROUGHPUT_GAUGE_SETTINGS_KEY,
	resolveThroughputGaugeSettings,
	type ThroughputGaugeSettings,
} from '../../shared/throughputGauge';
import {
	SKETCH_BOOK_SETTINGS_KEY,
	normalizeSketchBookSettings,
	type SketchBookSettings,
} from '../../shared/sketch/cloud-consent';
import {
	OMP_WORKBENCH_SETTINGS_KEY,
	resolveOmpWorkbenchSettings,
	type OmpWorkbenchSettings,
} from '../../shared/ompWorkbench';
import { DEFAULT_CUE_SAVE_BATTERY } from '../../shared/cue/battery-hold';
import { DEFAULT_CUE_INJECTION_SECOND_OPINION } from '../../shared/cue/injection-second-opinion';
import {
	DEFAULT_CUE_HISTORY_RETENTION_DAYS,
	resolveCueHistoryRetentionDays,
} from '../../shared/cue/retention';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import {
	collectBoundShortcuts,
	countUsedBoundShortcuts,
	getLevelIndex,
} from '../constants/keyboardMastery';
import { availableShortcuts } from '../utils/encoreShortcuts';
import { RIGHT_PANEL_MIN_WIDTH, RIGHT_PANEL_MAX_WIDTH } from '../constants/rightPanel';
import type { MindMapLayoutType } from '../components/DocumentGraph/layoutTypes';
import { isMindMapLayoutType } from '../components/DocumentGraph/layoutTypes';
import { normalizePlaybackRate } from '../../shared/mediaTypes';
import { ENCORE_FEATURE_DEFAULTS } from '../../shared/encoreFeatureDefaults';
import { MAX_ENTRIES_PER_SESSION } from '../../shared/history';
import { ZERO_USAGE_PEAKS, mergeUsagePeaks, usagePeaksEqual } from '../../shared/usagePeaks';
import {
	MEDIA_FLOAT_SETTINGS_KEY,
	MEDIA_QUEUE_SETTINGS_KEY,
	isMediaQueuePersistEnabled,
	useMediaPlaybackStore,
	type PersistedMediaQueue,
} from './mediaPlaybackStore';
import { sanitizeMediaItems, sanitizeMediaTimes } from '../utils/mediaItems';
import { sanitizeMediaFloat } from '../utils/mediaFloatGeometry';
import { logger } from '../utils/logger';
import { persistSidePanelWidth, readPersistedSidePanelWidth } from '../utils/sidePanelWidth';
import { persistClientViewSetting, readClientViewSetting } from '../utils/clientViewSettings';
import { useUIStore } from './uiStore';
import {
	useSnoozeHistoryStore,
	sanitizeSnoozeHistory,
	SNOOZE_HISTORY_SETTINGS_KEY,
} from './snoozeHistoryStore';
import type { ModalPosition, ModalResizeKey, ModalSize, ModalSizes } from '../utils/modalSizing';
import { normalizeModalPosition, sanitizeModalSizes } from '../utils/modalSizing';
import type { AnnotatorState, AnnotatorActions } from './settingsAnnotatorSlice';
import { createAnnotatorSlice, hydrateAnnotatorSettings } from './settingsAnnotatorSlice';
import type { WakatimeState, WakatimeActions } from './settingsWakatimeSlice';
import { createWakatimeSlice, hydrateWakatimeSettings } from './settingsWakatimeSlice';
import type { DelegationGraphState, DelegationGraphActions } from './settingsDelegationGraphSlice';
import {
	createDelegationGraphSlice,
	hydrateDelegationGraphSettings,
} from './settingsDelegationGraphSlice';
import type { FileExplorerState, FileExplorerActions } from './settingsFileExplorerSlice';
import { createFileExplorerSlice, hydrateFileExplorerSettings } from './settingsFileExplorerSlice';
import type { NotificationsState, NotificationsActions } from './settingsNotificationsSlice';
import {
	createNotificationsSlice,
	hydrateNotificationsSettings,
} from './settingsNotificationsSlice';
import type {
	LeftPanelDisplayState,
	LeftPanelDisplayActions,
} from './settingsLeftPanelDisplaySlice';
import {
	createLeftPanelDisplaySlice,
	hydrateLeftPanelDisplaySettings,
} from './settingsLeftPanelDisplaySlice';
import type { BrowserTabsState, BrowserTabsActions } from './settingsBrowserTabsSlice';
import { createBrowserTabsSlice, hydrateBrowserTabsSettings } from './settingsBrowserTabsSlice';
import type { ShortcutsState, ShortcutsActions } from './settingsShortcutsSlice';
import { createShortcutsSlice, hydrateShortcutsSettings } from './settingsShortcutsSlice';
import type { ThemeState, ThemeActions } from './settingsThemeSlice';
import { createThemeSlice, hydrateThemeSettings } from './settingsThemeSlice';
export {
	DEFAULT_LOCAL_IGNORE_PATTERNS,
	DEFAULT_FILE_EXPLORER_MAX_DEPTH,
	FILE_EXPLORER_MIN_DEPTH,
	FILE_EXPLORER_MAX_DEPTH_CAP,
	DEFAULT_FILE_EXPLORER_MAX_ENTRIES,
	FILE_EXPLORER_MIN_ENTRIES,
	FILE_EXPLORER_MAX_ENTRIES_CAP,
	DEFAULT_SSH_REDUCE_ENTRY_CAP_FRACTION,
	SSH_REDUCE_ENTRY_CAP_MIN_FRACTION,
	SSH_REDUCE_ENTRY_CAP_MAX_FRACTION,
	SSH_REDUCE_ENTRY_CAP_STEP,
} from './settingsFileExplorerSlice';
import type { TextareaHeights, TextareaSizeKey } from '../utils/textareaSizing';
import { sanitizeTextareaHeights } from '../utils/textareaSizing';
import { normalizeUnlockedMilestone } from '../../shared/delegation';
import {
	AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS,
	normalizeAutoUpdateMaxWaitHours,
} from '../../shared/autoUpdatePolicy';
import { commandLevelsOf, withBuiltInCommandLevels } from '../../shared/customCommandLevels';

import { getPrompt, hasPrompt, setPrompt } from '../services/promptCache';
import {
	asArray,
	asBoolean,
	asEnum,
	asFiniteNumber,
	asNumberInRange,
	asTrimmedStringArray,
	createPersistedSettings,
	isTrue,
	mergeDefaults,
	persistedSetting,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

// ============================================================================
// Prompt cache (loaded via IPC at startup)
// ============================================================================

let legacyCommitMigrationChecked = false;

type CommitPromptResult = {
	success: boolean;
	content?: string;
	isModified?: boolean;
	error?: string;
};

export async function loadSettingsStorePrompts(
	force = false,
	prefetchedResult?: CommitPromptResult
): Promise<void> {
	if (hasPrompt('commit-command') && !force && !prefetchedResult) return;

	const result = prefetchedResult ?? (await window.maestro.prompts.get('commit-command'));
	if (!result.success) {
		throw new Error(`Failed to load commit-command prompt: ${result.error}`);
	}
	let commitPrompt = result.content!;

	// Migrate legacy AI Commands override before finalizing the prompt value.
	// Only check legacy migration once saved settings are loaded into the store
	// (so an earlier initializeRendererPrompts() call before settings hydration
	// never skips migrating a user's saved legacy /commit prompt).
	const settingsLoaded = useSettingsStore.getState().settingsLoaded;
	const canMigrateLegacy = !force && !legacyCommitMigrationChecked && !result.isModified;
	const currentCommands = useSettingsStore.getState().customAICommands;
	const commitCmd = currentCommands.find((c) => c.id === 'commit');
	if (commitCmd && commitCmd.prompt !== commitPrompt) {
		if (commitCmd.prompt && canMigrateLegacy) {
			// User has a non-empty custom prompt from AI Commands (old way) and no
			// newer commit-command customization exists yet - migrate it.
			const saveResult = await window.maestro.prompts.save('commit-command', commitCmd.prompt);
			if (saveResult.success) {
				commitPrompt = commitCmd.prompt;
			}
		} else if (!commitCmd.prompt || force || result.isModified) {
			// First load (empty), explicit prompt customization, or Settings refresh/reset -
			// sync store (and persist on explicit Settings reset/refresh so a legacy
			// customAICommands /commit entry cannot re-migrate over a reset on restart).
			const updatedCommands = currentCommands.map((c) =>
				c.id === 'commit' ? { ...c, prompt: commitPrompt } : c
			);
			useSettingsStore.setState({ customAICommands: updatedCommands });
			if (force) {
				window.maestro?.settings?.set?.('customAICommands', updatedCommands);
			}
		}
	}
	if (settingsLoaded || force) {
		legacyCommitMigrationChecked = true;
	}

	setPrompt('commit-command', commitPrompt);

	// Finalize after migration so DEFAULT_AI_COMMANDS reflects the final prompt value
	DEFAULT_AI_COMMANDS = [
		withBuiltInCommandLevels({
			id: 'commit',
			command: '/commit',
			description: 'Commit outstanding changes and push up',
			prompt: commitPrompt,
			isBuiltIn: true,
		}),
	];
}

function getCommitCommandPrompt(): string {
	return getPrompt('commit-command');
}

// ============================================================================
// Shared Type Aliases
// ============================================================================

/**
 * Alias kept for the existing call sites. The layout names themselves live in
 * `DocumentGraph/layoutTypes`, which is also what the graph's own toolbar and
 * `L` cycle read - a private copy here silently rejected any layout added to
 * the graph but not mirrored into this file.
 */
export type DocumentGraphLayoutType = MindMapLayoutType;

const DEFAULT_CONTEXT_MANAGEMENT_SETTINGS: ContextManagementSettings = {
	autoGroomContexts: true,
	maxContextTokens: 100000,
	showMergePreview: true,
	groomingTimeout: 60000,
	preferredGroomingAgent: 'fastest',
	contextWarningsEnabled: false,
	contextWarningYellowThreshold: 75,
	contextWarningRedThreshold: 90,
};

const DEFAULT_AUTO_RUN_STATS: AutoRunStats = {
	cumulativeTimeMs: 0,
	cueTimeMs: 0,
	longestRunMs: 0,
	longestRunTimestamp: 0,
	totalRuns: 0,
	currentBadgeLevel: 0,
	lastBadgeUnlockLevel: 0,
	lastAcknowledgedBadgeLevel: 0,
	badgeHistory: [],
};

const DEFAULT_USAGE_STATS: MaestroUsageStats = { ...ZERO_USAGE_PEAKS };

const DEFAULT_KEYBOARD_MASTERY_STATS: KeyboardMasteryStats = {
	usedShortcuts: [],
	currentLevel: 0,
	lastLevelUpTimestamp: 0,
	lastAcknowledgedLevel: 0,
};

const DEFAULT_ONBOARDING_STATS: OnboardingStats = {
	wizardStartCount: 0,
	wizardCompletionCount: 0,
	wizardAbandonCount: 0,
	wizardResumeCount: 0,
	averageWizardDurationMs: 0,
	totalWizardDurationMs: 0,
	lastWizardCompletedAt: 0,
	tourStartCount: 0,
	tourCompletionCount: 0,
	tourSkipCount: 0,
	tourStepsViewedTotal: 0,
	averageTourStepsViewed: 0,
	totalConversationExchanges: 0,
	averageConversationExchanges: 0,
	totalConversationsCompleted: 0,
	totalPhasesGenerated: 0,
	averagePhasesPerWizard: 0,
	totalTasksGenerated: 0,
	averageTasksPerPhase: 0,
};

const DEFAULT_ENCORE_FEATURES: EncoreFeatureFlags = { ...ENCORE_FEATURE_DEFAULTS };

// File Preview / Edit toolbar buttons. Each key maps to a visibility toggle in
// Settings → Display → File Edit & Preview. Buttons can be hidden but the
// underlying actions stay reachable via the command palette and hotkeys.
export const FILE_PREVIEW_TOOLBAR_BUTTON_KEYS = [
	'save',
	'wordWrap',
	'remoteImages',
	'htmlRender',
	'openInBrowser',
	'previewTier',
	'editToggle',
	'editImage',
	'copyContent',
	'publishGist',
	'documentGraph',
	'openInDefault',
	'revealInFolder',
	'copyPath',
	'delete',
] as const;

export type FilePreviewToolbarButton = (typeof FILE_PREVIEW_TOOLBAR_BUTTON_KEYS)[number];

export type FilePreviewToolbarVisibility = Record<FilePreviewToolbarButton, boolean>;

export const DEFAULT_FILE_PREVIEW_TOOLBAR_VISIBILITY: FilePreviewToolbarVisibility =
	FILE_PREVIEW_TOOLBAR_BUTTON_KEYS.reduce((acc, k) => {
		acc[k] = true;
		return acc;
	}, {} as FilePreviewToolbarVisibility);

const DEFAULT_DIRECTOR_NOTES_SETTINGS: DirectorNotesSettings = {
	provider: 'claude-code',
	autoSelectProvider: true,
	defaultLookbackDays: 7,
	defaultMode: 'rich',
	includeComputerHistory: false,
};

// Uses `let` so the binding updates after loadSettingsStorePrompts() populates the cache
let DEFAULT_AI_COMMANDS: CustomAICommand[] = [
	withBuiltInCommandLevels({
		id: 'commit',
		command: '/commit',
		description: 'Commit outstanding changes and push up',
		prompt: getCommitCommandPrompt(),
		isBuiltIn: true,
	}),
];

// ============================================================================
// Helper Functions
// ============================================================================

function getBadgeLevelForTime(cumulativeTimeMs: number): number {
	const MINUTE = 60 * 1000;
	const HOUR = 60 * MINUTE;
	const DAY = 24 * HOUR;
	const WEEK = 7 * DAY;
	const MONTH = 30 * DAY;

	const thresholds = [
		15 * MINUTE,
		1 * HOUR,
		8 * HOUR,
		1 * DAY,
		1 * WEEK,
		1 * MONTH,
		3 * MONTH,
		6 * MONTH,
		365 * DAY,
		5 * 365 * DAY,
		10 * 365 * DAY,
	];

	let level = 0;
	for (let i = 0; i < thresholds.length; i++) {
		if (cumulativeTimeMs >= thresholds[i]) {
			level = i + 1;
		} else {
			break;
		}
	}
	return level;
}

// ============================================================================
// Auto Run watchdog helpers
// ============================================================================

/** Default absolute cap (minutes) on a single Auto Run task before force-kill. */
export const DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN = 480;

/**
 * Clamp a user-entered max-task-duration to the persisted range. 0 is the
 * explicit "unlimited" sentinel (no absolute cap); any positive value is rounded
 * and clamped to [1, 1440] minutes.
 */
export function clampAutoRunMaxTaskDurationMin(value: number): number {
	const rounded = Math.round(value);
	return rounded <= 0 ? 0 : Math.max(1, Math.min(1440, rounded));
}

/**
 * Sanitize a persisted max-task-duration read back from disk. Only a finite,
 * non-negative number is trustworthy: 0 stays "unlimited", a positive value is
 * clamped. Anything else (NaN, Infinity, negative, wrong type) is corrupt and
 * falls back to the default so a bad stored value can never silently DISABLE the
 * watchdog and let a chatty-but-stuck task hang the whole Auto Run.
 */
export function sanitizeLoadedAutoRunMaxTaskDurationMin(raw: unknown): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0)
		return DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN;
	return clampAutoRunMaxTaskDurationMin(raw);
}

// ============================================================================
// Persisted Core Settings Spec
// ============================================================================

const VALID_STATS_TIME_RANGES = ['day', 'week', 'month', 'quarter', 'year', 'all'] as const;
type StatsTimeRange = (typeof VALID_STATS_TIME_RANGES)[number];

function sanitizeCoworkingBrowserConfirm(
	raw: unknown
): Record<string, BrowserConfirmPolicy> | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const out: Record<string, BrowserConfirmPolicy> = {};
	for (const [agentId, policy] of Object.entries(raw)) {
		if (policy === 'off' || policy === 'dangerous' || policy === 'all') {
			out[agentId] = policy;
		}
	}
	return out;
}

const corePersistedSettings = createPersistedSettings({
	conductorProfile: persistedSetting('', {
		sanitize: (value) => value.slice(0, 5000),
	}),
	globalShowHotkey: persistedSetting<string[]>([], { hydrate: asArray<string> }),
	defaultShell: isWindowsPlatform() ? 'powershell' : 'zsh',
	customShellPath: '',
	shellArgs: '',
	shellEnvVars: persistedSetting<Record<string, string>>({}),
	/** Variables switched off in the editor: kept for later, never spawned with. */
	shellEnvVarsDisabled: persistedSetting<Record<string, string>>({}),
	/**
	 * Local Models endpoints the user runs (Ollama, LM Studio, OpenAI-compatible).
	 * API keys are referenced by env-var name and resolved from `shellEnvVars`
	 * at call time; see shared/local-models/endpoints.ts.
	 */
	localModelEndpoints: persistedSetting<LocalModelEndpoint[]>([], {
		hydrate: parseLocalModelEndpoints,
	}),
	/**
	 * Which source each Local Models task runs on. Sparse: a task with no entry
	 * uses its registry default; read through `resolveLocalModelAssignment()`.
	 * See shared/local-models/tasks.ts.
	 */
	localModelAssignments: persistedSetting<LocalModelAssignments>(
		{},
		{ hydrate: parseLocalModelAssignments }
	),
	/**
	 * Where each harness launches a model tier for an agent that does not set
	 * the tier itself. Sparse: an absent tier uses the built-in table. Read
	 * through `resolveTierTarget()`; see shared/modelTiers.ts. Stored in the one
	 * form every reader parses, so a harness left with no tier set is dropped
	 * and the record stays sparse.
	 */
	harnessTierDefaults: persistedSetting<HarnessTierDefaults>(
		{},
		{ sanitize: parseHarnessTierDefaults, hydrate: parseHarnessTierDefaults }
	),
	/**
	 * Where model files are downloaded from: Hugging Face, or a mirror of it for
	 * networks that block it. Always a valid base (the default when unset); see
	 * shared/local-models/download-base.ts.
	 */
	localModelsDownloadBase: persistedSetting(DEFAULT_DOWNLOAD_BASE, {
		sanitize: resolveDownloadBase,
		hydrate: resolveDownloadBase,
	}),
	/**
	 * Include Cue runs in the semantic index. Off by default: Cue runs are most
	 * of History by volume and mostly repeat. Read by the main-process indexer.
	 */
	semanticIndexCue: persistedSetting(false, { hydrate: (raw) => raw === true }),
	/** Hold background local model work on battery. On unless the user turned it off. */
	localModelsHoldOnBattery: persistedSetting(true, { hydrate: (raw) => raw !== false }),
	ghPath: '',
	/** Playback speed for audio/video in the file preview. Sticky across files. */
	mediaPlaybackRate: persistedSetting(1, {
		sanitize: normalizePlaybackRate,
		hydrate: normalizePlaybackRate,
	}),
	enterToSendAI: true,
	enterToSendAIExpanded: false,
	forcedParallelExecution: false,
	forcedParallelAcknowledged: false,
	forcedParallelAlways: false,
	sendButtonMenu: true,
	crossAgentMentionsWritable: false,
	/**
	 * Peer consults and delegations one user message may spend, whole chain. See
	 * shared/consultBudget.ts. 0 is a real value (peer consults off), so it is
	 * normalized rather than `|| default`.
	 */
	maxConsultationsPerTurn: persistedSetting(DEFAULT_MAX_CONSULTATIONS_PER_TURN, {
		key: MAX_CONSULTATIONS_PER_TURN_SETTING,
		sanitize: normalizeMaxConsultationsPerTurn,
		hydrate: normalizeMaxConsultationsPerTurn,
	}),
	crossAgentHandoffsWritable: true,
	relayArchiveHours: persistedSetting(24, {
		sanitize: (value) => (Number.isFinite(value) ? Math.max(0, Math.min(8760, value)) : 24),
		hydrate: asFiniteNumber((n) => Math.max(0, Math.min(8760, n))),
	}),
	defaultSaveToHistory: true,
	synopsisDebounceSeconds: persistedSetting(0, {
		sanitize: (value) => Math.max(0, Math.round(value)),
	}),
	defaultShowThinking: persistedSetting<ThinkingMode>('off', {
		// Support legacy boolean values (true -> 'on', false -> 'off')
		hydrate: (raw) => (typeof raw === 'boolean' ? (raw ? 'on' : 'off') : (raw as ThinkingMode)),
	}),
	showToolCalls: false,
	// Side panel widths are per client: a web-desktop browser keeps its own copy
	// and ignores the desktop's, so a reload triggered by a desktop change cannot
	// resize the browser's panels (see sidePanelWidth.ts).
	leftSidebarWidth: persistedSetting(256, {
		sanitize: (value) => Math.max(256, Math.min(600, value)),
		persist: (value) => persistSidePanelWidth('leftSidebarWidth', value),
		hydrate: (raw) => {
			const width = readPersistedSidePanelWidth('leftSidebarWidth', raw);
			return width === undefined ? undefined : Math.max(256, Math.min(600, width));
		},
		hydrateWhenMissing: true,
	}),
	rightPanelWidth: persistedSetting(384, {
		sanitize: (value) => Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_MAX_WIDTH, value)),
		persist: (value) => persistSidePanelWidth('rightPanelWidth', value),
		hydrate: (raw) => {
			const width = readPersistedSidePanelWidth('rightPanelWidth', raw);
			return width === undefined
				? undefined
				: Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_MAX_WIDTH, width));
		},
		hydrateWhenMissing: true,
	}),
	concertoStageFloating: persistedSetting(false, { hydrate: isTrue }),
	concertoStagePosition: persistedSetting<ModalPosition | null>(null, {
		sanitize: (value) => (value ? normalizeModalPosition(value) : null),
		// Per client, like the side panel widths above (see clientViewSettings.ts).
		persist: (value) => persistClientViewSetting('concertoStagePosition', value),
		hydrate: (raw) => {
			const position = readClientViewSetting('concertoStagePosition', raw);
			return position === undefined ? undefined : normalizeModalPosition(position);
		},
		hydrateWhenMissing: true,
	}),
	markdownEditMode: false,
	chatRawTextMode: false,
	groupChatAutoScroll: true,
	// Curtains open on the primary window at a cold start. Mirrored to
	// localStorage by CurtainsHost so index.html can read it before boot.
	curtainUpAtLaunch: true,
	bionifyReadingMode: false,
	bionifyIntensity: persistedSetting(1, {
		sanitize: (value) => {
			const numericValue = Number(value);
			return Number.isFinite(numericValue) ? Math.max(0.6, Math.min(1.5, numericValue)) : 1;
		},
		hydrate: asFiniteNumber((n) => Math.max(0.6, Math.min(1.5, n))),
	}),
	bionifyAlgorithm: '- 0 1 1 2 0.4',
	terminalWidth: 100,
	maxOutputLines: persistedSetting<number>(Infinity, {
		// Infinity is serialized as null in JSON
		hydrate: (raw) => (raw === null ? Infinity : (raw as number)),
	}),
	checkForUpdatesOnStartup: true,
	autoInstallUpdates: false,
	autoInstallUpdatesMaxWaitHours: persistedSetting(AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS, {
		sanitize: normalizeAutoUpdateMaxWaitHours,
		hydrate: normalizeAutoUpdateMaxWaitHours,
	}),
	autoResumeOnLimit: true,
	autoResumeCheckIntervalHours: persistedSetting(2, {
		sanitize: (value) => (Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 2),
		hydrate: asFiniteNumber((n) => Math.max(1, Math.floor(n))),
	}),
	autoResumeGiveUpDays: persistedSetting(7, {
		sanitize: (value) => (Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 7),
		hydrate: asFiniteNumber((n) => Math.max(1, Math.floor(n))),
	}),
	enableBetaUpdates: false,
	harnessRuleUpdates: persistedSetting(HARNESS_RULE_UPDATES_DEFAULT, {
		key: HARNESS_RULE_UPDATES_SETTING,
	}),
	crashReportingEnabled: true,
	logViewerSelectedLevels: persistedSetting<string[]>(['debug', 'info', 'warn', 'error', 'toast']),
	autoRunStats: persistedSetting<AutoRunStats>(DEFAULT_AUTO_RUN_STATS, {
		hydrate: mergeDefaults(DEFAULT_AUTO_RUN_STATS),
	}),
	ungroupedCollapsed: false,
	showHiddenGroups: false,
	groupChatsExpanded: true,
	groupChatSortAlphabetical: false,
	starredSessionsCollapsed: false,
	tourCompleted: false,
	didYouKnowEnabled: true,
	didYouKnowSeed: persistedSetting(0, {
		hydrate: (raw) => {
			const seed = Number(raw);
			return Number.isFinite(seed) ? seed : 0;
		},
	}),
	firstAutoRunCompleted: false,
	onboardingStats: persistedSetting<OnboardingStats>(DEFAULT_ONBOARDING_STATS, {
		hydrate: mergeDefaults(DEFAULT_ONBOARDING_STATS),
	}),
	leaderboardRegistration: persistedSetting<LeaderboardRegistration | null>(null),
	webInterfaceAutoStart: persistedSetting(false, { hydrate: asBoolean }),
	webInterfaceUseCustomPort: false,
	webInterfaceCustomPort: persistedSetting(8080, {
		// Store the value as-is during typing; only persist valid port values
		shouldPersist: (value) => value >= 1024 && value <= 65535,
	}),
	contextManagementSettings: persistedSetting<ContextManagementSettings>(
		DEFAULT_CONTEXT_MANAGEMENT_SETTINGS,
		{ hydrate: mergeDefaults(DEFAULT_CONTEXT_MANAGEMENT_SETTINGS) }
	),
	keyboardMasteryStats: persistedSetting<KeyboardMasteryStats>(DEFAULT_KEYBOARD_MASTERY_STATS, {
		hydrate: mergeDefaults(DEFAULT_KEYBOARD_MASTERY_STATS),
	}),
	showStarredInUnreadFilter: false,
	showFilePreviewsInUnreadFilter: false,
	showTerminalTabsInUnreadFilter: false,
	showBrowserTabsInUnreadFilter: false,
	useCmd0AsLastTab: true,
	documentGraphShowExternalLinks: false,
	documentGraphConfirmClose: true,
	documentGraphMaxNodes: persistedSetting(50, {
		sanitize: (value) => Math.max(50, Math.min(1000, value)),
		hydrate: asNumberInRange(50, 1000),
	}),
	documentGraphPreviewCharLimit: persistedSetting(100, {
		// 0 means "previews off" (filename pills)
		sanitize: (value) => Math.max(0, Math.min(500, value)),
		hydrate: asNumberInRange(0, 500),
	}),
	documentGraphLayoutType: persistedSetting<DocumentGraphLayoutType>('hierarchical', {
		sanitize: (value) => (isMindMapLayoutType(value) ? value : 'hierarchical'),
		hydrate: (raw) => (typeof raw === 'string' && isMindMapLayoutType(raw) ? raw : undefined),
	}),
	statsCollectionEnabled: true,
	defaultStatsTimeRange: persistedSetting<StatsTimeRange>('week', {
		hydrate: asEnum(VALID_STATS_TIME_RANGES),
	}),
	disableGpuAcceleration: false,
	disableConfetti: false,
	applauseOnLevelUp: false,
	suppressWindowsWarning: false,
	userMessageAlignment: persistedSetting<'left' | 'right'>('right'),
	/** Ask the Refusal models in order when a chat model refuses (`shared/refusalSideStep.ts`). */
	refusalSideStepEnabled: false,
	/** The token proxy's holdout test (`shared/local-models/token-proxy-holdout.ts`). */
	tokenProxyHoldout: false,
	/** How much of the conversation goes with it (`shared/refusalSideStep.ts`). */
	refusalSideStepContext: persistedSetting<RefusalContextMode>(DEFAULT_REFUSAL_CONTEXT_MODE, {
		sanitize: asRefusalContextMode,
	}),
	/** Offer a step a reply declined, or ask for it at once (`shared/refusalSideStep.ts`). */
	refusalDeclinedStep: persistedSetting<DeclinedStepMode>('offer', {
		sanitize: asDeclinedStepMode,
	}),
	/** Model Map: the Agent and Housekeeping models System Two tasks point at, and the Refusal models in order. */
	modelMap: persistedSetting<ModelMap>(DEFAULT_MODEL_MAP, {
		sanitize: (value) => parseModelMap(value) ?? DEFAULT_MODEL_MAP,
	}),
	primaryAgentId: persistedSetting<string | null>(null),
	encoreFeatures: persistedSetting<EncoreFeatureFlags>(DEFAULT_ENCORE_FEATURES, {
		hydrate: resolveEncoreFeatures,
	}),
	symphonyRegistryUrls: persistedSetting<string[]>([], { hydrate: asTrimmedStringArray }),
	coworkingBrowserInteraction: persistedSetting<string[]>([], { hydrate: asTrimmedStringArray }),
	coworkingBrowserInteractionConfirm: persistedSetting<Record<string, BrowserConfirmPolicy>>(
		{},
		{ hydrate: sanitizeCoworkingBrowserConfirm }
	),
	coworkingBrowserTypingWithoutConfirmation: persistedSetting<string[]>([], {
		hydrateWhenMissing: true,
		hydrate: (raw) =>
			Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [],
	}),
	coworkingBackgroundBrowsers: persistedSetting(false, { hydrate: asBoolean }),
	coworkingBackgroundBrowsersLimit: persistedSetting(2, {
		sanitize: (value) => Math.min(10, Math.max(1, Math.floor(value) || 1)),
		hydrate: asFiniteNumber((n) => Math.min(10, Math.max(1, Math.floor(n) || 1))),
	}),
	dataviewJsEnabled: persistedSetting(false, { hydrate: asBoolean }),
	dataviewJsTrustedRoots: persistedSetting<string[]>([], { hydrate: asTrimmedStringArray }),
	directorNotesSettings: persistedSetting<DirectorNotesSettings>(DEFAULT_DIRECTOR_NOTES_SETTINGS, {
		hydrate: mergeDefaults(DEFAULT_DIRECTOR_NOTES_SETTINGS),
	}),
	quickChatSettings: persistedSetting<QuickChatSettings>(resolveQuickChatSettings(undefined), {
		key: QUICK_CHAT_SETTINGS_KEY,
		hydrate: resolveQuickChatSettings,
	}),
	cueHistoryRetentionDays: persistedSetting(DEFAULT_CUE_HISTORY_RETENTION_DAYS, {
		hydrate: resolveCueHistoryRetentionDays,
	}),
	cueSaveBattery: persistedSetting(DEFAULT_CUE_SAVE_BATTERY, { hydrate: asBoolean }),
	groupCueEntries: true,
	useNativeTitleBar: isWindowsPlatform(),
	cueInjectionSecondOpinion: persistedSetting(DEFAULT_CUE_INJECTION_SECOND_OPINION, {
		hydrate: asBoolean,
	}),
	autoHideMenuBar: false,
	showAgentTaskListBar: false,
	autoExpandAgentTaskListBar: false,
	fileEditWordWrap: true,
	fileEditShowLineNumbers: true,
	fileEditVimMode: false,
	moderatorStandingInstructions: persistedSetting('', {
		sanitize: (value) => value.slice(0, 2000),
	}),
	autoRunDisabled: false,
	// The finished-run programme opens by itself ("Don't show these again" turns it off).
	autoRunProgrammeAutoOpen: persistedSetting(true, { hydrate: asBoolean }),
	dotfilesToggleHidden: false,
	autoRunInactivityTimeoutMin: persistedSetting(240, {
		sanitize: (value) => {
			const rounded = Math.round(value);
			return rounded <= 0 ? 0 : Math.max(1, Math.min(1440, rounded));
		},
	}),
	autoRunMaxTaskDurationMin: persistedSetting(DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN, {
		sanitize: clampAutoRunMaxTaskDurationMin,
		hydrate: sanitizeLoadedAutoRunMaxTaskDurationMin,
	}),
	speckitEnabled: true,
	openspecEnabled: true,
	bmadEnabled: true,
	lastSelectedPromptId: persistedSetting<string | null>(null),
	/** Last choices in the performance-profiling start dialog; null until first used. */
	profilingStartChoice: persistedSetting<ProfilingStartChoice | null>(null, {
		hydrate: parseProfilingStartChoice,
	}),
	spellCheck: false,
	// Ask before quitting or closing the main window while agents are working.
	confirmQuitWhileBusy: true,
	userJourneyEnabled: persistedSetting(true, {
		// On unless explicitly switched off.
		hydrateWhenMissing: true,
		hydrate: (raw) => raw !== false,
	}),
});

// ============================================================================
// Store Types
// ============================================================================

export interface SettingsStoreState
	extends
		AnnotatorState,
		WakatimeState,
		DelegationGraphState,
		FileExplorerState,
		NotificationsState,
		LeftPanelDisplayState,
		BrowserTabsState,
		ShortcutsState,
		ThemeState,
		PersistedState<typeof corePersistedSettings.specs> {
	settingsLoaded: boolean;
	/** Copied to new eligible agents unless their creation supplies explicit routing. */
	defaultTokenProxyMode: TokenProxyMode;
	mediaModelDirectory: string;
	/** True when main found an installation id already on disk. Read-only from renderer. */
	hasPriorInstallation: boolean;
	modalSizes: ModalSizes;
	textareaHeights: TextareaHeights;
	logLevel: string;
	maxLogBuffer: number;
	customAICommands: CustomAICommand[];
	totalActiveTimeMs: number;
	/** Highest delegation milestone ever unlocked (0 | 25 | 50 | 75 | 100). */
	delegationMilestone: number;
	usageStats: MaestroUsageStats;
	didYouKnowSeenTipIds: string[];
	persistentWebLink: boolean;
	preventSleepEnabled: boolean;
	preventDisplaySleepEnabled: boolean;
	throughputGaugeSettings: ThroughputGaugeSettings;
	sketchBookSettings: SketchBookSettings;
	ompWorkbenchSettings: OmpWorkbenchSettings;
	filePreviewToolbarVisibility: FilePreviewToolbarVisibility;
	pianolaAutoWatchNewAgents: boolean;
	pianolaAutoFixEnabled: boolean;
}

export interface SettingsStoreActions
	extends
		AnnotatorActions,
		WakatimeActions,
		DelegationGraphActions,
		FileExplorerActions,
		NotificationsActions,
		LeftPanelDisplayActions,
		BrowserTabsActions,
		ShortcutsActions,
		ThemeActions,
		PersistedActions<typeof corePersistedSettings.specs> {
	setDefaultTokenProxyMode: (value: TokenProxyMode) => Promise<void>;
	setMediaModelDirectory: (value: string) => Promise<boolean>;
	setModalSize: (key: ModalResizeKey, value: ModalSize) => void;
	/** Forget ONE modal's remembered size, so it reopens at its declared default. */
	resetModalSize: (key: ModalResizeKey) => void;
	resetModalSizes: () => void;
	/** Remember the height a user dragged a resizable textarea to. */
	setTextareaHeight: (key: TextareaSizeKey, value: number) => void;
	setCustomAICommands: (value: CustomAICommand[]) => void;
	setDidYouKnowSeenTipIds: (value: string[]) => void;
	markDidYouKnowTipSeen: (id: string) => void;
	setPersistentWebLink: (value: boolean) => Promise<void>;
	/** Resolves once the write lands on disk (`false` when it failed), for `maestro-cli throughput-gauge set`. */
	setThroughputGaugeSettings: (value: ThroughputGaugeSettings) => Promise<boolean>;
	/** Sketch Book settings; main follows a consent change (revoke) through the store's change event. */
	setSketchBookSettings: (value: SketchBookSettings) => void;
	setOmpWorkbenchSettings: (value: OmpWorkbenchSettings) => Promise<boolean>;
	setFilePreviewToolbarButtonVisibility: (button: FilePreviewToolbarButton, value: boolean) => void;
	setPianolaAutoFixEnabled: (value: boolean) => Promise<void>;
	setPianolaAutoWatchNewAgents: (value: boolean) => Promise<void>;

	// Async setters
	setLogLevel: (value: string) => Promise<void>;
	setMaxLogBuffer: (value: number) => Promise<void>;
	setPreventSleepEnabled: (value: boolean) => Promise<void>;
	setPreventDisplaySleepEnabled: (value: boolean) => Promise<void>;

	// Standalone active time
	setTotalActiveTimeMs: (value: number) => void;
	addTotalActiveTimeMs: (delta: number) => void;

	// Delegation milestone high-water mark
	unlockDelegationMilestone: (milestone: number) => void;

	// Usage stats
	setUsageStats: (value: MaestroUsageStats) => void;
	updateUsageStats: (currentValues: Partial<MaestroUsageStats>) => void;

	// Auto-run stats
	recordAutoRunComplete: (elapsedTimeMs: number) => {
		newBadgeLevel: number | null;
		isNewRecord: boolean;
	};
	/**
	 * Credit a block of autonomous time toward the Conductor level. `source`
	 * defaults to 'autoRun'; pass 'cue' so the block also lands in the Cue
	 * subtotal shown on the About card.
	 */
	updateAutoRunProgress: (
		deltaMs: number,
		source?: AchievementTimeSource
	) => {
		newBadgeLevel: number | null;
		isNewRecord: boolean;
	};
	acknowledgeBadge: (level: number) => void;
	getUnacknowledgedBadgeLevel: () => number | null;

	// Onboarding stats
	recordWizardStart: () => void;
	recordWizardComplete: (
		durationMs: number,
		conversationExchanges: number,
		phasesGenerated: number,
		tasksGenerated: number
	) => void;
	recordWizardAbandon: () => void;
	recordWizardResume: () => void;
	recordTourStart: () => void;
	recordTourComplete: (stepsViewed: number) => void;
	recordTourSkip: (stepsViewed: number) => void;
	getOnboardingAnalytics: () => {
		wizardCompletionRate: number;
		tourCompletionRate: number;
		averageConversationExchanges: number;
		averagePhasesPerWizard: number;
	};

	// Context management
	updateContextManagementSettings: (partial: Partial<ContextManagementSettings>) => void;

	// Keyboard mastery
	recordShortcutUsage: (shortcutId: string) => { newLevel: number | null };
	acknowledgeKeyboardMasteryLevel: (level: number) => void;
	getUnacknowledgedKeyboardMasteryLevel: () => number | null;
}

export type SettingsStore = SettingsStoreState & SettingsStoreActions;

/** Shared renderer selector for every Groups+ surface. */
export const selectGroupsPlusEnabled = (state: SettingsStore) =>
	state.encoreFeatures.groupsPlus === true;

/** Shared renderer selector for every A Cappella surface (HUD, dev harness,
 * Voice Setup). One owner so the voice gate cannot drift between them. */
export const selectACappellaEnabled = (state: SettingsStore) =>
	state.encoreFeatures.aCappella === true;

/**
 * The one gate for every Studio surface that CSS alone cannot express (the
 * empty-session greeting, pill labels, the narrow-window panel rule). The
 * stylesheet keys off `<html data-studio>`, which `useThemeStyles` derives
 * from this same flag.
 */
export const selectStudioEnabled = (state: SettingsStore) => state.encoreFeatures.studio === true;

// ============================================================================
// Store Implementation
// ============================================================================

/**
 * Resolve whether a send should force-parallel (bypass the busy-agent queue).
 *
 * The feature is a two-level opt-in:
 *  - `forcedParallelExecution` off  → never force (gate closed).
 *  - on, "modifier" mode            → force only when the caller passed the
 *    explicit override (the ⌘⇧↩ shortcut or the Force Send button).
 *  - on, "always" mode              → force EVERY send, no modifier needed.
 *
 * Single source of truth for all send paths (inline composer, expanded
 * composer, custom commands). Reads the store directly so callers don't
 * duplicate the truth table.
 */
export function resolveForceParallel(optionForce?: boolean): boolean {
	const s = useSettingsStore.getState();
	if (!s.forcedParallelExecution) return false;
	return optionForce === true || s.forcedParallelAlways;
}

// Order confirmed Pianola permission saves and hydration without exposing unsaved values.
let pianolaAutoFixRevision = 0;
let pianolaAutoFixAppliedRevision = 0;
let pianolaAutoWatchRevision = 0;
let pianolaAutoWatchAppliedRevision = 0;

export const useSettingsStore = create<SettingsStore>()((set, get, api) => {
	/** Monotonic counter to discard stale async completions in setPersistentWebLink */
	let persistentWebLinkRequestSeq = 0;
	let didYouKnowRequestSeq = 0;
	const pendingDidYouKnow = new Map<string, { inFlight: boolean }>();

	return {
		// ============================================================================
		// Persisted State & Setters (generated + domain slices)
		// ============================================================================

		...corePersistedSettings.buildSlice(set),
		...createAnnotatorSlice(set, get, api),
		...createWakatimeSlice(set, get, api),
		...createDelegationGraphSlice(set, get, api),
		...createFileExplorerSlice(set, get, api),
		...createNotificationsSlice(set, get, api),
		...createLeftPanelDisplaySlice(set, get, api),
		...createBrowserTabsSlice(set, get, api),
		...createShortcutsSlice(set, get, api),
		...createThemeSlice(set, get, api),

		// ============================================================================
		// Custom / Non-Standard State Defaults
		// ============================================================================

		settingsLoaded: false,
		defaultTokenProxyMode: 'off',
		mediaModelDirectory: '',
		hasPriorInstallation: false,
		modalSizes: {},
		textareaHeights: {},
		logLevel: 'info',
		maxLogBuffer: MAX_ENTRIES_PER_SESSION,
		customAICommands: DEFAULT_AI_COMMANDS,
		totalActiveTimeMs: 0,
		delegationMilestone: 0,
		usageStats: DEFAULT_USAGE_STATS,
		didYouKnowSeenTipIds: [],
		persistentWebLink: false,
		preventSleepEnabled: false,
		preventDisplaySleepEnabled: false,
		throughputGaugeSettings: resolveThroughputGaugeSettings(undefined),
		sketchBookSettings: {},
		ompWorkbenchSettings: resolveOmpWorkbenchSettings(undefined),
		filePreviewToolbarVisibility: { ...DEFAULT_FILE_PREVIEW_TOOLBAR_VISIBILITY },
		pianolaAutoWatchNewAgents: false,
		pianolaAutoFixEnabled: false,

		// ============================================================================
		// Custom Setters
		// ============================================================================

		setDefaultTokenProxyMode: async (value) => {
			const mode = asTokenProxyMode(value) ?? 'off';
			await window.maestro.settings.set('defaultTokenProxyMode', mode);
			set({ defaultTokenProxyMode: mode });
		},

		setMediaModelDirectory: async (value) => {
			if (!(await window.maestro.settings.set('mediaModelDirectory', value))) return false;
			const persisted = await window.maestro.settings.get('mediaModelDirectory');
			set({ mediaModelDirectory: typeof persisted === 'string' ? persisted : '' });
			return true;
		},

		setModalSize: (key, value) => {
			const normalized = sanitizeModalSizes({ [key]: value })[key];
			if (!normalized) return;
			const next = {
				...get().modalSizes,
				[key]: normalized,
			};
			set({ modalSizes: next });
			persistClientViewSetting('modalSizes', next);
		},

		// Single-key counterpart to resetModalSizes, backing the double-click-to-reset
		// gesture on a modal's resize handles. Bails without a settings write when the
		// modal was never resized, so an idle double-click costs nothing.
		resetModalSize: (key) => {
			const current = get().modalSizes;
			if (current[key] === undefined) return;
			const next = { ...current };
			delete next[key];
			set({ modalSizes: next });
			persistClientViewSetting('modalSizes', next);
		},

		resetModalSizes: () => {
			set({ modalSizes: {} });
			persistClientViewSetting('modalSizes', {});
		},

		setTextareaHeight: (key, value) => {
			const normalized = sanitizeTextareaHeights({ [key]: value })[key];
			if (!normalized) return;
			if (get().textareaHeights[key] === normalized) return;
			const next = {
				...get().textareaHeights,
				[key]: normalized,
			};
			set({ textareaHeights: next });
			persistClientViewSetting('textareaHeights', next);
		},

		setCustomAICommands: (value) => {
			set({ customAICommands: value });
			window.maestro.settings.set('customAICommands', value);
		},

		setDidYouKnowSeenTipIds: (value) => {
			didYouKnowRequestSeq++;
			pendingDidYouKnow.clear();
			set({ didYouKnowSeenTipIds: value });
			window.maestro.settings.set('didYouKnowSeenTipIds', value);
		},

		markDidYouKnowTipSeen: (id) => {
			const current = get().didYouKnowSeenTipIds;
			const next = markTipSeen(current, id);
			if (next !== current) {
				if (!pendingDidYouKnow.has(id)) pendingDidYouKnow.set(id, { inFlight: false });
				set({ didYouKnowSeenTipIds: next });
			}
			// A later observation also retries earlier failures; in-flight writes
			// are deduplicated, including Strict Mode's effect replay.
			for (const [tipId, pending] of pendingDidYouKnow) {
				if (pending.inFlight) continue;
				pending.inFlight = true;
				const sequence = ++didYouKnowRequestSeq;
				void window.maestro.settings
					.markDidYouKnowTipSeen(tipId)
					.then((saved) => {
						if (pendingDidYouKnow.get(tipId) !== pending) return;
						pendingDidYouKnow.delete(tipId);
						if (sequence === didYouKnowRequestSeq && Array.isArray(saved)) {
							// A successful write must not erase another failed observation.
							const merged = [...pendingDidYouKnow.keys()].reduce(markTipSeen, saved);
							set({ didYouKnowSeenTipIds: merged });
						}
					})
					.catch((error) => {
						pending.inFlight = false;
						logger.error('Failed to record discovery tip', undefined, error);
					});
			}
		},

		setPersistentWebLink: async (value) => {
			const requestSeq = ++persistentWebLinkRequestSeq;
			// Optimistic update - immediately reflect user intent in UI
			set({ persistentWebLink: value });
			if (value) {
				try {
					// persistCurrentToken writes both webAuthToken and persistentWebLink
					// on the main side - the factory ignores webAuthToken unless
					// persistentWebLink is also true, so partial writes are safe
					const result = await window.maestro.live.persistCurrentToken();
					if (requestSeq !== persistentWebLinkRequestSeq) {
						// Stale: another call was made while this IPC was in-flight.
						// The IPC handler already wrote the token and flag in main -
						// only clear them if the user's latest intent was to disable.
						// Note: the superseding disable call may have already issued its
						// own clearPersistentToken, making this a redundant but harmless
						// second call - the handler is idempotent.
						if (!get().persistentWebLink) {
							try {
								await window.maestro.live.clearPersistentToken();
							} catch (clearError) {
								logger.error(
									'[Settings] Failed to clear stale persistent web link:',
									undefined,
									clearError
								);
							}
						}
						return;
					}
					if (!result.success) {
						// Rollback optimistic update on soft failure
						set({ persistentWebLink: false });
						logger.warn('[Settings] Failed to persist web link token:', undefined, result.message);
					}
				} catch (error) {
					if (requestSeq === persistentWebLinkRequestSeq) {
						// Rollback optimistic update on hard failure
						set({ persistentWebLink: false });
						logger.error('[Settings] Failed to persist web link token:', undefined, error);
					}
				}
			} else {
				try {
					// Atomically clear both keys on the main side
					const result = await window.maestro.live.clearPersistentToken();
					if (requestSeq !== persistentWebLinkRequestSeq) {
						// Stale: user re-enabled while this clear was in-flight.
						// The enable path will handle persisting - nothing to undo here.
						return;
					}
					if (!result.success) {
						// Rollback optimistic update on soft failure
						set({ persistentWebLink: true });
						logger.warn(
							'[Settings] Failed to clear persistent web link:',
							undefined,
							result.message
						);
					}
				} catch (error) {
					if (requestSeq === persistentWebLinkRequestSeq) {
						// Clear failed - rollback Zustand to match main-side state
						set({ persistentWebLink: true });
						logger.error('[Settings] Failed to clear persistent web link:', undefined, error);
					}
					// else: stale - a newer call is in charge, nothing to do
				}
			}
		},

		setThroughputGaugeSettings: (value) => {
			set({ throughputGaugeSettings: value });
			return window.maestro.settings.set(THROUGHPUT_GAUGE_SETTINGS_KEY, value);
		},

		setSketchBookSettings: (value) => {
			set({ sketchBookSettings: value });
			window.maestro.settings.set(SKETCH_BOOK_SETTINGS_KEY, value);
		},

		setOmpWorkbenchSettings: (value) => {
			set({ ompWorkbenchSettings: value });
			return window.maestro.settings.set(OMP_WORKBENCH_SETTINGS_KEY, value);
		},

		setFilePreviewToolbarButtonVisibility: (button, value) => {
			const next: FilePreviewToolbarVisibility = {
				...get().filePreviewToolbarVisibility,
				[button]: value,
			};
			set({ filePreviewToolbarVisibility: next });
			window.maestro.settings.set('filePreviewToolbarVisibility', next);
		},

		setPianolaAutoFixEnabled: async (value) => {
			const revision = ++pianolaAutoFixRevision;
			try {
				const saved = await window.maestro.settings.set('pianolaAutoFixEnabled', value);
				if (saved === false) throw new Error('Automatic repair permission was not saved');
				// A newer confirmed save or hydration, including an identical value,
				// supersedes this acknowledgement.
				if (revision > pianolaAutoFixAppliedRevision) {
					pianolaAutoFixAppliedRevision = revision;
					set({ pianolaAutoFixEnabled: value });
				}
			} catch (error) {
				await loadAllSettings();
				throw error;
			}
		},

		setPianolaAutoWatchNewAgents: async (value) => {
			const revision = ++pianolaAutoWatchRevision;
			try {
				const saved = await window.maestro.settings.set('pianolaAutoWatchNewAgents', value);
				if (saved === false) throw new Error('Setting was not saved');
				// Only confirmed values reach the checkbox. A newer confirmed save
				// or external hydration must survive a delayed acknowledgement.
				if (revision > pianolaAutoWatchAppliedRevision) {
					pianolaAutoWatchAppliedRevision = revision;
					set({ pianolaAutoWatchNewAgents: value });
				}
			} catch (error) {
				// Re-read the persisted value. If that also fails, the store still
				// holds its last confirmed value, even with overlapping failed saves.
				await loadAllSettings();
				throw error;
			}
		},

		// ============================================================================
		// Async Setters
		// ============================================================================

		setLogLevel: async (value) => {
			set({ logLevel: value });
			await window.maestro.logger.setLogLevel(value);
		},

		setMaxLogBuffer: async (value) => {
			set({ maxLogBuffer: value });
			await window.maestro.logger.setMaxLogBuffer(value);
		},

		setPreventSleepEnabled: async (value) => {
			const prev = get().preventSleepEnabled;
			set({ preventSleepEnabled: value });
			try {
				await window.maestro.settings.set('preventSleepEnabled', value);
				await window.maestro.power.setEnabled(value);
			} catch (error) {
				// Rollback on failure so UI stays in sync with actual power state
				set({ preventSleepEnabled: prev });
				throw error; // Let Sentry capture
			}
		},

		setPreventDisplaySleepEnabled: async (value) => {
			const prev = get().preventDisplaySleepEnabled;
			set({ preventDisplaySleepEnabled: value });
			try {
				await window.maestro.settings.set('preventDisplaySleepEnabled', value);
				await window.maestro.power.setKeepDisplayAwake(value);
			} catch (error) {
				// Rollback on failure so UI stays in sync with actual power state
				set({ preventDisplaySleepEnabled: prev });
				throw error; // Let Sentry capture
			}
		},

		// ============================================================================
		// Standalone Active Time Actions
		// ============================================================================

		setTotalActiveTimeMs: (value) => {
			set({ totalActiveTimeMs: value });
			window.maestro.settings.set('totalActiveTimeMs', value);
		},

		addTotalActiveTimeMs: (delta) => {
			// Shown at once, then corrected to the total on disk, which also holds
			// the time other clients added (main sums it; see the IPC handler).
			set({ totalActiveTimeMs: get().totalActiveTimeMs + delta });
			void window.maestro.settings.addTotalActiveTimeMs(delta).then((total) => {
				if (typeof total === 'number') set({ totalActiveTimeMs: total });
			});
		},

		// ============================================================================
		// Delegation Milestone Actions
		// ============================================================================

		// Raise the delegation high-water mark. Monotonic on purpose: the caller
		// passes whatever milestone the CURRENT score has reached, and a score
		// that has since fallen must not claw back a mark already unlocked. The
		// value is normalized to a real milestone so nothing can fill the bar to
		// a mark the track does not have.
		unlockDelegationMilestone: (milestone) => {
			const normalized = normalizeUnlockedMilestone(milestone);
			const prev = get().delegationMilestone;
			if (normalized <= prev) return;
			set({ delegationMilestone: normalized });
			window.maestro.settings.set('delegationMilestone', normalized);
		},

		// ============================================================================
		// Usage Stats Actions
		// ============================================================================

		setUsageStats: (value) => {
			const prev = get().usageStats;
			const updated = mergeUsagePeaks(prev, value);
			set({ usageStats: updated });
			window.maestro.settings.set('usageStats', updated);
		},

		updateUsageStats: (currentValues) => {
			// Peaks are lifetime high-water marks, and the max below is only
			// meaningful against a hydrated baseline. Until loadAllSettings
			// resolves, `prev` is still DEFAULT_USAGE_STATS (all zeros), so a
			// sample taken now would look like a new record for every counter.
			// This hook fires on the first `sessions` ref flip, which routinely
			// beats the settings load, so without this guard a launch persisted a
			// live snapshot over the real peaks. The main process refuses the
			// regression too; this keeps the displayed number honest as well.
			if (!get().settingsLoaded) return;

			const prev = get().usageStats;
			const updated = mergeUsagePeaks(prev, currentValues);
			// PERF: Skip both the persist AND the in-memory set when nothing changed.
			// updateUsageStats fires from useAutoRunAchievements on every `sessions` ref flip
			// (i.e., every ~200ms streaming flush). Calling `set` with a fresh object identity
			// each time triggers every consumer of useSettingsStore() to re-render, which
			// cascades through MaestroConsoleInner → GitStatusProvider → entire workspace tree.
			if (usagePeaksEqual(updated, prev)) return;

			window.maestro.settings.set('usageStats', updated);
			set({ usageStats: updated });
		},

		// ============================================================================
		// Auto-run Stats Actions
		// ============================================================================

		recordAutoRunComplete: (elapsedTimeMs) => {
			const prev = get().autoRunStats;

			// Don't add to cumulative time - it was already added incrementally during the run
			// Just check current badge level in case a badge wasn't triggered during incremental updates
			const newBadgeLevelCalc = getBadgeLevelForTime(prev.cumulativeTimeMs);

			// Check if this would be a new badge (edge case: badge threshold crossed between updates)
			let newBadgeLevel: number | null = null;
			if (newBadgeLevelCalc > prev.lastBadgeUnlockLevel) {
				newBadgeLevel = newBadgeLevelCalc;
			}

			// Check if this is a new longest run record
			const isNewRecord = elapsedTimeMs > prev.longestRunMs;

			// Build updated badge history if new badge unlocked
			let updatedBadgeHistory = prev.badgeHistory || [];
			if (newBadgeLevel !== null) {
				updatedBadgeHistory = [
					...updatedBadgeHistory,
					{ level: newBadgeLevel, unlockedAt: Date.now() },
				];
			}

			const updated: AutoRunStats = {
				cumulativeTimeMs: prev.cumulativeTimeMs, // Already updated incrementally
				cueTimeMs: prev.cueTimeMs ?? 0, // Also accrued incrementally
				longestRunMs: isNewRecord ? elapsedTimeMs : prev.longestRunMs,
				longestRunTimestamp: isNewRecord ? Date.now() : prev.longestRunTimestamp,
				totalRuns: prev.totalRuns + 1,
				currentBadgeLevel: newBadgeLevelCalc,
				lastBadgeUnlockLevel:
					newBadgeLevel !== null ? newBadgeLevelCalc : prev.lastBadgeUnlockLevel,
				lastAcknowledgedBadgeLevel: prev.lastAcknowledgedBadgeLevel ?? 0,
				badgeHistory: updatedBadgeHistory,
			};

			set({ autoRunStats: updated });
			window.maestro.settings.set('autoRunStats', updated);

			return { newBadgeLevel, isNewRecord };
		},

		updateAutoRunProgress: (deltaMs, source = 'autoRun') => {
			const prev = get().autoRunStats;

			// Add the delta to cumulative time
			const newCumulativeTime = prev.cumulativeTimeMs + deltaMs;
			const newBadgeLevelCalc = getBadgeLevelForTime(newCumulativeTime);

			// Check if this unlocks a new badge
			let newBadgeLevel: number | null = null;
			if (newBadgeLevelCalc > prev.lastBadgeUnlockLevel) {
				newBadgeLevel = newBadgeLevelCalc;
			}

			// Build updated badge history if new badge unlocked
			let updatedBadgeHistory = prev.badgeHistory || [];
			if (newBadgeLevel !== null) {
				updatedBadgeHistory = [
					...updatedBadgeHistory,
					{ level: newBadgeLevel, unlockedAt: Date.now() },
				];
			}

			const updated: AutoRunStats = {
				cumulativeTimeMs: newCumulativeTime,
				// Cue credit is a subset of cumulative time, not an addition to it
				cueTimeMs: (prev.cueTimeMs ?? 0) + (source === 'cue' ? deltaMs : 0),
				longestRunMs: prev.longestRunMs, // Don't update until run completes
				longestRunTimestamp: prev.longestRunTimestamp,
				totalRuns: prev.totalRuns, // Don't increment - run not complete yet
				currentBadgeLevel: newBadgeLevelCalc,
				lastBadgeUnlockLevel:
					newBadgeLevel !== null ? newBadgeLevelCalc : prev.lastBadgeUnlockLevel,
				lastAcknowledgedBadgeLevel: prev.lastAcknowledgedBadgeLevel ?? 0,
				badgeHistory: updatedBadgeHistory,
			};

			set({ autoRunStats: updated });
			window.maestro.settings.set('autoRunStats', updated);

			// Note: isNewRecord is always false during progress - we don't know total run time yet
			return { newBadgeLevel, isNewRecord: false };
		},

		acknowledgeBadge: (level) => {
			const prev = get().autoRunStats;
			const updated: AutoRunStats = {
				...prev,
				lastAcknowledgedBadgeLevel: Math.max(level, prev.lastAcknowledgedBadgeLevel ?? 0),
			};
			set({ autoRunStats: updated });
			window.maestro.settings.set('autoRunStats', updated);
		},

		getUnacknowledgedBadgeLevel: () => {
			const stats = get().autoRunStats;
			const acknowledged = stats.lastAcknowledgedBadgeLevel ?? 0;
			const current = stats.currentBadgeLevel;
			if (current > acknowledged) {
				return current;
			}
			return null;
		},

		// ============================================================================
		// Onboarding Stats Actions
		// ============================================================================

		recordWizardStart: () => {
			const prev = get().onboardingStats;
			const updated: OnboardingStats = {
				...prev,
				wizardStartCount: prev.wizardStartCount + 1,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		recordWizardComplete: (durationMs, conversationExchanges, phasesGenerated, tasksGenerated) => {
			const prev = get().onboardingStats;
			const newCompletionCount = prev.wizardCompletionCount + 1;
			const newTotalDuration = prev.totalWizardDurationMs + durationMs;
			const newTotalExchanges = prev.totalConversationExchanges + conversationExchanges;
			const newTotalPhases = prev.totalPhasesGenerated + phasesGenerated;
			const newTotalTasks = prev.totalTasksGenerated + tasksGenerated;

			const updated: OnboardingStats = {
				...prev,
				wizardCompletionCount: newCompletionCount,
				totalWizardDurationMs: newTotalDuration,
				averageWizardDurationMs: Math.round(newTotalDuration / newCompletionCount),
				lastWizardCompletedAt: Date.now(),

				// Conversation stats
				totalConversationExchanges: newTotalExchanges,
				totalConversationsCompleted: prev.totalConversationsCompleted + 1,
				averageConversationExchanges:
					newCompletionCount > 0
						? Math.round((newTotalExchanges / newCompletionCount) * 10) / 10
						: 0,

				// Phase generation stats
				totalPhasesGenerated: newTotalPhases,
				averagePhasesPerWizard:
					newCompletionCount > 0 ? Math.round((newTotalPhases / newCompletionCount) * 10) / 10 : 0,
				totalTasksGenerated: newTotalTasks,
				averageTasksPerPhase:
					newTotalPhases > 0 ? Math.round((newTotalTasks / newTotalPhases) * 10) / 10 : 0,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		recordWizardAbandon: () => {
			const prev = get().onboardingStats;
			const updated: OnboardingStats = {
				...prev,
				wizardAbandonCount: prev.wizardAbandonCount + 1,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		recordWizardResume: () => {
			const prev = get().onboardingStats;
			const updated: OnboardingStats = {
				...prev,
				wizardResumeCount: prev.wizardResumeCount + 1,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		recordTourStart: () => {
			const prev = get().onboardingStats;
			const updated: OnboardingStats = {
				...prev,
				tourStartCount: prev.tourStartCount + 1,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		recordTourComplete: (stepsViewed) => {
			const prev = get().onboardingStats;
			const newCompletionCount = prev.tourCompletionCount + 1;
			const newTotalStepsViewed = prev.tourStepsViewedTotal + stepsViewed;
			const totalTours = newCompletionCount + prev.tourSkipCount;

			const updated: OnboardingStats = {
				...prev,
				tourCompletionCount: newCompletionCount,
				tourStepsViewedTotal: newTotalStepsViewed,
				averageTourStepsViewed:
					totalTours > 0 ? Math.round((newTotalStepsViewed / totalTours) * 10) / 10 : stepsViewed,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		recordTourSkip: (stepsViewed) => {
			const prev = get().onboardingStats;
			const newSkipCount = prev.tourSkipCount + 1;
			const newTotalStepsViewed = prev.tourStepsViewedTotal + stepsViewed;
			const totalTours = prev.tourCompletionCount + newSkipCount;

			const updated: OnboardingStats = {
				...prev,
				tourSkipCount: newSkipCount,
				tourStepsViewedTotal: newTotalStepsViewed,
				averageTourStepsViewed:
					totalTours > 0 ? Math.round((newTotalStepsViewed / totalTours) * 10) / 10 : stepsViewed,
			};
			set({ onboardingStats: updated });
			window.maestro.settings.set('onboardingStats', updated);
		},

		getOnboardingAnalytics: () => {
			const stats = get().onboardingStats;
			const totalWizardAttempts = stats.wizardStartCount;
			const totalTourAttempts = stats.tourStartCount;

			return {
				wizardCompletionRate:
					totalWizardAttempts > 0
						? Math.round((stats.wizardCompletionCount / totalWizardAttempts) * 100)
						: 0,
				tourCompletionRate:
					totalTourAttempts > 0
						? Math.round((stats.tourCompletionCount / totalTourAttempts) * 100)
						: 0,
				averageConversationExchanges: stats.averageConversationExchanges,
				averagePhasesPerWizard: stats.averagePhasesPerWizard,
			};
		},

		// ============================================================================
		// Context Management Actions
		// ============================================================================

		updateContextManagementSettings: (partial) => {
			const prev = get().contextManagementSettings;
			const updated = { ...prev, ...partial };
			set({ contextManagementSettings: updated });
			window.maestro.settings.set('contextManagementSettings', updated);
		},

		// ============================================================================
		// Keyboard Mastery Actions
		// ============================================================================

		recordShortcutUsage: (shortcutId) => {
			// Until loadAllSettings resolves, the copy here is the empty default, so
			// a press now would compute Beginner and persist a one-item list. The
			// main process refuses that regression (mergeKeyboardMasteryStats); this
			// keeps the displayed level and the level-up fanfare honest as well.
			if (!get().settingsLoaded) return { newLevel: null };

			const currentStats = get().keyboardMasteryStats;

			// Skip if already tracked
			if (currentStats.usedShortcuts.includes(shortcutId)) {
				return { newLevel: null };
			}

			// Add new shortcut to the list
			const updatedShortcuts = [...currentStats.usedShortcuts, shortcutId];

			// Calculate new percentage and level over the BOUND shortcuts only - an
			// unbound one can never be fired, so counting it would make the top
			// level unreachable. Read from the live maps so a binding the user
			// cleared in Settings leaves the denominator too.
			const bound = collectBoundShortcuts(
				availableShortcuts(get().shortcuts, get().encoreFeatures),
				availableShortcuts(get().tabShortcuts, get().encoreFeatures),
				availableShortcuts(FIXED_SHORTCUTS, get().encoreFeatures)
			);
			const percentage =
				bound.length > 0
					? (countUsedBoundShortcuts(bound, updatedShortcuts) / bound.length) * 100
					: 0;
			const newLevelIndex = getLevelIndex(percentage);

			// Check if user leveled up
			const newLevel = newLevelIndex > currentStats.currentLevel ? newLevelIndex : null;

			const updated: KeyboardMasteryStats = {
				usedShortcuts: updatedShortcuts,
				currentLevel: newLevelIndex,
				lastLevelUpTimestamp: newLevel !== null ? Date.now() : currentStats.lastLevelUpTimestamp,
				lastAcknowledgedLevel: currentStats.lastAcknowledgedLevel,
			};

			set({ keyboardMasteryStats: updated });
			window.maestro.settings.set('keyboardMasteryStats', updated);

			return { newLevel };
		},

		acknowledgeKeyboardMasteryLevel: (level) => {
			const prev = get().keyboardMasteryStats;
			const updated: KeyboardMasteryStats = {
				...prev,
				lastAcknowledgedLevel: Math.max(level, prev.lastAcknowledgedLevel),
			};
			set({ keyboardMasteryStats: updated });
			window.maestro.settings.set('keyboardMasteryStats', updated);
		},

		getUnacknowledgedKeyboardMasteryLevel: () => {
			const stats = get().keyboardMasteryStats;
			const acknowledged = stats.lastAcknowledgedLevel;
			const current = stats.currentLevel;
			if (current > acknowledged) {
				return current;
			}
			return null;
		},
	};
});

// ============================================================================
// Selectors
// ============================================================================

export function selectIsLeaderboardRegistered(s: SettingsStoreState): boolean {
	return s.leaderboardRegistration !== null && s.leaderboardRegistration.emailConfirmed;
}

// ============================================================================
// Load All Settings
// ============================================================================

/**
 * Batch-load all settings from electron-store and apply them to the Zustand store.
 * Called once on app startup and again on system resume from sleep.
 */
export async function loadAllSettings(): Promise<void> {
	// Snapshot before the awaited reads below. Anything the user changes while
	// they are in flight must survive this load - see the filter before setState.
	const beforeRead = useSettingsStore.getState() as unknown as Record<string, unknown>;
	const pianolaRevisionAtRead = ++pianolaAutoWatchRevision;
	const pianolaAutoFixRevisionAtRead = ++pianolaAutoFixRevision;

	try {
		// Load settings, logger prefs, and prefetch the commit-command prompt in
		// parallel so we add zero sequential round-trips to startup, then reconcile
		// commit-command AFTER saved customAICommands are applied to the store.
		const [allSettings, savedLogLevel, savedMaxLogBuffer, prefetchedCommitPrompt] =
			await Promise.all([
				window.maestro.settings.getAll() as Promise<Record<string, unknown>>,
				window.maestro.logger.getLogLevel(),
				isWebDesktop() ? Promise.resolve(undefined) : window.maestro.logger.getMaxLogBuffer(),
				typeof window.maestro?.prompts?.get === 'function'
					? window.maestro.prompts.get('commit-command').catch(() => undefined)
					: Promise.resolve(undefined),
			]);

		// Build a single patch to apply to the store
		const patch: Partial<SettingsStoreState> = {};

		// Hydrate all declarative core settings and domain slices
		corePersistedSettings.hydrate(allSettings, patch);
		hydrateThemeSettings(allSettings, patch);
		hydrateFileExplorerSettings(allSettings, patch);
		hydrateNotificationsSettings(allSettings, patch);
		hydrateShortcutsSettings(allSettings, patch);
		hydrateBrowserTabsSettings(allSettings, patch);
		hydrateWakatimeSettings(allSettings, patch);
		hydrateDelegationGraphSettings(allSettings, patch);
		hydrateLeftPanelDisplaySettings(allSettings, patch);
		hydrateAnnotatorSettings(allSettings, patch);

		// --- Custom / non-standard fields ---

		patch.defaultTokenProxyMode = asTokenProxyMode(allSettings['defaultTokenProxyMode']) ?? 'off';

		// Reads the old Utility source into the Housekeeping slot until a map is saved.
		patch.modelMap = readModelMap((key) => allSettings[key]);

		patch.mediaModelDirectory =
			typeof allSettings['mediaModelDirectory'] === 'string'
				? allSettings['mediaModelDirectory']
				: '';

		if (allSettings['hasPriorInstallation'] !== undefined)
			patch.hasPriorInstallation = Boolean(allSettings['hasPriorInstallation']);

		// Modal sizes and textarea heights are per-screen like the panel widths: a
		// web-desktop client reads its own copy (see clientViewSettings.ts).
		const modalSizes = readClientViewSetting('modalSizes', allSettings['modalSizes']);
		if (modalSizes !== undefined) patch.modalSizes = sanitizeModalSizes(modalSizes);

		const textareaHeights = readClientViewSetting(
			'textareaHeights',
			allSettings['textareaHeights']
		);
		if (textareaHeights !== undefined)
			patch.textareaHeights = sanitizeTextareaHeights(textareaHeights);

		// Logger settings
		if (savedLogLevel !== undefined) patch.logLevel = savedLogLevel;
		if (savedMaxLogBuffer !== undefined) patch.maxLogBuffer = savedMaxLogBuffer;

		// --- Custom AI Commands (merge with defaults, skip /synopsis migration) ---

		if (
			allSettings['customAICommands'] !== undefined &&
			Array.isArray(allSettings['customAICommands'])
		) {
			const commandsById = new Map<string, CustomAICommand>();
			DEFAULT_AI_COMMANDS.forEach((cmd) => commandsById.set(cmd.id, cmd));
			(allSettings['customAICommands'] as CustomAICommand[]).forEach((cmd: CustomAICommand) => {
				// The persisted array is whatever is on disk, not necessarily CustomAICommand[]:
				// electron-store hands back hand-edited / sync-mangled / legacy-schema entries
				// unchanged. Every consumer keys off `id` (edit, save, reset, delete, React keys),
				// so an entry without one is unusable and would otherwise be stored under the
				// Map key `undefined` and rendered anyway. Skip it instead of crashing later.
				// `id`, `command` and `prompt` are all load-bearing: consumers key off
				// `id` (edit, save, reset, delete, React keys), and the panel calls
				// `command.startsWith('/')` and `prompt.substring(...)` directly, so a
				// missing one is a crash rather than a cosmetic gap. `description` is
				// only rendered, so default it instead of discarding a command the
				// user may still want.
				if (
					!cmd ||
					typeof cmd !== 'object' ||
					typeof cmd.id !== 'string' ||
					!cmd.id ||
					typeof cmd.command !== 'string' ||
					typeof cmd.prompt !== 'string'
				) {
					logger.warn('Skipping malformed customAICommands entry (missing id, command or prompt)');
					return;
				}
				if (typeof cmd.description !== 'string') {
					cmd = { ...cmd, description: '' };
				}
				// Migration: Skip old /synopsis command
				if (cmd.command === '/synopsis' || cmd.id === 'synopsis') {
					return;
				}
				// A hand-edited tier or effort that is not a level is dropped, so the
				// command runs on the agent's own value rather than a misspelled one.
				const { tier: _tier, effort: _effort, ...fields } = cmd;
				cmd = { ...fields, ...commandLevelsOf(cmd) };
				// For built-in commands, merge to allow user edits but preserve isBuiltIn flag.
				// An axis the saved entry never set takes the built-in level.
				if (commandsById.has(cmd.id)) {
					const existing = commandsById.get(cmd.id)!;
					commandsById.set(
						cmd.id,
						withBuiltInCommandLevels({ ...cmd, isBuiltIn: existing.isBuiltIn })
					);
				} else {
					commandsById.set(cmd.id, cmd);
				}
			});
			patch.customAICommands = Array.from(commandsById.values());
		}

		// --- Stats objects (merge with defaults to pick up new fields) ---

		// Hands-on time recorded before the setting split is folded in by the
		// main-process `migrateLegacyHandsOnTime`, before this read.
		if (allSettings['totalActiveTimeMs'] !== undefined) {
			patch.totalActiveTimeMs = allSettings['totalActiveTimeMs'] as number;
		}

		if (allSettings['delegationMilestone'] !== undefined) {
			patch.delegationMilestone = normalizeUnlockedMilestone(allSettings['delegationMilestone']);
		}

		if (allSettings['usageStats'] !== undefined) {
			// Merge rather than replace: this also runs on reload (system resume,
			// a peer window's write), and a peak read back from disk must never
			// lower one this window already holds. mergeUsagePeaks also sanitizes
			// a missing or non-numeric stored key to 0 instead of NaN.
			patch.usageStats = mergeUsagePeaks(
				useSettingsStore.getState().usageStats,
				allSettings['usageStats'] as Partial<MaestroUsageStats>
			);
		}

		// Bookmarks collapse lives in uiStore (it's transiently toggled by filter
		// mode at runtime), so its persisted value is hydrated directly into that
		// store rather than the settings store.
		if (allSettings['bookmarksCollapsed'] !== undefined)
			useUIStore.setState({ bookmarksCollapsed: allSettings['bookmarksCollapsed'] as boolean });

		// Hidden quota accounts live in uiStore (toggled at runtime from the Usage
		// Dashboard provider panels), so its persisted map hydrates directly there.
		if (allSettings['hiddenQuotaAccounts'] !== undefined)
			useUIStore.setState({
				hiddenQuotaAccounts: allSettings['hiddenQuotaAccounts'] as Record<string, string[]>,
			});

		// Collapsed docked plugin panels live in uiStore (toggled from the panel
		// slot header), so its persisted id list hydrates directly there. Validate
		// it is an array of strings first: a malformed stored value (null/object)
		// would otherwise reach PluginPanelSlot, which calls `.includes()` on it.
		if (Array.isArray(allSettings['hiddenPluginPanels']))
			useUIStore.setState({
				hiddenPluginPanels: (allSettings['hiddenPluginPanels'] as unknown[]).filter(
					(id): id is string => typeof id === 'string'
				),
			});

		// Usage Dashboard auto-refresh intervals live in uiStore alongside the
		// hidden-account map (both are provider-panel state), so the persisted map
		// hydrates directly there too.
		if (
			allSettings['usageRefreshIntervals'] !== undefined &&
			typeof allSettings['usageRefreshIntervals'] === 'object'
		)
			useUIStore.setState({
				usageRefreshIntervals: allSettings['usageRefreshIntervals'] as Record<string, number>,
			});

		// Resolved-snooze history lives in snoozeHistoryStore (it's appended from
		// the wake scheduler and the Snoozed Tabs modal, not from Settings), so its
		// persisted array hydrates directly there. Sanitized first: entries are
		// read straight back from disk and rendered.
		if (allSettings[SNOOZE_HISTORY_SETTINGS_KEY] !== undefined)
			useSnoozeHistoryStore.setState({
				entries: sanitizeSnoozeHistory(allSettings[SNOOZE_HISTORY_SETTINGS_KEY]),
			});

		// Floating media player geometry lives in mediaPlaybackStore so the
		// drag/resize handlers can read and write it without a settings
		// round-trip. (Per-modal `modalSizes` is NOT hydrated here: rc keeps it in
		// settingsStore behind sanitizeModalSizes, hydrated above with the other
		// settings-owned keys.)
		// Position and per-kind width only: the player's height is derived from
		// whatever is loaded (audio has no picture, video wants its own aspect
		// ratio), so it is not a stored number.
		// Per-screen too: a web-desktop client reads its own copy.
		const mediaFloat = readClientViewSetting(
			MEDIA_FLOAT_SETTINGS_KEY,
			allSettings[MEDIA_FLOAT_SETTINGS_KEY]
		);
		if (mediaFloat !== undefined) {
			const float = sanitizeMediaFloat(mediaFloat);
			if (float)
				useMediaPlaybackStore.setState({
					floatPosition: { top: float.top, left: float.left },
					floatWidths: float.widths,
				});
		}

		// The play queue outlives a restart so a half-listened playlist is still
		// there tomorrow. It comes back hidden, paused, and DORMANT: restoring
		// what was queued should not start a podcast at launch, and it should not
		// put media controls in the Left Bar header either, since the user has not
		// played anything yet. The command palette's "Open Media Player" is what
		// reaches a dormant queue, and the first thing the user opens or
		// queues wakes it. Recently played is NOT restored - it is per-session by
		// design.
		//
		// RESTORE ONLY ONTO AN EMPTY PLAYER. `loadAllSettings` is not a
		// startup-only call - it re-runs on system resume, whenever an external
		// settings edit is detected (maestro-cli, a peer window), and after a
		// remote set-setting. Re-applying the snapshot there took a player the
		// user was listening to and set `dismissed` AND `dormant`, which hides the
		// widget and suppresses the Left Bar pill that is the only thing it parks
		// in: the player did not minimize, it vanished, with the track still
		// playing from nowhere. It also swapped `items` / `activeItemId` for
		// whatever was last flushed to disk, so the file the user opened was
		// replaced by an older queue.
		//
		// Anything already loaded means this snapshot is stale by definition - it
		// describes a session that has since moved on - so the live store wins and
		// the read is skipped entirely. That also makes the hydration idempotent,
		// which matters because a second `useSettings` mount calls it again.
		//
		// A media REPLICA (the primary window while the player has its own desktop
		// window) skips it too: the widget window owns the queue, hydrates it, and
		// publishes the snapshot this window shows.
		const mediaAlreadyLoaded = (): boolean => {
			const media = useMediaPlaybackStore.getState();
			return media.activeItemId !== null || media.items.length > 0;
		};
		if (
			allSettings[MEDIA_QUEUE_SETTINGS_KEY] !== undefined &&
			isMediaQueuePersistEnabled() &&
			!mediaAlreadyLoaded()
		) {
			const stored = allSettings[MEDIA_QUEUE_SETTINGS_KEY] as PersistedMediaQueue | null;
			const items = sanitizeMediaItems(stored?.items);
			if (items.length > 0) {
				const ids = new Set(items.map((item) => item.id));
				const storedActive = stored?.activeItemId;
				useMediaPlaybackStore.setState({
					items,
					activeItemId:
						typeof storedActive === 'string' && ids.has(storedActive) ? storedActive : items[0].id,
					resumeTimes: sanitizeMediaTimes(stored?.resumeTimes, ids),
					durations: sanitizeMediaTimes(stored?.durations, ids),
					dismissed: true,
					dormant: true,
					playing: false,
					pendingAutoplay: false,
				});
			}
		}

		if (Array.isArray(allSettings['didYouKnowSeenTipIds']))
			patch.didYouKnowSeenTipIds = allSettings['didYouKnowSeenTipIds'] as string[];

		if (allSettings['persistentWebLink'] !== undefined)
			patch.persistentWebLink = allSettings['persistentWebLink'] as boolean;

		if (allSettings['preventSleepEnabled'] !== undefined)
			patch.preventSleepEnabled = allSettings['preventSleepEnabled'] as boolean;

		if (allSettings['preventDisplaySleepEnabled'] !== undefined)
			patch.preventDisplaySleepEnabled = allSettings['preventDisplaySleepEnabled'] as boolean;

		// Throughput Gauge settings (each field validated on its own)
		if (allSettings[THROUGHPUT_GAUGE_SETTINGS_KEY] !== undefined) {
			patch.throughputGaugeSettings = resolveThroughputGaugeSettings(
				allSettings[THROUGHPUT_GAUGE_SETTINGS_KEY]
			);
		}

		// Sketch Book settings (the cloud screening consent; malformed entries read as no consent)
		if (allSettings[SKETCH_BOOK_SETTINGS_KEY] !== undefined) {
			patch.sketchBookSettings = normalizeSketchBookSettings(allSettings[SKETCH_BOOK_SETTINGS_KEY]);
		}

		// OMP Workbench settings
		if (allSettings[OMP_WORKBENCH_SETTINGS_KEY] !== undefined) {
			patch.ompWorkbenchSettings = resolveOmpWorkbenchSettings(
				allSettings[OMP_WORKBENCH_SETTINGS_KEY]
			);
		}

		// Toolbar visibility merges with defaults so new buttons added in a
		// future release default to visible even for users with persisted state.
		if (allSettings['filePreviewToolbarVisibility'] !== undefined) {
			patch.filePreviewToolbarVisibility = {
				...DEFAULT_FILE_PREVIEW_TOOLBAR_VISIBILITY,
				...(allSettings['filePreviewToolbarVisibility'] as Partial<FilePreviewToolbarVisibility>),
			};
		}

		if (
			allSettings['autoRunMaxTaskDurationMin'] === undefined &&
			allSettings['autoRunInactivityTimeoutMin'] === 0
		) {
			// One-shot migration for installs that chose "Unlimited" inactivity (0)
			// and never persisted the absolute cap: preserve unlimited intent and
			// write the key so this branch does not re-run on future loads.
			patch.autoRunMaxTaskDurationMin = 0;
			window.maestro.settings.set('autoRunMaxTaskDurationMin', 0);
		}

		patch.pianolaAutoFixEnabled = allSettings['pianolaAutoFixEnabled'] === true;
		patch.pianolaAutoWatchNewAgents = allSettings['pianolaAutoWatchNewAgents'] === true;

		// On a RELOAD (system resume, another window's write), drop any key the user
		// changed while the reads above were in flight. This load is several IPC
		// round trips long, so reapplying the older snapshot on top of live typing
		// loses keystrokes and yanks the caret to the end of the field. Those edits
		// persisted themselves on the way in, so the in-memory value is the newer
		// one. Skipped on the initial hydration, where the store still holds
		// defaults and every disk value must land.
		if (beforeRead.settingsLoaded === true) {
			const live = useSettingsStore.getState() as unknown as Record<string, unknown>;
			const patchKeys = patch as unknown as Record<string, unknown>;
			for (const key of Object.keys(patchKeys)) {
				// Repair permission has operation ordering below: an older save may
				// acknowledge during this read without making its value newer.
				if (key === 'pianolaAutoFixEnabled') continue;
				if (live[key] !== beforeRead[key]) {
					delete patchKeys[key];
				}
			}
		}

		// Even an identical persisted value supersedes older save acknowledgements.
		if (patch.pianolaAutoFixEnabled !== undefined) {
			if (pianolaAutoFixRevisionAtRead > pianolaAutoFixAppliedRevision) {
				pianolaAutoFixAppliedRevision = pianolaAutoFixRevisionAtRead;
			} else {
				delete patch.pianolaAutoFixEnabled;
			}
		}
		if (patch.pianolaAutoWatchNewAgents !== undefined) {
			if (pianolaRevisionAtRead > pianolaAutoWatchAppliedRevision) {
				pianolaAutoWatchAppliedRevision = pianolaRevisionAtRead;
			} else {
				delete patch.pianolaAutoWatchNewAgents;
			}
		}

		// Apply the entire patch in one setState call
		patch.settingsLoaded = true;
		useSettingsStore.setState(patch);

		// Reconcile the /commit prompt AFTER saved customAICommands are in the store:
		// a newer commit-command customization takes precedence over any older saved
		// /commit entry, while an uncustomized install still migrates legacy overrides.
		if (prefetchedCommitPrompt?.success) {
			await loadSettingsStorePrompts(false, prefetchedCommitPrompt).catch(() => {});
		}

		// Deliberately not awaited: it reads the Cue database over IPC and only
		// refines a display subtotal, so it must not hold up settings load.
		void backfillCueTimeIfNeeded(allSettings['cueTimeBackfillApplied'] === true);
	} catch (error) {
		logger.error('[Settings] Failed to load settings:', undefined, error);
		// Mark settings as loaded even if there was an error (use defaults)
		useSettingsStore.setState({ settingsLoaded: true });
	}
}

/**
 * Resolves once the first settings load has finished (at once if it already
 * has). For startup code that runs in parallel with {@link loadAllSettings} and
 * must not act on the store's initial values. A failed load also settles it.
 */
export function whenSettingsLoaded(): Promise<void> {
	if (useSettingsStore.getState().settingsLoaded) return Promise.resolve();
	return new Promise((resolve) => {
		const unsubscribe = useSettingsStore.subscribe((state) => {
			if (!state.settingsLoaded) return;
			unsubscribe();
			resolve();
		});
	});
}

/**
 * One-time backfill of `autoRunStats.cueTimeMs`.
 *
 * Cue and Auto Run time were credited through one identical code path before
 * the split existed, so the Cue share of the already-accrued `cumulativeTimeMs`
 * cannot be recovered from settings alone. The Cue database still holds per-run
 * durations for its retention window, so this reconstructs the Cue share from
 * there using the engine's own crediting rule.
 *
 * This only re-attributes time already inside `cumulativeTimeMs` - it never adds
 * to the total, and is clamped so the subtotal can't exceed it. History older
 * than the Cue retention window is unrecoverable and stays attributed to Auto
 * Run, so the result is a floor, not an exact split.
 */
async function backfillCueTimeIfNeeded(alreadyApplied: boolean): Promise<void> {
	if (alreadyApplied) return;
	try {
		const historicalCreditMs = await window.maestro.cueStats.getHistoricalConductorCredit();
		// Mark applied regardless of the amount: a user with no retained Cue
		// history should not re-query the database on every launch.
		window.maestro.settings.set('cueTimeBackfillApplied', true);
		if (!Number.isFinite(historicalCreditMs) || historicalCreditMs <= 0) return;

		const prev = useSettingsStore.getState().autoRunStats;
		// Take the larger of the two: live Cue credit may already have accrued
		// between app launch and this call, and that time is also represented in
		// the historical total once its run completed.
		const cueTimeMs = Math.min(
			Math.max(prev.cueTimeMs ?? 0, historicalCreditMs),
			prev.cumulativeTimeMs
		);
		if (cueTimeMs === (prev.cueTimeMs ?? 0)) return;

		const updated: AutoRunStats = { ...prev, cueTimeMs };
		useSettingsStore.setState({ autoRunStats: updated });
		window.maestro.settings.set('autoRunStats', updated);
		logger.info(
			`[Settings] Backfilled Cue Conductor time from cue.db: ${Math.round(cueTimeMs / 60000)} minutes`
		);
	} catch (error) {
		// A missing/failed Cue database just means no historical split is
		// available. Leave the flag unset so a later launch can retry.
		logger.warn('[Settings] Cue time backfill skipped', undefined, error);
	}
}

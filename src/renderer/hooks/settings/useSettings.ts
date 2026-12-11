/**
 * useSettings - Thin adapter over settingsStore
 *
 * Delegates all state and actions to the Zustand settingsStore.
 * Keeps 3 DOM/lifecycle side effects that require React hooks:
 * 1. Load settings on mount
 * 2. Reload settings on system resume from sleep
 * 3. Apply font size to document root element
 *
 * The UseSettingsReturn interface is unchanged - zero consumer changes needed.
 */

import { useEffect } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { shallow } from 'zustand/shallow';
import type { BrowserConfirmPolicy } from '../../../shared/coworkingBrowser';
import type { ModelMap } from '../../../shared/local-models/model-map';
import type { TokenProxyMode } from '../../../shared/local-models/token-proxy';
import type {
	ThemeId,
	ThemeColors,
	Shortcut,
	CustomAICommand,
	AutoRunStats,
	MaestroUsageStats,
	OnboardingStats,
	LeaderboardRegistration,
	ContextManagementSettings,
	KeyboardMasteryStats,
	ThinkingMode,
	DirectorNotesSettings,
	EncoreFeatureFlags,
} from '../../types';
import type { FileExplorerIconTheme } from '../../utils/fileExplorerIcons/shared';
import type { ToastWidth } from '../../../shared/toastWidth';
import type { ToastPosition } from '../../../shared/toastPosition';
import type { SpokenNoticeMode } from '../../../shared/spokenNotices';
import type { GlossLevel } from '../../../shared/themeGloss';
import type { QuickChatSettings } from '../../../shared/quickChat';
import type { ThroughputGaugeSettings } from '../../../shared/throughputGauge';
import {
	useSettingsStore,
	loadAllSettings,
	selectIsLeaderboardRegistered,
} from '../../stores/settingsStore';
import type { SettingsStore } from '../../stores/settingsStore';
import type {
	DocumentGraphLayoutType,
	FilePreviewToolbarButton,
	FilePreviewToolbarVisibility,
} from '../../stores/settingsStore';
import type {
	DelegationGraphLayouts,
	DelegationScopeLayout,
} from '../../stores/settingsDelegationGraphSlice';
import type { DelegationGraphScope } from '../../../shared/delegationGraph';
import type { ModalResizeKey, ModalSize, ModalSizes } from '../../utils/modalSizing';
import { notifyToast } from '../../stores/notificationStore';
import { describeGlobalHotkeyStatus, globalHotkeyLabel } from '../../../shared/global-hotkeys';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { logger } from '../../utils/logger';
import type {
	HeadingLevel,
	HeadingTypography,
	TypographySurface,
} from '../../../shared/typography';
import type { TypographyPresetId } from '../../../shared/typographyPresets';
import type { TypographySnapshot } from '../../../shared/typographySnapshot';
import {
	usePublishTypographyVars,
	useReloadSettingsOnExternalChange,
} from './useWindowSettingsSync';

export interface UseSettingsReturn {
	// Loading state
	settingsLoaded: boolean;

	// Conductor Profile (About Me)
	conductorProfile: string;
	setConductorProfile: (value: string) => void;

	// Global show-Maestro hotkey (system-wide). Empty array = unset.
	globalShowHotkey: string[];
	setGlobalShowHotkey: (value: string[]) => void;

	// Shell settings
	defaultShell: string;
	setDefaultShell: (value: string) => void;
	customShellPath: string;
	setCustomShellPath: (value: string) => void;
	shellArgs: string;
	setShellArgs: (value: string) => void;
	shellEnvVars: Record<string, string>;
	setShellEnvVars: (value: Record<string, string>) => void;
	/** Variables switched off in the editor: kept for later, never spawned with. */
	shellEnvVarsDisabled: Record<string, string>;
	setShellEnvVarsDisabled: (value: Record<string, string>) => void;
	defaultTokenProxyMode: TokenProxyMode;
	setDefaultTokenProxyMode: (value: TokenProxyMode) => Promise<void>;

	// Pianola auto-watch
	pianolaAutoWatchNewAgents: boolean;
	pianolaAutoFixEnabled: boolean;
	setPianolaAutoFixEnabled: (value: boolean) => Promise<void>;
	setPianolaAutoWatchNewAgents: (value: boolean) => Promise<void>;

	// Host media tools
	mediaModelDirectory: string;
	setMediaModelDirectory: (value: string) => Promise<boolean>;

	// GitHub CLI settings
	ghPath: string;
	setGhPath: (value: string) => void;

	// Font settings
	fontFamily: string;
	terminalFontFamily: string;
	chatFontFamily: string;
	filePreviewFontFamily: string;
	fileEditorFontFamily: string;
	documentGraphFontFamily: string;
	fontSize: number;
	setFontFamily: (value: string) => void;
	setTerminalFontFamily: (value: string) => void;
	setChatFontFamily: (value: string) => void;
	setFilePreviewFontFamily: (value: string) => void;
	setFileEditorFontFamily: (value: string) => void;
	setFontSize: (value: number) => void;
	chatFontSize: number;
	terminalFontSize: number;
	filePreviewFontSize: number;
	fileEditorFontSize: number;
	documentGraphFontSize: number;
	fontZoom: number;
	setSurfaceFontFamily: (surface: TypographySurface, value: string) => void;
	setSurfaceFontSize: (surface: TypographySurface, value: number) => void;
	setFontZoom: (value: number) => void;
	headingTypography: HeadingTypography;
	setHeadingFontFamily: (level: HeadingLevel, value: string) => void;
	setHeadingFontSize: (level: HeadingLevel, value: number) => void;
	resetHeadingTypography: (level?: HeadingLevel) => void;
	resetTypography: (id: TypographyPresetId) => void;
	typographySnapshot: TypographySnapshot | null;
	saveTypographySnapshot: () => void;
	restoreTypographySnapshot: () => void;
	typographyPromptSeen: boolean;
	setTypographyPromptSeen: (value: boolean) => void;
	themePromptSeen: boolean;
	setThemePromptSeen: (value: boolean) => void;
	updatesPromptSeen: boolean;
	setUpdatesPromptSeen: (value: boolean) => void;
	agentPowersPromptSeen: boolean;
	setAgentPowersPromptSeen: (value: boolean) => void;

	// UI settings
	activeThemeId: ThemeId;
	setActiveThemeId: (value: ThemeId) => void;
	themeFollowSystem: boolean;
	setThemeFollowSystem: (value: boolean) => void;
	lightThemeId: ThemeId;
	setLightThemeId: (value: ThemeId) => void;
	darkThemeId: ThemeId;
	setDarkThemeId: (value: ThemeId) => void;
	customThemeColors: ThemeColors;
	setCustomThemeColors: (value: ThemeColors) => void;
	customThemeBaseId: ThemeId;
	setCustomThemeBaseId: (value: ThemeId) => void;
	enterToSendAI: boolean;
	setEnterToSendAI: (value: boolean) => void;
	enterToSendAIExpanded: boolean;
	setEnterToSendAIExpanded: (value: boolean) => void;
	relayArchiveHours: number;
	setRelayArchiveHours: (value: number) => void;
	defaultSaveToHistory: boolean;
	setDefaultSaveToHistory: (value: boolean) => void;
	synopsisDebounceSeconds: number;
	setSynopsisDebounceSeconds: (value: number) => void;

	// Default thinking toggle (three states: 'off' | 'on' | 'sticky')
	defaultShowThinking: ThinkingMode;
	setDefaultShowThinking: (value: ThinkingMode) => void;
	// Global tool-call visibility toggle (Settings -> General)
	showToolCalls: boolean;
	setShowToolCalls: (value: boolean) => void;
	leftSidebarWidth: number;
	rightPanelWidth: number;
	modalSizes: ModalSizes;
	markdownEditMode: boolean;
	chatRawTextMode: boolean;
	groupChatAutoScroll: boolean;
	bionifyReadingMode: boolean;
	bionifyIntensity: number;
	bionifyAlgorithm: string;
	setLeftSidebarWidth: (value: number) => void;
	setRightPanelWidth: (value: number) => void;
	setModalSize: (key: ModalResizeKey, value: ModalSize) => void;
	resetModalSize: (key: ModalResizeKey) => void;
	resetModalSizes: () => void;
	setMarkdownEditMode: (value: boolean) => void;
	setChatRawTextMode: (value: boolean) => void;
	setGroupChatAutoScroll: (value: boolean) => void;
	setBionifyReadingMode: (value: boolean) => void;
	setBionifyIntensity: (value: number) => void;
	setBionifyAlgorithm: (value: string) => void;
	showHiddenFiles: boolean;
	setShowHiddenFiles: (value: boolean) => void;
	fileExplorerIconTheme: FileExplorerIconTheme;
	setFileExplorerIconTheme: (value: FileExplorerIconTheme) => void;
	toastWidth: ToastWidth;
	setToastWidth: (value: ToastWidth) => void;
	toastPosition: ToastPosition;
	setToastPosition: (value: ToastPosition) => void;

	// Logging settings
	logLevel: string;
	setLogLevel: (value: string) => void;
	maxLogBuffer: number;
	setMaxLogBuffer: (value: number) => void;

	// Output settings
	maxOutputLines: number;
	setMaxOutputLines: (value: number) => void;

	// Notification settings
	osNotificationsEnabled: boolean;
	setOsNotificationsEnabled: (value: boolean) => void;
	audioFeedbackEnabled: boolean;
	setAudioFeedbackEnabled: (value: boolean) => void;
	audioFeedbackCommand: string;
	setAudioFeedbackCommand: (value: string) => void;
	toastDuration: number;
	notificationCenterEnabled: boolean;
	setNotificationCenterEnabled: (value: boolean) => void;
	notificationCenterLarge: boolean;
	setNotificationCenterLarge: (value: boolean) => void;
	notificationCenterDetails: boolean;
	setNotificationCenterDetails: (value: boolean) => void;
	notificationCenterKeyboardNavigation: boolean;
	setNotificationCenterKeyboardNavigation: (value: boolean) => void;
	notificationHistoryQueuedReplies: boolean;
	setNotificationHistoryQueuedReplies: (value: boolean) => void;
	notificationHistoryAutoRunTasks: boolean;
	setNotificationHistoryAutoRunTasks: (value: boolean) => void;
	setToastDuration: (value: number) => void;
	idleNotificationEnabled: boolean;
	setIdleNotificationEnabled: (value: boolean) => void;
	idleNotificationCommand: string;
	setIdleNotificationCommand: (value: string) => void;
	spokenNotices: SpokenNoticeMode;
	setSpokenNotices: (value: SpokenNoticeMode) => void;

	// Update settings
	checkForUpdatesOnStartup: boolean;
	setCheckForUpdatesOnStartup: (value: boolean) => void;
	// Install a downloaded update and restart on its own once no work would be lost
	autoInstallUpdates: boolean;
	setAutoInstallUpdates: (value: boolean) => void;
	autoInstallUpdatesMaxWaitHours: number;
	setAutoInstallUpdatesMaxWaitHours: (value: number) => void;
	// Auto-resume paused agents when provider limits/credits become available again
	autoResumeOnLimit: boolean;
	setAutoResumeOnLimit: (value: boolean) => void;
	autoResumeCheckIntervalHours: number;
	setAutoResumeCheckIntervalHours: (value: number) => void;
	autoResumeGiveUpDays: number;
	setAutoResumeGiveUpDays: (value: number) => void;
	enableBetaUpdates: boolean;
	setEnableBetaUpdates: (value: boolean) => void;
	// Signed Claude Code dialog fixes (harness rules) from runmaestro.ai
	harnessRuleUpdates: boolean;
	setHarnessRuleUpdates: (value: boolean) => void;

	// Crash reporting settings
	crashReportingEnabled: boolean;
	setCrashReportingEnabled: (value: boolean) => void;

	// Log Viewer settings
	logViewerSelectedLevels: string[];
	setLogViewerSelectedLevels: (value: string[]) => void;

	// Shortcuts
	shortcuts: Record<string, Shortcut>;
	setShortcuts: (value: Record<string, Shortcut>) => void;
	tabShortcuts: Record<string, Shortcut>;
	setTabShortcuts: (value: Record<string, Shortcut>) => void;

	// Custom AI Commands
	customAICommands: CustomAICommand[];
	setCustomAICommands: (value: CustomAICommand[]) => void;

	// Standalone active time (migrated from globalStats.totalActiveTimeMs)
	totalActiveTimeMs: number;
	setTotalActiveTimeMs: (value: number) => void;
	addTotalActiveTimeMs: (delta: number) => void;

	// Auto-run Stats (persistent across restarts)
	autoRunStats: AutoRunStats;
	setAutoRunStats: (value: AutoRunStats) => void;
	recordAutoRunComplete: (elapsedTimeMs: number) => {
		newBadgeLevel: number | null;
		isNewRecord: boolean;
	};
	updateAutoRunProgress: (currentRunElapsedMs: number) => {
		newBadgeLevel: number | null;
		isNewRecord: boolean;
	};
	acknowledgeBadge: (level: number) => void;
	getUnacknowledgedBadgeLevel: () => number | null;

	// Usage Stats (peak tracking for achievements image)
	usageStats: MaestroUsageStats;
	setUsageStats: (value: MaestroUsageStats) => void;
	updateUsageStats: (currentValues: Partial<MaestroUsageStats>) => void;

	// UI collapse states (persistent)
	ungroupedCollapsed: boolean;
	setUngroupedCollapsed: (value: boolean) => void;
	groupChatsExpanded: boolean;
	setGroupChatsExpanded: (value: boolean) => void;
	starredSessionsCollapsed: boolean;
	setStarredSessionsCollapsed: (value: boolean) => void;

	// Onboarding settings
	tourCompleted: boolean;
	setTourCompleted: (value: boolean) => void;
	didYouKnowEnabled: boolean;
	setDidYouKnowEnabled: (value: boolean) => void;
	didYouKnowSeenTipIds: string[];
	setDidYouKnowSeenTipIds: (value: string[]) => void;
	didYouKnowSeed: number;
	setDidYouKnowSeed: (value: number) => void;
	firstAutoRunCompleted: boolean;
	setFirstAutoRunCompleted: (value: boolean) => void;

	// Onboarding Stats (persistent, local-only analytics)
	onboardingStats: OnboardingStats;
	setOnboardingStats: (value: OnboardingStats) => void;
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

	// Leaderboard Registration (persistent)
	leaderboardRegistration: LeaderboardRegistration | null;
	setLeaderboardRegistration: (value: LeaderboardRegistration | null) => void;
	isLeaderboardRegistered: boolean;

	// Web Interface settings
	webInterfaceAutoStart: boolean;
	setWebInterfaceAutoStart: (value: boolean) => void;
	webInterfaceUseCustomPort: boolean;
	setWebInterfaceUseCustomPort: (value: boolean) => void;
	webInterfaceCustomPort: number;
	setWebInterfaceCustomPort: (value: number) => void;

	// Context Management settings
	contextManagementSettings: ContextManagementSettings;
	setContextManagementSettings: (value: ContextManagementSettings) => void;
	updateContextManagementSettings: (partial: Partial<ContextManagementSettings>) => void;

	// Keyboard Mastery (gamification for shortcut usage)
	keyboardMasteryStats: KeyboardMasteryStats;
	setKeyboardMasteryStats: (value: KeyboardMasteryStats) => void;
	recordShortcutUsage: (shortcutId: string) => { newLevel: number | null };
	acknowledgeKeyboardMasteryLevel: (level: number) => void;
	getUnacknowledgedKeyboardMasteryLevel: () => number | null;

	// Accessibility settings
	colorBlindMode: boolean;
	setColorBlindMode: (value: boolean) => void;

	// Surface gloss (app-chrome lighting; changes no theme color)
	themeGloss: GlossLevel;
	setThemeGloss: (value: GlossLevel) => void;

	// Tab filtering settings
	showStarredInUnreadFilter: boolean;
	setShowStarredInUnreadFilter: (value: boolean) => void;
	showFilePreviewsInUnreadFilter: boolean;
	setShowFilePreviewsInUnreadFilter: (value: boolean) => void;
	showTerminalTabsInUnreadFilter: boolean;
	setShowTerminalTabsInUnreadFilter: (value: boolean) => void;
	showBrowserTabsInUnreadFilter: boolean;
	setShowBrowserTabsInUnreadFilter: (value: boolean) => void;
	useCmd0AsLastTab: boolean;
	setUseCmd0AsLastTab: (value: boolean) => void;
	showBrowserTabDomain: boolean;
	setShowBrowserTabDomain: (value: boolean) => void;
	tabBarWheelScroll: boolean;
	setTabBarWheelScroll: (value: boolean) => void;
	showTabCountBadge: boolean;
	setShowTabCountBadge: (value: boolean) => void;

	// Document Graph settings
	documentGraphShowExternalLinks: boolean;
	setDocumentGraphShowExternalLinks: (value: boolean) => void;
	documentGraphConfirmClose: boolean;
	setDocumentGraphConfirmClose: (value: boolean) => void;
	documentGraphMaxNodes: number;
	setDocumentGraphMaxNodes: (value: number) => void;
	documentGraphPreviewCharLimit: number;
	setDocumentGraphPreviewCharLimit: (value: number) => void;
	documentGraphLayoutType: DocumentGraphLayoutType;
	setDocumentGraphLayoutType: (value: DocumentGraphLayoutType) => void;

	// Stats settings
	statsCollectionEnabled: boolean;
	setStatsCollectionEnabled: (value: boolean) => void;
	defaultStatsTimeRange: 'day' | 'week' | 'month' | 'quarter' | 'year' | 'all';
	setDefaultStatsTimeRange: (value: 'day' | 'week' | 'month' | 'quarter' | 'year' | 'all') => void;

	// Power management settings
	preventSleepEnabled: boolean;
	setPreventSleepEnabled: (value: boolean) => Promise<void>;
	preventDisplaySleepEnabled: boolean;
	setPreventDisplaySleepEnabled: (value: boolean) => Promise<void>;

	// Rendering settings
	disableGpuAcceleration: boolean;
	setDisableGpuAcceleration: (value: boolean) => void;
	disableConfetti: boolean;
	setDisableConfetti: (value: boolean) => void;

	// Local file indexing ignore patterns
	localIgnorePatterns: string[];
	setLocalIgnorePatterns: (value: string[]) => void;
	localHonorGitignore: boolean;
	setLocalHonorGitignore: (value: boolean) => void;

	// File explorer indexing limits (global)
	fileExplorerMaxDepth: number;
	setFileExplorerMaxDepth: (value: number) => void;
	fileExplorerMaxEntries: number;
	setFileExplorerMaxEntries: (value: number) => void;
	sshReduceEntryCapEnabled: boolean;
	setSshReduceEntryCapEnabled: (value: boolean) => void;
	sshReduceEntryCapFraction: number;
	setSshReduceEntryCapFraction: (value: number) => void;

	// SSH Remote file indexing settings
	sshRemoteIgnorePatterns: string[];
	setSshRemoteIgnorePatterns: (value: string[]) => void;
	sshRemoteHonorGitignore: boolean;
	setSshRemoteHonorGitignore: (value: boolean) => void;
	federationAutoMove: boolean;
	setFederationAutoMove: (value: boolean) => void;
	federationHostedAgents: boolean;
	setFederationHostedAgents: (value: boolean) => void;

	// Browser settings
	useSystemBrowser: boolean;
	setUseSystemBrowser: (value: boolean) => void;
	browserHomeUrl: string;
	setBrowserHomeUrl: (value: string) => void;
	htmlDoubleClickOpensInBrowser: boolean;
	setHtmlDoubleClickOpensInBrowser: (value: boolean) => void;
	browserTabKeepAlive: 'off' | 'recent' | 'all';
	setBrowserTabKeepAlive: (value: 'off' | 'recent' | 'all') => void;
	browserTabKeepAliveLimit: number;
	setBrowserTabKeepAliveLimit: (value: number) => void;
	designModeCollapsePanels: boolean;
	setDesignModeCollapsePanels: (value: boolean) => void;

	// Automatic tab naming settings
	automaticTabNamingEnabled: boolean;
	setAutomaticTabNamingEnabled: (value: boolean) => void;
	shortenLongTabNames: boolean;
	setShortenLongTabNames: (value: boolean) => void;

	// Model Map: the Agent and Housekeeping models System Two tasks point at
	modelMap: ModelMap;
	setModelMap: (value: ModelMap) => void;

	// Primary Agent (#2050): default receiver of the user's input
	primaryAgentId: string | null;
	setPrimaryAgentId: (value: string | null) => void;

	// Where new tabs are inserted in the tab bar (per content type)
	newTabPlacement: 'end' | 'after-current';
	setNewTabPlacement: (value: 'end' | 'after-current') => void;
	newBrowserTabPlacement: 'end' | 'after-current';
	setNewBrowserTabPlacement: (value: 'end' | 'after-current') => void;
	newTerminalPlacement: 'end' | 'after-current';
	setNewTerminalPlacement: (value: 'end' | 'after-current') => void;
	openedFilePlacement: 'end' | 'after-current';
	setOpenedFilePlacement: (value: 'end' | 'after-current') => void;

	// File tab auto-refresh settings
	fileTabAutoRefreshEnabled: boolean;
	setFileTabAutoRefreshEnabled: (value: boolean) => void;

	// Windows warning suppression
	suppressWindowsWarning: boolean;
	setSuppressWindowsWarning: (value: boolean) => void;

	// Message alignment
	userMessageAlignment: 'left' | 'right';
	setUserMessageAlignment: (value: 'left' | 'right') => void;

	// Encore Features - optional features disabled by default
	encoreFeatures: EncoreFeatureFlags;
	setEncoreFeatures: (value: EncoreFeatureFlags) => void;

	// Symphony registry URLs (additional user-configured registries)
	symphonyRegistryUrls: string[];
	setSymphonyRegistryUrls: (value: string[]) => void;

	// Coworking browser interaction (agent ids allowed to use browser tools)
	coworkingBrowserInteraction: string[];
	setCoworkingBrowserInteraction: (value: string[]) => void;
	coworkingBrowserInteractionConfirm: Record<string, BrowserConfirmPolicy>;
	coworkingBrowserTypingWithoutConfirmation: string[];
	setCoworkingBrowserInteractionConfirm: (value: Record<string, BrowserConfirmPolicy>) => void;
	setCoworkingBrowserTypingWithoutConfirmation: (value: string[]) => void;
	coworkingBackgroundBrowsers: boolean;
	setCoworkingBackgroundBrowsers: (value: boolean) => void;
	coworkingBackgroundBrowsersLimit: number;
	setCoworkingBackgroundBrowsersLimit: (value: number) => void;

	// Dataview: DataviewJS switch and the trusted vault roots (D3)
	dataviewJsEnabled: boolean;
	setDataviewJsEnabled: (value: boolean) => void;
	dataviewJsTrustedRoots: string[];
	setDataviewJsTrustedRoots: (value: string[]) => void;

	// Forced Parallel Execution
	forcedParallelExecution: boolean;
	setForcedParallelExecution: (value: boolean) => void;
	forcedParallelAcknowledged: boolean;
	setForcedParallelAcknowledged: (value: boolean) => void;
	forcedParallelAlways: boolean;
	setForcedParallelAlways: (value: boolean) => void;
	sendButtonMenu: boolean;
	setSendButtonMenu: (value: boolean) => void;
	crossAgentMentionsWritable: boolean;
	setCrossAgentMentionsWritable: (value: boolean) => void;
	maxConsultationsPerTurn: number;
	setMaxConsultationsPerTurn: (value: number) => void;
	crossAgentHandoffsWritable: boolean;
	setCrossAgentHandoffsWritable: (value: boolean) => void;

	// Director's Notes settings
	directorNotesSettings: DirectorNotesSettings;
	setDirectorNotesSettings: (value: DirectorNotesSettings) => void;

	// Quick Chat settings (hotkey, agent, ephemeral/persistent defaults)
	quickChatSettings: QuickChatSettings;
	setQuickChatSettings: (value: QuickChatSettings) => void;

	// Throughput Gauge settings (scope, metric, layout, style, rate window)
	throughputGaugeSettings: ThroughputGaugeSettings;
	setThroughputGaugeSettings: (value: ThroughputGaugeSettings) => Promise<boolean>;

	// Maestro Cue history retention (days kept in cue.db)
	cueHistoryRetentionDays: number;
	setCueHistoryRetentionDays: (value: number) => void;

	// Collapse repeated Cue runs in the History panel into one row per trigger
	groupCueEntries: boolean;
	setGroupCueEntries: (value: boolean) => void;

	// WakaTime integration settings
	wakatimeApiKey: string;
	setWakatimeApiKey: (value: string) => void;
	wakatimeEnabled: boolean;
	setWakatimeEnabled: (value: boolean) => void;
	wakatimeDetailedTracking: boolean;
	setWakatimeDetailedTracking: (value: boolean) => void;

	// Delegation Graph: saved layout and agent positions, per scope
	delegationGraphLayouts: DelegationGraphLayouts;
	setDelegationScopeLayout: (scope: DelegationGraphScope, value: DelegationScopeLayout) => void;
	resetDelegationScopeLayout: (scope: DelegationGraphScope) => void;

	// Window chrome settings
	useNativeTitleBar: boolean;
	setUseNativeTitleBar: (value: boolean) => void;
	autoHideMenuBar: boolean;
	setAutoHideMenuBar: (value: boolean) => void;

	// Main header panel pill toggles
	showAgentName: boolean;
	setShowAgentName: (value: boolean) => void;
	showSessionIdPill: boolean;
	setShowSessionIdPill: (value: boolean) => void;
	showSessionCostPill: boolean;
	setShowSessionCostPill: (value: boolean) => void;
	showProviderModePill: boolean;
	setShowProviderModePill: (value: boolean) => void;

	// Worktree display in left panel agent list
	showWorktreePill: boolean;
	setShowWorktreePill: (value: boolean) => void;
	showWorktreeBranchName: boolean;
	setShowWorktreeBranchName: (value: boolean) => void;
	showWorktreeProvider: boolean;
	setShowWorktreeProvider: (value: boolean) => void;

	// Left side panel
	showStarredSessionsSection: boolean;
	setShowStarredSessionsSection: (value: boolean) => void;
	showLeftPanelGroupMemberCount: boolean;
	setShowLeftPanelGroupMemberCount: (value: boolean) => void;
	showLeftPanelCollapsedInitials: boolean;
	setShowLeftPanelCollapsedInitials: (value: boolean) => void;
	leftPanelCollapsedPillsPerRow: number;
	setLeftPanelCollapsedPillsPerRow: (value: number) => void;
	showLeftPanelLocationPills: boolean;
	setShowLeftPanelLocationPills: (value: boolean) => void;
	showLeftPanelGitIndicator: boolean;
	setShowLeftPanelGitIndicator: (value: boolean) => void;
	showLeftPanelCueIndicator: boolean;
	setShowLeftPanelCueIndicator: (value: boolean) => void;
	showLeftPanelStartupCommandIndicator: boolean;
	setShowLeftPanelStartupCommandIndicator: (value: boolean) => void;
	showGroupLabelInBookmarks: boolean;
	setShowGroupLabelInBookmarks: (value: boolean) => void;
	showFullGroupLabelInBookmarks: boolean;
	setShowFullGroupLabelInBookmarks: (value: boolean) => void;

	/** Show the agent's current checklist docked above the composer. */
	showAgentTaskListBar: boolean;
	setShowAgentTaskListBar: (value: boolean) => void;

	/** Open that docked checklist in full whenever the agent writes a new one. */
	autoExpandAgentTaskListBar: boolean;
	setAutoExpandAgentTaskListBar: (value: boolean) => void;

	// File Edit & Preview
	fileEditWordWrap: boolean;
	setFileEditWordWrap: (value: boolean) => void;
	fileEditShowLineNumbers: boolean;
	setFileEditShowLineNumbers: (value: boolean) => void;
	fileEditVimMode: boolean;
	setFileEditVimMode: (value: boolean) => void;
	filePreviewToolbarVisibility: FilePreviewToolbarVisibility;
	setFilePreviewToolbarButtonVisibility: (button: FilePreviewToolbarButton, value: boolean) => void;

	// Group Chat settings
	moderatorStandingInstructions: string;
	setModeratorStandingInstructions: (value: string) => void;

	// Auto Run kill switch
	autoRunDisabled: boolean;
	setAutoRunDisabled: (value: boolean) => void;
	autoRunInactivityTimeoutMin: number;
	setAutoRunInactivityTimeoutMin: (value: number) => void;
	autoRunMaxTaskDurationMin: number;
	setAutoRunMaxTaskDurationMin: (value: number) => void;

	// Built-in AI command bundle visibility
	speckitEnabled: boolean;
	setSpeckitEnabled: (value: boolean) => void;
	openspecEnabled: boolean;
	setOpenspecEnabled: (value: boolean) => void;
	bmadEnabled: boolean;
	setBmadEnabled: (value: boolean) => void;

	// Hide ".files" (dotfiles) toggle in file explorer toolbar
	dotfilesToggleHidden: boolean;
	setDotfilesToggleHidden: (value: boolean) => void;

	// Spell check
	spellCheck: boolean;
	setSpellCheck: (value: boolean) => void;

	// User Journey recording
	userJourneyEnabled: boolean;
	setUserJourneyEnabled: (value: boolean) => void;
}

// PERF: Identity selector reused across renders so the hook doesn't allocate a new
// selector function each call (Zustand's useStoreWithEqualityFn would otherwise see
// a fresh selector and recompute every render).
const selectAllSettings = (s: SettingsStore): SettingsStore => s;

/**
 * Every setting and setter, with NONE of useSettings' lifecycle effects (load on
 * mount, reload on resume or external change, typography vars, hotkey toasts).
 *
 * Use this from a component that may mount many times at once - each Settings
 * section is its own component so the tab and the search results can both
 * render it, and calling useSettings there would re-read the settings file once
 * per section on every mount.
 */
export function useSettingsValues(): SettingsStore {
	// PERF: Subscribe with shallow equality on the top-level state so a `set()` call that
	// only flips one field doesn't re-render every consumer of useSettings. Critically,
	// when an action calls `set({ x: value })` where `x === value` already, the resulting
	// state object has a new reference but identical fields - shallow equality stops the
	// re-render cascade through MaestroConsoleInner → GitStatusProvider → workspace tree.
	return useStoreWithEqualityFn(useSettingsStore, selectAllSettings, shallow);
}

export function useSettings(): UseSettingsReturn {
	const store = useSettingsValues();
	const isLeaderboardRegistered = useSettingsStore(selectIsLeaderboardRegistered);

	// Load settings on mount
	useEffect(() => {
		window.__updateSplash?.(45, 'Reading the score...');
		loadAllSettings();
	}, []);

	// Reload settings when system resumes from sleep/suspend
	useEffect(() => {
		if (!window.maestro?.app?.onSystemResume) {
			return;
		}
		const cleanup = window.maestro.app.onSystemResume(() => {
			logger.info('[Settings] System resumed from sleep, reloading settings');
			loadAllSettings();
		});
		return cleanup;
	}, []);

	// Shared with every secondary window (see useWindowSettingsSync).
	useReloadSettingsOnExternalChange();
	usePublishTypographyVars();

	// Surface global-hotkey registration failures (e.g. combo already owned by
	// another app). Mounted here so the toast fires even when Settings is closed.
	useEffect(() => {
		if (!window.maestro?.app?.onGlobalHotkeyRegistrationFailed) return;
		const cleanup = window.maestro.app.onGlobalHotkeyRegistrationFailed((status) => {
			const combo = status.keys.length > 0 ? formatShortcutKeys(status.keys) : '(none)';
			logger.warn(`[Settings] Global hotkey '${status.id}' registration failed: ${combo}`);
			notifyToast({
				color: 'orange',
				title: `Global hotkey unavailable: ${globalHotkeyLabel(status.id)}`,
				message: describeGlobalHotkeyStatus(status, combo),
				dismissible: true,
			});
		});
		return cleanup;
	}, []);

	return {
		...store,
		isLeaderboardRegistered,
	};
}

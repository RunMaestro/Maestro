import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
	useSettingsStore,
	loadAllSettings,
	selectIsLeaderboardRegistered,
	clampAutoRunMaxTaskDurationMin,
	sanitizeLoadedAutoRunMaxTaskDurationMin,
	DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN,
	resolveForceParallel,
	FILE_PREVIEW_TOOLBAR_BUTTON_KEYS,
	DEFAULT_FILE_PREVIEW_TOOLBAR_VISIBILITY,
} from '../../../renderer/stores/settingsStore';
import type { SettingsStoreState } from '../../../renderer/stores/settingsStore';
import { SETTINGS_METADATA } from '../../../shared/settingsMetadata';
import { HARNESS_RULE_UPDATES_SETTING } from '../../../shared/harness-rules/status';
import { MAESTRO_FONT_STACK } from '../../../shared/fontStack';
import {
	DEFAULT_MAX_CONSULTATIONS_PER_TURN,
	MAX_CONSULTATIONS_PER_TURN_CEILING,
	MAX_CONSULTATIONS_PER_TURN_SETTING,
} from '../../../shared/consultBudget';
import { DEFAULT_CUE_HISTORY_RETENTION_DAYS } from '../../../shared/cue/retention';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import {
	selectShowNowPlayingIndicator,
	useMediaPlaybackStore,
} from '../../../renderer/stores/mediaPlaybackStore';
import type { FileExplorerIconTheme } from '../../../renderer/utils/fileExplorerIcons/shared';
import { FILE_EXPLORER_ICON_THEMES } from '../../../renderer/utils/fileExplorerIcons/shared';
import {
	DEFAULT_SHORTCUTS,
	TAB_SHORTCUTS,
	FIXED_SHORTCUTS,
} from '../../../renderer/constants/shortcuts';
import {
	KEYBOARD_MASTERY_LEVELS,
	collectBoundShortcuts,
} from '../../../renderer/constants/keyboardMastery';
import { availableShortcuts } from '../../../renderer/utils/encoreShortcuts';
import { DEFAULT_CUSTOM_THEME_COLORS } from '../../../renderer/constants/themes';
import { TYPOGRAPHY_PRESETS } from '../../../shared/typographyPresets';
import * as runtimeContext from '../../../renderer/utils/runtimeContext';
import { DEFAULT_MODEL_MAP } from '../../../shared/local-models/model-map';
import { resetStore } from '../../helpers/resetStores';

// Pull defaults from a freshly-initialized store so tests don't need to re-import them.
// Deep-cloned so test mutations can't affect the captured reference.
// These constants match what the store uses internally (kept non-exported to prevent fan-out).
const _INITIAL_STATE = useSettingsStore.getState();
const DEFAULT_CONTEXT_MANAGEMENT_SETTINGS = JSON.parse(
	JSON.stringify(_INITIAL_STATE.contextManagementSettings)
);
const DEFAULT_AUTO_RUN_STATS = JSON.parse(JSON.stringify(_INITIAL_STATE.autoRunStats));
const DEFAULT_USAGE_STATS = JSON.parse(JSON.stringify(_INITIAL_STATE.usageStats));
const DEFAULT_KEYBOARD_MASTERY_STATS = JSON.parse(
	JSON.stringify(_INITIAL_STATE.keyboardMasteryStats)
);
const DEFAULT_ONBOARDING_STATS = JSON.parse(JSON.stringify(_INITIAL_STATE.onboardingStats));
const DEFAULT_AI_COMMANDS = JSON.parse(JSON.stringify(_INITIAL_STATE.customAICommands));

// Inlined badge level calculator matching settingsStore's internal function.
// Kept local so removing the export from the store doesn't break this test.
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

describe('settingsStore', () => {
	it.each(['off', 'passthrough', 'compress', 'compress-early'] as const)(
		'persists and restores the %s proxy default',
		async (mode) => {
			expect(SETTINGS_METADATA.defaultTokenProxyMode.default).toBe('off');
			expect(useSettingsStore.getInitialState().defaultTokenProxyMode).toBe('off');
			await useSettingsStore.getState().setDefaultTokenProxyMode(mode);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('defaultTokenProxyMode', mode);
			useSettingsStore.setState({ defaultTokenProxyMode: 'off' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ defaultTokenProxyMode: mode });
			await loadAllSettings();
			expect(useSettingsStore.getState().defaultTokenProxyMode).toBe(mode);
		}
	);

	it.each([undefined, 'invalid', 1, null])(
		'keeps a missing or invalid proxy default off: %j',
		async (value) => {
			useSettingsStore.setState({ defaultTokenProxyMode: 'compress' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ defaultTokenProxyMode: value });
			await loadAllSettings();
			expect(useSettingsStore.getState().defaultTokenProxyMode).toBe('off');
		}
	);

	it('retries failed observations and preserves them across other successful writes', async () => {
		const mark = vi.mocked(window.maestro.settings.markDidYouKnowTipSeen);
		useSettingsStore.getState().setDidYouKnowSeenTipIds([]);
		mark.mockRejectedValueOnce(new Error('offline'));
		useSettingsStore.getState().markDidYouKnowTipSeen('maestro-cue');
		await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
		await Promise.resolve();
		mark.mockRejectedValueOnce(new Error('still offline')).mockResolvedValueOnce(['auto-run']);
		useSettingsStore.getState().markDidYouKnowTipSeen('auto-run');
		await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(3));
		await Promise.resolve();
		expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(['auto-run', 'maestro-cue']);
		mark.mockResolvedValueOnce(['auto-run', 'maestro-cue']);
		useSettingsStore.getState().markDidYouKnowTipSeen('maestro-cue');
		await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(4));
		await Promise.resolve();
		expect(mark).toHaveBeenLastCalledWith('maestro-cue');
		useSettingsStore.getState().setDidYouKnowSeenTipIds([]);
	});

	it('forgets failed observations on reset instead of retrying them later', async () => {
		const mark = vi.mocked(window.maestro.settings.markDidYouKnowTipSeen);
		useSettingsStore.getState().setDidYouKnowSeenTipIds([]);
		mark.mockRejectedValueOnce(new Error('offline'));
		useSettingsStore.getState().markDidYouKnowTipSeen('maestro-cue');
		await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
		await Promise.resolve();
		useSettingsStore.getState().setDidYouKnowSeenTipIds([]);
		mark.mockResolvedValueOnce(['auto-run']);
		useSettingsStore.getState().markDidYouKnowTipSeen('auto-run');
		await vi.waitFor(() =>
			expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(['auto-run'])
		);
		expect(mark).toHaveBeenCalledTimes(2);
		useSettingsStore.getState().setDidYouKnowSeenTipIds([]);
	});

	it('accepts merged seen tips without overwriting a newer reset', async () => {
		let finish!: (ids: string[]) => void;
		vi.mocked(window.maestro.settings.markDidYouKnowTipSeen).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		useSettingsStore.setState({ didYouKnowSeenTipIds: [] });
		useSettingsStore.getState().markDidYouKnowTipSeen('maestro-cue');
		expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(['maestro-cue']);
		finish(['auto-run', 'maestro-cue']);
		await Promise.resolve();
		expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(['auto-run', 'maestro-cue']);
		vi.mocked(window.maestro.settings.markDidYouKnowTipSeen).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		useSettingsStore.getState().markDidYouKnowTipSeen('group-chat');
		useSettingsStore.getState().setDidYouKnowSeenTipIds([]);
		finish(['auto-run', 'maestro-cue', 'group-chat']);
		await Promise.resolve();
		expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual([]);
	});

	it.each([
		['notificationCenterEnabled', 'setNotificationCenterEnabled'],
		['notificationCenterLarge', 'setNotificationCenterLarge'],
		['notificationCenterDetails', 'setNotificationCenterDetails'],
		['notificationCenterKeyboardNavigation', 'setNotificationCenterKeyboardNavigation'],
		['notificationHistoryQueuedReplies', 'setNotificationHistoryQueuedReplies'],
		['notificationHistoryAutoRunTasks', 'setNotificationHistoryAutoRunTasks'],
		['autoInstallUpdates', 'setAutoInstallUpdates'],
	] as const)('keeps %s opt-in and persists and restores it', async (key, setter) => {
		expect(SETTINGS_METADATA[key].default).toBe(false);
		expect(useSettingsStore.getInitialState()[key]).toBe(false);
		useSettingsStore.getState()[setter](true);
		expect(window.maestro.settings.set).toHaveBeenCalledWith(key, true);
		useSettingsStore.setState({ [key]: false });
		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ [key]: true });
		await loadAllSettings();
		expect(useSettingsStore.getState()[key]).toBe(true);
		vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ [key]: false });
		await loadAllSettings();
		expect(useSettingsStore.getState()[key]).toBe(false);
	});

	beforeEach(() => {
		resetStore(useSettingsStore);

		// Add power mock (not in global setup)
		if (!window.maestro.power) {
			(window.maestro as any).power = {
				setEnabled: vi.fn().mockResolvedValue(undefined),
				setKeepDisplayAwake: vi.fn().mockResolvedValue(undefined),
			};
		}

		// Cue stats mock (not in global setup). loadAllSettings calls this for the
		// one-time cueTimeMs backfill; default to "no retained history".
		(window.maestro as any).cueStats = {
			getHistoricalConductorCredit: vi.fn().mockResolvedValue(0),
		};

		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	// ========================================================================
	// 1. Initial State
	// ========================================================================

	describe('initial state', () => {
		it('defaults Federation hosting and automatic moves to off in the store and metadata', () => {
			expect(_INITIAL_STATE.federationHostedAgents).toBe(false);
			expect(_INITIAL_STATE.federationAutoMove).toBe(false);
			expect(SETTINGS_METADATA.federationHostedAgents.default).toBe(false);
			expect(SETTINGS_METADATA.federationAutoMove.default).toBe(false);
		});
		it('defaults worktree provider labels to off in the store and metadata', () => {
			expect(_INITIAL_STATE.showWorktreeProvider).toBe(false);
			expect(SETTINGS_METADATA.showWorktreeProvider.default).toBe(false);
		});
		it('has correct default values for the initial settings fields', () => {
			const state = useSettingsStore.getState();

			expect(state.settingsLoaded).toBe(false);
			expect(state.conductorProfile).toBe('');
			expect(state.defaultShell).toBe('zsh');
			expect(state.customShellPath).toBe('');
			expect(state.shellArgs).toBe('');
			expect(state.shellEnvVars).toEqual({});
			expect(state.shellEnvVarsDisabled).toEqual({});
			expect(state.ghPath).toBe('');
			expect(state.fontFamily).toBe(MAESTRO_FONT_STACK);
			// Every surface font defaults to empty, meaning "inherit the interface
			// font", so a fresh install pins no surface to a face of its own.
			expect(state.terminalFontFamily).toBe('');
			expect(state.chatFontFamily).toBe('');
			expect(state.filePreviewFontFamily).toBe('');
			expect(state.fileEditorFontFamily).toBe('');
			// False on a fresh install AND on every install predating the chooser,
			// which is what makes one gate serve new and existing users alike.
			expect(state.typographyPromptSeen).toBe(false);
			expect(state.fontSize).toBe(14);
			expect(state.activeThemeId).toBe('dracula');
			expect(state.customThemeColors).toEqual(DEFAULT_CUSTOM_THEME_COLORS);
			expect(state.customThemeBaseId).toBe('dracula');
			expect(state.enterToSendAI).toBe(true);
			expect(state.enterToSendAIExpanded).toBe(false);
			expect(state.defaultSaveToHistory).toBe(true);
			expect(state.defaultShowThinking).toBe('off');
			expect(state.showToolCalls).toBe(false);
			expect(state.leftSidebarWidth).toBe(256);
			expect(state.rightPanelWidth).toBe(384);
			expect(state.modalSizes).toEqual({});
			expect(state.markdownEditMode).toBe(false);
			expect(state.chatRawTextMode).toBe(false);
			expect(state.groupChatAutoScroll).toBe(true);
			expect(state.curtainUpAtLaunch).toBe(true);
			expect(state.showHiddenFiles).toBe(true);
			expect(state.fileExplorerIconTheme).toBe('rich');
			expect(state.fileExplorerMaxDepth).toBe(10);
			expect(state.fileExplorerMaxEntries).toBe(100_000);
			expect(state.sshReduceEntryCapEnabled).toBe(false);
			expect(state.sshReduceEntryCapFraction).toBe(0.1);
			expect(state.toastPosition).toBe('bottom-right');
			// Speaking aloud is opt-in.
			expect(state.spokenNotices).toBe('off');
			expect(state.terminalWidth).toBe(100);
			expect(state.logLevel).toBe('info');
			expect(state.maxLogBuffer).toBe(10000);
			expect(state.maxOutputLines).toBe(Infinity);
			expect(state.osNotificationsEnabled).toBe(true);
			expect(state.audioFeedbackEnabled).toBe(false);
			expect(state.audioFeedbackCommand).toBe('say');
			expect(state.toastDuration).toBe(20);
			expect(state.checkForUpdatesOnStartup).toBe(true);
			expect(state.autoInstallUpdates).toBe(false);
			expect(state.autoInstallUpdatesMaxWaitHours).toBe(6);
			expect(state.enableBetaUpdates).toBe(false);
			expect(state.harnessRuleUpdates).toBe(true);
			expect(state.crashReportingEnabled).toBe(true);
			expect(state.logViewerSelectedLevels).toEqual(['debug', 'info', 'warn', 'error', 'toast']);
			expect(state.shortcuts).toEqual(DEFAULT_SHORTCUTS);
			expect(state.tabShortcuts).toEqual(TAB_SHORTCUTS);
			expect(state.customAICommands).toEqual(DEFAULT_AI_COMMANDS);
			expect(state.totalActiveTimeMs).toBe(0);
			expect(state.autoRunStats).toEqual(DEFAULT_AUTO_RUN_STATS);
			expect(state.usageStats).toEqual(DEFAULT_USAGE_STATS);
			expect(state.ungroupedCollapsed).toBe(false);
			expect(state.groupChatsExpanded).toBe(true);
			expect(state.groupChatSortAlphabetical).toBe(false);
			expect(state.starredSessionsCollapsed).toBe(false);
			expect(state.tourCompleted).toBe(false);
			expect(state.firstAutoRunCompleted).toBe(false);
			expect(state.onboardingStats).toEqual(DEFAULT_ONBOARDING_STATS);
			expect(state.leaderboardRegistration).toBeNull();
			expect(state.webInterfaceAutoStart).toBe(false);
			expect(state.webInterfaceUseCustomPort).toBe(false);
			expect(state.webInterfaceCustomPort).toBe(8080);
			expect(state.contextManagementSettings).toEqual(DEFAULT_CONTEXT_MANAGEMENT_SETTINGS);
			expect(state.keyboardMasteryStats).toEqual(DEFAULT_KEYBOARD_MASTERY_STATS);
			expect(state.colorBlindMode).toBe(false);
			expect(state.documentGraphShowExternalLinks).toBe(false);
			expect(state.documentGraphMaxNodes).toBe(50);
			expect(state.documentGraphPreviewCharLimit).toBe(100);
			expect(state.documentGraphLayoutType).toBe('hierarchical');
			expect(state.statsCollectionEnabled).toBe(true);
			expect(state.defaultStatsTimeRange).toBe('week');
			expect(state.preventSleepEnabled).toBe(false);
			expect(state.disableGpuAcceleration).toBe(false);
			expect(state.disableConfetti).toBe(false);
			expect(state.sshRemoteIgnorePatterns).toEqual(['.git', '*cache*']);
			expect(state.sshRemoteHonorGitignore).toBe(true);
			expect(state.automaticTabNamingEnabled).toBe(true);
			expect(state.shortenLongTabNames).toBe(false);
			expect(state.fileTabAutoRefreshEnabled).toBe(false);
			expect(state.suppressWindowsWarning).toBe(false);
			expect(state.directorNotesSettings).toEqual({
				provider: 'claude-code',
				autoSelectProvider: true,
				defaultLookbackDays: 7,
				defaultMode: 'rich',
				includeComputerHistory: false,
			});
			expect(state.wakatimeApiKey).toBe('');
			expect(state.wakatimeEnabled).toBe(false);
			expect(state.forcedParallelExecution).toBe(false);
			expect(state.forcedParallelAcknowledged).toBe(false);
		});
	});

	// ========================================================================
	// 2. Simple Setters
	// ========================================================================

	describe('simple setters', () => {
		it.each([true, false])('persists worktree provider visibility: %s', (enabled) => {
			useSettingsStore.getState().setShowWorktreeProvider(enabled);
			expect(useSettingsStore.getState().showWorktreeProvider).toBe(enabled);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('showWorktreeProvider', enabled);
		});

		it.each([
			['setDefaultShell', 'defaultShell', 'bash'],
			['setCustomShellPath', 'customShellPath', '/usr/local/bin/fish'],
			['setShellArgs', 'shellArgs', '--login'],
			['setShellEnvVars', 'shellEnvVars', { NODE_ENV: 'development', PORT: '3000' }],
			['setShellEnvVarsDisabled', 'shellEnvVarsDisabled', { HTTP_PROXY: 'http://proxy:8080' }],
			['setGhPath', 'ghPath', '/usr/local/bin/gh'],
			['setFontFamily', 'fontFamily', 'Fira Code'],
			['setTerminalFontFamily', 'terminalFontFamily', 'Verdana'],
			['setChatFontFamily', 'chatFontFamily', 'Verdana'],
			['setFilePreviewFontFamily', 'filePreviewFontFamily', 'Verdana'],
			['setFileEditorFontFamily', 'fileEditorFontFamily', 'Verdana'],
			['setTypographyPromptSeen', 'typographyPromptSeen', true],
			['setFontSize', 'fontSize', 18],
			['setActiveThemeId', 'activeThemeId', 'monokai'],
			[
				'setCustomThemeColors',
				'customThemeColors',
				{ ...DEFAULT_CUSTOM_THEME_COLORS, background: '#111111' },
			],
			['setCustomThemeBaseId', 'customThemeBaseId', 'one-dark-pro'],
			['setEnterToSendAI', 'enterToSendAI', true],
			['setDefaultSaveToHistory', 'defaultSaveToHistory', false],
			['setDefaultShowThinking', 'defaultShowThinking', 'on'],
			['setShowToolCalls', 'showToolCalls', true],
			['setRightPanelWidth', 'rightPanelWidth', 500],
			['setMarkdownEditMode', 'markdownEditMode', true],
			['setChatRawTextMode', 'chatRawTextMode', true],
			['setGroupChatAutoScroll', 'groupChatAutoScroll', false],
			['setCurtainUpAtLaunch', 'curtainUpAtLaunch', false],
			['setShowHiddenFiles', 'showHiddenFiles', false],
			['setFileExplorerIconTheme', 'fileExplorerIconTheme', 'rich'],
			['setMaxOutputLines', 'maxOutputLines', 50],
			['setOsNotificationsEnabled', 'osNotificationsEnabled', false],
			['setAudioFeedbackEnabled', 'audioFeedbackEnabled', true],
			['setAudioFeedbackCommand', 'audioFeedbackCommand', 'afplay'],
			['setCheckForUpdatesOnStartup', 'checkForUpdatesOnStartup', false],
			['setAutoInstallUpdates', 'autoInstallUpdates', true],
			['setEnableBetaUpdates', 'enableBetaUpdates', true],
			['setCrashReportingEnabled', 'crashReportingEnabled', false],
			['setLogViewerSelectedLevels', 'logViewerSelectedLevels', ['error', 'warn']],
			[
				'setShortcuts',
				'shortcuts',
				{
					...DEFAULT_SHORTCUTS,
					toggleSidebar: { ...DEFAULT_SHORTCUTS.toggleSidebar, keys: ['Meta', 'b'] },
				},
			],
			[
				'setTabShortcuts',
				'tabShortcuts',
				{
					...TAB_SHORTCUTS,
					newTab: { ...TAB_SHORTCUTS.newTab, keys: ['Meta', 'Shift', 't'] },
				},
			],
			[
				'setCustomAICommands',
				'customAICommands',
				[
					...DEFAULT_AI_COMMANDS,
					{
						id: 'test',
						command: '/test',
						description: 'Test command',
						prompt: 'test',
						isBuiltIn: false,
					},
				],
			],
			['setUngroupedCollapsed', 'ungroupedCollapsed', true],
			['setGroupChatsExpanded', 'groupChatsExpanded', false],
			['setGroupChatSortAlphabetical', 'groupChatSortAlphabetical', true],
			['setStarredSessionsCollapsed', 'starredSessionsCollapsed', true],
			['setTourCompleted', 'tourCompleted', true],
			['setFirstAutoRunCompleted', 'firstAutoRunCompleted', true],
			[
				'setLeaderboardRegistration',
				'leaderboardRegistration',
				{ email: 'test@test.com', emailConfirmed: true, authToken: 'abc' },
			],
			['setWebInterfaceAutoStart', 'webInterfaceAutoStart', true],
			['setWebInterfaceUseCustomPort', 'webInterfaceUseCustomPort', true],
			['setColorBlindMode', 'colorBlindMode', true],
			['setDocumentGraphShowExternalLinks', 'documentGraphShowExternalLinks', true],
			['setDocumentGraphLayoutType', 'documentGraphLayoutType', 'radial'],
			['setCueHistoryRetentionDays', 'cueHistoryRetentionDays', 30],
			['setCueSaveBattery', 'cueSaveBattery', true],
			['setCueInjectionSecondOpinion', 'cueInjectionSecondOpinion', true],
			['setGroupCueEntries', 'groupCueEntries', false],
			['setStatsCollectionEnabled', 'statsCollectionEnabled', false],
			['setDefaultStatsTimeRange', 'defaultStatsTimeRange', 'month'],
			['setDisableGpuAcceleration', 'disableGpuAcceleration', true],
			['setDisableConfetti', 'disableConfetti', true],
			['setSshRemoteIgnorePatterns', 'sshRemoteIgnorePatterns', ['.git', 'node_modules']],
			['setSshRemoteHonorGitignore', 'sshRemoteHonorGitignore', false],
			['setAutomaticTabNamingEnabled', 'automaticTabNamingEnabled', false],
			['setShortenLongTabNames', 'shortenLongTabNames', true],
			['setFileTabAutoRefreshEnabled', 'fileTabAutoRefreshEnabled', true],
			['setDesignModeCollapsePanels', 'designModeCollapsePanels', false],
			['setSuppressWindowsWarning', 'suppressWindowsWarning', true],
			[
				'setDirectorNotesSettings',
				'directorNotesSettings',
				{ provider: 'codex', defaultLookbackDays: 14 },
			],
			['setWakatimeApiKey', 'wakatimeApiKey', 'waka_test_key_123'],
			['setWakatimeEnabled', 'wakatimeEnabled', true],
			['setForcedParallelExecution', 'forcedParallelExecution', true],
			['setForcedParallelAcknowledged', 'forcedParallelAcknowledged', true],
			['setForcedParallelAlways', 'forcedParallelAlways', true],
		] as const)('%s updates %s and persists', (action, key, value) => {
			const store = useSettingsStore.getState() as unknown as Record<string, (v: unknown) => void>;
			store[action](value);
			expect((useSettingsStore.getState() as unknown as Record<string, unknown>)[key]).toEqual(
				value
			);
			expect(window.maestro.settings.set).toHaveBeenCalledWith(key, value);
		});

		describe('Shell', () => {
			it('keeps parked variables out of the effective shell env', () => {
				// The two records are separate on purpose: a spawner reads only
				// shellEnvVars, so parking a variable is what stops it shipping.
				useSettingsStore.getState().setShellEnvVars({ KEEP: 'yes' });
				useSettingsStore.getState().setShellEnvVarsDisabled({ OFF: 'no' });
				expect(useSettingsStore.getState().shellEnvVars).toEqual({ KEEP: 'yes' });
			});

			it('setLocalModelAssignments updates state and persists', () => {
				const assignments = {
					'git-drafts': { type: 'local' as const, modelId: 'qwen3-1.7b-instruct-q4km' },
				};
				useSettingsStore.getState().setLocalModelAssignments(assignments);
				expect(useSettingsStore.getState().localModelAssignments).toEqual(assignments);
				expect(window.maestro.settings.set).toHaveBeenCalledWith(
					'localModelAssignments',
					assignments
				);
			});

			it('setHarnessTierDefaults stores the sparse form and persists it', () => {
				const local = {
					type: 'source' as const,
					endpointId: 'maestro-server',
					model: 'qwen3.5-4b',
				};
				useSettingsStore.getState().setHarnessTierDefaults({
					'claude-code': { low: local },
					// A harness left with no tier set is not kept.
					codex: {},
				});
				const stored = { 'claude-code': { low: local } };
				expect(useSettingsStore.getState().harnessTierDefaults).toEqual(stored);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('harnessTierDefaults', stored);
			});

			it('setLocalModelsDownloadBase normalizes, persists, and reads default back to Hugging Face', () => {
				useSettingsStore.getState().setLocalModelsDownloadBase('https://hf-mirror.com/');
				expect(useSettingsStore.getState().localModelsDownloadBase).toBe('https://hf-mirror.com');
				expect(window.maestro.settings.set).toHaveBeenCalledWith(
					'localModelsDownloadBase',
					'https://hf-mirror.com'
				);

				useSettingsStore.getState().setLocalModelsDownloadBase('default');
				expect(useSettingsStore.getState().localModelsDownloadBase).toBe('https://huggingface.co');
				expect(window.maestro.settings.set).toHaveBeenLastCalledWith(
					'localModelsDownloadBase',
					'https://huggingface.co'
				);
			});
		});

		describe('Appearance', () => {
			it('applyTypographyPreset writes every font field in one state update', () => {
				useSettingsStore.getState().applyTypographyPreset('default');
				const state = useSettingsStore.getState();
				const preset = TYPOGRAPHY_PRESETS.default.fonts;

				expect(state.fontFamily).toBe(preset.fontFamily);
				expect(state.chatFontFamily).toBe(preset.chatFontFamily);
				expect(state.terminalFontFamily).toBe(preset.terminalFontFamily);
				expect(state.filePreviewFontFamily).toBe(preset.filePreviewFontFamily);
				expect(state.fileEditorFontFamily).toBe(preset.fileEditorFontFamily);

				for (const [key, value] of Object.entries(preset)) {
					expect(window.maestro.settings.set).toHaveBeenCalledWith(key, value);
				}
			});

			it('applyTypographyPreset round-trips between the two presets', () => {
				// A preset that skipped a surface would leave the other preset's
				// value there, so Default -> Hacker would not restore Hacker.
				useSettingsStore.getState().applyTypographyPreset('default');
				useSettingsStore.getState().applyTypographyPreset('hacker');
				const state = useSettingsStore.getState();

				expect(state.fontFamily).toBe(TYPOGRAPHY_PRESETS.hacker.fonts.fontFamily);
				expect(state.terminalFontFamily).toBe('');
				expect(state.filePreviewFontFamily).toBe('');
				expect(state.fileEditorFontFamily).toBe('');
			});

			it('saveTypographySnapshot captures the live fonts and sizes and persists them', () => {
				useSettingsStore.setState({
					fontFamily: 'Verdana',
					terminalFontFamily: 'Fira Code',
					fontSize: 17,
					chatFontSize: 0,
				});
				useSettingsStore.getState().saveTypographySnapshot();

				const snapshot = useSettingsStore.getState().typographySnapshot;
				expect(snapshot?.fonts.fontFamily).toBe('Verdana');
				expect(snapshot?.fonts.terminalFontFamily).toBe('Fira Code');
				expect(snapshot?.sizes.fontSize).toBe(17);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('typographySnapshot', snapshot);
			});

			it('restoreTypographySnapshot puts a saved setup back after a preset overwrote it', () => {
				// The whole reason the snapshot exists: trying a preset must not
				// be a one-way door out of a hand-tuned setup.
				useSettingsStore.setState({ fontFamily: 'Verdana', fontSize: 17 });
				useSettingsStore.getState().saveTypographySnapshot();
				useSettingsStore.getState().resetTypography('hacker');
				expect(useSettingsStore.getState().fontFamily).not.toBe('Verdana');

				useSettingsStore.getState().restoreTypographySnapshot();
				expect(useSettingsStore.getState().fontFamily).toBe('Verdana');
				expect(useSettingsStore.getState().fontSize).toBe(17);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('fontFamily', 'Verdana');
				expect(window.maestro.settings.set).toHaveBeenCalledWith('fontSize', 17);
			});

			it('restoreTypographySnapshot is a no-op with nothing saved', () => {
				useSettingsStore.setState({ typographySnapshot: null, fontFamily: 'Verdana' });
				useSettingsStore.getState().restoreTypographySnapshot();
				expect(useSettingsStore.getState().fontFamily).toBe('Verdana');
			});
		});

		describe('Display', () => {
			describe('setToastWidth', () => {
				beforeEach(() => {
					useNotificationStore.setState({ toasts: [] });
				});

				it('updates state and persists', () => {
					useSettingsStore.getState().setToastWidth('large');
					expect(useSettingsStore.getState().toastWidth).toBe('large');
					expect(window.maestro.settings.set).toHaveBeenCalledWith('toastWidth', 'large');
				});

				it('fires a preview toast naming the size that was picked', () => {
					useSettingsStore.getState().setToastWidth('large');
					const toasts = useNotificationStore.getState().toasts;
					expect(toasts).toHaveLength(1);
					expect(toasts[0].title).toBe('Toast Width: Large');
					expect(toasts[0].message).toContain('480-720px');
				});

				it('quotes the live Right Bar width for the dynamic preset', () => {
					useSettingsStore.setState({ rightPanelWidth: 500, toastPosition: 'bottom-right' });
					useSettingsStore.getState().setToastWidth('dynamic');
					const [toast] = useNotificationStore.getState().toasts;
					expect(toast.title).toBe('Toast Width: Dynamic');
					// 500 less the 16px gutter on each side.
					expect(toast.message).toContain('468px');
				});

				it('replaces its own preview instead of stacking one per click', () => {
					useSettingsStore.getState().setToastWidth('small');
					useSettingsStore.getState().setToastWidth('medium');
					useSettingsStore.getState().setToastWidth('large');
					const toasts = useNotificationStore.getState().toasts;
					expect(toasts).toHaveLength(1);
					expect(toasts[0].title).toBe('Toast Width: Large');
				});

				it('keeps the preview in-app only (no TTS command, no OS notification)', () => {
					useSettingsStore.getState().setToastWidth('medium');
					const [toast] = useNotificationStore.getState().toasts;
					expect(toast.skipCustomNotification).toBe(true);
					expect(toast.skipOsNotification).toBe(true);
				});
			});

			describe('setSpokenNotices', () => {
				it('updates state and persists', () => {
					useSettingsStore.getState().setSpokenNotices('unfocused');
					expect(useSettingsStore.getState().spokenNotices).toBe('unfocused');
					expect(window.maestro.settings.set).toHaveBeenCalledWith('spokenNotices', 'unfocused');
				});
			});

			describe('setToastPosition', () => {
				beforeEach(() => {
					useNotificationStore.setState({ toasts: [] });
					useSettingsStore.setState({ toastPosition: 'bottom-right' });
				});

				it('updates state and persists', () => {
					useSettingsStore.getState().setToastPosition('top-left');
					expect(useSettingsStore.getState().toastPosition).toBe('top-left');
					expect(window.maestro.settings.set).toHaveBeenCalledWith('toastPosition', 'top-left');
				});

				it('fires a preview toast naming the corner and stack direction', () => {
					useSettingsStore.getState().setToastPosition('top-right');
					const toasts = useNotificationStore.getState().toasts;
					expect(toasts).toHaveLength(1);
					expect(toasts[0].title).toBe('Toast Position: Top Right');
					expect(toasts[0].message).toContain('downward');
				});

				it('shares one preview with the width setting instead of stacking', () => {
					useSettingsStore.getState().setToastWidth('large');
					useSettingsStore.getState().setToastPosition('bottom-left');
					const toasts = useNotificationStore.getState().toasts;
					expect(toasts).toHaveLength(1);
					expect(toasts[0].title).toBe('Toast Position: Bottom Left');
				});

				it('makes a dynamic-width preview quote the Left Bar in a left corner', () => {
					useSettingsStore.setState({ leftSidebarWidth: 300, toastPosition: 'top-left' });
					useSettingsStore.getState().setToastWidth('dynamic');
					const [toast] = useNotificationStore.getState().toasts;
					// 300 less the 16px gutter on each side.
					expect(toast.message).toContain('Left Bar width (268px)');
				});
			});
		});

		describe('Notifications', () => {
			it('setToastDuration updates state and persists', () => {
				useSettingsStore.getState().setToastDuration(10);
				expect(useSettingsStore.getState().toastDuration).toBe(10);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('toastDuration', 10);
			});

			it('setToastDuration remembers the duration it switches off from', () => {
				useSettingsStore.getState().setToastDuration(5);
				useSettingsStore.getState().setToastDuration(-1);
				expect(useSettingsStore.getState().toastDurationBeforeOff).toBe(5);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('toastDurationBeforeOff', 5);
			});

			it('setToastDuration keeps the remembered duration when already off', () => {
				useSettingsStore.getState().setToastDuration(5);
				useSettingsStore.getState().setToastDuration(-1);
				useSettingsStore.getState().setToastDuration(-1);
				expect(useSettingsStore.getState().toastDurationBeforeOff).toBe(5);
			});

			it('setToastsEnabled(false) turns toasts off', () => {
				useSettingsStore.getState().setToastDuration(10);
				useSettingsStore.getState().setToastsEnabled(false);
				expect(useSettingsStore.getState().toastDuration).toBe(-1);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('toastDuration', -1);
			});

			it('setToastsEnabled(true) restores the previous duration, including Never', () => {
				useSettingsStore.getState().setToastDuration(0);
				useSettingsStore.getState().setToastsEnabled(false);
				useSettingsStore.getState().setToastsEnabled(true);
				expect(useSettingsStore.getState().toastDuration).toBe(0);
			});

			it('setToastsEnabled is a no-op when already in the requested state', () => {
				useSettingsStore.getState().setToastDuration(30);
				vi.mocked(window.maestro.settings.set).mockClear();
				useSettingsStore.getState().setToastsEnabled(true);
				expect(useSettingsStore.getState().toastDuration).toBe(30);
				expect(window.maestro.settings.set).not.toHaveBeenCalled();
			});
		});

		describe('Updates', () => {
			it('setAutoInstallUpdatesMaxWaitHours keeps whole hours from 0 up', () => {
				useSettingsStore.getState().setAutoInstallUpdatesMaxWaitHours(12.7);
				expect(useSettingsStore.getState().autoInstallUpdatesMaxWaitHours).toBe(12);
				expect(window.maestro.settings.set).toHaveBeenCalledWith(
					'autoInstallUpdatesMaxWaitHours',
					12
				);
				useSettingsStore.getState().setAutoInstallUpdatesMaxWaitHours(-5);
				expect(useSettingsStore.getState().autoInstallUpdatesMaxWaitHours).toBe(0);
			});

			it('harnessRuleUpdates defaults on, persists under its shared key, and restores', async () => {
				expect(HARNESS_RULE_UPDATES_SETTING).toBe('harnessRuleUpdates');
				expect(SETTINGS_METADATA.harnessRuleUpdates.default).toBe(true);
				expect(useSettingsStore.getInitialState().harnessRuleUpdates).toBe(true);
				useSettingsStore.getState().setHarnessRuleUpdates(false);
				expect(useSettingsStore.getState().harnessRuleUpdates).toBe(false);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('harnessRuleUpdates', false);
				vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
					harnessRuleUpdates: true,
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().harnessRuleUpdates).toBe(true);
				vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
					harnessRuleUpdates: false,
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().harnessRuleUpdates).toBe(false);
			});
		});

		describe('Misc', () => {
			it('initializes Did You Know with enabled, unseen, unassigned defaults', () => {
				const initial = useSettingsStore.getInitialState();
				expect(initial.didYouKnowEnabled).toBe(true);
				expect(initial.didYouKnowSeenTipIds).toEqual([]);
				expect(initial.didYouKnowSeed).toBe(0);
			});

			it('setDidYouKnowEnabled updates state and persists changes and resets', () => {
				for (const value of [false, true]) {
					useSettingsStore.getState().setDidYouKnowEnabled(value);
					expect(useSettingsStore.getState().didYouKnowEnabled).toEqual(value);
					expect(window.maestro.settings.set).toHaveBeenLastCalledWith('didYouKnowEnabled', value);
				}
			});

			it('setDidYouKnowSeenTipIds updates state and persists changes and resets', () => {
				for (const value of [['maestro-cue', 'auto-run'], []]) {
					useSettingsStore.getState().setDidYouKnowSeenTipIds(value);
					expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(value);
					expect(window.maestro.settings.set).toHaveBeenLastCalledWith(
						'didYouKnowSeenTipIds',
						value
					);
				}
			});

			it('setDidYouKnowSeed updates state and persists changes and resets', () => {
				for (const value of [4294967295, 0]) {
					useSettingsStore.getState().setDidYouKnowSeed(value);
					expect(useSettingsStore.getState().didYouKnowSeed).toEqual(value);
					expect(window.maestro.settings.set).toHaveBeenLastCalledWith('didYouKnowSeed', value);
				}
			});
		});

		describe('Graph', () => {
			it('setDocumentGraphLayoutType rejects invalid values and persists fallback', () => {
				useSettingsStore.getState().setDocumentGraphLayoutType('invalid' as any);
				expect(useSettingsStore.getState().documentGraphLayoutType).toBe('hierarchical');
				expect(window.maestro.settings.set).toHaveBeenCalledWith(
					'documentGraphLayoutType',
					'hierarchical'
				);
			});
		});

		describe('Cue history retention', () => {
			it('defaults to the shared retention constant', () => {
				expect(useSettingsStore.getState().cueHistoryRetentionDays).toBe(
					DEFAULT_CUE_HISTORY_RETENTION_DAYS
				);
			});
		});

		describe('Cue History grouping', () => {
			// Default ON: the ungrouped view is what made the History panel
			// unreadable on a machine running high-frequency triggers.
			it('defaults to grouping Cue entries', () => {
				expect(useSettingsStore.getState().groupCueEntries).toBe(true);
				expect(SETTINGS_METADATA.groupCueEntries.default).toBe(true);
			});
		});

		describe('Tabs', () => {
			it('keeps designModeCollapsePanels on by default, in step with its metadata', () => {
				expect(SETTINGS_METADATA.designModeCollapsePanels.default).toBe(true);
				expect(useSettingsStore.getInitialState().designModeCollapsePanels).toBe(true);
			});

			it('hydrates a saved designModeCollapsePanels and ignores a value that is not a boolean', async () => {
				useSettingsStore.setState({ designModeCollapsePanels: true });
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					designModeCollapsePanels: false,
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().designModeCollapsePanels).toBe(false);

				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					designModeCollapsePanels: 'no',
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().designModeCollapsePanels).toBe(false);
			});
		});

		describe('Forced Parallel Execution', () => {
			it('forcedParallelExecution defaults to false', () => {
				expect(useSettingsStore.getState().forcedParallelExecution).toBe(false);
			});

			it('forcedParallelAcknowledged defaults to false', () => {
				expect(useSettingsStore.getState().forcedParallelAcknowledged).toBe(false);
			});

			it('forcedParallelAlways defaults to false', () => {
				expect(useSettingsStore.getState().forcedParallelAlways).toBe(false);
			});

			describe('resolveForceParallel', () => {
				it('never forces when the feature is off, regardless of option or always mode', () => {
					useSettingsStore.setState({
						forcedParallelExecution: false,
						forcedParallelAlways: true,
					});
					expect(resolveForceParallel(true)).toBe(false);
					expect(resolveForceParallel(false)).toBe(false);
				});

				it('modifier mode forces only when the caller passes the explicit override', () => {
					useSettingsStore.setState({
						forcedParallelExecution: true,
						forcedParallelAlways: false,
					});
					expect(resolveForceParallel(true)).toBe(true);
					expect(resolveForceParallel(false)).toBe(false);
					expect(resolveForceParallel(undefined)).toBe(false);
				});

				it('always mode forces every send even without the override', () => {
					useSettingsStore.setState({
						forcedParallelExecution: true,
						forcedParallelAlways: true,
					});
					expect(resolveForceParallel(undefined)).toBe(true);
					expect(resolveForceParallel(false)).toBe(true);
				});
			});
		});
	});

	// ========================================================================
	// 3. Setters with Validation
	// ========================================================================

	describe('setters with validation', () => {
		it('setMaxConsultationsPerTurn keeps 0, floors, and clamps to the ceiling', () => {
			// 0 is a real value (peer consults off), never coerced to the default.
			useSettingsStore.getState().setMaxConsultationsPerTurn(0);
			expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(0);
			expect(window.maestro.settings.set).toHaveBeenLastCalledWith(
				MAX_CONSULTATIONS_PER_TURN_SETTING,
				0
			);

			useSettingsStore.getState().setMaxConsultationsPerTurn(12.9);
			expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(12);

			useSettingsStore.getState().setMaxConsultationsPerTurn(-4);
			expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(0);

			useSettingsStore.getState().setMaxConsultationsPerTurn(1_000_000);
			expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(
				MAX_CONSULTATIONS_PER_TURN_CEILING
			);
			expect(window.maestro.settings.set).toHaveBeenLastCalledWith(
				MAX_CONSULTATIONS_PER_TURN_SETTING,
				MAX_CONSULTATIONS_PER_TURN_CEILING
			);

			// A non-number can only arrive from a caller bug; it must not persist NaN.
			useSettingsStore.getState().setMaxConsultationsPerTurn(Number.NaN);
			expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(
				DEFAULT_MAX_CONSULTATIONS_PER_TURN
			);
		});

		it('setConductorProfile trims to 5000 characters', () => {
			const longProfile = 'a'.repeat(6000);
			useSettingsStore.getState().setConductorProfile(longProfile);
			expect(useSettingsStore.getState().conductorProfile).toBe('a'.repeat(5000));
			expect(window.maestro.settings.set).toHaveBeenCalledWith(
				'conductorProfile',
				'a'.repeat(5000)
			);
		});

		it('setLeftSidebarWidth clamps to 256-600', () => {
			// Below minimum
			useSettingsStore.getState().setLeftSidebarWidth(100);
			expect(useSettingsStore.getState().leftSidebarWidth).toBe(256);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('leftSidebarWidth', 256);

			vi.clearAllMocks();

			// Above maximum
			useSettingsStore.getState().setLeftSidebarWidth(800);
			expect(useSettingsStore.getState().leftSidebarWidth).toBe(600);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('leftSidebarWidth', 600);

			vi.clearAllMocks();

			// Within range
			useSettingsStore.getState().setLeftSidebarWidth(400);
			expect(useSettingsStore.getState().leftSidebarWidth).toBe(400);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('leftSidebarWidth', 400);
		});

		it('setModalSize persists a normalized size by key', () => {
			useSettingsStore.getState().setModalSize('settings', { width: 812.4, height: 620.6 });

			expect(useSettingsStore.getState().modalSizes).toEqual({
				settings: { width: 812, height: 621 },
			});
			expect(window.maestro.settings.set).toHaveBeenCalledWith('modalSizes', {
				settings: { width: 812, height: 621 },
			});
		});

		it('resetModalSizes clears persisted modal sizes', () => {
			useSettingsStore.setState({
				modalSizes: {
					settings: { width: 812, height: 621 },
				},
			});

			useSettingsStore.getState().resetModalSizes();

			expect(useSettingsStore.getState().modalSizes).toEqual({});
			expect(window.maestro.settings.set).toHaveBeenCalledWith('modalSizes', {});
		});

		it('resetModalSize drops one key and leaves the rest', () => {
			useSettingsStore.setState({
				modalSizes: {
					settings: { width: 812, height: 621 },
					about: { width: 560, height: 420 },
				},
			});

			useSettingsStore.getState().resetModalSize('settings');

			expect(useSettingsStore.getState().modalSizes).toEqual({
				about: { width: 560, height: 420 },
			});
			expect(window.maestro.settings.set).toHaveBeenCalledWith('modalSizes', {
				about: { width: 560, height: 420 },
			});
		});

		it('resetModalSize does not persist for a modal that was never resized', () => {
			useSettingsStore.setState({ modalSizes: {} });

			useSettingsStore.getState().resetModalSize('never-resized');

			expect(window.maestro.settings.set).not.toHaveBeenCalledWith('modalSizes', expect.anything());
		});

		it('setWebInterfaceCustomPort persists only valid 1024-65535', () => {
			// Valid port
			useSettingsStore.getState().setWebInterfaceCustomPort(3000);
			expect(useSettingsStore.getState().webInterfaceCustomPort).toBe(3000);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('webInterfaceCustomPort', 3000);

			vi.clearAllMocks();

			// Invalid port (below range) - state updates but no persist
			useSettingsStore.getState().setWebInterfaceCustomPort(80);
			expect(useSettingsStore.getState().webInterfaceCustomPort).toBe(80);
			expect(window.maestro.settings.set).not.toHaveBeenCalled();

			vi.clearAllMocks();

			// Invalid port (above range) - state updates but no persist
			useSettingsStore.getState().setWebInterfaceCustomPort(70000);
			expect(useSettingsStore.getState().webInterfaceCustomPort).toBe(70000);
			expect(window.maestro.settings.set).not.toHaveBeenCalled();
		});

		it('setDocumentGraphMaxNodes clamps to 50-1000', () => {
			useSettingsStore.getState().setDocumentGraphMaxNodes(10);
			expect(useSettingsStore.getState().documentGraphMaxNodes).toBe(50);

			useSettingsStore.getState().setDocumentGraphMaxNodes(2000);
			expect(useSettingsStore.getState().documentGraphMaxNodes).toBe(1000);

			useSettingsStore.getState().setDocumentGraphMaxNodes(500);
			expect(useSettingsStore.getState().documentGraphMaxNodes).toBe(500);
		});

		it('setDocumentGraphPreviewCharLimit clamps to 0-500, keeping 0 as "previews off"', () => {
			// 0 is a mode, not a floor violation: it draws each graph node as a
			// filename pill. Clamping it up to 50 would make the setting
			// unreachable and snap the graph back to full cards.
			useSettingsStore.getState().setDocumentGraphPreviewCharLimit(0);
			expect(useSettingsStore.getState().documentGraphPreviewCharLimit).toBe(0);

			useSettingsStore.getState().setDocumentGraphPreviewCharLimit(-10);
			expect(useSettingsStore.getState().documentGraphPreviewCharLimit).toBe(0);

			useSettingsStore.getState().setDocumentGraphPreviewCharLimit(1000);
			expect(useSettingsStore.getState().documentGraphPreviewCharLimit).toBe(500);

			useSettingsStore.getState().setDocumentGraphPreviewCharLimit(250);
			expect(useSettingsStore.getState().documentGraphPreviewCharLimit).toBe(250);
		});
	});

	// ========================================================================
	// 4. Async Setters
	// ========================================================================

	describe('async setters', () => {
		it('setLogLevel updates state and calls logger.setLogLevel', async () => {
			await useSettingsStore.getState().setLogLevel('debug');
			expect(useSettingsStore.getState().logLevel).toBe('debug');
			expect(window.maestro.logger.setLogLevel).toHaveBeenCalledWith('debug');
		});

		it('setMaxLogBuffer updates state and calls logger.setMaxLogBuffer', async () => {
			await useSettingsStore.getState().setMaxLogBuffer(25000);
			expect(useSettingsStore.getState().maxLogBuffer).toBe(25000);
			expect(window.maestro.logger.setMaxLogBuffer).toHaveBeenCalledWith(25000);
		});

		it('setPreventSleepEnabled updates state, persists, and calls power.setEnabled', async () => {
			await useSettingsStore.getState().setPreventSleepEnabled(true);
			expect(useSettingsStore.getState().preventSleepEnabled).toBe(true);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('preventSleepEnabled', true);
			expect(window.maestro.power.setEnabled).toHaveBeenCalledWith(true);
		});

		it('setPreventDisplaySleepEnabled updates state, persists, and calls power.setKeepDisplayAwake', async () => {
			await useSettingsStore.getState().setPreventDisplaySleepEnabled(true);
			expect(useSettingsStore.getState().preventDisplaySleepEnabled).toBe(true);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('preventDisplaySleepEnabled', true);
			expect(window.maestro.power.setKeepDisplayAwake).toHaveBeenCalledWith(true);
		});

		it('setPreventDisplaySleepEnabled rolls back when the power call fails', async () => {
			(window.maestro.power.setKeepDisplayAwake as any).mockRejectedValueOnce(new Error('boom'));

			await expect(useSettingsStore.getState().setPreventDisplaySleepEnabled(true)).rejects.toThrow(
				'boom'
			);
			expect(useSettingsStore.getState().preventDisplaySleepEnabled).toBe(false);
		});
	});

	// ========================================================================
	// 5. Standalone Active Time Actions
	// ========================================================================

	describe('standalone active time actions', () => {
		it('setTotalActiveTimeMs replaces the value and persists', () => {
			useSettingsStore.getState().setTotalActiveTimeMs(120000);
			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(120000);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('totalActiveTimeMs', 120000);
		});

		it('addTotalActiveTimeMs increments the value and sends only the delta to main', () => {
			useSettingsStore.setState({ totalActiveTimeMs: 50000 });
			vi.clearAllMocks();

			useSettingsStore.getState().addTotalActiveTimeMs(10000);
			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(60000);
			// Main sums against the value on disk, so a peer client's stale copy
			// can never overwrite this one (#2346).
			expect(window.maestro.settings.addTotalActiveTimeMs).toHaveBeenCalledWith(10000);
			expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
				'totalActiveTimeMs',
				expect.anything()
			);
		});

		it('addTotalActiveTimeMs takes the total main returns, which includes other clients', async () => {
			useSettingsStore.setState({ totalActiveTimeMs: 50000 });
			vi.mocked(window.maestro.settings.addTotalActiveTimeMs).mockResolvedValueOnce(95000);

			useSettingsStore.getState().addTotalActiveTimeMs(10000);
			await vi.waitFor(() => {
				expect(useSettingsStore.getState().totalActiveTimeMs).toBe(95000);
			});
		});

		it('addTotalActiveTimeMs accumulates across multiple calls', () => {
			useSettingsStore.setState({ totalActiveTimeMs: 0 });
			vi.clearAllMocks();

			useSettingsStore.getState().addTotalActiveTimeMs(5000);
			useSettingsStore.getState().addTotalActiveTimeMs(3000);
			useSettingsStore.getState().addTotalActiveTimeMs(2000);
			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(10000);
		});

		it('setTotalActiveTimeMs overwrites previous value', () => {
			useSettingsStore.setState({ totalActiveTimeMs: 99999 });
			vi.clearAllMocks();

			useSettingsStore.getState().setTotalActiveTimeMs(0);
			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(0);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('totalActiveTimeMs', 0);
		});
	});

	// ========================================================================
	// 6. Usage Stats Actions
	// ========================================================================

	describe('usage stats actions', () => {
		it('setUsageStats takes Math.max of each field', () => {
			useSettingsStore.setState({
				usageStats: {
					maxAgents: 5,
					maxDefinedAgents: 3,
					maxSimultaneousAutoRuns: 2,
					maxSimultaneousQueries: 4,
					maxQueueDepth: 1,
				},
				settingsLoaded: true,
			});
			vi.clearAllMocks();

			useSettingsStore.getState().setUsageStats({
				maxAgents: 3, // lower than existing
				maxDefinedAgents: 6, // higher than existing
				maxSimultaneousAutoRuns: 2,
				maxSimultaneousQueries: 4,
				maxQueueDepth: 5, // higher
			});

			const result = useSettingsStore.getState().usageStats;
			expect(result.maxAgents).toBe(5); // kept existing (higher)
			expect(result.maxDefinedAgents).toBe(6); // new value (higher)
			expect(result.maxQueueDepth).toBe(5); // new value (higher)
		});

		it('updateUsageStats only persists if values changed', () => {
			useSettingsStore.setState({
				usageStats: {
					maxAgents: 5,
					maxDefinedAgents: 3,
					maxSimultaneousAutoRuns: 2,
					maxSimultaneousQueries: 4,
					maxQueueDepth: 1,
				},
				settingsLoaded: true,
			});
			vi.clearAllMocks();

			// Pass higher value - should persist
			useSettingsStore.getState().updateUsageStats({ maxAgents: 10 });
			expect(window.maestro.settings.set).toHaveBeenCalledWith(
				'usageStats',
				expect.objectContaining({ maxAgents: 10 })
			);
		});

		it('updateUsageStats does not persist when no values exceed current peaks', () => {
			useSettingsStore.setState({
				usageStats: {
					maxAgents: 5,
					maxDefinedAgents: 3,
					maxSimultaneousAutoRuns: 2,
					maxSimultaneousQueries: 4,
					maxQueueDepth: 1,
				},
				settingsLoaded: true,
			});
			vi.clearAllMocks();

			// Pass lower values - should NOT persist
			useSettingsStore.getState().updateUsageStats({ maxAgents: 2, maxQueueDepth: 0 });
			expect(window.maestro.settings.set).not.toHaveBeenCalled();

			// State still updates (keeps existing maxes)
			expect(useSettingsStore.getState().usageStats.maxAgents).toBe(5);
		});

		it('updateUsageStats handles partial updates', () => {
			useSettingsStore.setState({
				usageStats: {
					maxAgents: 5,
					maxDefinedAgents: 3,
					maxSimultaneousAutoRuns: 2,
					maxSimultaneousQueries: 4,
					maxQueueDepth: 1,
				},
				settingsLoaded: true,
			});
			vi.clearAllMocks();

			useSettingsStore.getState().updateUsageStats({ maxAgents: 8 });
			const result = useSettingsStore.getState().usageStats;
			expect(result.maxAgents).toBe(8);
			expect(result.maxDefinedAgents).toBe(3); // unchanged
		});

		it('updateUsageStats treats missing fields as 0', () => {
			useSettingsStore.setState({
				usageStats: {
					maxAgents: 5,
					maxDefinedAgents: 3,
					maxSimultaneousAutoRuns: 2,
					maxSimultaneousQueries: 4,
					maxQueueDepth: 1,
				},
				settingsLoaded: true,
			});
			vi.clearAllMocks();

			useSettingsStore.getState().updateUsageStats({});
			expect(useSettingsStore.getState().usageStats.maxAgents).toBe(5);
		});

		// Regression: peaks are lifetime high-water marks, but before
		// loadAllSettings resolves the store still holds the zeroed defaults.
		// The sampling effect in useAutoRunAchievements fires on the first
		// `sessions` ref flip, which routinely beats the settings load, so an
		// unguarded write persisted a live snapshot AS the all-time peak. A real
		// install lost maxSimultaneousQueries 6 -> 3 and maxQueueDepth 16 -> 10
		// this way. Nothing may be written until the baseline is real.
		it('updateUsageStats writes nothing before settings have loaded', () => {
			useSettingsStore.setState({
				usageStats: {
					maxAgents: 0,
					maxDefinedAgents: 0,
					maxSimultaneousAutoRuns: 0,
					maxSimultaneousQueries: 0,
					maxQueueDepth: 0,
				},
				settingsLoaded: false,
			});
			vi.clearAllMocks();

			// A live snapshot that would look like a new record for every counter.
			useSettingsStore.getState().updateUsageStats({
				maxAgents: 88,
				maxDefinedAgents: 88,
				maxSimultaneousAutoRuns: 1,
				maxSimultaneousQueries: 2,
				maxQueueDepth: 1,
			});

			expect(window.maestro.settings.set).not.toHaveBeenCalled();
			expect(useSettingsStore.getState().usageStats.maxAgents).toBe(0);
		});
	});

	// ========================================================================
	// 7. Auto-run Stats Actions
	// ========================================================================

	describe('auto-run stats actions', () => {
		it('setAutoRunStats directly replaces stats', () => {
			const newStats = {
				...DEFAULT_AUTO_RUN_STATS,
				totalRuns: 10,
				cumulativeTimeMs: 60000,
			};
			useSettingsStore.getState().setAutoRunStats(newStats);
			expect(useSettingsStore.getState().autoRunStats).toEqual(newStats);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('autoRunStats', newStats);
		});

		it('recordAutoRunComplete increments totalRuns', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, totalRuns: 5 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().recordAutoRunComplete(30000);
			expect(useSettingsStore.getState().autoRunStats.totalRuns).toBe(6);
		});

		it('recordAutoRunComplete detects new longest run record', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, longestRunMs: 10000 },
			});
			vi.clearAllMocks();

			const result = useSettingsStore.getState().recordAutoRunComplete(20000);
			expect(result.isNewRecord).toBe(true);
			expect(useSettingsStore.getState().autoRunStats.longestRunMs).toBe(20000);
		});

		it('recordAutoRunComplete returns isNewRecord false when not a record', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, longestRunMs: 50000 },
			});
			vi.clearAllMocks();

			const result = useSettingsStore.getState().recordAutoRunComplete(10000);
			expect(result.isNewRecord).toBe(false);
			expect(useSettingsStore.getState().autoRunStats.longestRunMs).toBe(50000);
		});

		it('recordAutoRunComplete does NOT add to cumulativeTimeMs (already tracked incrementally)', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 100000 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().recordAutoRunComplete(30000);
			// cumulativeTimeMs should remain unchanged
			expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(100000);
		});

		it('recordAutoRunComplete detects badge level from existing cumulative time', () => {
			// Set cumulative time above 15min threshold (900000ms) but badge not yet unlocked
			useSettingsStore.setState({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					cumulativeTimeMs: 15 * 60 * 1000, // 15 minutes
					lastBadgeUnlockLevel: 0,
				},
			});
			vi.clearAllMocks();

			const result = useSettingsStore.getState().recordAutoRunComplete(5000);
			expect(result.newBadgeLevel).toBe(1);
			expect(useSettingsStore.getState().autoRunStats.currentBadgeLevel).toBe(1);
		});

		it('updateAutoRunProgress adds delta to cumulativeTimeMs', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 50000 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().updateAutoRunProgress(10000);
			expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(60000);
		});

		it('updateAutoRunProgress keeps Auto Run time out of the Cue subtotal', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 50000, cueTimeMs: 5000 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().updateAutoRunProgress(10000);
			expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(5000);
		});

		it('updateAutoRunProgress accrues Cue credit into both cumulative and Cue time', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 50000, cueTimeMs: 5000 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().updateAutoRunProgress(10000, 'cue');
			const stats = useSettingsStore.getState().autoRunStats;
			expect(stats.cumulativeTimeMs).toBe(60000);
			expect(stats.cueTimeMs).toBe(15000);
		});

		it('updateAutoRunProgress treats legacy stats without cueTimeMs as all Auto Run', () => {
			const { cueTimeMs: _dropped, ...legacy } = DEFAULT_AUTO_RUN_STATS;
			useSettingsStore.setState({
				autoRunStats: { ...legacy, cumulativeTimeMs: 50000 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().updateAutoRunProgress(10000, 'cue');
			expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(10000);
		});

		it('recordAutoRunComplete preserves the Cue subtotal', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 60000, cueTimeMs: 15000 },
			});
			vi.clearAllMocks();

			useSettingsStore.getState().recordAutoRunComplete(30000);
			expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(15000);
		});

		it('updateAutoRunProgress detects new badge level', () => {
			// Just below 15min threshold
			const justBelow15Min = 15 * 60 * 1000 - 1000;
			useSettingsStore.setState({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					cumulativeTimeMs: justBelow15Min,
					lastBadgeUnlockLevel: 0,
				},
			});
			vi.clearAllMocks();

			const result = useSettingsStore.getState().updateAutoRunProgress(2000);
			expect(result.newBadgeLevel).toBe(1);
			expect(useSettingsStore.getState().autoRunStats.badgeHistory).toHaveLength(1);
			expect(useSettingsStore.getState().autoRunStats.badgeHistory[0].level).toBe(1);
		});

		it('updateAutoRunProgress returns isNewRecord: false', () => {
			useSettingsStore.setState({
				autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 50000 },
			});
			vi.clearAllMocks();

			const result = useSettingsStore.getState().updateAutoRunProgress(10000);
			expect(result.isNewRecord).toBe(false);
		});

		it('acknowledgeBadge sets lastAcknowledgedBadgeLevel', () => {
			useSettingsStore.setState({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					currentBadgeLevel: 3,
					lastAcknowledgedBadgeLevel: 1,
				},
			});
			vi.clearAllMocks();

			useSettingsStore.getState().acknowledgeBadge(3);
			expect(useSettingsStore.getState().autoRunStats.lastAcknowledgedBadgeLevel).toBe(3);
		});

		it('acknowledgeBadge takes Math.max to not go backwards', () => {
			useSettingsStore.setState({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					lastAcknowledgedBadgeLevel: 5,
				},
			});
			vi.clearAllMocks();

			useSettingsStore.getState().acknowledgeBadge(3);
			expect(useSettingsStore.getState().autoRunStats.lastAcknowledgedBadgeLevel).toBe(5);
		});

		it('getUnacknowledgedBadgeLevel returns level when current > acknowledged', () => {
			useSettingsStore.setState({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					currentBadgeLevel: 3,
					lastAcknowledgedBadgeLevel: 1,
				},
			});

			expect(useSettingsStore.getState().getUnacknowledgedBadgeLevel()).toBe(3);
		});

		it('getUnacknowledgedBadgeLevel returns null when all acknowledged', () => {
			useSettingsStore.setState({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					currentBadgeLevel: 3,
					lastAcknowledgedBadgeLevel: 3,
				},
			});

			expect(useSettingsStore.getState().getUnacknowledgedBadgeLevel()).toBeNull();
		});
	});

	describe('getBadgeLevelForTime', () => {
		it('returns correct level for various thresholds', () => {
			const MINUTE = 60 * 1000;
			const HOUR = 60 * MINUTE;
			const DAY = 24 * HOUR;
			const WEEK = 7 * DAY;
			const MONTH = 30 * DAY;
			const YEAR = 365 * DAY;

			expect(getBadgeLevelForTime(0)).toBe(0);
			expect(getBadgeLevelForTime(14 * MINUTE)).toBe(0); // below 15min
			expect(getBadgeLevelForTime(15 * MINUTE)).toBe(1);
			expect(getBadgeLevelForTime(1 * HOUR)).toBe(2);
			expect(getBadgeLevelForTime(8 * HOUR)).toBe(3);
			expect(getBadgeLevelForTime(1 * DAY)).toBe(4);
			expect(getBadgeLevelForTime(1 * WEEK)).toBe(5);
			expect(getBadgeLevelForTime(1 * MONTH)).toBe(6);
			expect(getBadgeLevelForTime(3 * MONTH)).toBe(7);
			expect(getBadgeLevelForTime(6 * MONTH)).toBe(8);
			expect(getBadgeLevelForTime(1 * YEAR)).toBe(9);
			expect(getBadgeLevelForTime(5 * YEAR)).toBe(10);
			expect(getBadgeLevelForTime(10 * YEAR)).toBe(11);
		});
	});

	// ========================================================================
	// 8. Onboarding Stats Actions
	// ========================================================================

	describe('onboarding stats actions', () => {
		it('recordWizardStart increments count', () => {
			useSettingsStore.getState().recordWizardStart();
			expect(useSettingsStore.getState().onboardingStats.wizardStartCount).toBe(1);

			useSettingsStore.getState().recordWizardStart();
			expect(useSettingsStore.getState().onboardingStats.wizardStartCount).toBe(2);
		});

		it('recordWizardComplete updates averages, totals, and timestamp', () => {
			vi.spyOn(Date, 'now').mockReturnValue(1000000);

			useSettingsStore.getState().recordWizardComplete(5000, 10, 3, 12);

			const stats = useSettingsStore.getState().onboardingStats;
			expect(stats.wizardCompletionCount).toBe(1);
			expect(stats.totalWizardDurationMs).toBe(5000);
			expect(stats.averageWizardDurationMs).toBe(5000);
			expect(stats.lastWizardCompletedAt).toBe(1000000);
			expect(stats.totalConversationExchanges).toBe(10);
			expect(stats.totalConversationsCompleted).toBe(1);
			expect(stats.averageConversationExchanges).toBe(10);
			expect(stats.totalPhasesGenerated).toBe(3);
			expect(stats.totalTasksGenerated).toBe(12);
		});

		it('recordWizardAbandon increments count', () => {
			useSettingsStore.getState().recordWizardAbandon();
			expect(useSettingsStore.getState().onboardingStats.wizardAbandonCount).toBe(1);
		});

		it('recordWizardResume increments count', () => {
			useSettingsStore.getState().recordWizardResume();
			expect(useSettingsStore.getState().onboardingStats.wizardResumeCount).toBe(1);
		});

		it('recordTourStart increments count', () => {
			useSettingsStore.getState().recordTourStart();
			expect(useSettingsStore.getState().onboardingStats.tourStartCount).toBe(1);
		});

		it('recordTourComplete updates steps viewed and average', () => {
			useSettingsStore.getState().recordTourComplete(8);

			const stats = useSettingsStore.getState().onboardingStats;
			expect(stats.tourCompletionCount).toBe(1);
			expect(stats.tourStepsViewedTotal).toBe(8);
			expect(stats.averageTourStepsViewed).toBe(8);
		});

		it('recordTourSkip updates skip count and steps viewed', () => {
			useSettingsStore.getState().recordTourSkip(3);

			const stats = useSettingsStore.getState().onboardingStats;
			expect(stats.tourSkipCount).toBe(1);
			expect(stats.tourStepsViewedTotal).toBe(3);
			expect(stats.averageTourStepsViewed).toBe(3);
		});

		it('getOnboardingAnalytics returns correct rates', () => {
			useSettingsStore.setState({
				onboardingStats: {
					...DEFAULT_ONBOARDING_STATS,
					wizardStartCount: 10,
					wizardCompletionCount: 7,
					tourStartCount: 5,
					tourCompletionCount: 3,
					averageConversationExchanges: 8.5,
					averagePhasesPerWizard: 2.3,
				},
			});

			const analytics = useSettingsStore.getState().getOnboardingAnalytics();
			expect(analytics.wizardCompletionRate).toBe(70);
			expect(analytics.tourCompletionRate).toBe(60);
			expect(analytics.averageConversationExchanges).toBe(8.5);
			expect(analytics.averagePhasesPerWizard).toBe(2.3);
		});

		it('getOnboardingAnalytics handles zero starts (no division by zero)', () => {
			const analytics = useSettingsStore.getState().getOnboardingAnalytics();
			expect(analytics.wizardCompletionRate).toBe(0);
			expect(analytics.tourCompletionRate).toBe(0);
		});

		it('multiple wizard completions compute running averages correctly', () => {
			vi.spyOn(Date, 'now').mockReturnValue(1000000);

			useSettingsStore.getState().recordWizardComplete(4000, 8, 2, 6);
			useSettingsStore.getState().recordWizardComplete(6000, 12, 4, 18);

			const stats = useSettingsStore.getState().onboardingStats;
			expect(stats.wizardCompletionCount).toBe(2);
			expect(stats.totalWizardDurationMs).toBe(10000);
			expect(stats.averageWizardDurationMs).toBe(5000);
			expect(stats.totalConversationExchanges).toBe(20);
			expect(stats.averageConversationExchanges).toBe(10);
		});

		it('recordWizardComplete computes averagePhasesPerWizard and averageTasksPerPhase', () => {
			vi.spyOn(Date, 'now').mockReturnValue(1000000);

			useSettingsStore.getState().recordWizardComplete(5000, 10, 3, 9);

			const stats = useSettingsStore.getState().onboardingStats;
			expect(stats.averagePhasesPerWizard).toBe(3); // 3/1 = 3.0
			expect(stats.averageTasksPerPhase).toBe(3); // 9/3 = 3.0

			// Second completion
			useSettingsStore.getState().recordWizardComplete(3000, 6, 5, 25);

			const stats2 = useSettingsStore.getState().onboardingStats;
			// totalPhases = 8, completions = 2 -> 8/2 = 4.0
			expect(stats2.averagePhasesPerWizard).toBe(4);
			// totalTasks = 34, totalPhases = 8 -> 34/8 = 4.3 (rounded to 1 decimal)
			expect(stats2.averageTasksPerPhase).toBe(4.3);
		});
	});

	// ========================================================================
	// 9. Keyboard Mastery Actions
	// ========================================================================

	describe('keyboard mastery actions', () => {
		beforeEach(() => {
			useSettingsStore.setState({ settingsLoaded: true });
		});

		// The incident: an unhydrated renderer's first press persisted a one-item
		// list over 113 mastered shortcuts.
		it('recordShortcutUsage records nothing before settings have loaded', () => {
			useSettingsStore.setState({ settingsLoaded: false });
			vi.mocked(window.maestro.settings.set).mockClear();

			const result = useSettingsStore.getState().recordShortcutUsage('toggleSidebar');

			expect(result.newLevel).toBeNull();
			expect(useSettingsStore.getState().keyboardMasteryStats.usedShortcuts).toEqual([]);
			expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
				'keyboardMasteryStats',
				expect.anything()
			);
		});

		it('recordShortcutUsage adds new shortcut and returns null if no level up', () => {
			const result = useSettingsStore.getState().recordShortcutUsage('toggleSidebar');
			expect(result.newLevel).toBeNull();
			expect(useSettingsStore.getState().keyboardMasteryStats.usedShortcuts).toContain(
				'toggleSidebar'
			);
		});

		it('recordShortcutUsage skips already-tracked shortcut', () => {
			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					usedShortcuts: ['toggleSidebar'],
				},
			});

			const result = useSettingsStore.getState().recordShortcutUsage('toggleSidebar');
			expect(result.newLevel).toBeNull();
			// Should still only have 1 entry
			expect(useSettingsStore.getState().keyboardMasteryStats.usedShortcuts).toEqual([
				'toggleSidebar',
			]);
		});

		// The denominator is the shortcuts that actually have a chord bound, so the
		// ids used here have to be real ones - made-up ids count for nothing.
		// It also leaves out the chord of an Encore Feature that is switched off:
		// the keyboard handler refuses it, so it can never be fired either.
		const boundShortcutIds = () => {
			const encoreFeatures = useSettingsStore.getState().encoreFeatures;
			return collectBoundShortcuts(
				availableShortcuts(DEFAULT_SHORTCUTS, encoreFeatures),
				availableShortcuts(TAB_SHORTCUTS, encoreFeatures),
				availableShortcuts(FIXED_SHORTCUTS, encoreFeatures)
			).map((s) => s.id);
		};

		it('recordShortcutUsage detects level-up', () => {
			const bound = boundShortcutIds();
			// Level 1 (Student) starts at 25% of the bound shortcuts.
			const needed = Math.ceil(bound.length * 0.25);

			// Pre-populate to one short of the threshold.
			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					usedShortcuts: bound.slice(0, needed - 1),
					currentLevel: 0,
				},
			});

			const result = useSettingsStore.getState().recordShortcutUsage(bound[needed - 1]);

			expect(useSettingsStore.getState().keyboardMasteryStats.usedShortcuts).toHaveLength(needed);
			expect(result.newLevel).toBe(1);
			expect(useSettingsStore.getState().keyboardMasteryStats.currentLevel).toBe(1);
		});

		it('recordShortcutUsage ignores ids that have no chord bound', () => {
			const bound = boundShortcutIds();
			const needed = Math.ceil(bound.length * 0.25);

			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					usedShortcuts: bound.slice(0, needed - 1),
					currentLevel: 0,
				},
			});

			// An unbound action can never be fired, so recording one must not move
			// the level - otherwise the numerator outruns its own denominator.
			const unbound = Object.values(DEFAULT_SHORTCUTS).find((s) => s.keys.length === 0);
			expect(unbound).toBeDefined();
			const result = useSettingsStore.getState().recordShortcutUsage(unbound!.id);

			expect(result.newLevel).toBeNull();
			expect(useSettingsStore.getState().keyboardMasteryStats.currentLevel).toBe(0);
		});

		it('reaches 100% once every bound shortcut has been used', () => {
			const bound = boundShortcutIds();
			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					usedShortcuts: bound.slice(0, -1),
					currentLevel: 3,
				},
			});

			const result = useSettingsStore.getState().recordShortcutUsage(bound[bound.length - 1]);

			// Unbound shortcuts used to sit in the denominator, which made the top
			// level unreachable no matter how many chords the user learned.
			expect(result.newLevel).toBe(KEYBOARD_MASTERY_LEVELS.length - 1);
		});

		it('acknowledgeKeyboardMasteryLevel updates level', () => {
			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					currentLevel: 2,
					lastAcknowledgedLevel: 0,
				},
			});

			useSettingsStore.getState().acknowledgeKeyboardMasteryLevel(2);
			expect(useSettingsStore.getState().keyboardMasteryStats.lastAcknowledgedLevel).toBe(2);
		});

		it('getUnacknowledgedKeyboardMasteryLevel returns level or null', () => {
			// Has unacknowledged level
			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					currentLevel: 3,
					lastAcknowledgedLevel: 1,
				},
			});
			expect(useSettingsStore.getState().getUnacknowledgedKeyboardMasteryLevel()).toBe(3);

			// All acknowledged
			useSettingsStore.setState({
				keyboardMasteryStats: {
					...DEFAULT_KEYBOARD_MASTERY_STATS,
					currentLevel: 3,
					lastAcknowledgedLevel: 3,
				},
			});
			expect(useSettingsStore.getState().getUnacknowledgedKeyboardMasteryLevel()).toBeNull();
		});
	});

	// ========================================================================
	// 10. Context Management Actions
	// ========================================================================

	describe('context management actions', () => {
		it('setContextManagementSettings fully replaces settings', () => {
			const newSettings = {
				...DEFAULT_CONTEXT_MANAGEMENT_SETTINGS,
				autoGroomContexts: false,
				maxContextTokens: 50000,
			};
			useSettingsStore.getState().setContextManagementSettings(newSettings);
			expect(useSettingsStore.getState().contextManagementSettings).toEqual(newSettings);
			expect(window.maestro.settings.set).toHaveBeenCalledWith(
				'contextManagementSettings',
				newSettings
			);
		});

		it('updateContextManagementSettings does partial merge', () => {
			useSettingsStore.getState().updateContextManagementSettings({
				maxContextTokens: 75000,
				contextWarningsEnabled: true,
			});

			const result = useSettingsStore.getState().contextManagementSettings;
			expect(result.maxContextTokens).toBe(75000);
			expect(result.contextWarningsEnabled).toBe(true);
			// Unchanged fields
			expect(result.autoGroomContexts).toBe(true);
			expect(result.showMergePreview).toBe(true);
		});
	});

	// ========================================================================
	// 11. loadAllSettings
	// ========================================================================

	describe('host media directory', () => {
		it.each([undefined, null, 42])(
			'keeps a controlled empty value for a malformed persisted directory: %s',
			async (persisted) => {
				vi.mocked(window.maestro.settings.set).mockResolvedValueOnce(true);
				vi.mocked(window.maestro.settings.get).mockResolvedValueOnce(persisted);
				expect(await useSettingsStore.getState().setMediaModelDirectory('/models')).toBe(true);
				expect(useSettingsStore.getState().mediaModelDirectory).toBe('');
			}
		);

		it('updates state only after successful persistence and reads the canonical path', async () => {
			vi.mocked(window.maestro.settings.set).mockResolvedValueOnce(false);
			expect(await useSettingsStore.getState().setMediaModelDirectory('/bad')).toBe(false);
			expect(useSettingsStore.getState().mediaModelDirectory).toBe('');
			vi.mocked(window.maestro.settings.set).mockResolvedValueOnce(true);
			vi.mocked(window.maestro.settings.get).mockResolvedValueOnce('/canonical/models');
			expect(await useSettingsStore.getState().setMediaModelDirectory('/alias/models')).toBe(true);
			expect(useSettingsStore.getState().mediaModelDirectory).toBe('/canonical/models');
			expect(window.maestro.settings.set).toHaveBeenLastCalledWith(
				'mediaModelDirectory',
				'/alias/models'
			);
		});

		it('hydrates the host directory and clears stale values if removed externally', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
				mediaModelDirectory: '/models',
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().mediaModelDirectory).toBe('/models');
			vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({});
			await loadAllSettings();
			expect(useSettingsStore.getState().mediaModelDirectory).toBe('');
		});
	});

	describe('loadAllSettings', () => {
		describe('maxConsultationsPerTurn', () => {
			it('starts on the default, which is also the metadata default', () => {
				expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(
					DEFAULT_MAX_CONSULTATIONS_PER_TURN
				);
				expect(SETTINGS_METADATA[MAX_CONSULTATIONS_PER_TURN_SETTING].default).toBe(
					DEFAULT_MAX_CONSULTATIONS_PER_TURN
				);
			});

			it('hydrates a stored 0 as 0, not as the default', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					[MAX_CONSULTATIONS_PER_TURN_SETTING]: 0,
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(0);
			});

			it('normalizes a value written by hand: out of range clamps, a string is the default', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					[MAX_CONSULTATIONS_PER_TURN_SETTING]: 99_999,
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(
					MAX_CONSULTATIONS_PER_TURN_CEILING
				);

				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					[MAX_CONSULTATIONS_PER_TURN_SETTING]: 'ten',
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().maxConsultationsPerTurn).toBe(
					DEFAULT_MAX_CONSULTATIONS_PER_TURN
				);
			});
		});

		describe('harnessTierDefaults', () => {
			it('starts on the built-in table', () => {
				expect(useSettingsStore.getState().harnessTierDefaults).toEqual({});
			});

			it('hydrates known harnesses and tiers, and keeps a malformed target for the launch to refuse', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					harnessTierDefaults: {
						'claude-code': {
							low: { type: 'source', endpointId: 'maestro-server', model: 'qwen3.5-4b' },
							high: { type: 'source' },
							ultra: { type: 'provider-model', model: 'opus' },
						},
						'not-a-harness': { low: { type: 'provider-model', model: 'x' } },
					},
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().harnessTierDefaults).toEqual({
					'claude-code': {
						low: { type: 'source', endpointId: 'maestro-server', model: 'qwen3.5-4b' },
						high: { type: 'source' },
					},
				});
			});
		});

		it('keeps refusal side-stepping off until it is switched on', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});
			await loadAllSettings();
			expect(useSettingsStore.getState().refusalSideStepEnabled).toBe(false);
			useSettingsStore.getState().setRefusalSideStepEnabled(true);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('refusalSideStepEnabled', true);
		});

		describe('localModelAssignments', () => {
			it('hydrates the Model Map and keeps per-task choices separate', async () => {
				const modelMap = {
					agent: { type: 'provider', agentId: 'codex', modelId: 'gpt-5' },
					housekeeping: { type: 'endpoint', endpointId: 'ep-1', model: 'qwen3' },
					refusal: [{ type: 'provider', agentId: 'codex' }],
				} as const;
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					modelMap,
					// Ignored once a map is stored.
					utilitySource: { type: 'local', modelId: 'old-model' },
					localModelAssignments: { 'tab-naming': { type: 'off' } },
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().modelMap).toEqual(modelMap);
				expect(useSettingsStore.getState().localModelAssignments).toEqual({
					'tab-naming': { type: 'off' },
				});
				useSettingsStore.getState().setModelMap({
					...modelMap,
					housekeeping: { type: 'local', modelId: 'local-model' },
				});
				expect(window.maestro.settings.set).toHaveBeenCalledWith('modelMap', {
					...modelMap,
					housekeeping: { type: 'local', modelId: 'local-model' },
				});
			});

			it('migrates the old Utility source into the Housekeeping slot', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					utilitySource: { type: 'utility-agent' },
					utilityAgentId: 'agent-1',
					utilityModelId: 'haiku',
				});
				await loadAllSettings();
				expect(useSettingsStore.getState().modelMap).toEqual({
					...DEFAULT_MODEL_MAP,
					housekeeping: { type: 'provider', agentId: 'agent-1', modelId: 'haiku' },
				});

				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					utilitySource: { type: 'local', modelId: 'local-model' },
					utilityAgentId: 'agent-1',
				});
				await loadAllSettings();
				// A parked provider choice cannot override a local source.
				expect(useSettingsStore.getState().modelMap.housekeeping).toEqual({
					type: 'local',
					modelId: 'local-model',
				});
			});

			it('drops unusable entries and reads the old utility-agent spelling as the Housekeeping model', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					localModelAssignments: {
						'tab-naming': { type: 'utility-agent' },
						'git-drafts': { type: 'agent-model' },
						'tab-summary': { type: 'utility-agent' },
						'semantic-search': { type: 'housekeeping-model' },
						'cue-gate': { type: 'endpoint', endpointId: 'ep-1', model: 'llama3' },
						'not-a-task': { type: 'off' },
					},
				});

				await loadAllSettings();

				// tab-naming's legacy spelling is its default, and so is git-drafts on the
				// Agent model. Summaries defaults to the Agent model, so its legacy spelling
				// (the Housekeeping model) is a real choice and is kept. Semantic search
				// takes no slot.
				expect(useSettingsStore.getState().localModelAssignments).toEqual({
					'tab-summary': { type: 'housekeeping-model' },
					'cue-gate': { type: 'endpoint', endpointId: 'ep-1', model: 'llama3' },
				});
				expect(useSettingsStore.getState().modelMap).toEqual(DEFAULT_MODEL_MAP);
			});
		});

		describe('localModelsDownloadBase', () => {
			it('hydrates a stored mirror in its canonical spelling', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					localModelsDownloadBase: 'https://hf-mirror.com/',
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().localModelsDownloadBase).toBe('https://hf-mirror.com');
			});

			it('reads a hand-edited value that fails validation as Hugging Face', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					localModelsDownloadBase: 'ftp://nope',
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().localModelsDownloadBase).toBe('https://huggingface.co');
			});
		});

		describe('shortcut migration write-back', () => {
			// Regression: a default remap whose target chord the reserved guard
			// strips back on the same pass reported needsMigration on every load
			// while the value never moved. Each write woke the settings file
			// watcher and every peer window into another identical load, which
			// spun the file at ~166 writes/sec and starved the renderer.
			it('does not persist shortcuts when migration is a no-op', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: structuredClone(DEFAULT_SHORTCUTS),
				});

				await loadAllSettings();

				expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
					'shortcuts',
					expect.anything()
				);
			});

			it('leaves every bundled default on a chord no migration rule moves', async () => {
				// The loop above was invisible from the outside because the value
				// round-tripped unchanged. Assert the fixed point directly: feeding
				// the defaults back in must return them untouched.
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: structuredClone(DEFAULT_SHORTCUTS),
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().shortcuts).toEqual(DEFAULT_SHORTCUTS);
			});

			it('still writes back when a migration really moves a binding', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: {
						...structuredClone(DEFAULT_SHORTCUTS),
						moveToGroup: {
							id: 'moveToGroup',
							label: 'Move to Group',
							keys: ['Meta', 'Shift', 'm'],
						},
					},
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().shortcuts.moveToGroup.keys).toEqual([
					'Alt',
					'Meta',
					'm',
				]);
				expect(window.maestro.settings.set).toHaveBeenCalledWith(
					'shortcuts',
					expect.objectContaining({
						moveToGroup: expect.objectContaining({ keys: ['Alt', 'Meta', 'm'] }),
					})
				);
			});

			it('moves a reserved chord left on disk onto the bundled default', async () => {
				// Cmd+Shift+Down is the OS select-to-bottom inside a text field.
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: {
						...structuredClone(DEFAULT_SHORTCUTS),
						nextUnreadTab: {
							id: 'nextUnreadTab',
							label: 'Next Unread / Draft Tab',
							keys: ['Meta', 'Shift', 'ArrowDown'],
						},
					},
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().shortcuts.nextUnreadTab.keys).toEqual(
					DEFAULT_SHORTCUTS.nextUnreadTab.keys
				);
			});

			it('settles after one write-back rather than looping', async () => {
				// Feed the FIRST load's write-back into a SECOND load. A converging
				// migration must go quiet; a self-cancelling pair of rules would ask
				// to persist again here, forever.
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: {
						...structuredClone(DEFAULT_SHORTCUTS),
						nextUnreadTab: {
							id: 'nextUnreadTab',
							label: 'Next Unread / Draft Tab',
							keys: ['Meta', 'Shift', 'ArrowDown'],
						},
					},
				});

				await loadAllSettings();

				const written = vi
					.mocked(window.maestro.settings.set)
					.mock.calls.filter(([key]) => key === 'shortcuts')
					.at(-1)?.[1];
				expect(written).toBeDefined();

				vi.mocked(window.maestro.settings.set).mockClear();
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: written as Record<string, unknown>,
				});

				await loadAllSettings();

				expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
					'shortcuts',
					expect.anything()
				);
			});
		});
		it('hydrates explicit Coworking typing opt-ins and clears a missing or malformed grant', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
				coworkingBrowserTypingWithoutConfirmation: ['codex', true],
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().coworkingBrowserTypingWithoutConfirmation).toEqual([
				'codex',
			]);

			vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
				coworkingBrowserTypingWithoutConfirmation: 'codex',
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().coworkingBrowserTypingWithoutConfirmation).toEqual([]);

			useSettingsStore.setState({ coworkingBrowserTypingWithoutConfirmation: ['codex'] });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValueOnce({
				coworkingBrowserInteractionConfirm: { codex: 'off' },
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().coworkingBrowserTypingWithoutConfirmation).toEqual([]);
		});

		it.each([true, false])('restores worktree provider visibility: %s', async (enabled) => {
			useSettingsStore.setState({ showWorktreeProvider: !enabled });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				showWorktreeProvider: enabled,
			});
			await loadAllSettings();
			expect(useSettingsStore.getState().showWorktreeProvider).toBe(enabled);
		});

		it('keeps worktree provider labels off when older settings omit the key', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});
			await loadAllSettings();
			expect(useSettingsStore.getState().showWorktreeProvider).toBe(false);
		});
		it('hydrates remote tool visibility and preferences without native log-buffer access', async () => {
			vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
			const nativeGetMaxLogBuffer = window.maestro.logger.getMaxLogBuffer;
			window.maestro.logger.getMaxLogBuffer = vi
				.fn()
				.mockRejectedValue(
					new Error('Channel "logger:getMaxLogBuffer" is not available over web interface')
				);
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				showToolCalls: true,
				defaultShowThinking: 'sticky',
				fontSize: 18,
			});
			try {
				await loadAllSettings();
				expect(useSettingsStore.getState()).toMatchObject({
					settingsLoaded: true,
					showToolCalls: true,
					defaultShowThinking: 'sticky',
					fontSize: 18,
				});
			} finally {
				window.maestro.logger.getMaxLogBuffer = nativeGetMaxLogBuffer;
			}
		});
		describe('Did You Know settings', () => {
			it.each([true, false])(
				'restores saved discovery settings with enabled=%s',
				async (enabled) => {
					useSettingsStore.setState({ didYouKnowEnabled: !enabled });
					vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
						didYouKnowEnabled: enabled,
						didYouKnowSeenTipIds: ['maestro-cue', 'auto-run'],
						didYouKnowSeed: 12345,
					});

					await loadAllSettings();

					const state = useSettingsStore.getState();
					expect(state.didYouKnowEnabled).toBe(enabled);
					expect(state.didYouKnowSeenTipIds).toEqual(['maestro-cue', 'auto-run']);
					expect(state.didYouKnowSeed).toBe(12345);
				}
			);

			it('keeps discovery enabled with an empty rotation when settings are absent', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});

				await loadAllSettings();

				const state = useSettingsStore.getState();
				expect(state.didYouKnowEnabled).toBe(true);
				expect(state.didYouKnowSeenTipIds).toEqual([]);
				expect(state.didYouKnowSeed).toBe(0);
			});

			it.each([null, 'maestro-cue', 42, false, { id: 'maestro-cue' }])(
				'ignores a non-array seen list: %j',
				async (seenIds) => {
					vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
						didYouKnowSeenTipIds: seenIds,
					});

					await loadAllSettings();

					expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual([]);
				}
			);

			it('restores an empty seen list and an unassigned seed', async () => {
				useSettingsStore.setState({ didYouKnowSeenTipIds: ['maestro-cue'], didYouKnowSeed: 42 });
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					didYouKnowSeenTipIds: [],
					didYouKnowSeed: 0,
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual([]);
				expect(useSettingsStore.getState().didYouKnowSeed).toBe(0);
			});

			it.each([
				['12345', 12345],
				['0', 0],
				['invalid', 0],
				['1e309', 0],
				[NaN, 0],
				[Infinity, 0],
				[-Infinity, 0],
				[{}, 0],
				[null, 0],
			])('coerces seed %j to %s', async (seed, expected) => {
				useSettingsStore.setState({ didYouKnowSeed: 42 });
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ didYouKnowSeed: seed });

				await loadAllSettings();

				expect(useSettingsStore.getState().didYouKnowSeed).toBe(expected);
			});
		});

		it('loads all settings from getAll() on success', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				fontFamily: 'JetBrains Mono',
				chatFontFamily: 'Verdana',
				filePreviewFontFamily: 'Georgia',
				fileEditorFontFamily: 'Iosevka',
				typographyPromptSeen: true,
				fontSize: 16,
				activeThemeId: 'nord',
				enterToSendAI: true,
			});

			await loadAllSettings();

			const state = useSettingsStore.getState();
			expect(state.settingsLoaded).toBe(true);
			expect(state.fontFamily).toBe('JetBrains Mono');
			expect(state.chatFontFamily).toBe('Verdana');
			expect(state.filePreviewFontFamily).toBe('Georgia');
			expect(state.fileEditorFontFamily).toBe('Iosevka');
			expect(state.typographyPromptSeen).toBe(true);
			expect(state.fontSize).toBe(16);
			expect(state.activeThemeId).toBe('nord');
			expect(state.enterToSendAI).toBe(true);
		});

		it('restores a saved typography snapshot across a restart', async () => {
			// The snapshot is the only way back to a hand-tuned setup after a
			// Factory Reset, so a save that did not survive a restart would be
			// worse than no save at all.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				typographySnapshot: {
					savedAt: 1234,
					fonts: { fontFamily: 'Verdana' },
					sizes: { fontSize: 17 },
				},
			});

			await loadAllSettings();

			const snapshot = useSettingsStore.getState().typographySnapshot;
			expect(snapshot?.savedAt).toBe(1234);
			expect(snapshot?.fonts.fontFamily).toBe('Verdana');
			expect(snapshot?.sizes.fontSize).toBe(17);
		});

		it('drops a malformed typographySnapshot rather than arming a destructive Restore', async () => {
			// Restore overwrites live fonts, so a hand-edited settings file must
			// not be able to produce a button that blanks them.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				typographySnapshot: 'hacker' as any,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().typographySnapshot).toBeNull();
		});

		// A user who picked a theme before it was retired still has that id on
		// disk. App.tsx does a bare THEMES[activeThemeId] lookup, so letting the
		// dead id through renders the whole app unstyled.
		it('maps a retired theme id to its replacement on load', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				activeThemeId: 'inquest',
				customThemeBaseId: 'inquest',
			});

			await loadAllSettings();

			const state = useSettingsStore.getState();
			expect(state.activeThemeId).toBe('dracula');
			expect(state.customThemeBaseId).toBe('dracula');
		});

		it('falls back rather than storing a theme id that does not exist', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				activeThemeId: 'one-dark-pro',
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().activeThemeId).toBe('dracula');
		});

		// Opting out has to survive a restart: a user who turned grouping off
		// did so because they need to see every run.
		it('loads a persisted Cue grouping opt-out', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				groupCueEntries: false,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().groupCueEntries).toBe(false);
		});

		it('keeps Cue grouping on when nothing is stored', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});

			await loadAllSettings();

			expect(useSettingsStore.getState().groupCueEntries).toBe(true);
		});

		it('loads a persisted Cue retention window', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				cueHistoryRetentionDays: 30,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().cueHistoryRetentionDays).toBe(30);
		});

		// A hand-edited settings file or a CLI write can store the number as
		// text. The shared resolver parses it rather than discarding what the
		// user asked for, so the store agrees with the engine's prune window.
		it('parses a numeric string stored by a hand edit', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				cueHistoryRetentionDays: '30',
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().cueHistoryRetentionDays).toBe(30);
		});

		// The number shown in the UI is a promise about what the prune keeps, so
		// an unusable stored value must read back as the default rather than as
		// NaN or 0 - a 0-day window would mean "delete everything".
		it.each([
			['a non-numeric string', 'abc'],
			['zero', 0],
			['a negative count', -5],
			['NaN', Number.NaN],
			['null', null],
		])('falls back to the default when the stored value is %s', async (_label, stored) => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				cueHistoryRetentionDays: stored,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().cueHistoryRetentionDays).toBe(
				DEFAULT_CUE_HISTORY_RETENTION_DAYS
			);
		});

		it('restores both halves of the environment editor', async () => {
			// A parked variable that did not survive a restart would come back
			// live, which is the opposite of what switching it off asked for.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shellEnvVars: { KEEP: 'yes' },
				shellEnvVarsDisabled: { PARKED: 'later' },
			});

			await loadAllSettings();

			const state = useSettingsStore.getState();
			expect(state.shellEnvVars).toEqual({ KEEP: 'yes' });
			expect(state.shellEnvVarsDisabled).toEqual({ PARKED: 'later' });
		});

		it('loads fileExplorerIconTheme when the persisted value is valid', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				fileExplorerIconTheme: 'rich' satisfies FileExplorerIconTheme,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().fileExplorerIconTheme).toBe('rich');
		});

		it('ignores a non-boolean persisted webInterfaceAutoStart value', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				webInterfaceAutoStart: 'false' as any,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().webInterfaceAutoStart).toBe(false);
		});

		it('migrates the pre-rename "default" icon theme id to flat', async () => {
			useSettingsStore.setState({ fileExplorerIconTheme: 'rich' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				fileExplorerIconTheme: 'default' as unknown as FileExplorerIconTheme,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().fileExplorerIconTheme).toBe('flat');
		});

		it('falls back to rich for invalid fileExplorerIconTheme values', async () => {
			useSettingsStore.setState({ fileExplorerIconTheme: 'flat' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				fileExplorerIconTheme: 'neon' as any,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().fileExplorerIconTheme).toBe('rich');
		});

		it('loads a valid persisted toastPosition', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ toastPosition: 'top-left' });

			await loadAllSettings();

			expect(useSettingsStore.getState().toastPosition).toBe('top-left');
		});

		it('falls back to bottom-right for an invalid toastPosition', async () => {
			useSettingsStore.setState({ toastPosition: 'top-left' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ toastPosition: 'middle' });

			await loadAllSettings();

			expect(useSettingsStore.getState().toastPosition).toBe('bottom-right');
		});

		it('loads a persisted spokenNotices mode', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ spokenNotices: 'unfocused' });

			await loadAllSettings();

			expect(useSettingsStore.getState().spokenNotices).toBe('unfocused');
		});

		it('reads an unknown spokenNotices value as off, because speaking aloud is consent', async () => {
			useSettingsStore.setState({ spokenNotices: 'always' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({ spokenNotices: true });

			await loadAllSettings();

			expect(useSettingsStore.getState().spokenNotices).toBe('off');
		});

		it('keeps edits made while a reload is in flight', async () => {
			// A reload (system resume, or another window's write) takes several IPC
			// round trips. Anything typed during that window must not be reverted to
			// the older on-disk snapshot - that loses characters and, because the
			// textarea is controlled, snaps the caret to the end of the field.
			useSettingsStore.setState({ settingsLoaded: true, conductorProfile: 'abc' });
			vi.mocked(window.maestro.settings.getAll).mockImplementation(async () => {
				useSettingsStore.getState().setConductorProfile('abcdef');
				return { conductorProfile: 'abc', fontSize: 16 };
			});

			await loadAllSettings();

			const state = useSettingsStore.getState();
			expect(state.conductorProfile).toBe('abcdef');
			// Untouched keys still load normally.
			expect(state.fontSize).toBe(16);
		});

		it('applies the disk value on the initial load even for touched keys', async () => {
			useSettingsStore.setState({ settingsLoaded: false, conductorProfile: '' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				conductorProfile: 'from disk',
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().conductorProfile).toBe('from disk');
		});

		describe('media player geometry', () => {
			it('restores the position and each kind width', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					mediaPlayerFloatRect: { top: 80, left: 90, widths: { audio: 420, video: 900 } },
				});

				await loadAllSettings();

				const state = useMediaPlaybackStore.getState();
				expect(state.floatPosition).toEqual({ top: 80, left: 90 });
				expect(state.floatWidths).toEqual({ audio: 420, video: 900 });
			});

			it('keeps the position from the older full-rect shape and drops its width', async () => {
				// Height is derived from the media now, and that width was saved
				// without recording which kind it belonged to.
				useMediaPlaybackStore.setState({ floatPosition: null, floatWidths: {} });
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					mediaPlayerFloatRect: { top: 10, left: 20, width: 480, height: 336 },
				});

				await loadAllSettings();

				const state = useMediaPlaybackStore.getState();
				expect(state.floatPosition).toEqual({ top: 10, left: 20 });
				expect(state.floatWidths).toEqual({});
			});
		});

		describe('media play queue', () => {
			const stored = {
				items: [
					{
						path: '/files/podcast.mp3',
						name: 'podcast.mp3',
						sessionId: 's1',
						sessionName: 'Agent One',
						kind: 'audio',
					},
					{ path: '/files/junk', name: 'junk', sessionId: 's1', kind: 'nonsense' },
				],
				activeItemId: 's1::/files/podcast.mp3',
				resumeTimes: { 's1::/files/podcast.mp3': 42, 'gone::x': 9 },
				durations: { 's1::/files/podcast.mp3': 266, 'gone::x': 30 },
			};

			it('restores the queue, the loaded item, and its position', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					mediaPlayerQueue: stored,
				});

				await loadAllSettings();

				const state = useMediaPlaybackStore.getState();
				// The malformed entry is dropped rather than handed to a media element.
				expect(state.items.map((i) => i.name)).toEqual(['podcast.mp3']);
				expect(state.activeItemId).toBe('s1::/files/podcast.mp3');
				expect(state.resumeTimes).toEqual({ 's1::/files/podcast.mp3': 42 });
				// Lengths come back too, so the queue list is not a column of `--:--`
				// until every entry has been played.
				expect(state.durations).toEqual({ 's1::/files/podcast.mp3': 266 });
			});

			it('comes back hidden and silent, so nothing plays at launch', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					mediaPlayerQueue: stored,
				});

				await loadAllSettings();

				const state = useMediaPlaybackStore.getState();
				expect(state.dismissed).toBe(true);
				expect(state.playing).toBe(false);
				expect(state.pendingAutoplay).toBe(false);
				// Dormant as well as hidden: a restored queue must not put media
				// controls in the Left Bar header at launch, when the user has not
				// played anything yet.
				expect(state.dormant).toBe(true);
				expect(selectShowNowPlayingIndicator(state)).toBe(false);
				// History is per-boot by design: a fresh session must not open onto a
				// log of last week's files.
				expect(state.history).toEqual([]);
			});

			it('leaves a player the user is already using alone', async () => {
				// `loadAllSettings` is not a startup-only call: it re-runs on system
				// resume, on an external settings edit (maestro-cli, a peer window),
				// and on a remote set-setting. Re-applying the on-disk snapshot there
				// hid the widget AND suppressed the Left Bar pill, so a player that
				// was mid-track simply vanished with no way back.
				useMediaPlaybackStore.getState().openMedia({
					path: '/files/live.mp3',
					name: 'live.mp3',
					sessionId: 's9',
					sessionName: 'Agent Nine',
					kind: 'audio',
				});
				useMediaPlaybackStore.setState({ playing: true, dismissed: false, dormant: false });

				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					mediaPlayerQueue: stored,
				});
				await loadAllSettings();

				const state = useMediaPlaybackStore.getState();
				// Still on screen, still playing, still the user's file.
				expect(state.dismissed).toBe(false);
				expect(state.dormant).toBe(false);
				expect(state.playing).toBe(true);
				expect(state.activeItemId).toBe('s9::/files/live.mp3');
				expect(state.items.map((i) => i.name)).toContain('live.mp3');
			});

			it('ignores a stored queue with nothing usable left in it', async () => {
				useMediaPlaybackStore.setState({ items: [], activeItemId: null });
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					mediaPlayerQueue: { items: [], activeItemId: 'gone', resumeTimes: {} },
				});

				await loadAllSettings();

				expect(useMediaPlaybackStore.getState().activeItemId).toBeNull();
			});
		});

		it('uses defaults when settings are empty/undefined', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});

			await loadAllSettings();

			const state = useSettingsStore.getState();
			expect(state.settingsLoaded).toBe(true);
			expect(state.fontFamily).toBe(MAESTRO_FONT_STACK);
			expect(state.fontSize).toBe(14);
		});

		describe('cue time backfill', () => {
			const HOUR = 60 * 60 * 1000;

			/** Let the un-awaited backfill promise chain settle. */
			const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

			it('re-attributes historical Cue credit into cueTimeMs', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					concurrentAutoRunTimeMigrationApplied: true,
					autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 100 * HOUR },
				});
				(window.maestro as any).cueStats.getHistoricalConductorCredit.mockResolvedValue(25 * HOUR);

				await loadAllSettings();
				await flush();

				const stats = useSettingsStore.getState().autoRunStats;
				expect(stats.cueTimeMs).toBe(25 * HOUR);
				// Re-attribution only - the total must not grow.
				expect(stats.cumulativeTimeMs).toBe(100 * HOUR);
				expect(window.maestro.settings.set).toHaveBeenCalledWith('cueTimeBackfillApplied', true);
			});

			it('never lets the Cue subtotal exceed the cumulative total', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					concurrentAutoRunTimeMigrationApplied: true,
					autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 10 * HOUR },
				});
				(window.maestro as any).cueStats.getHistoricalConductorCredit.mockResolvedValue(50 * HOUR);

				await loadAllSettings();
				await flush();

				expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(10 * HOUR);
			});

			it('keeps live-accrued credit when it already exceeds the historical total', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					autoRunStats: {
						...DEFAULT_AUTO_RUN_STATS,
						cumulativeTimeMs: 100 * HOUR,
						cueTimeMs: 30 * HOUR,
					},
				});
				(window.maestro as any).cueStats.getHistoricalConductorCredit.mockResolvedValue(25 * HOUR);

				await loadAllSettings();
				await flush();

				expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(30 * HOUR);
			});

			it('does not run once the backfill flag is set', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					cueTimeBackfillApplied: true,
					autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 100 * HOUR },
				});

				await loadAllSettings();
				await flush();

				expect(
					(window.maestro as any).cueStats.getHistoricalConductorCredit
				).not.toHaveBeenCalled();
				expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(0);
			});

			it('leaves the flag unset when the Cue database read fails, so it retries', async () => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					concurrentAutoRunTimeMigrationApplied: true,
					autoRunStats: { ...DEFAULT_AUTO_RUN_STATS, cumulativeTimeMs: 100 * HOUR },
				});
				(window.maestro as any).cueStats.getHistoricalConductorCredit.mockRejectedValue(
					new Error('cue.db unavailable')
				);

				await loadAllSettings();
				await flush();

				expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
					'cueTimeBackfillApplied',
					true
				);
				expect(useSettingsStore.getState().autoRunStats.cueTimeMs).toBe(0);
			});
		});

		it('loads persisted starredSessionsCollapsed into the settings store', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				starredSessionsCollapsed: true,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().starredSessionsCollapsed).toBe(true);
		});

		it('sanitizes a corrupt persisted autoRunMaxTaskDurationMin to the default (never disables the cap)', async () => {
			// A non-finite/negative stored value must NOT silently disable the
			// absolute watchdog (which would let a chatty-but-stuck task hang the run).
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				autoRunMaxTaskDurationMin: -1 as any,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().autoRunMaxTaskDurationMin).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
		});

		it('preserves an explicit persisted 0 (unlimited) for autoRunMaxTaskDurationMin', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				autoRunMaxTaskDurationMin: 0,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().autoRunMaxTaskDurationMin).toBe(0);
		});

		it('clamps an out-of-range persisted autoRunMaxTaskDurationMin', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				autoRunMaxTaskDurationMin: 99999,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().autoRunMaxTaskDurationMin).toBe(1440);
		});

		it('migrates existing "Unlimited" inactivity installs (0) to an unlimited absolute cap', async () => {
			// The user explicitly disabled the Auto Run watchdog by choosing Unlimited
			// inactivity and never persisted the new cap. Defaulting to 480 would
			// silently start killing their long tasks, so migrate the cap to 0 too.
			// Seed the fresh-install default so the assertion proves the migration ran.
			useSettingsStore.setState({
				autoRunMaxTaskDurationMin: DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN,
			});
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				autoRunInactivityTimeoutMin: 0,
				// autoRunMaxTaskDurationMin intentionally absent (pre-feature install)
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().autoRunMaxTaskDurationMin).toBe(0);
			// One-shot: the migrated value is persisted so this branch doesn't re-run
			// on the next load (which would silently reset a cap the user set later).
			expect(window.maestro.settings.set).toHaveBeenCalledWith('autoRunMaxTaskDurationMin', 0);
		});

		it('does NOT migrate when inactivity is a normal value and the cap is unset (keeps the default)', async () => {
			// loadAllSettings only patches keys that are present, so seed the
			// fresh-install default to model a normal (non-migrating) startup.
			useSettingsStore.setState({
				autoRunMaxTaskDurationMin: DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN,
			});
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				autoRunInactivityTimeoutMin: 240,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().autoRunMaxTaskDurationMin).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
		});

		it('hydrates persisted bookmarksCollapsed into the uiStore', async () => {
			useUIStore.setState({ bookmarksCollapsed: false });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				bookmarksCollapsed: true,
			});

			await loadAllSettings();

			expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
		});

		it('sets settingsLoaded = true on failure', async () => {
			vi.mocked(window.maestro.settings.getAll).mockRejectedValue(new Error('IPC failure'));

			await loadAllSettings();

			expect(useSettingsStore.getState().settingsLoaded).toBe(true);
		});

		it('migrates ThinkingMode boolean true to "on"', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				defaultShowThinking: true,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().defaultShowThinking).toBe('on');
		});

		it('migrates ThinkingMode boolean false to "off"', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				defaultShowThinking: false,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().defaultShowThinking).toBe('off');
		});

		it('clamps leftSidebarWidth on load', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				leftSidebarWidth: 100,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().leftSidebarWidth).toBe(256);
		});

		it('sanitizes modalSizes on load', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				modalSizes: {
					settings: { width: 900.2, height: 700.8 },
					broken: { width: -1, height: 400 },
					alsoBroken: { width: 500 },
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().modalSizes).toEqual({
				settings: { width: 900, height: 701 },
			});
		});

		it('converts maxOutputLines null to Infinity', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				maxOutputLines: null,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().maxOutputLines).toBe(Infinity);
		});

		// Legacy installs persisted colorBlindMode as a string ('none' |
		// 'enabled' | 'deuteranopia' | …); a bare `as boolean` cast left
		// 'none' as a truthy string and silently forced every Usage Dashboard
		// chart onto the colorblind palette. These guard the coercion.
		it('coerces legacy colorBlindMode string "none" to false', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				colorBlindMode: 'none' as unknown as boolean,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().colorBlindMode).toBe(false);
		});

		it('coerces legacy colorBlindMode string "enabled" to true', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				colorBlindMode: 'enabled' as unknown as boolean,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().colorBlindMode).toBe(true);
		});

		it('coerces mobile colorBlindMode string "deuteranopia" to true', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				colorBlindMode: 'deuteranopia' as unknown as boolean,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().colorBlindMode).toBe(true);
		});

		it('coerces legacy colorBlindMode string "false" to false', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				colorBlindMode: 'false' as unknown as boolean,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().colorBlindMode).toBe(false);
		});

		it('passes boolean colorBlindMode through unchanged', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				colorBlindMode: true,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().colorBlindMode).toBe(true);
		});

		it('migrates shortcut Alt-key macOS special characters', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					toggleSidebar: {
						id: 'toggleSidebar',
						label: 'Toggle Left Panel',
						keys: ['Alt', 'Meta', '¬'], // macOS special char for 'l'
					},
				},
			});

			await loadAllSettings();

			// The shortcut should have been migrated
			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.toggleSidebar.keys).not.toContain('¬');
			// The migration should persist the corrected raw data
			expect(window.maestro.settings.set).toHaveBeenCalledWith(
				'shortcuts',
				expect.objectContaining({
					toggleSidebar: expect.objectContaining({
						keys: ['Alt', 'Meta', 'l'],
					}),
				})
			);
		});

		it('persists the default-remap on migration so subsequent loads are stable', async () => {
			// User still has the OLD default for moveToGroup (Cmd+Shift+M).
			// The remap should (a) bump their binding to the new default, (b) persist
			// the new binding to disk so the next load does not re-trigger migration.
			// Regression test for the crash-and-relaunch loop caused by write
			// amplification: old code set needsMigration=true but wrote back the
			// unchanged keys, which the file watcher would pick up and re-trigger.
			const savedWithOldMoveToGroup = {
				moveToGroup: {
					id: 'moveToGroup',
					label: 'Move to Group',
					keys: ['Meta', 'Shift', 'm'],
				},
			};
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: savedWithOldMoveToGroup,
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.moveToGroup.keys).toEqual(['Alt', 'Meta', 'm']);
			// The persisted raw value must contain the NEW keys, otherwise the next
			// load re-detects migration and we re-enter the loop.
			expect(window.maestro.settings.set).toHaveBeenCalledWith(
				'shortcuts',
				expect.objectContaining({
					moveToGroup: expect.objectContaining({
						keys: ['Alt', 'Meta', 'm'],
					}),
				})
			);

			// Simulate the re-load that the settings file watcher would trigger.
			// Feed back the value that was just persisted and confirm migration
			// does not fire a second write.
			const persistedCall = vi
				.mocked(window.maestro.settings.set)
				.mock.calls.find(([k]) => k === 'shortcuts');
			const persistedShortcuts = persistedCall?.[1] as Record<string, unknown>;
			vi.mocked(window.maestro.settings.set).mockClear();
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: persistedShortcuts,
			});

			await loadAllSettings();

			expect(
				vi.mocked(window.maestro.settings.set).mock.calls.some(([k]) => k === 'shortcuts')
			).toBe(false);
		});

		it('moves focusActiveTab off Opt+Cmd+F so Search can claim it', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					focusActiveTab: {
						id: 'focusActiveTab',
						label: 'Focus Active Tab',
						keys: ['Alt', 'Meta', 'f'],
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.focusActiveTab.keys).toEqual(['Alt', 'Meta', 'ArrowUp']);
			// The freed combo now belongs to Search (id `recall`).
			expect(shortcuts.recall.keys).toEqual(['Alt', 'Meta', 'f']);
		});

		it.each([[['Meta', 'Shift', '/']], [['Alt', 'Meta', 'a']], [['Alt', 'Meta', 'Shift', 'a']]])(
			'moves Search off a former Recall default %j onto Opt+Cmd+F',
			async (oldKeys) => {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: { recall: { id: 'recall', label: 'Recall', keys: oldKeys } },
				});

				await loadAllSettings();

				const recall = useSettingsStore.getState().shortcuts.recall;
				expect(recall.keys).toEqual(['Alt', 'Meta', 'f']);
				expect(recall.label).toBe('Search');
			}
		);

		it('keeps a Search chord the user picked themselves', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: { recall: { id: 'recall', label: 'Recall', keys: ['Meta', 'Shift', 'g'] } },
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.recall.keys).toEqual(['Meta', 'Shift', 'g']);
		});

		it('drops the retired searchAllTabs binding and persists the cleaned map', async () => {
			vi.mocked(window.maestro.settings.set).mockClear();
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					searchAllTabs: {
						id: 'searchAllTabs',
						label: 'Search Messages (All Tabs)',
						keys: ['Alt', 'Meta', 'f'],
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts as Record<string, unknown>;
			expect(shortcuts.searchAllTabs).toBeUndefined();
			const persisted = vi
				.mocked(window.maestro.settings.set)
				.mock.calls.find(([k]) => k === 'shortcuts');
			expect(persisted).toBeDefined();
			expect((persisted![1] as Record<string, unknown>).searchAllTabs).toBeUndefined();
		});

		it('does not re-persist a map the migration leaves unchanged (settings:set ping-pong)', async () => {
			// nextUnreadTab at its own default used to match a stale remap onto the
			// reserved Cmd+Shift+Down, which the guard reverted: the output equalled
			// the input but the flag stayed raised, so every load wrote and notified
			// the peer window, which did the same. A no-op migration must not write.
			vi.mocked(window.maestro.settings.set).mockClear();
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					nextUnreadTab: {
						id: 'nextUnreadTab',
						label: 'Next Unread / Draft Tab',
						keys: ['Alt', 'Meta', 'ArrowDown'],
					},
				},
			});

			await loadAllSettings();

			expect(
				vi.mocked(window.maestro.settings.set).mock.calls.filter(([k]) => k === 'shortcuts')
			).toHaveLength(0);
			expect(useSettingsStore.getState().shortcuts.nextUnreadTab.keys).toEqual([
				'Alt',
				'Meta',
				'ArrowDown',
			]);
		});

		it('strips a persisted Cmd+Shift+Down binding and restores the bundled default', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					nextUnreadTab: {
						id: 'nextUnreadTab',
						label: 'Next Unread / Draft Tab',
						keys: ['Meta', 'Shift', 'ArrowDown'],
					},
				},
			});

			await loadAllSettings();

			// Cmd+Shift+Down is select-to-end in every text field; Maestro must not
			// shadow it, so the action falls back to its own default instead.
			expect(useSettingsStore.getState().shortcuts.nextUnreadTab.keys).toEqual([
				'Alt',
				'Meta',
				'ArrowDown',
			]);
			const persisted = vi
				.mocked(window.maestro.settings.set)
				.mock.calls.find(([k]) => k === 'shortcuts')?.[1] as Record<string, { keys: string[] }>;
			expect(persisted.nextUnreadTab.keys).toEqual(['Alt', 'Meta', 'ArrowDown']);
		});

		it('strips the Windows Ctrl+Shift+Down spelling of the same reserved chord', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					nextUnreadTab: {
						id: 'nextUnreadTab',
						label: 'Next Unread / Draft Tab',
						keys: ['Ctrl', 'Shift', 'ArrowDown'],
					},
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.nextUnreadTab.keys).toEqual([
				'Alt',
				'Meta',
				'ArrowDown',
			]);
		});

		it('strips a reserved chord from tabShortcuts too, which is a separate persist key', async () => {
			// tabShortcuts runs the same migration through a second call site with
			// its own defaults table and its own settings key. A guard applied to
			// only one of the two leaves half the bindings able to shadow the OS.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				tabShortcuts: {
					closeAllTabs: {
						id: 'closeAllTabs',
						label: 'Close All Tabs',
						keys: ['Meta', 'Shift', 'ArrowUp'],
					},
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().tabShortcuts.closeAllTabs.keys).toEqual([
				'Meta',
				'Shift',
				'w',
			]);
			const persisted = vi
				.mocked(window.maestro.settings.set)
				.mock.calls.find(([k]) => k === 'tabShortcuts')?.[1] as Record<string, { keys: string[] }>;
			expect(persisted.closeAllTabs.keys).toEqual(['Meta', 'Shift', 'w']);
		});

		it('moves New Group Chat off Opt+Cmd+C and hands the combo to Concerto', async () => {
			// Without this remap the two COLLIDE: anyone who has ever opened the
			// Shortcuts tab has the whole map persisted, so New Group Chat would keep
			// Opt+Cmd+C while Concerto's new default also claimed it, and whichever
			// branch runs first in the keyboard handler would swallow the other.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					newGroupChat: {
						id: 'newGroupChat',
						label: 'New Group Chat',
						keys: ['Alt', 'Meta', 'c'],
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.newGroupChat.keys).toEqual(['Alt', 'Meta', 'g']);
			expect(shortcuts.toggleConcerto.keys).toEqual(['Alt', 'Meta', 'c']);
		});

		it('carries both retired Concerto bindings forward, including a skipped build', async () => {
			// The stage went bare Opt+C -> Opt+Cmd+V -> Opt+Cmd+C. A user who skipped
			// the middle build still carries the oldest default, so both are listed.
			for (const oldKeys of [
				['Alt', 'c'],
				['Alt', 'Meta', 'v'],
			]) {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: {
						toggleConcerto: {
							id: 'toggleConcerto',
							label: 'Show/Hide Concerto Stage',
							keys: oldKeys,
						},
					},
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().shortcuts.toggleConcerto.keys).toEqual([
					'Alt',
					'Meta',
					'c',
				]);
			}
		});

		it('returns Jump to Bottom to Cmd+Shift+J from every interim binding', async () => {
			// The action went Cmd+Shift+J -> Opt+J -> Opt+Cmd+Down -> Cmd+Shift+J.
			// Both interim eras must land back on the original chord; a user who
			// skipped a build carries whichever one they last received.
			for (const oldKeys of [
				['Alt', 'j'],
				['Alt', 'Meta', 'ArrowDown'],
			]) {
				vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
					shortcuts: {
						jumpToBottom: { id: 'jumpToBottom', label: 'Jump to Bottom', keys: oldKeys },
					},
				});

				await loadAllSettings();

				expect(useSettingsStore.getState().shortcuts.jumpToBottom.keys).toEqual([
					'Meta',
					'Shift',
					'j',
				]);
			}
		});

		it('does not re-migrate Jump to Bottom once it is already on Cmd+Shift+J', async () => {
			// Cmd+Shift+J is the destination, so it must NOT appear in fromKeys -
			// remapping a chord onto itself sets needsMigration on every load and
			// re-enters the persist/file-watcher loop.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					jumpToBottom: {
						id: 'jumpToBottom',
						label: 'Jump to Bottom',
						keys: ['Meta', 'Shift', 'j'],
					},
				},
			});

			vi.mocked(window.maestro.settings.set).mockClear();
			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.jumpToBottom.keys).toEqual([
				'Meta',
				'Shift',
				'j',
			]);
			expect(
				vi.mocked(window.maestro.settings.set).mock.calls.some(([k]) => k === 'shortcuts')
			).toBe(false);
		});

		it('gives the tiling family its Ctrl+Cmd defaults over a persisted unbound map', async () => {
			// The merge keeps a saved `keys` whenever it is PRESENT, and `[]` is
			// present. Anyone who opened Settings -> Shortcuts while these shipped
			// unbound has empty arrays on disk and would never see the new defaults.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					tileAiBelow: { id: 'tileAiBelow', label: 'Tile New AI Chat Below', keys: [] },
					tileBrowserBelow: { id: 'tileBrowserBelow', label: 'Tile New Browser Below', keys: [] },
					tileFileBelow: { id: 'tileFileBelow', label: 'Tile New File Below', keys: [] },
					tileTerminalBelow: {
						id: 'tileTerminalBelow',
						label: 'Tile New Terminal Below',
						keys: [],
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.tileAiBelow.keys).toEqual(['Control', 'Meta', 't']);
			expect(shortcuts.tileBrowserBelow.keys).toEqual(['Control', 'Meta', 'b']);
			expect(shortcuts.tileFileBelow.keys).toEqual(['Control', 'Meta', 'f']);
			expect(shortcuts.tileTerminalBelow.keys).toEqual(['Control', 'Meta', 'j']);
		});

		it('moves Tile New Terminal off Cmd+Shift+J so Jump to Bottom can hold it', async () => {
			// The one binding that would otherwise put two live actions on one key.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					tileTerminalBelow: {
						id: 'tileTerminalBelow',
						label: 'Tile New Terminal Below',
						keys: ['Meta', 'Shift', 'j'],
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.tileTerminalBelow.keys).toEqual(['Control', 'Meta', 'j']);
			expect(shortcuts.jumpToBottom.keys).toEqual(['Meta', 'Shift', 'j']);
		});

		it.each([
			['the old Opt+Cmd+K default', ['Alt', 'Meta', 'k']],
			['an inherited unbound default', []],
		])('moves Tasks to Opt+Cmd+X from %s', async (_from, keys) => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: { taskBrowser: { id: 'taskBrowser', label: 'Tasks', keys } },
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.taskBrowser.keys).toEqual(['Alt', 'Meta', 'x']);
		});

		it('leaves a user-customized New Group Chat binding alone', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					newGroupChat: {
						id: 'newGroupChat',
						label: 'New Group Chat',
						keys: ['Meta', 'Shift', 'q'],
					},
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.newGroupChat.keys).toEqual([
				'Meta',
				'Shift',
				'q',
			]);
		});

		it('leaves a user-customized focusActiveTab binding alone', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					focusActiveTab: {
						id: 'focusActiveTab',
						label: 'Focus Active Tab',
						keys: ['Meta', 'Shift', 'j'],
					},
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.focusActiveTab.keys).toEqual([
				'Meta',
				'Shift',
				'j',
			]);
		});

		it.each([
			['the original Cmd+Shift+2 default', ['Meta', 'Shift', '2']],
			['the interim Cmd+Shift+E default', ['Meta', 'Shift', 'e']],
		])('moves toggleAutoRunExpanded off %s onto Cmd+Shift+3', async (_label, fromKeys) => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					toggleAutoRunExpanded: {
						id: 'toggleAutoRunExpanded',
						label: 'Auto Run Expanded Preview',
						keys: fromKeys,
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			expect(shortcuts.toggleAutoRunExpanded.keys).toEqual(['Meta', 'Shift', '3']);
			// The freed combo now belongs to the queued-message editor.
			expect(shortcuts.editLastQueuedMessage.keys).toEqual(['Meta', 'Shift', 'e']);
		});

		it('leaves a user-customized toggleAutoRunExpanded binding alone', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					toggleAutoRunExpanded: {
						id: 'toggleAutoRunExpanded',
						label: 'Auto Run Expanded Preview',
						keys: ['Meta', 'Shift', 'q'],
					},
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().shortcuts.toggleAutoRunExpanded.keys).toEqual([
				'Meta',
				'Shift',
				'q',
			]);
		});

		it('merges shortcuts: preserves user keys but updates labels from defaults', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				shortcuts: {
					toggleSidebar: {
						id: 'toggleSidebar',
						label: 'Old Label',
						keys: ['Meta', 'b'],
					},
				},
			});

			await loadAllSettings();

			const shortcuts = useSettingsStore.getState().shortcuts;
			// User's custom keys preserved
			expect(shortcuts.toggleSidebar.keys).toEqual(['Meta', 'b']);
			// Label updated from defaults
			expect(shortcuts.toggleSidebar.label).toBe('Toggle Left Panel');
			// All default shortcuts present (merged)
			expect(Object.keys(shortcuts)).toEqual(Object.keys(DEFAULT_SHORTCUTS));
		});

		it('merges custom AI commands: preserves user commands, skips /synopsis', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				customAICommands: [
					{
						id: 'synopsis',
						command: '/synopsis',
						description: 'Old synopsis',
						prompt: 'old',
						isBuiltIn: true,
					},
					{
						id: 'custom-cmd',
						command: '/custom',
						description: 'My custom command',
						prompt: 'do something',
						isBuiltIn: false,
					},
					{
						id: 'commit',
						command: '/commit',
						description: 'User edited commit',
						prompt: 'user prompt',
						isBuiltIn: true,
					},
				],
			});

			await loadAllSettings();

			const commands = useSettingsStore.getState().customAICommands;
			// /synopsis should be filtered out
			expect(commands.find((c) => c.id === 'synopsis')).toBeUndefined();
			// Custom command preserved
			expect(commands.find((c) => c.id === 'custom-cmd')).toBeDefined();
			// Built-in commit command with user edits but isBuiltIn preserved
			const commitCmd = commands.find((c) => c.id === 'commit');
			expect(commitCmd).toBeDefined();
			expect(commitCmd!.isBuiltIn).toBe(true);
		});

		it('fills a built-in command level the saved entry never set, keeps an explicit one, and drops a malformed one', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				customAICommands: [
					{
						id: 'commit',
						command: '/commit',
						description: 'Saved before levels existed',
						prompt: 'user prompt',
						effort: 'default',
						isBuiltIn: true,
					},
					{
						id: 'custom-cmd',
						command: '/custom',
						description: 'Hand-edited',
						prompt: 'do something',
						tier: 'hgih',
						effort: 'high',
					},
				],
			});

			await loadAllSettings();

			const commands = useSettingsStore.getState().customAICommands;
			const commit = commands.find((c) => c.id === 'commit')!;
			// Tier absent on disk: the built-in level. Effort chosen as Agent: kept.
			expect(commit.tier).toBe('low');
			expect(commit.effort).toBe('default');
			const custom = commands.find((c) => c.id === 'custom-cmd')!;
			expect(custom.tier).toBeUndefined();
			expect(custom.effort).toBe('high');
		});

		// MAESTRO-YP/YQ/YR: settings.json is user/sync/legacy editable, so the
		// persisted array is not guaranteed to be CustomAICommand[]. An entry with
		// no id cannot be edited, saved, reset or deleted (all keyed by id) and was
		// stored under the Map key `undefined`, then rendered anyway - which crashed
		// the Settings modal. Drop it during hydration instead.
		it('skips malformed customAICommands entries that have no id', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				customAICommands: [
					{
						command: '/legacy',
						description: 'Persisted before ids existed',
						prompt: 'legacy',
					},
					{ id: '', command: '/blank', description: 'Blank id', prompt: 'blank' },
					null,
					'not-an-object',
					{
						id: 'custom-cmd',
						command: '/custom',
						description: 'My custom command',
						prompt: 'do something',
						isBuiltIn: false,
					},
				],
			});

			await loadAllSettings();

			const commands = useSettingsStore.getState().customAICommands;
			// Every surviving entry is usable.
			expect(commands.every((c) => c && typeof c.id === 'string' && c.id)).toBe(true);
			expect(commands.find((c) => c?.command === '/legacy')).toBeUndefined();
			expect(commands.find((c) => c?.command === '/blank')).toBeUndefined();
			// Well-formed entries still come through, alongside the defaults.
			expect(commands.find((c) => c.id === 'custom-cmd')).toBeDefined();
			expect(commands.find((c) => c.id === 'commit')).toBeDefined();
		});

		// An id alone is not enough. The panel calls command.startsWith('/') and
		// prompt.substring(...) directly, so an entry carrying an id but missing
		// either one still crashes the Settings modal (MAESTRO-YP/YQ/YR).
		it('skips customAICommands entries whose command or prompt is unusable', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				customAICommands: [
					{ id: 'no-command', description: 'Lost its command', prompt: 'x' },
					{ id: 'no-prompt', command: '/nope', description: 'Lost its prompt' },
					{ id: 'wrong-types', command: 42, description: 'Not strings', prompt: [] },
					{
						id: 'no-description',
						command: '/keep',
						prompt: 'description is only rendered',
					},
				],
			});

			await loadAllSettings();

			const commands = useSettingsStore.getState().customAICommands;
			expect(commands.find((c) => c.id === 'no-command')).toBeUndefined();
			expect(commands.find((c) => c.id === 'no-prompt')).toBeUndefined();
			expect(commands.find((c) => c.id === 'wrong-types')).toBeUndefined();
			// A missing description is cosmetic, so the command survives with ''.
			expect(commands.find((c) => c.id === 'no-description')?.description).toBe('');
			// Nothing that survives can crash the panel's string calls.
			expect(
				commands.every((c) => typeof c.command === 'string' && typeof c.prompt === 'string')
			).toBe(true);
		});

		it('never grows cumulative auto-run time on load', async () => {
			// The removed concurrent-tallying migration added 3 hours here. Loading
			// settings must not invent time: any local growth that does not also
			// submit a leaderboard delta pushes the local total above the server's,
			// which the server can never reconcile.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				autoRunStats: {
					...DEFAULT_AUTO_RUN_STATS,
					cumulativeTimeMs: 100000,
				},
				// Migration flag absent - the pre-fix code treated this as "apply it"
			});

			await loadAllSettings();

			const stats = useSettingsStore.getState().autoRunStats;
			expect(stats.cumulativeTimeMs).toBe(100000);
			expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
				'concurrentAutoRunTimeMigrationApplied',
				true
			);
		});

		it('totalActiveTimeMs: leaves legacy globalStats to the main-process migration', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				globalStats: {
					totalActiveTimeMs: 60000,
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(0);
			expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
				'totalActiveTimeMs',
				expect.anything()
			);
		});

		it('totalActiveTimeMs: reads the standalone field, never legacy globalStats', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				totalActiveTimeMs: 99000,
				globalStats: {
					totalActiveTimeMs: 60000,
				},
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(99000);
		});

		it('totalActiveTimeMs migration: defaults to 0 when neither source exists', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({});

			await loadAllSettings();

			expect(useSettingsStore.getState().totalActiveTimeMs).toBe(0);
		});

		it('validates documentGraphMaxNodes on load (rejects out-of-range)', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				documentGraphMaxNodes: 10, // below 50
			});

			await loadAllSettings();

			// Invalid value rejected, keeps default
			expect(useSettingsStore.getState().documentGraphMaxNodes).toBe(50);
		});

		it('validates defaultStatsTimeRange on load', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				defaultStatsTimeRange: 'invalid-range',
			});

			await loadAllSettings();

			// Invalid value rejected, keeps default
			expect(useSettingsStore.getState().defaultStatsTimeRange).toBe('week');
		});

		it('accepts quarter as valid defaultStatsTimeRange', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				defaultStatsTimeRange: 'quarter',
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().defaultStatsTimeRange).toBe('quarter');
		});

		it('validates documentGraphPreviewCharLimit on load (rejects out-of-range)', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				documentGraphPreviewCharLimit: 5000, // above 500
			});

			await loadAllSettings();

			// Invalid value rejected, keeps default
			expect(useSettingsStore.getState().documentGraphPreviewCharLimit).toBe(100);
		});

		it('keeps a saved documentGraphPreviewCharLimit of 0 on load', async () => {
			// The "previews off" choice round-trips through settings on every
			// launch. A floor of 50 in the load validator would discard it
			// silently and the graph would come back as full cards each time.
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				documentGraphPreviewCharLimit: 0,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().documentGraphPreviewCharLimit).toBe(0);
		});

		it('validates documentGraphLayoutType on load (rejects invalid)', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				documentGraphLayoutType: 'invalid-layout',
			});

			await loadAllSettings();

			// Invalid value rejected, keeps default
			expect(useSettingsStore.getState().documentGraphLayoutType).toBe('hierarchical');
		});

		it('loads valid documentGraphLayoutType from settings', async () => {
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				documentGraphLayoutType: 'force',
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().documentGraphLayoutType).toBe('force');
		});
	});

	// ========================================================================
	// 12. selectIsLeaderboardRegistered
	// ========================================================================

	describe('selectIsLeaderboardRegistered', () => {
		it('returns false when registration is null', () => {
			const state = useSettingsStore.getState() as SettingsStoreState;
			expect(selectIsLeaderboardRegistered(state)).toBe(false);
		});

		it('returns false when emailConfirmed is false', () => {
			useSettingsStore.setState({
				leaderboardRegistration: {
					email: 'test@test.com',
					emailConfirmed: false,
				} as any,
			});
			const state = useSettingsStore.getState() as SettingsStoreState;
			expect(selectIsLeaderboardRegistered(state)).toBe(false);
		});

		it('returns true when emailConfirmed is true', () => {
			useSettingsStore.setState({
				leaderboardRegistration: {
					email: 'test@test.com',
					emailConfirmed: true,
				} as any,
			});
			const state = useSettingsStore.getState() as SettingsStoreState;
			expect(selectIsLeaderboardRegistered(state)).toBe(true);
		});
	});

	// ========================================================================
	// 13. setPersistentWebLink race-condition and rollback tests
	// ========================================================================

	describe('setPersistentWebLink', () => {
		beforeEach(() => {
			useSettingsStore.setState({ persistentWebLink: false });
		});

		it('should optimistically set persistentWebLink to true and call persistCurrentToken', async () => {
			const { setPersistentWebLink } = useSettingsStore.getState();
			await setPersistentWebLink(true);

			expect(useSettingsStore.getState().persistentWebLink).toBe(true);
			expect(window.maestro.live.persistCurrentToken).toHaveBeenCalledOnce();
		});

		it('should rollback to false on soft IPC failure (result.success === false)', async () => {
			vi.mocked(window.maestro.live.persistCurrentToken).mockResolvedValueOnce({
				success: false,
				message: 'Web server is not running.',
			});

			const { setPersistentWebLink } = useSettingsStore.getState();
			await setPersistentWebLink(true);

			expect(useSettingsStore.getState().persistentWebLink).toBe(false);
		});

		it('should rollback to false on hard IPC failure (thrown exception)', async () => {
			vi.mocked(window.maestro.live.persistCurrentToken).mockRejectedValueOnce(
				new Error('IPC timeout')
			);

			const { setPersistentWebLink } = useSettingsStore.getState();
			await setPersistentWebLink(true);

			expect(useSettingsStore.getState().persistentWebLink).toBe(false);
		});

		it('should call clearPersistentToken when disabling', async () => {
			useSettingsStore.setState({ persistentWebLink: true });

			const { setPersistentWebLink } = useSettingsStore.getState();
			await setPersistentWebLink(false);

			expect(useSettingsStore.getState().persistentWebLink).toBe(false);
			expect(window.maestro.live.clearPersistentToken).toHaveBeenCalledOnce();
		});

		it('should rollback to true on clearPersistentToken hard failure (thrown exception)', async () => {
			useSettingsStore.setState({ persistentWebLink: true });
			vi.mocked(window.maestro.live.clearPersistentToken).mockRejectedValueOnce(
				new Error('IPC timeout')
			);

			const { setPersistentWebLink } = useSettingsStore.getState();
			await setPersistentWebLink(false);

			expect(useSettingsStore.getState().persistentWebLink).toBe(true);
		});

		it('should rollback to true on clearPersistentToken soft failure (result.success === false)', async () => {
			useSettingsStore.setState({ persistentWebLink: true });
			vi.mocked(window.maestro.live.clearPersistentToken).mockResolvedValueOnce({
				success: false,
				message: 'Settings write failed.',
			} as any);

			const { setPersistentWebLink } = useSettingsStore.getState();
			await setPersistentWebLink(false);

			expect(useSettingsStore.getState().persistentWebLink).toBe(true);
		});

		it('should handle rapid double-toggle (enable then disable) correctly', async () => {
			// Simulate enable call that resolves slowly
			let resolveEnable: (value: any) => void;
			const slowEnable = new Promise((resolve) => {
				resolveEnable = resolve;
			});
			vi.mocked(window.maestro.live.persistCurrentToken).mockReturnValueOnce(slowEnable as any);

			const { setPersistentWebLink } = useSettingsStore.getState();

			// Start enable (will be in-flight)
			const enablePromise = setPersistentWebLink(true);
			// Immediately disable (supersedes the enable)
			const disablePromise = setPersistentWebLink(false);

			// Resolve the slow enable after disable was called
			resolveEnable!({ success: true });

			await enablePromise;
			await disablePromise;

			// Final state should reflect the last user intent: disabled
			expect(useSettingsStore.getState().persistentWebLink).toBe(false);
			expect(window.maestro.live.clearPersistentToken).toHaveBeenCalled();
		});

		it('should handle rapid reverse toggle (disable then enable) correctly', async () => {
			// Start with enabled state
			useSettingsStore.setState({ persistentWebLink: true });

			// Simulate disable call that resolves slowly
			let resolveClear: (value: any) => void;
			const slowClear = new Promise((resolve) => {
				resolveClear = resolve;
			});
			vi.mocked(window.maestro.live.clearPersistentToken).mockReturnValueOnce(slowClear as any);

			const { setPersistentWebLink } = useSettingsStore.getState();

			// Start disable (will be in-flight)
			const disablePromise = setPersistentWebLink(false);
			// Immediately re-enable (supersedes the disable)
			const enablePromise = setPersistentWebLink(true);

			// Resolve the slow clear after enable was called
			resolveClear!({ success: true });

			await disablePromise;
			await enablePromise;

			// Final state should reflect the last user intent: enabled
			expect(useSettingsStore.getState().persistentWebLink).toBe(true);
			expect(window.maestro.live.persistCurrentToken).toHaveBeenCalled();
		});
	});

	// ========================================================================
	// 14. Non-React Access
	// ========================================================================

	describe('non-React access', () => {
		it('useSettingsStore.getState() returns current state', () => {
			useSettingsStore.setState({ fontSize: 20 });
			const state = useSettingsStore.getState();
			expect(state.fontSize).toBe(20);
		});

		it('useSettingsStore.getState() exposes action functions that work', () => {
			expect(typeof useSettingsStore.getState().setFontSize).toBe('function');

			useSettingsStore.getState().setFontSize(22);
			expect(useSettingsStore.getState().fontSize).toBe(22);
			expect(window.maestro.settings.set).toHaveBeenCalledWith('fontSize', 22);
		});
	});

	describe('Auto Run max-task-duration helpers', () => {
		it('clamps user input: 0 stays unlimited, positive values snap into [1, 1440]', () => {
			expect(clampAutoRunMaxTaskDurationMin(0)).toBe(0);
			expect(clampAutoRunMaxTaskDurationMin(-30)).toBe(0); // user cleared / typed negative => unlimited
			expect(clampAutoRunMaxTaskDurationMin(0.4)).toBe(0); // rounds to 0
			expect(clampAutoRunMaxTaskDurationMin(30)).toBe(30);
			expect(clampAutoRunMaxTaskDurationMin(99999)).toBe(1440);
			expect(clampAutoRunMaxTaskDurationMin(0.6)).toBe(1); // rounds up, then min 1
		});

		it('sanitizes persisted values: 0 stays unlimited, corrupt values fall back to the default', () => {
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(0)).toBe(0);
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(120)).toBe(120);
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(99999)).toBe(1440);
			// Corrupt/untrustworthy: must NOT disable the cap, so fall back to default.
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(-1)).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(NaN)).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(Infinity)).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin('480' as any)).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
			expect(sanitizeLoadedAutoRunMaxTaskDurationMin(undefined as any)).toBe(
				DEFAULT_AUTORUN_MAX_TASK_DURATION_MIN
			);
		});
	});

	// ========================================================================
	// 15. File Preview Toolbar Metadata Parity
	// ========================================================================

	// The SETTINGS_METADATA default is a plain object literal, so TypeScript
	// can't catch a key that drifts out of sync with the canonical key list the
	// way it does for the Record<FilePreviewToolbarButton, ...> maps. `editImage`
	// went missing here once already; `maestro-cli settings reset` writes this
	// literal verbatim, so a gap ships an incomplete map to disk.
	describe('filePreviewToolbarVisibility metadata parity', () => {
		it('metadata default covers exactly the canonical toolbar button keys', () => {
			const metaDefault = SETTINGS_METADATA.filePreviewToolbarVisibility.default as Record<
				string,
				boolean
			>;

			expect(Object.keys(metaDefault).sort()).toEqual([...FILE_PREVIEW_TOOLBAR_BUTTON_KEYS].sort());
		});

		it('metadata default and the store default agree on every button', () => {
			const metaDefault = SETTINGS_METADATA.filePreviewToolbarVisibility.default as Record<
				string,
				boolean
			>;

			expect(metaDefault).toEqual(DEFAULT_FILE_PREVIEW_TOOLBAR_VISIBILITY);
		});

		it('metadata description lists every toolbar button key', () => {
			const { description } = SETTINGS_METADATA.filePreviewToolbarVisibility;

			for (const key of FILE_PREVIEW_TOOLBAR_BUTTON_KEYS) {
				expect(description).toContain(key);
			}
		});
	});
	// ========================================================================
	// 16. File Explorer Icon Theme Metadata Parity
	// ========================================================================

	// The shipped default lives in three places: the store's initial state, the
	// invalid-value fallback in loadAllSettings, and SETTINGS_METADATA (which is
	// what `maestro-cli settings` reports and what a reset writes to disk). The
	// metadata description had already drifted far enough to advertise two theme
	// values that never existed.
	describe('fileExplorerIconTheme metadata parity', () => {
		it('metadata default is a real icon theme', () => {
			expect(FILE_EXPLORER_ICON_THEMES).toContain(
				SETTINGS_METADATA.fileExplorerIconTheme.default as FileExplorerIconTheme
			);
		});

		it('metadata default matches the value an invalid setting falls back to', async () => {
			useSettingsStore.setState({ fileExplorerIconTheme: 'flat' });
			vi.mocked(window.maestro.settings.getAll).mockResolvedValue({
				fileExplorerIconTheme: 'neon' as unknown as FileExplorerIconTheme,
			});

			await loadAllSettings();

			expect(useSettingsStore.getState().fileExplorerIconTheme).toBe(
				SETTINGS_METADATA.fileExplorerIconTheme.default
			);
		});

		it('metadata description names every real icon theme', () => {
			const { description } = SETTINGS_METADATA.fileExplorerIconTheme;

			for (const value of FILE_EXPLORER_ICON_THEMES) {
				expect(description).toContain(value);
			}
		});
	});
});

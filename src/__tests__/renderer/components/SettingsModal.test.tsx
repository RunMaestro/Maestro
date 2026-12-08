/**
 * Tests for SettingsModal.tsx
 *
 * Tests the SettingsModal component, including:
 * - Modal rendering and isOpen conditional
 * - Tab navigation (general, display, shortcuts, theme, notifications, aicommands, encore)
 * - Tab keyboard navigation (Cmd+Shift+[ and ])
 * - Layer stack integration
 * - Agent loading and configuration
 * - Font loading and management
 * - Shell loading and selection
 * - Shortcut recording
 * - Theme picker with Tab navigation
 * - Various setting controls
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import {
	SettingsModal,
	__resetLastOpenSettingsTabForTests,
} from '../../../renderer/components/Settings/SettingsModal';
import { formatEnterToSend } from '../../../renderer/utils/shortcutFormatter';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { mockTheme } from '../../helpers/mockTheme';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';
import { MODAL_PRIORITIES } from '../../../renderer/constants/modalPriorities';
import type {
	Theme,
	Shortcut,
	ShellInfo,
	CustomAICommand,
	AgentConfig,
} from '../../../renderer/types';

// __APP_VERSION__ / __COMMIT_HASH__ are injected by the bundler at build time.
// The About tab renders them, so stub them for the jsdom test environment.
(globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = '1.0.0';
(globalThis as unknown as { __COMMIT_HASH__: string }).__COMMIT_HASH__ = '';

import {
	aggregateContributions,
	type PanelContribution,
} from '../../../shared/plugins/contributions';
let settingsPanels: PanelContribution[] = [];
let contributionsLoading = false;
vi.mock('../../../renderer/hooks/usePluginContributions', () => ({
	usePluginContributions: () => ({
		...aggregateContributions([]),
		panels: settingsPanels,
		isLoading: contributionsLoading,
	}),
}));
vi.mock('../../../renderer/components/plugins/PluginPanelFrame', () => ({
	PluginPanelFrame: ({ panel }: { panel: PanelContribution }) => (
		<div data-testid="plugin-settings-frame">{panel.id}</div>
	),
}));

// Mock the LayerStackContext
let topLayerPriority: number = MODAL_PRIORITIES.SETTINGS;
vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: vi.fn(() => ({
		registerLayer: vi.fn(() => 'layer-123'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
		getLayers: () => [{ priority: topLayerPriority }],
	})),
}));

// Mock formatShortcutKeys
vi.mock('../../../renderer/utils/shortcutFormatter', () => ({
	formatShortcutKeys: vi.fn((keys: string[]) => keys.join('+')),
	isMacOS: vi.fn(() => false), // Test environment is not Mac
	formatMetaKey: vi.fn(() => 'Ctrl'),
	formatMetaKeyName: vi.fn(() => 'Ctrl'),
	formatEnterToSend: vi.fn((enterToSend: boolean) => (enterToSend ? 'Enter' : 'Ctrl + Enter')),
	formatEnterToSendTooltip: vi.fn((enterToSend: boolean) =>
		enterToSend ? 'Switch to Ctrl+Enter to send' : 'Switch to Enter to send'
	),
}));

// Mock AICommandsPanel
// Spy on the scroll-and-flash jump while keeping its real behavior. jsdom has no
// layout, so the real call never "finds" a target - the tests assert on what it
// was asked to resolve instead.
vi.mock('../../../renderer/utils/jumpHighlight', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/utils/jumpHighlight')>();
	return { ...actual, jumpToElement: vi.fn(actual.jumpToElement) };
});
import { jumpToElement } from '../../../renderer/utils/jumpHighlight';

vi.mock('../../../renderer/components/AICommandsPanel', () => ({
	AICommandsPanel: ({ theme }: { theme: Theme }) => (
		<div data-testid="ai-commands-panel">AI Commands Panel</div>
	),
}));

// Mock SpecKitCommandsPanel
vi.mock('../../../renderer/components/SpecKitCommandsPanel', () => ({
	SpecKitCommandsPanel: ({ theme }: { theme: Theme }) => (
		<div data-testid="spec-kit-commands-panel">Spec Kit Commands Panel</div>
	),
}));

// Mock CustomThemeBuilder
vi.mock('../../../renderer/components/CustomThemeBuilder', () => ({
	CustomThemeBuilder: ({ isSelected, onSelect }: { isSelected: boolean; onSelect: () => void }) => (
		<div data-testid="custom-theme-builder">
			<button onClick={onSelect} data-theme-id="custom" className={isSelected ? 'ring-2' : ''}>
				Custom Theme
			</button>
		</div>
	),
}));

// Shared mock fns so tests can assert on useSettings setters
const mockSetActiveThemeId = vi.fn();
const mockSetCustomThemeColors = vi.fn();
const mockSetCustomThemeBaseId = vi.fn();
const mockSetShortcuts = vi.fn();
const mockSetTabShortcuts = vi.fn();
const mockSetFontFamily = vi.fn();
const mockSetFontSize = vi.fn();
const mockSetSurfaceFontFamily = vi.fn();
const mockSetSurfaceFontSize = vi.fn();
const mockSetFontZoom = vi.fn();
const mockResetTypography = vi.fn();
const mockSetLogLevel = vi.fn();
const mockSetMaxLogBuffer = vi.fn();
const mockSetMaxOutputLines = vi.fn();
const mockSetDefaultShell = vi.fn();
const mockSetCustomShellPath = vi.fn();
const mockSetShellArgs = vi.fn();
const mockSetShellEnvVars = vi.fn();
const mockSetGhPath = vi.fn();
const mockSetEnterToSendAI = vi.fn();
const mockSetDefaultSaveToHistory = vi.fn();
const mockSetDefaultShowThinking = vi.fn();
const mockSetUserMessageAlignment = vi.fn();
const mockSetOsNotificationsEnabled = vi.fn();
const mockSetAudioFeedbackEnabled = vi.fn();
const mockSetAudioFeedbackCommand = vi.fn();
const mockSetToastDuration = vi.fn();
const mockSetIdleNotificationEnabled = vi.fn();
const mockSetIdleNotificationCommand = vi.fn();
const mockSetCheckForUpdatesOnStartup = vi.fn();
const mockSetEnableBetaUpdates = vi.fn();
const mockSetHarnessRuleUpdates = vi.fn();
const mockSetCrashReportingEnabled = vi.fn();
const mockSetCustomAICommands = vi.fn();
const mockSetEncoreFeatures = vi.fn();
const mockSetDirectorNotesSettings = vi.fn();

// Mock useSettings hook (now self-sources all settings previously passed as props)
let mockUseSettingsOverrides: Record<string, any> = {};
vi.mock('../../../renderer/hooks/settings/useSettings', () => {
	// Sections read settings through useSettingsValues; both return the same mock.
	const useSettings = () => ({
		// Discovery settings
		didYouKnowEnabled: true,
		didYouKnowSeenTipIds: [],
		didYouKnowSeed: 0,
		setDidYouKnowEnabled: vi.fn(),
		setDidYouKnowSeenTipIds: vi.fn(),
		setDidYouKnowSeed: vi.fn(),
		// Theme settings
		activeThemeId: 'dracula',
		setActiveThemeId: mockSetActiveThemeId,
		customThemeColors: {
			bgMain: '#282a36',
			bgSidebar: '#21222c',
			bgActivity: '#343746',
			border: '#44475a',
			textMain: '#f8f8f2',
			textDim: '#6272a4',
			accent: '#bd93f9',
			accentDim: '#bd93f920',
			accentText: '#ff79c6',
			accentForeground: '#ffffff',
			success: '#50fa7b',
			warning: '#ffb86c',
			error: '#ff5555',
		},
		setCustomThemeColors: mockSetCustomThemeColors,
		customThemeBaseId: 'dracula',
		setCustomThemeBaseId: mockSetCustomThemeBaseId,
		themeGloss: 'off',
		setThemeGloss: vi.fn(),
		// Shortcut settings
		shortcuts: {
			'new-session': { id: 'new-session', label: 'New Session', keys: ['Meta', 'n'] },
			'close-session': { id: 'close-session', label: 'Close Session', keys: ['Meta', 'w'] },
			'toggle-mode': { id: 'toggle-mode', label: 'Toggle Mode', keys: ['Meta', 'j'] },
		},
		setShortcuts: mockSetShortcuts,
		tabShortcuts: {},
		setTabShortcuts: mockSetTabShortcuts,
		// Display settings
		fontFamily: 'Menlo',
		setFontFamily: mockSetFontFamily,
		fontSize: 14,
		setFontSize: mockSetFontSize,
		chatFontFamily: '',
		terminalFontFamily: '',
		filePreviewFontFamily: '',
		fileEditorFontFamily: '',
		chatFontSize: 0,
		terminalFontSize: 0,
		filePreviewFontSize: 0,
		fileEditorFontSize: 0,
		fontZoom: 1,
		setSurfaceFontFamily: mockSetSurfaceFontFamily,
		setSurfaceFontSize: mockSetSurfaceFontSize,
		setFontZoom: mockSetFontZoom,
		resetTypography: mockResetTypography,
		logLevel: 'info',
		setLogLevel: mockSetLogLevel,
		maxLogBuffer: 5000,
		setMaxLogBuffer: mockSetMaxLogBuffer,
		maxOutputLines: 25,
		setMaxOutputLines: mockSetMaxOutputLines,
		// Shell settings
		defaultShell: 'zsh',
		setDefaultShell: mockSetDefaultShell,
		customShellPath: '',
		setCustomShellPath: mockSetCustomShellPath,
		shellArgs: '',
		setShellArgs: mockSetShellArgs,
		shellEnvVars: {},
		setShellEnvVars: mockSetShellEnvVars,
		ghPath: '',
		setGhPath: mockSetGhPath,
		// Input settings
		enterToSendAI: true,
		setEnterToSendAI: mockSetEnterToSendAI,
		defaultSaveToHistory: true,
		setDefaultSaveToHistory: mockSetDefaultSaveToHistory,
		defaultShowThinking: 'off',
		setDefaultShowThinking: mockSetDefaultShowThinking,
		userMessageAlignment: 'left',
		setUserMessageAlignment: mockSetUserMessageAlignment,
		// Notification settings
		osNotificationsEnabled: true,
		setOsNotificationsEnabled: mockSetOsNotificationsEnabled,
		audioFeedbackEnabled: false,
		setAudioFeedbackEnabled: mockSetAudioFeedbackEnabled,
		audioFeedbackCommand: 'say',
		setAudioFeedbackCommand: mockSetAudioFeedbackCommand,
		toastDuration: 10,
		setToastDuration: mockSetToastDuration,
		idleNotificationEnabled: false,
		setIdleNotificationEnabled: mockSetIdleNotificationEnabled,
		idleNotificationCommand: 'say Maestro is idle',
		setIdleNotificationCommand: mockSetIdleNotificationCommand,
		// Update settings
		checkForUpdatesOnStartup: true,
		setCheckForUpdatesOnStartup: mockSetCheckForUpdatesOnStartup,
		enableBetaUpdates: false,
		setEnableBetaUpdates: mockSetEnableBetaUpdates,
		harnessRuleUpdates: true,
		setHarnessRuleUpdates: mockSetHarnessRuleUpdates,
		crashReportingEnabled: true,
		setCrashReportingEnabled: mockSetCrashReportingEnabled,
		// AI Commands
		customAICommands: [],
		setCustomAICommands: mockSetCustomAICommands,
		// Encore features
		encoreFeatures: { directorNotes: false, usageStats: true, symphony: true },
		setEncoreFeatures: mockSetEncoreFeatures,
		// Conductor profile settings
		conductorProfile: '',
		setConductorProfile: vi.fn(),
		// Global show-Maestro hotkey
		globalShowHotkey: [],
		setGlobalShowHotkey: vi.fn(),
		// Context management settings
		contextManagementSettings: {
			autoGroomContexts: true,
			maxContextTokens: 100000,
			showMergePreview: true,
			groomingTimeout: 60000,
			preferredGroomingAgent: 'fastest',
			contextWarningsEnabled: false,
			contextWarningYellowThreshold: 60,
			contextWarningRedThreshold: 80,
		},
		updateContextManagementSettings: vi.fn(),
		// Document Graph settings
		documentGraphShowExternalLinks: true,
		setDocumentGraphShowExternalLinks: vi.fn(),
		documentGraphMaxNodes: 100,
		setDocumentGraphMaxNodes: vi.fn(),
		// Stats settings
		statsCollectionEnabled: true,
		setStatsCollectionEnabled: vi.fn(),
		defaultStatsTimeRange: 'week',
		setDefaultStatsTimeRange: vi.fn(),
		// Power management settings
		preventSleepEnabled: false,
		setPreventSleepEnabled: vi.fn(),
		preventDisplaySleepEnabled: false,
		setPreventDisplaySleepEnabled: vi.fn(),
		// Rendering settings
		disableGpuAcceleration: false,
		setDisableGpuAcceleration: vi.fn(),
		disableConfetti: false,
		setDisableConfetti: vi.fn(),
		// SSH remote ignore settings
		sshRemoteIgnorePatterns: ['.git', '.*cache*'],
		setSshRemoteIgnorePatterns: vi.fn(),
		sshRemoteHonorGitignore: false,
		setSshRemoteHonorGitignore: vi.fn(),
		// Local file indexing ignore settings
		localIgnorePatterns: ['.git', 'node_modules', '__pycache__'],
		setLocalIgnorePatterns: vi.fn(),
		localHonorGitignore: true,
		setLocalHonorGitignore: vi.fn(),
		// File explorer indexing limits
		fileExplorerMaxDepth: 5,
		setFileExplorerMaxDepth: vi.fn(),
		fileExplorerMaxEntries: 100_000,
		setFileExplorerMaxEntries: vi.fn(),
		sshReduceEntryCapEnabled: false,
		setSshReduceEntryCapEnabled: vi.fn(),
		sshReduceEntryCapFraction: 0.1,
		setSshReduceEntryCapFraction: vi.fn(),
		// Automatic tab naming
		automaticTabNamingEnabled: true,
		setAutomaticTabNamingEnabled: vi.fn(),
		shortenLongTabNames: false,
		setShortenLongTabNames: vi.fn(),
		// Director's Notes settings
		directorNotesSettings: {
			provider: 'claude-code',
			defaultLookbackDays: 7,
		},
		setDirectorNotesSettings: mockSetDirectorNotesSettings,
		// WakaTime integration settings
		wakatimeEnabled: false,
		setWakatimeEnabled: vi.fn(),
		wakatimeApiKey: '',
		setWakatimeApiKey: vi.fn(),
		wakatimeDetailedTracking: false,
		setWakatimeDetailedTracking: vi.fn(),
		// Window chrome settings
		useNativeTitleBar: false,
		setUseNativeTitleBar: vi.fn(),
		autoHideMenuBar: false,
		setAutoHideMenuBar: vi.fn(),
		// Symphony registry URLs
		symphonyRegistryUrls: [],
		setSymphonyRegistryUrls: vi.fn(),
		// File Edit & Preview settings
		fileEditWordWrap: true,
		setFileEditWordWrap: vi.fn(),
		fileEditShowLineNumbers: true,
		fileEditVimMode: false,
		setFileEditVimMode: vi.fn(),
		setFileEditShowLineNumbers: vi.fn(),
		filePreviewToolbarVisibility: {
			save: true,
			wordWrap: true,
			remoteImages: true,
			htmlRender: true,
			previewTier: true,
			editToggle: true,
			editImage: true,
			copyContent: true,
			publishGist: true,
			documentGraph: true,
			openInBrowser: true,
			openInDefault: true,
			revealInFolder: true,
			copyPath: true,
			delete: true,
		},
		setFilePreviewToolbarButtonVisibility: vi.fn(),
		...mockUseSettingsOverrides,
	});
	return { useSettings, useSettingsValues: useSettings };
});

// Sample theme for testing

const mockLightTheme: Theme = {
	id: 'github-light',
	name: 'GitHub Light',
	mode: 'light',
	colors: {
		bgMain: '#ffffff',
		bgSidebar: '#f6f8fa',
		bgActivity: '#e1e4e8',
		border: '#e1e4e8',
		textMain: '#24292e',
		textDim: '#586069',
		accent: '#0366d6',
		accentDim: '#0366d620',
		accentText: '#0366d6',
		accentForeground: '#ffffff',
		success: '#28a745',
		warning: '#f59e0b',
		error: '#d73a49',
	},
};

const mockVibeTheme: Theme = {
	id: 'pedurple',
	name: 'Pedurple',
	mode: 'vibe',
	colors: {
		bgMain: '#1a1a2e',
		bgSidebar: '#16213e',
		bgActivity: '#0f3460',
		border: '#e94560',
		textMain: '#eaeaea',
		textDim: '#a8a8a8',
		accent: '#e94560',
		accentDim: '#e9456020',
		accentText: '#ff8dc7',
		accentForeground: '#ffffff',
		success: '#50fa7b',
		warning: '#ffb86c',
		error: '#ff5555',
	},
};

const mockThemes: Record<string, Theme> = {
	dracula: mockTheme,
	'github-light': mockLightTheme,
	pedurple: mockVibeTheme,
};

const mockShortcuts: Record<string, Shortcut> = {
	'new-session': { id: 'new-session', label: 'New Session', keys: ['Meta', 'n'] },
	'close-session': { id: 'close-session', label: 'Close Session', keys: ['Meta', 'w'] },
	'toggle-mode': { id: 'toggle-mode', label: 'Toggle Mode', keys: ['Meta', 'j'] },
};

const createDefaultProps = (overrides = {}) => ({
	// Only the 8 actual SettingsModal props (settings are now self-sourced from useSettings)
	isOpen: true,
	onClose: vi.fn(),
	theme: mockTheme,
	themes: mockThemes,
	hasNoAgents: false,
	onThemeImportError: vi.fn(),
	onThemeImportSuccess: vi.fn(),
	...overrides,
});

/**
 * Open a marketplace tile's detail pane by clicking its card. Per-feature
 * config now lives inside the tile detail (a Settings sub-tab), not a separate
 * accordion list. Assumes the Plugins tab is already active.
 */
const openExtensionDetail = (extensionId: string): void => {
	const card = document.querySelector(`[data-extension-id="${extensionId}"]`);
	expect(card).toBeInTheDocument();
	fireEvent.click(card as HTMLElement);
};

/** Select a detail-pane sub-tab (Help, Settings, or Permissions). */
const selectSubTab = (which: 'help' | 'settings' | 'permissions'): void => {
	fireEvent.click(screen.getByTestId(`extension-subtab-${which}`));
};
// useViewportBreakpoint reads window.innerWidth synchronously during render, so
// setting it before render is enough to drive the xs (< 640px) layout branch.
function setViewportWidth(width: number): void {
	Object.defineProperty(window, 'innerWidth', {
		writable: true,
		configurable: true,
		value: width,
	});
}

describe('SettingsModal', () => {
	beforeEach(() => {
		topLayerPriority = MODAL_PRIORITIES.SETTINGS;
		settingsPanels = [];
		vi.useFakeTimers();
		__resetLastOpenSettingsTabForTests();
		// The Models panel and Library section are remembered in localStorage; a
		// fresh store per test keeps one test's pick out of the next.
		installLocalStorageMock();
		useModalStore.getState().closeAll();
		useSettingsStore.setState({
			encoreFeatures: {
				directorNotes: false,
				usageStats: true,
				symphony: true,
				maestroCue: false,
				pianola: false,
				plugins: false,
			},
		});

		// Reset window.maestro mocks
		vi.mocked(window.maestro.agents.detect).mockResolvedValue([
			{
				id: 'claude-code',
				name: 'Claude Code',
				available: true,
				path: '/usr/local/bin/claude',
				hidden: false,
			},
			{
				id: 'codex',
				name: 'Codex',
				available: true,
				path: '/usr/local/bin/codex',
				hidden: false,
			},
			{ id: 'openai-codex', name: 'OpenAI Codex', available: false, hidden: false },
		] as AgentConfig[]);
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({});
		vi.mocked(window.maestro.settings.get).mockResolvedValue(undefined);
		vi.mocked(window.maestro.shells.detect).mockResolvedValue([
			{ id: 'zsh', name: 'Zsh', path: '/bin/zsh', available: true },
			{ id: 'bash', name: 'Bash', path: '/bin/bash', available: true },
		] as ShellInfo[]);

		// Add missing mocks to window.maestro
		(window.maestro as any).fonts = {
			detect: vi.fn().mockResolvedValue(['Menlo', 'Monaco', 'Courier New']),
		};
		(window.maestro as any).agents.getAllCustomPaths = vi.fn().mockResolvedValue({});
		(window.maestro as any).agents.setCustomPath = vi.fn().mockResolvedValue(undefined);
		(window.maestro as any).agents.setConfig = vi.fn().mockResolvedValue(undefined);
		// Generic capability-snapshot stubs so any agentStore call made from
		// Settings stays inert in tests that don't exercise that pipeline.
		(window.maestro as any).agents.getAllSnapshots = vi.fn().mockResolvedValue({});
		(window.maestro as any).agents.getSnapshot = vi.fn().mockResolvedValue(null);
		(window.maestro as any).agents.reprobe = vi.fn().mockResolvedValue(null);
		(window.maestro as any).agents.onSnapshotUpdated = vi.fn().mockReturnValue(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
		mockUseSettingsOverrides = {};
	});

	describe('render conditions', () => {
		it('should return null when isOpen is false', () => {
			const { container } = render(<SettingsModal {...createDefaultProps({ isOpen: false })} />);
			expect(container.firstChild).toBeNull();
		});

		it('should render modal when isOpen is true', () => {
			render(<SettingsModal {...createDefaultProps()} />);
			expect(screen.getByRole('dialog')).toBeInTheDocument();
		});

		it('should have correct aria attributes', () => {
			render(<SettingsModal {...createDefaultProps()} />);
			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog).toHaveAttribute('aria-label', 'Settings');
		});
	});

	describe('tab navigation', () => {
		it('should render all tab buttons', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTitle('General')).toBeInTheDocument();
			expect(screen.getByTitle('Display')).toBeInTheDocument();
			expect(screen.getByTitle('Shortcuts')).toBeInTheDocument();
			expect(screen.getByTitle('Themes')).toBeInTheDocument();
			expect(screen.getByTitle('Notifications')).toBeInTheDocument();
			expect(screen.getByTitle('AI Commands')).toBeInTheDocument();
			expect(screen.getByTitle('Plugins')).toBeInTheDocument();
		});

		it('should default to general tab', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// General tab content should show the Default Terminal Shell label
			expect(screen.getByText('Default Terminal Shell')).toBeInTheDocument();
		});

		it('should respect initialTab prop', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'theme' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Theme tab should show theme mode sections
			expect(screen.getByText('dark Mode')).toBeInTheDocument();
		});

		it('marks the active tab for the nav to scroll into view', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'theme' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const nav = screen.getByLabelText('Settings tabs');
			const marked = nav.querySelectorAll('[data-reveal-active="true"]');
			expect(marked).toHaveLength(1);
			expect(marked[0]).toBe(screen.getByTitle('Themes'));
		});

		it('should jump to the setting named by initialSettingId', async () => {
			// Deep link from outside Settings (the Force Send explainer) lands on the
			// exact control, the same way a search result does.
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'general',
						initialSettingId: 'general-forced-parallel',
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const resolvers = vi.mocked(jumpToElement).mock.calls.map(([resolve]) => resolve());
			expect(resolvers).toContainEqual(
				document.querySelector('[data-setting-id="general-forced-parallel"]')
			);
			expect(document.querySelector('[data-setting-id="general-forced-parallel"]')).not.toBeNull();
		});

		it('should open the Models panel named by initialNavigationRequest.subTab', async () => {
			// `maestro-cli open settings --tab models --sub-tab gateway`
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'models',
						initialNavigationRequest: { tab: 'models', subTab: 'gateway' },
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Gateway')).toHaveAttribute('aria-current', 'page');
			expect(screen.getByTestId('models-settings-tab')).toHaveAttribute('data-panel', 'gateway');
		});

		it('should open the Library section with no scrollport inset above its sticky strip', async () => {
			// `maestro-cli open settings --tab models --sub-tab library/engines`
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'models',
						initialNavigationRequest: { tab: 'models', subTab: 'library/engines' },
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Library')).toHaveAttribute('aria-current', 'page');
			expect(screen.getByRole('tab', { name: 'Engines' })).toHaveAttribute('aria-selected', 'true');
			const content = screen.getByTestId('models-settings-tab').parentElement!;
			expect(content).toHaveStyle({ paddingTop: '0px' });
			fireEvent.click(screen.getByTitle('Sources'));
			expect(content.style.paddingTop).toBe('');
		});

		it('should open the inner tab that renders the setting named by initialSettingId', async () => {
			// A Settings search result for a System Two control has to land where
			// the control is drawn, not on whichever inner tab was open last.
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'models',
						initialSettingId: 'local-models-model-map',
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('System Two')).toHaveAttribute('aria-current', 'page');
			expect(document.querySelector('[data-setting-id="local-models-model-map"]')).not.toBeNull();
		});

		it('should switch to shortcuts tab when clicked', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Shortcuts'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('Filter shortcuts...')).toBeInTheDocument();
		});

		it('should switch to notifications tab when clicked', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Notifications'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Operating System Notifications')).toBeInTheDocument();
		});

		it('should switch to AI Commands tab when clicked', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('AI Commands'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTestId('ai-commands-panel')).toBeInTheDocument();
		});

		it('should reopen on the last tab the user viewed (in-session)', async () => {
			// Open, switch to Shortcuts, close.
			const { unmount } = render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Shortcuts'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('Filter shortcuts...')).toBeInTheDocument();

			unmount();

			// Reopen with no explicit initialTab - should land on Shortcuts, not General.
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('Filter shortcuts...')).toBeInTheDocument();
		});

		it('should remember and restore per-tab vertical scroll position', async () => {
			const { container } = render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// The scrollable content panel is the one combining .p-6 + .overflow-y-auto
			// (the sidebar nav uses overflow-y-auto but has no p-6).
			const getContent = () => container.querySelector<HTMLDivElement>('.p-6.overflow-y-auto');
			expect(getContent()).toBeTruthy();

			// Scroll General down - simulates the user being deep in a long panel.
			const general = getContent()!;
			general.scrollTop = 420;
			fireEvent.scroll(general);

			// Switch to Shortcuts - never visited, should land at the top.
			fireEvent.click(screen.getByTitle('Shortcuts'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			expect(getContent()!.scrollTop).toBe(0);

			// Scroll Shortcuts to a different position.
			const shortcuts = getContent()!;
			shortcuts.scrollTop = 180;
			fireEvent.scroll(shortcuts);

			// Back to General - restores 420.
			fireEvent.click(screen.getByTitle('General'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			expect(getContent()!.scrollTop).toBe(420);

			// Back to Shortcuts - restores 180.
			fireEvent.click(screen.getByTitle('Shortcuts'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			expect(getContent()!.scrollTop).toBe(180);
		});

		it('should remember separate scroll positions for Models panels', async () => {
			const { container } = render(
				<SettingsModal {...createDefaultProps({ initialTab: 'models' })} />
			);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			const content = container.querySelector<HTMLDivElement>('.p-6.overflow-y-auto')!;

			fireEvent.click(screen.getByTitle('Library'));
			content.scrollTop = 120;
			fireEvent.scroll(content);

			fireEvent.click(screen.getByTitle('Sources'));
			expect(content.scrollTop).toBe(0);
			content.scrollTop = 260;
			fireEvent.scroll(content);

			fireEvent.click(screen.getByTitle('Library'));
			expect(content.scrollTop).toBe(120);
			fireEvent.click(screen.getByTitle('Sources'));
			expect(content.scrollTop).toBe(260);
		});

		it('should restore the saved scroll position when the modal is reopened', async () => {
			const first = render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Display'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const getContent = (root: HTMLElement) =>
				root.querySelector<HTMLDivElement>('.p-6.overflow-y-auto');
			const display = getContent(first.container)!;
			display.scrollTop = 300;
			fireEvent.scroll(display);

			first.unmount();

			// Reopen - last tab AND last scroll position should be restored together.
			const second = render(<SettingsModal {...createDefaultProps()} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(getContent(second.container)?.scrollTop).toBe(300);
		});
	});

	describe('keyboard tab navigation', () => {
		it('cycles Library sections with Cmd+[ and ], wrapping without leaving Library', async () => {
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'models',
						initialNavigationRequest: { tab: 'models', subTab: 'library/engines' },
					})}
				/>
			);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.keyDown(window, { key: '[', metaKey: true });
			expect(screen.getByRole('tab', { name: 'Custom' })).toHaveAttribute('aria-selected', 'true');
			fireEvent.keyDown(window, { key: ']', metaKey: true });
			expect(screen.getByRole('tab', { name: 'Engines' })).toHaveAttribute('aria-selected', 'true');
			// The chord is captured even when a focused control stops bubbling.
			const tab = screen.getByRole('tab', { name: 'Engines' });
			tab.focus();
			expect(fireEvent.keyDown(tab, { key: ']', ctrlKey: true })).toBe(false);
			expect(screen.getByRole('tab', { name: 'Agent Models' })).toHaveAttribute(
				'aria-selected',
				'true'
			);
			expect(screen.getByTitle('Library')).toHaveAttribute('aria-current', 'page');

			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });
			expect(screen.getByTitle('Sources')).toHaveAttribute('aria-current', 'page');
		});

		it('leaves Library sections alone while another layer, search, or panel is open', async () => {
			const props = createDefaultProps({
				initialTab: 'models',
				initialNavigationRequest: { tab: 'models', subTab: 'library/engines' },
			});
			const { rerender } = render(<SettingsModal {...props} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			topLayerPriority = MODAL_PRIORITIES.CONFIRM;
			// The real context change rerenders memoized Settings; make the mock rerender too.
			rerender(<SettingsModal {...props} onClose={vi.fn()} />);
			fireEvent.keyDown(window, { key: ']', metaKey: true });
			expect(screen.getByRole('tab', { name: 'Engines' })).toHaveAttribute('aria-selected', 'true');

			topLayerPriority = MODAL_PRIORITIES.SETTINGS;
			rerender(<SettingsModal {...props} onClose={vi.fn()} />);
			const searchInput = screen.getByRole('textbox', { name: 'Search settings' });
			fireEvent.change(searchInput, { target: { value: 'font' } });
			fireEvent.keyDown(searchInput, { key: ']', metaKey: true });
			fireEvent.change(searchInput, { target: { value: '' } });
			expect(screen.getByRole('tab', { name: 'Engines' })).toHaveAttribute('aria-selected', 'true');

			fireEvent.click(screen.getByTitle('Sources'));
			fireEvent.keyDown(window, { key: ']', metaKey: true });
			fireEvent.click(screen.getByTitle('Library'));
			expect(screen.getByRole('tab', { name: 'Engines' })).toHaveAttribute('aria-selected', 'true');
		});

		// Sidebar is alphabetized by label, so the order under no LLM flag is:
		// About, AI Commands, Display, Environment, General, Maestro Prompts, Models,
		// Notifications, Plugins, Shortcuts, SSH Hosts, Themes.
		it('should navigate to next tab with Cmd+Shift+] from default (general)', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Start on general tab
			expect(screen.getByText('Default Terminal Shell')).toBeInTheDocument();

			// Press Cmd+Shift+] - alphabetically the next tab after General is Maestro Prompts
			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Maestro Prompts')).toHaveClass('font-bold');

			// And the one after that is Models, with its shell rendered
			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Models')).toHaveClass('font-bold');
			expect(screen.getByTestId('models-settings-tab')).toBeInTheDocument();
			// Stepping into Models lands on its Overview, then walks its subtree.
			expect(screen.getByTitle('Models')).toHaveAttribute('aria-current', 'page');
			expect(screen.getByTestId('models-overview')).toBeInTheDocument();

			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Library')).toHaveAttribute('aria-current', 'page');
		});

		it('should step into Models on its last panel going backwards', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.keyDown(window, { key: '[', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Gateway')).toHaveAttribute('aria-current', 'page');
		});

		it('should navigate to previous tab with Cmd+Shift+[ from shortcuts', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Start on shortcuts tab
			expect(screen.getByPlaceholderText('Filter shortcuts...')).toBeInTheDocument();

			// Press Cmd+Shift+[ - alphabetically the prev tab before Shortcuts is Plugins
			fireEvent.keyDown(window, { key: '[', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('Plugins')).toHaveClass('font-bold');
		});

		it('should wrap around when navigating past last tab (Themes)', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'theme' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Themes is the last tab alphabetically
			expect(screen.getByText('dark Mode')).toBeInTheDocument();

			// Press Cmd+Shift+] to wrap to About (first tab alphabetically)
			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTitle('About')).toHaveClass('font-bold');
		});

		it('should wrap around when navigating before first tab (About)', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'about' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// About is the first tab alphabetically
			expect(screen.getByTitle('About')).toHaveClass('font-bold');

			// Press Cmd+Shift+[ to wrap to Themes (last tab alphabetically)
			fireEvent.keyDown(window, { key: '[', metaKey: true, shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('dark Mode')).toBeInTheDocument();
		});
	});

	describe('Models subtree', () => {
		it('keeps the Models panels expanded under Models while the sidebar has room', async () => {
			// jsdom lays nothing out, so the sidebar reads as never overflowing.
			render(<SettingsModal {...createDefaultProps({ initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTitle('Models')).toHaveAttribute('aria-expanded', 'true');
			for (const label of ['Library', 'Sources', 'System One', 'System Two', 'Gateway']) {
				expect(screen.getByTitle(label)).toBeInTheDocument();
				// Shown, not selected: General is the open tab.
				expect(screen.getByTitle(label)).not.toHaveAttribute('aria-current');
			}
			expect(screen.getByTitle('Models')).not.toHaveClass('font-bold');
		});

		it('lets the user collapse and expand Models without leaving its current panel', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'models' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.click(screen.getByTitle('Sources'));
			fireEvent.click(screen.getByRole('button', { name: 'Collapse Models' }));

			expect(screen.queryByTitle('Sources')).not.toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Expand Models' })).toHaveAttribute(
				'aria-expanded',
				'false'
			);
			expect(screen.getByTestId('models-settings-tab')).toHaveAttribute('data-panel', 'sources');

			fireEvent.click(screen.getByRole('button', { name: 'Expand Models' }));

			expect(screen.getByTitle('Sources')).toHaveAttribute('aria-current', 'page');
			expect(screen.getByRole('button', { name: 'Collapse Models' })).toHaveAttribute(
				'aria-expanded',
				'true'
			);
		});

		it('keeps a manual collapse when another tab is selected, even with room in the sidebar', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.click(screen.getByRole('button', { name: 'Collapse Models' }));

			expect(screen.getByTitle('General')).toHaveAttribute('aria-current', 'page');
			expect(screen.queryByTitle('Sources')).not.toBeInTheDocument();

			fireEvent.click(screen.getByTitle('Shortcuts'));

			expect(screen.getByTitle('Shortcuts')).toHaveAttribute('aria-current', 'page');
			expect(screen.queryByTitle('Sources')).not.toBeInTheDocument();
			expect(screen.getByTitle('Models')).toHaveAttribute('aria-expanded', 'false');
		});

		describe('when the expanded subtree would scroll the sidebar', () => {
			// The sidebar wants 900px and has 600: expanding would make it scroll.
			beforeEach(() => {
				const sidebar = (el: HTMLElement) => el.getAttribute('aria-label') === 'Settings tabs';
				Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
					configurable: true,
					get(this: HTMLElement) {
						return sidebar(this) ? 900 : 0;
					},
				});
				Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
					configurable: true,
					get(this: HTMLElement) {
						return sidebar(this) ? 600 : 0;
					},
				});
			});

			afterEach(() => {
				delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
				delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
			});

			it('collapses it, and opens it only under the selected Models tab', async () => {
				render(<SettingsModal {...createDefaultProps({ initialTab: 'general' })} />);

				await act(async () => {
					await vi.advanceTimersByTimeAsync(50);
				});

				expect(screen.queryByTitle('System One')).not.toBeInTheDocument();
				expect(screen.getByTitle('Models')).toHaveAttribute('aria-expanded', 'false');

				fireEvent.click(screen.getByTitle('Models'));

				await act(async () => {
					await vi.advanceTimersByTimeAsync(50);
				});

				expect(screen.getByTitle('Models')).toHaveAttribute('aria-expanded', 'true');
				for (const label of ['Library', 'Sources', 'System One', 'System Two', 'Gateway']) {
					expect(screen.getByTitle(label)).toBeInTheDocument();
				}
				// The Models row opened its Overview, so it is the selected row.
				expect(screen.getByTitle('Models')).toHaveAttribute('aria-current', 'page');
			});

			it('lets the user expand Models without selecting it when the sidebar is crowded', async () => {
				render(<SettingsModal {...createDefaultProps({ initialTab: 'general' })} />);

				await act(async () => {
					await vi.advanceTimersByTimeAsync(50);
				});
				fireEvent.click(screen.getByRole('button', { name: 'Expand Models' }));

				expect(screen.getByTitle('Sources')).toBeInTheDocument();
				expect(screen.getByTitle('General')).toHaveAttribute('aria-current', 'page');
				expect(screen.getByRole('button', { name: 'Collapse Models' })).toHaveAttribute(
					'aria-expanded',
					'true'
				);
			});
		});

		it('opens a panel from its sidebar row', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'models' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Sources'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTitle('Sources')).toHaveAttribute('aria-current', 'page');
			expect(screen.getByTestId('models-settings-tab')).toHaveAttribute('data-panel', 'sources');
			expect(
				document.querySelector('[data-setting-id="local-models-model-server"]')
			).not.toBeNull();
			// With a panel open, the Models row is the open parent, not the selection.
			expect(screen.getByTitle('Models')).not.toHaveAttribute('aria-current');
		});

		it('opens on the Overview the first time, with the Models row selected', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'models' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTestId('models-overview')).toBeInTheDocument();
			expect(screen.getByTitle('Models')).toHaveAttribute('aria-current', 'page');
		});

		it('opens the Overview from the Models row, whatever panel was open before', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'models' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Gateway'));
			fireEvent.click(screen.getByTitle('Shortcuts'));
			fireEvent.click(screen.getByTitle('Models'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTitle('Models')).toHaveAttribute('aria-current', 'page');
			expect(screen.getByTitle('Gateway')).not.toHaveAttribute('aria-current');
			expect(screen.getByTestId('models-overview')).toBeInTheDocument();
		});

		it('jumps from an Overview card to its panel', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'models' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Open System Two' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTitle('System Two')).toHaveAttribute('aria-current', 'page');
		});
	});

	describe('close button', () => {
		it('should call onClose when close button is clicked', async () => {
			const onClose = vi.fn();
			render(<SettingsModal {...createDefaultProps({ onClose })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Find the X close button in the header
			const closeButtons = screen.getAllByRole('button');
			const closeButton = closeButtons.find((btn) => btn.querySelector('svg.w-5.h-5'));
			expect(closeButton).toBeDefined();

			fireEvent.click(closeButton!);
			expect(onClose).toHaveBeenCalled();
		});
	});

	describe('Display tab - Font settings', () => {
		it('should show font loading message initially', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Font selector should exist
			expect(screen.getByText('Fonts')).toBeInTheDocument();
		});

		it('should set the interface font when the first picker changes', async () => {
			// Pickers are generated from the surface registry and write through
			// setSurfaceFontFamily, so the surface is named rather than implied
			// by which of five near-identical setters was called.
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const comboboxes = screen.getAllByRole('combobox');
			const fontSelect = comboboxes[0] as HTMLSelectElement;
			fireEvent.change(fontSelect, { target: { value: 'Monaco' } });

			expect(mockSetSurfaceFontFamily).toHaveBeenCalledWith('interface', 'Monaco');
		});

		it('should load fonts when font select is focused', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Get the font select (first combobox)
			const comboboxes = screen.getAllByRole('combobox');
			const fontSelect = comboboxes[0];
			fireEvent.focus(fontSelect);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect((window.maestro as any).fonts.detect).toHaveBeenCalled();
		});
	});

	describe('Display tab - typography sizing', () => {
		// The single Small/Medium/Large/X-Large global size was replaced by a
		// per-surface stepper plus a global zoom multiplier. Four presets are
		// enough when one number drives the whole app; five surfaces tuned
		// against each other need single-pixel resolution.
		// Settings are self-sourced from the (fixed) useSettings mock, so these
		// assert against its values: fontSize 14, every surface size 0.
		async function renderDisplayTab() {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
		}

		it('steps the interface size by one pixel at a time', async () => {
			await renderDisplayTab();

			fireEvent.click(screen.getByTestId('font-size-interface-increase'));
			expect(mockSetSurfaceFontSize).toHaveBeenCalledWith('interface', 15);

			fireEvent.click(screen.getByTestId('font-size-interface-decrease'));
			expect(mockSetSurfaceFontSize).toHaveBeenCalledWith('interface', 13);
		});

		it('shows an unset surface as inheriting, with the size it actually renders at', async () => {
			await renderDisplayTab();

			expect(screen.getByTestId('font-size-chat-value')).toHaveTextContent('14px');
			expect(screen.getByTestId('font-size-chat-inheriting')).toBeInTheDocument();
		});

		it('steps an inheriting surface away from the size it currently shows', async () => {
			// The first click must nudge by one pixel from what the user can see,
			// not jump to some unrelated default.
			await renderDisplayTab();

			fireEvent.click(screen.getByTestId('font-size-chat-increase'));
			expect(mockSetSurfaceFontSize).toHaveBeenCalledWith('chat', 15);
		});

		it('offers no Inherit escape on the interface surface, which is the base', async () => {
			await renderDisplayTab();

			expect(screen.queryByTestId('font-size-interface-inherit')).not.toBeInTheDocument();
		});

		it('offers no Inherit escape on a surface that is already inheriting', async () => {
			// There is nothing to undo, and a live control that does nothing
			// reads as broken.
			await renderDisplayTab();

			expect(screen.queryByTestId('font-size-chat-inherit')).not.toBeInTheDocument();
		});

		it('sets the global zoom without touching any surface size', async () => {
			await renderDisplayTab();

			const zoomSection = within(
				document.querySelector('[data-setting-id="display-font-zoom"]') as HTMLElement
			);
			fireEvent.click(zoomSection.getByRole('button', { name: '125%' }));
			expect(mockSetFontZoom).toHaveBeenCalledWith(1.25);
			expect(mockSetSurfaceFontSize).not.toHaveBeenCalled();
		});
	});

	describe('Display tab - Factory Reset Fonts', () => {
		async function renderDisplayTab() {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
		}

		it('does not reset on the first click', async () => {
			// Ten settings at once is destructive to deliberate work, so the
			// button asks for confirmation rather than firing immediately.
			await renderDisplayTab();

			fireEvent.click(screen.getByTestId('typography-reset-hacker'));
			expect(mockResetTypography).not.toHaveBeenCalled();
			expect(screen.getByTestId('typography-reset-hacker')).toHaveTextContent('Reset to Hacker?');
		});

		it('resets on the second click', async () => {
			await renderDisplayTab();

			fireEvent.click(screen.getByTestId('typography-reset-hacker'));
			fireEvent.click(screen.getByTestId('typography-reset-hacker'));
			expect(mockResetTypography).toHaveBeenCalledWith('hacker');
		});

		it('offers both presets', async () => {
			await renderDisplayTab();

			expect(screen.getByTestId('typography-reset-default')).toBeInTheDocument();
			expect(screen.getByTestId('typography-reset-hacker')).toBeInTheDocument();
		});
	});

	describe('General tab - Log level buttons', () => {
		it('should call setLogLevel with debug', async () => {
			const setLogLevel = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setLogLevel, initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Debug' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('debug');
		});

		it('should call setLogLevel with info', async () => {
			const setLogLevel = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setLogLevel, initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Info' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('info');
		});

		it('should call setLogLevel with warn', async () => {
			const setLogLevel = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setLogLevel, initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Warn' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('warn');
		});

		it('should call setLogLevel with error', async () => {
			const setLogLevel = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setLogLevel, initialTab: 'general' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Error' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('error');
		});
	});

	describe('Display tab - Max log buffer buttons', () => {
		it('should call setMaxLogBuffer with various values', async () => {
			const setMaxLogBuffer = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setMaxLogBuffer, initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: '1.0K' }));
			expect(mockSetMaxLogBuffer).toHaveBeenCalledWith(1000);

			fireEvent.click(screen.getByRole('button', { name: '5.0K' }));
			expect(mockSetMaxLogBuffer).toHaveBeenCalledWith(5000);

			fireEvent.click(screen.getByRole('button', { name: '10.0K' }));
			expect(mockSetMaxLogBuffer).toHaveBeenCalledWith(10000);

			fireEvent.click(screen.getByRole('button', { name: '25.0K' }));
			expect(mockSetMaxLogBuffer).toHaveBeenCalledWith(25000);
		});
	});

	describe('Display tab - Max output lines buttons', () => {
		it('should call setMaxOutputLines with various values', async () => {
			const setMaxOutputLines = vi.fn();
			render(
				<SettingsModal {...createDefaultProps({ setMaxOutputLines, initialTab: 'display' })} />
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: '15' }));
			expect(mockSetMaxOutputLines).toHaveBeenCalledWith(15);

			fireEvent.click(screen.getByRole('button', { name: '25' }));
			expect(mockSetMaxOutputLines).toHaveBeenCalledWith(25);

			fireEvent.click(screen.getByRole('button', { name: '50' }));
			expect(mockSetMaxOutputLines).toHaveBeenCalledWith(50);

			fireEvent.click(screen.getByRole('button', { name: 'All' }));
			expect(mockSetMaxOutputLines).toHaveBeenCalledWith(Infinity);
		});
	});

	describe('General tab - Shell selection', () => {
		it('should show shell detection button when shells not loaded', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Detect other available shells...')).toBeInTheDocument();
		});

		it('should load shells on interaction', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(window.maestro.shells.detect).toHaveBeenCalled();
		});

		it('should call setDefaultShell when shell is selected', async () => {
			const setDefaultShell = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setDefaultShell })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Trigger shell loading
			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click on Bash shell
			const bashButton = screen.getByText('Bash').closest('button');
			fireEvent.click(bashButton!);

			expect(mockSetDefaultShell).toHaveBeenCalledWith('bash');
		});
	});

	describe('General tab - Input behavior toggles', () => {
		it('should call setEnterToSendAI when toggled', async () => {
			const setEnterToSendAI = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setEnterToSendAI, enterToSendAI: true })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the AI Interaction Mode section and click its toggle button
			const aiModeLabel = screen.getByText('AI Interaction Mode');
			const aiModeSection = aiModeLabel.closest('.p-3');
			const toggleButton = aiModeSection?.querySelector('button');
			fireEvent.click(toggleButton!);

			expect(mockSetEnterToSendAI).toHaveBeenCalledWith(false);
		});

		it('should display Cmd+Enter (or Ctrl+Enter on non-Mac) when enter-to-send is false', async () => {
			mockUseSettingsOverrides = { enterToSendAI: false };
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Both the AI Interaction Mode and Expanded AI Interaction Mode buttons can render
			// this label depending on their respective settings; assert that at least one is shown.
			expect(screen.getAllByText(formatEnterToSend(false)).length).toBeGreaterThan(0);
		});
	});

	describe('General tab - History toggle', () => {
		it('should call setDefaultSaveToHistory when toggle switch is changed', async () => {
			const setDefaultSaveToHistory = vi.fn();
			render(
				<SettingsModal
					{...createDefaultProps({ setDefaultSaveToHistory, defaultSaveToHistory: true })}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// SettingCheckbox uses a button with role="switch" instead of input[type="checkbox"]
			const titleElement = screen.getByText('Enable "History" by default for new tabs');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');
			expect(toggleSwitch).toBeDefined();

			fireEvent.click(toggleSwitch!);
			expect(mockSetDefaultSaveToHistory).toHaveBeenCalledWith(false);
		});
	});

	describe('General tab - GitHub CLI path', () => {
		it('should call setGhPath when path is changed', async () => {
			const setGhPath = vi.fn();
			render(<SettingsModal {...createDefaultProps({ setGhPath })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ghPathInput = screen.getByPlaceholderText('/opt/homebrew/bin/gh');
			fireEvent.change(ghPathInput, { target: { value: '/usr/local/bin/gh' } });

			expect(mockSetGhPath).toHaveBeenCalledWith('/usr/local/bin/gh');
		});

		it('should show clear button when ghPath has value', async () => {
			mockUseSettingsOverrides = { ghPath: '/usr/local/bin/gh' };
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getAllByText('Clear').length).toBeGreaterThan(0);
		});

		it('should call setGhPath with empty string when clear is clicked', async () => {
			mockUseSettingsOverrides = { ghPath: '/usr/local/bin/gh' };
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the Clear button near the gh path input by locating the gh input first
			const ghInput = screen.getByDisplayValue('/usr/local/bin/gh');
			// The clear button should be a sibling of the input in the same container
			const parentContainer = ghInput.closest('div');
			const clearButton = parentContainer?.querySelector('button');
			expect(clearButton).toBeDefined();
			fireEvent.click(clearButton!);

			expect(mockSetGhPath).toHaveBeenCalledWith('');
		});
	});

	describe('Shortcuts tab', () => {
		it('should display shortcuts list', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('New Session')).toBeInTheDocument();
			expect(screen.getByText('Close Session')).toBeInTheDocument();
			expect(screen.getByText('Toggle Mode')).toBeInTheDocument();
		});

		it('should filter shortcuts by label', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const filterInput = screen.getByPlaceholderText('Filter shortcuts...');
			fireEvent.change(filterInput, { target: { value: 'New' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByText('New Session')).toBeInTheDocument();
			expect(screen.queryByText('Close Session')).not.toBeInTheDocument();
		});

		it('should show shortcut count', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('3')).toBeInTheDocument();
		});

		it('should show filtered count when filtering', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const filterInput = screen.getByPlaceholderText('Filter shortcuts...');
			fireEvent.change(filterInput, { target: { value: 'Session' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByText('2 / 3')).toBeInTheDocument();
		});

		it('should enter recording mode when shortcut button is clicked', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			expect(screen.getByText('Press keys...')).toBeInTheDocument();
		});

		it('should record new shortcut on keydown', async () => {
			const setShortcuts = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', setShortcuts })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click to enter recording mode
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			// Press new key combination
			fireEvent.keyDown(shortcutButton, {
				key: 'k',
				metaKey: true,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});

			expect(mockSetShortcuts).toHaveBeenCalledWith({
				...mockShortcuts,
				'new-session': { ...mockShortcuts['new-session'], keys: ['Meta', 'k'] },
			});
		});

		it('should cancel recording on Escape', async () => {
			const setShortcuts = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', setShortcuts })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click to enter recording mode
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			expect(screen.getByText('Press keys...')).toBeInTheDocument();

			// Press Escape
			fireEvent.keyDown(shortcutButton, {
				key: 'Escape',
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});

			// Should exit recording mode without calling setShortcuts
			expect(mockSetShortcuts).not.toHaveBeenCalled();
			expect(screen.getByText('Meta+n')).toBeInTheDocument();
		});
	});

	describe('Theme tab', () => {
		it('should display theme mode sections', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'theme' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('dark Mode')).toBeInTheDocument();
			expect(screen.getByText('light Mode')).toBeInTheDocument();
			expect(screen.getByText('vibe Mode')).toBeInTheDocument();
		});

		it('should display theme buttons', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'theme' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Dracula')).toBeInTheDocument();
			expect(screen.getByText('GitHub Light')).toBeInTheDocument();
			expect(screen.getByText('Pedurple')).toBeInTheDocument();
		});

		it('should call setActiveThemeId when theme is selected', async () => {
			const setActiveThemeId = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'theme', setActiveThemeId })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'GitHub Light' }));
			expect(mockSetActiveThemeId).toHaveBeenCalledWith('github-light');
		});

		it('should highlight active theme', async () => {
			render(
				<SettingsModal {...createDefaultProps({ initialTab: 'theme', activeThemeId: 'dracula' })} />
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const draculaButton = screen.getByText('Dracula').closest('button');
			expect(draculaButton).toHaveClass('ring-2');
		});

		it('should navigate themes with Tab key', async () => {
			const setActiveThemeId = vi.fn();
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'theme',
						setActiveThemeId,
						activeThemeId: 'dracula',
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the theme picker container (the div with tabIndex=0 and onKeyDown handler)
			const themePickerContainer = screen
				.getByText('dark Mode')
				.closest('[data-setting-id="theme-picker"]');

			// Fire Tab keydown on the theme picker container
			fireEvent.keyDown(themePickerContainer!, { key: 'Tab' });

			// Should move to next theme (github-light in this case, or next in the list)
			expect(mockSetActiveThemeId).toHaveBeenCalled();
		});
	});

	describe('Notifications tab', () => {
		it('should display OS notifications setting', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Enable OS Notifications')).toBeInTheDocument();
		});

		it('should call setOsNotificationsEnabled when toggle switch is changed', async () => {
			const setOsNotificationsEnabled = vi.fn();
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'notifications',
						setOsNotificationsEnabled,
						osNotificationsEnabled: true,
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// SettingCheckbox uses a button with role="switch" instead of input[type="checkbox"]
			const titleElement = screen.getByText('Enable OS Notifications');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');
			fireEvent.click(toggleSwitch!);

			expect(mockSetOsNotificationsEnabled).toHaveBeenCalledWith(false);
		});

		it('should update toggle state when useSettings changes (regression test for memo bug)', async () => {
			// This test ensures the component re-renders when useSettings values change
			mockUseSettingsOverrides = { osNotificationsEnabled: true };
			const { rerender } = render(
				<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// SettingCheckbox uses a button with role="switch" and aria-checked instead of input[type="checkbox"]
			const titleElement = screen.getByText('Enable OS Notifications');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector(
				'button[role="switch"]'
			) as HTMLButtonElement;
			expect(toggleSwitch.getAttribute('aria-checked')).toBe('true');

			// Update the useSettings override to simulate a change
			mockUseSettingsOverrides = { osNotificationsEnabled: false };
			rerender(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// The toggle should now be unchecked - this would fail with the old memo comparator
			expect(toggleSwitch.getAttribute('aria-checked')).toBe('false');
		});

		it('should test notification when button is clicked', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Test Notification' }));
			// The Test button routes through showOsNotification(), which on the
			// Electron desktop path forwards to the notification bridge with the
			// (title, body, sessionId, tabId) signature.
			expect(window.maestro.notification.show).toHaveBeenCalledWith(
				'Maestro',
				'Test notification - notifications are working!',
				undefined,
				undefined
			);
		});

		it('should display custom notification setting', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Enable Custom Notification')).toBeInTheDocument();
		});

		it('should call setAudioFeedbackEnabled when toggle switch is changed', async () => {
			const setAudioFeedbackEnabled = vi.fn();
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'notifications',
						setAudioFeedbackEnabled,
						audioFeedbackEnabled: false,
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// SettingCheckbox uses a button with role="switch" instead of input[type="checkbox"]
			const titleElement = screen.getByText('Enable Custom Notification');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');
			fireEvent.click(toggleSwitch!);

			expect(mockSetAudioFeedbackEnabled).toHaveBeenCalledWith(true);
		});

		it('should call setAudioFeedbackCommand when Command Chain is changed', async () => {
			const setAudioFeedbackCommand = vi.fn();
			render(
				<SettingsModal
					{...createDefaultProps({ initialTab: 'notifications', setAudioFeedbackCommand })}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ttsInput = screen.getByPlaceholderText('say');
			fireEvent.change(ttsInput, { target: { value: 'espeak' } });

			expect(mockSetAudioFeedbackCommand).toHaveBeenCalledWith('espeak');
		});

		it('should test Command Chain when test button is clicked', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const customSection = document.querySelector('[data-setting-id="notifications-custom"]')!;
			fireEvent.click(within(customSection as HTMLElement).getByRole('button', { name: 'Test' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(window.maestro.notification.speak).toHaveBeenCalled();
		});

		it('should display toast duration setting', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Toast Notification Duration')).toBeInTheDocument();
		});

		it('should call setToastDuration when duration is selected', async () => {
			const setToastDuration = vi.fn();
			render(
				<SettingsModal {...createDefaultProps({ initialTab: 'notifications', setToastDuration })} />
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Scoped to the duration control: spoken notices has an "Off" of its own.
			const duration = document.querySelector('[data-setting-id="notifications-toast"]');
			fireEvent.click(within(duration as HTMLElement).getByRole('button', { name: 'Off' }));
			expect(mockSetToastDuration).toHaveBeenCalledWith(-1);

			fireEvent.click(screen.getByRole('button', { name: '5s' }));
			expect(mockSetToastDuration).toHaveBeenCalledWith(5);

			fireEvent.click(screen.getByRole('button', { name: '10s' }));
			expect(mockSetToastDuration).toHaveBeenCalledWith(10);

			fireEvent.click(screen.getByRole('button', { name: '20s' }));
			expect(mockSetToastDuration).toHaveBeenCalledWith(20);

			fireEvent.click(screen.getByRole('button', { name: '30s' }));
			expect(mockSetToastDuration).toHaveBeenCalledWith(30);

			fireEvent.click(screen.getByRole('button', { name: 'Never' }));
			expect(mockSetToastDuration).toHaveBeenCalledWith(0);
		});
	});

	describe('AI Commands tab', () => {
		it('should render AICommandsPanel component', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'aicommands' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByTestId('ai-commands-panel')).toBeInTheDocument();
		});
	});

	describe('custom fonts', () => {
		it('should add custom font when input is submitted', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const customFontInput = screen.getAllByPlaceholderText('Add custom font name...')[0];
			fireEvent.change(customFontInput, { target: { value: 'My Custom Font' } });
			// Scope to the font input's parent container to avoid ambiguous "Add" button matches
			const fontContainer = customFontInput.closest('div')!.parentElement!;
			fireEvent.click(within(fontContainer).getByRole('button', { name: 'Add' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(window.maestro.settings.set).toHaveBeenCalledWith('customFonts', ['My Custom Font']);
		});

		it('should add custom font on Enter key', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const customFontInput = screen.getAllByPlaceholderText('Add custom font name...')[0];
			fireEvent.change(customFontInput, { target: { value: 'My Custom Font' } });
			fireEvent.keyDown(customFontInput, { key: 'Enter' });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(window.maestro.settings.set).toHaveBeenCalledWith('customFonts', ['My Custom Font']);
		});

		it('should not add empty custom font', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const customFontInput = screen.getAllByPlaceholderText('Add custom font name...')[0];
			fireEvent.change(customFontInput, { target: { value: '   ' } });
			// Scope to the font input's parent container to avoid ambiguous "Add" button matches
			const fontContainer = customFontInput.closest('div')!.parentElement!;
			fireEvent.click(within(fontContainer).getByRole('button', { name: 'Add' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
				'customFonts',
				expect.anything()
			);
		});
	});

	describe('edge cases', () => {
		it('should keep the font picker usable when detection fails', async () => {
			// Detection failing is the EXPECTED path on a stock macOS or Windows
			// machine (no fontconfig), so it must not surface as an error - it
			// degrades to a fallback list flagged unreliable, and the picker then
			// suppresses its availability annotations rather than declaring
			// installed fonts missing.
			(window.maestro as any).fonts.detect.mockRejectedValue(new Error('Font detection failed'));
			const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const comboboxes = screen.getAllByRole('combobox');
			fireEvent.focus(comboboxes[0]);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(errorSpy).not.toHaveBeenCalled();
			// The picker still works, and does not accuse any font of missing.
			expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0);
			expect(screen.queryByText(/\(Not Found\)/)).not.toBeInTheDocument();
			errorSpy.mockRestore();
		});

		it('should handle shell detection failure gracefully', async () => {
			vi.mocked(window.maestro.shells.detect).mockRejectedValue(
				new Error('Shell detection failed')
			);

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(consoleSpy).toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('should handle XSS characters in settings', async () => {
			const customShortcuts: Record<string, Shortcut> = {
				'xss-test': { id: 'xss-test', label: '<script>alert("xss")</script>', keys: ['Meta', 'x'] },
			};

			mockUseSettingsOverrides = { shortcuts: customShortcuts };
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Should render as text, not execute
			expect(screen.getByText('<script>alert("xss")</script>')).toBeInTheDocument();
		});

		it('should handle unicode in labels', async () => {
			const customShortcuts: Record<string, Shortcut> = {
				'unicode-test': { id: 'unicode-test', label: 'Hello 🌍 World', keys: ['Meta', 'u'] },
			};

			mockUseSettingsOverrides = { shortcuts: customShortcuts };
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText(/Hello.*World/)).toBeInTheDocument();
		});
	});

	describe('layer stack integration', () => {
		it('should register layer when modal opens', async () => {
			const { useLayerStack } = await import('../../../renderer/contexts/LayerStackContext');
			const mockRegisterLayer = vi.fn(() => 'layer-123');
			vi.mocked(useLayerStack).mockReturnValue({
				registerLayer: mockRegisterLayer,
				unregisterLayer: vi.fn(),
				updateLayerHandler: vi.fn(),
				getTopLayer: vi.fn(),
				closeTopLayer: vi.fn(),
				getLayers: () => [{ priority: topLayerPriority }],
				hasOpenLayers: vi.fn(),
				hasOpenModal: vi.fn(),
				layerCount: 0,
			});

			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(mockRegisterLayer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'modal',
					ariaLabel: 'Settings',
				})
			);
		});

		it('should unregister layer when modal closes', async () => {
			const { useLayerStack } = await import('../../../renderer/contexts/LayerStackContext');
			const mockUnregisterLayer = vi.fn();
			vi.mocked(useLayerStack).mockReturnValue({
				registerLayer: vi.fn(() => 'layer-123'),
				unregisterLayer: mockUnregisterLayer,
				updateLayerHandler: vi.fn(),
				getTopLayer: vi.fn(),
				closeTopLayer: vi.fn(),
				getLayers: () => [{ priority: topLayerPriority }],
				hasOpenLayers: vi.fn(),
				hasOpenModal: vi.fn(),
				layerCount: 0,
			});

			const { rerender } = render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			rerender(<SettingsModal {...createDefaultProps({ isOpen: false })} />);

			expect(mockUnregisterLayer).toHaveBeenCalledWith('layer-123');
		});
	});

	describe('recording state and escape handling', () => {
		it('should not close modal when Escape is pressed during shortcut recording', async () => {
			const onClose = vi.fn();
			const { useLayerStack } = await import('../../../renderer/contexts/LayerStackContext');

			let capturedEscapeHandler: (() => void) | undefined;
			vi.mocked(useLayerStack).mockReturnValue({
				registerLayer: vi.fn((config) => {
					capturedEscapeHandler = config.onEscape;
					return 'layer-123';
				}),
				unregisterLayer: vi.fn(),
				updateLayerHandler: vi.fn(),
				getTopLayer: vi.fn(),
				closeTopLayer: vi.fn(),
				getLayers: () => [{ priority: topLayerPriority }],
				hasOpenLayers: vi.fn(),
				hasOpenModal: vi.fn(),
				layerCount: 0,
			});

			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', onClose })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Enter recording mode (this triggers onRecordingChange(true) on the shell's ref)
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			expect(screen.getByText('Press keys...')).toBeInTheDocument();

			// Call the escape handler (simulating layer stack escape)
			// ShortcutsTab handles its own escape via onKeyDownCapture, so
			// the shell just ignores the escape when recording is active
			capturedEscapeHandler?.();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Modal should still be open - onClose should NOT have been called
			expect(onClose).not.toHaveBeenCalled();
		});
	});

	describe('Custom notification Stop button', () => {
		it('should show Stop button when Command Chain is running and handle click', async () => {
			// Mock speak to return a notificationId
			vi.mocked(window.maestro.notification.speak).mockResolvedValue({
				success: true,
				notificationId: 123,
			});
			vi.mocked(window.maestro.notification.stopSpeak).mockResolvedValue({ success: true });

			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click Test button to start Command Chain
			const customSection = document.querySelector('[data-setting-id="notifications-custom"]')!;
			fireEvent.click(within(customSection as HTMLElement).getByRole('button', { name: 'Test' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Stop button should now be visible
			expect(screen.getByText('Stop')).toBeInTheDocument();

			// Click Stop button
			fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(window.maestro.notification.stopSpeak).toHaveBeenCalledWith(123);
		});

		it('should handle stopSpeak error gracefully', async () => {
			vi.mocked(window.maestro.notification.speak).mockResolvedValue({
				success: true,
				notificationId: 456,
			});
			vi.mocked(window.maestro.notification.stopSpeak).mockRejectedValue(new Error('Stop failed'));

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click Test button to start Command Chain
			const customSection = document.querySelector('[data-setting-id="notifications-custom"]')!;
			fireEvent.click(within(customSection as HTMLElement).getByRole('button', { name: 'Test' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click Stop button
			fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(consoleSpy).toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('should handle speak error gracefully', async () => {
			vi.mocked(window.maestro.notification.speak).mockRejectedValue(new Error('Speak failed'));

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click Test button to trigger speak error
			const customSection = document.querySelector('[data-setting-id="notifications-custom"]')!;
			fireEvent.click(within(customSection as HTMLElement).getByRole('button', { name: 'Test' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(consoleSpy).toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('should return to Test button when command completes', async () => {
			// Set up a mock that captures the onCommandCompleted callback
			let capturedCallback: ((notificationId: number) => void) | null = null;
			vi.mocked(window.maestro.notification.onCommandCompleted).mockImplementation((callback) => {
				capturedCallback = callback;
				return () => {
					capturedCallback = null;
				};
			});
			vi.mocked(window.maestro.notification.speak).mockResolvedValue({
				success: true,
				notificationId: 789,
			});

			render(<SettingsModal {...createDefaultProps({ initialTab: 'notifications' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click Test button to start Command Chain
			const customSection = document.querySelector('[data-setting-id="notifications-custom"]')!;
			fireEvent.click(within(customSection as HTMLElement).getByRole('button', { name: 'Test' }));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Stop button should be visible while command is running
			expect(screen.getByText('Stop')).toBeInTheDocument();

			// Simulate the command completing
			await act(async () => {
				if (capturedCallback) {
					capturedCallback(789);
				}
				await vi.advanceTimersByTimeAsync(100);
			});

			// Should show Success state briefly
			expect(screen.getByText('Success')).toBeInTheDocument();

			// Advance timer to clear success state (3000ms)
			await act(async () => {
				await vi.advanceTimersByTimeAsync(3000);
			});

			// Test button should be back
			const customSectionAfter = document.querySelector(
				'[data-setting-id="notifications-custom"]'
			)!;
			expect(within(customSectionAfter as HTMLElement).getByText('Test')).toBeInTheDocument();
		});
	});

	describe('Theme picker - Shift+Tab navigation', () => {
		it('should navigate to previous theme with Shift+Tab', async () => {
			mockUseSettingsOverrides = { activeThemeId: 'github-light' };
			render(
				<SettingsModal
					{...createDefaultProps({
						initialTab: 'theme',
					})}
				/>
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the theme picker container
			const themePickerContainer = screen
				.getByText('dark Mode')
				.closest('[data-setting-id="theme-picker"]');

			// Fire Shift+Tab keydown
			fireEvent.keyDown(themePickerContainer!, { key: 'Tab', shiftKey: true });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Should navigate to previous theme (dracula, since github-light is after dracula)
			expect(mockSetActiveThemeId).toHaveBeenCalledWith('dracula');
		});
	});

	describe('Shortcut recording edge cases', () => {
		it('should handle Ctrl modifier key', async () => {
			const setShortcuts = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', setShortcuts })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click to enter recording mode
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			// Press Ctrl+k combination
			fireEvent.keyDown(shortcutButton, {
				key: 'k',
				ctrlKey: true,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});

			expect(mockSetShortcuts).toHaveBeenCalledWith(
				expect.objectContaining({
					'new-session': expect.objectContaining({ keys: ['Ctrl', 'k'] }),
				})
			);
		});

		it('should handle Alt modifier key', async () => {
			const setShortcuts = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', setShortcuts })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click to enter recording mode
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			// Press Alt+k combination
			fireEvent.keyDown(shortcutButton, {
				key: 'k',
				altKey: true,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});

			expect(mockSetShortcuts).toHaveBeenCalledWith(
				expect.objectContaining({
					'new-session': expect.objectContaining({ keys: ['Alt', 'k'] }),
				})
			);
		});

		it('should handle Shift modifier key', async () => {
			const setShortcuts = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', setShortcuts })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click to enter recording mode
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			// Press Shift+k combination
			fireEvent.keyDown(shortcutButton, {
				key: 'k',
				shiftKey: true,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});

			expect(mockSetShortcuts).toHaveBeenCalledWith(
				expect.objectContaining({
					'new-session': expect.objectContaining({ keys: ['Shift', 'k'] }),
				})
			);
		});

		it('should ignore modifier-only key presses', async () => {
			const setShortcuts = vi.fn();
			render(<SettingsModal {...createDefaultProps({ initialTab: 'shortcuts', setShortcuts })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click to enter recording mode
			const shortcutButton = screen.getByText('Meta+n');
			fireEvent.click(shortcutButton);

			// Press just Control key
			fireEvent.keyDown(shortcutButton, {
				key: 'Control',
				ctrlKey: true,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});

			// Should not call setShortcuts for modifier-only key
			expect(mockSetShortcuts).not.toHaveBeenCalled();
			// Should still be in recording mode
			expect(screen.getByText('Press keys...')).toBeInTheDocument();
		});
	});

	describe('Custom font removal', () => {
		it('should remove custom font when X is clicked', async () => {
			// Preload custom fonts
			vi.mocked(window.maestro.settings.get).mockResolvedValue(['MyCustomFont', 'AnotherFont']);

			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Trigger font loading - get the first combobox which is the font selector
			const comboboxes = screen.getAllByRole('combobox');
			const fontSelect = comboboxes[0]; // Font selector is the first combobox
			fireEvent.focus(fontSelect);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the remove button for MyCustomFont
			const removeButtons = screen.getAllByText('×');
			expect(removeButtons.length).toBeGreaterThan(0);

			// Click remove on first custom font
			fireEvent.click(removeButtons[0]);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Should save updated custom fonts (without MyCustomFont)
			expect(window.maestro.settings.set).toHaveBeenCalledWith('customFonts', ['AnotherFont']);
		});
	});

	describe('Max output lines 100 button', () => {
		it('should call setMaxOutputLines with 100', async () => {
			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the Max Output Lines section by its label, then find the 100 button within it
			const maxOutputLabel = screen.getByText('Max Output Lines per Response');
			const maxOutputSection = maxOutputLabel.closest('div')?.parentElement;
			const buttons = maxOutputSection?.querySelectorAll('button') ?? [];
			const button100 = Array.from(buttons).find((btn) => btn.textContent === '100');
			expect(button100).toBeDefined();
			fireEvent.click(button100!);
			expect(mockSetMaxOutputLines).toHaveBeenCalledWith(100);
		});
	});

	describe('Font availability checking', () => {
		it('should check font availability using normalized names', async () => {
			(window.maestro as any).fonts.detect.mockResolvedValue(['JetBrains Mono', 'Fira Code']);

			render(<SettingsModal {...createDefaultProps({ initialTab: 'display' })} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Trigger font loading - get the first combobox which is the font selector
			const comboboxes = screen.getAllByRole('combobox');
			const fontSelect = comboboxes[0]; // Font selector is the first combobox
			fireEvent.focus(fontSelect);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Should show fonts with availability indicators
			// JetBrains Mono is in the list, so it should be available
			const options = fontSelect.querySelectorAll('option');
			expect(options.length).toBeGreaterThan(0);
		});
	});

	describe('Shell selection with mouseEnter and focus', () => {
		it('should load shells on mouseEnter', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Trigger shell loading via mouseEnter
			const detectButton = screen.getByText('Detect other available shells...');

			// Load shells first
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Now shells should be loaded, find a shell button
			const zshButton = screen.getByText('Zsh').closest('button');
			expect(zshButton).toBeInTheDocument();

			// Trigger mouseEnter - should not reload (already loaded)
			fireEvent.mouseEnter(zshButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// shells.detect should only have been called once
			expect(window.maestro.shells.detect).toHaveBeenCalledTimes(1);
		});
	});

	describe('Plugins settings tab', () => {
		it('should render Plugins tab button', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByTitle('Plugins')).toBeInTheDocument();
		});

		it('should switch to Plugins tab when clicked', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const tab = screen.getByTitle('Plugins');
			fireEvent.click(tab);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// The marketplace's own header is the single voice of the tab; the
			// separate "Feature settings" accordion list is gone.
			expect(screen.getByText('Plugins', { selector: 'h3' })).toBeInTheDocument();
			expect(screen.queryByText('Feature settings')).not.toBeInTheDocument();
		});

		it('should show description text for the Plugins tab', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Plugins'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(
				screen.getByText(/Built-in Encore features and community plugins/)
			).toBeInTheDocument();
		});

		it('should open Pianola modal from enabled Pianola extension details', async () => {
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: true,
					maestroCue: false,
					pianola: true,
					plugins: false,
				},
			});

			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Plugins'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const pianolaCard = document.querySelector('[data-extension-id="pianola"]');
			expect(pianolaCard).toBeInTheDocument();
			fireEvent.click(pianolaCard as HTMLElement);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTestId('extension-open-pianola'));

			expect(useModalStore.getState().isOpen('pianolaModal')).toBe(true);
		});

		it('should render enabled plugin settings and write only the plugin namespace', async () => {
			const pluginId = 'com.example.settings';
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: true,
					maestroCue: false,
					pianola: false,
					plugins: true,
				},
			});
			vi.mocked(window.maestro.plugins.list).mockResolvedValue({
				plugins: [
					{
						id: pluginId,
						manifest: {
							id: pluginId,
							name: 'Settings Plugin',
							version: '0.1.0',
							tier: 1,
							maestro: { minHostApi: '1.7.0' },
							entry: 'dist/entry.js',
							permissions: [],
						},
						source: '/plugins/settings',
						loadStatus: 'ok',
						enabled: true,
						errors: [],
						signature: { status: 'trusted' },
					},
				],
			});
			vi.mocked(window.maestro.plugins.contributions).mockResolvedValue({
				themes: [],
				iconPacks: [],
				prompts: [],
				settings: [
					{
						id: `${pluginId}:poll`,
						localId: 'poll',
						pluginId,
						key: 'poll',
						type: 'boolean',
						default: false,
						description: 'Poll automatically',
					},
				],
				commandMacros: [],
				cueTriggers: [],
				commands: [],
				panels: [],
				agents: [],
				tools: [],
				keybindings: [],
				uiItems: [],
				errorsByPlugin: {},
			});

			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Plugins'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const pluginCard = document.querySelector(`[data-extension-id="${pluginId}"]`);
			expect(pluginCard).toBeInTheDocument();
			fireEvent.click(pluginCard as HTMLElement);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTestId('extension-configure'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByText('Poll automatically')).toBeInTheDocument();

			fireEvent.click(screen.getByTestId('extension-setting-input'));

			expect(window.maestro.settings.set).toHaveBeenCalledWith(`plugins.${pluginId}.poll`, true);
		});

		it('should hide plugin settings for disabled plugins', async () => {
			const pluginId = 'com.example.disabled-settings';
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: true,
					maestroCue: false,
					pianola: false,
					plugins: true,
				},
			});
			vi.mocked(window.maestro.plugins.list).mockResolvedValue({
				plugins: [
					{
						id: pluginId,
						manifest: {
							id: pluginId,
							name: 'Disabled Settings Plugin',
							version: '0.1.0',
							tier: 1,
							maestro: { minHostApi: '1.7.0' },
							entry: 'dist/entry.js',
							permissions: [],
						},
						source: '/plugins/disabled-settings',
						loadStatus: 'ok',
						enabled: false,
						errors: [],
						signature: { status: 'trusted' },
					},
				],
			});
			vi.mocked(window.maestro.plugins.contributions).mockResolvedValue({
				themes: [],
				iconPacks: [],
				prompts: [],
				settings: [
					{
						id: `${pluginId}:poll`,
						localId: 'poll',
						pluginId,
						key: 'poll',
						type: 'boolean',
						default: false,
						description: 'Poll automatically',
					},
				],
				commandMacros: [],
				cueTriggers: [],
				commands: [],
				panels: [],
				agents: [],
				tools: [],
				keybindings: [],
				uiItems: [],
				errorsByPlugin: {},
			});

			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			fireEvent.click(screen.getByTitle('Plugins'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const pluginCard = document.querySelector(`[data-extension-id="${pluginId}"]`);
			expect(pluginCard).toBeInTheDocument();
			fireEvent.click(pluginCard as HTMLElement);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.queryByTestId('extension-configure')).not.toBeInTheDocument();
			expect(window.maestro.settings.set).not.toHaveBeenCalledWith(
				`plugins.${pluginId}.poll`,
				expect.anything()
			);
		});

		it("Director's Notes tile: Settings sub-tab shows the disabled hint when off", async () => {
			// Store default has directorNotes disabled.
			render(<SettingsModal {...createDefaultProps()} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.click(screen.getByTitle('Plugins'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			openExtensionDetail('directorNotes');
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// A disabled tile opens on Help; its Settings tab shows the hint, not config.
			expect(screen.getByTestId('extension-subtab-help')).toHaveAttribute('aria-selected', 'true');
			selectSubTab('settings');
			expect(screen.getByTestId('extension-settings-disabled-hint')).toHaveTextContent(
				'Enable this plugin to configure it.'
			);
			expect(screen.queryByText('Synopsis Provider')).not.toBeInTheDocument();
		});

		it('Usage & Stats tile: Settings shows lookback config; Permissions reveals caps + services', async () => {
			// Store default has usageStats enabled.
			render(<SettingsModal {...createDefaultProps()} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.click(screen.getByTitle('Plugins'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			openExtensionDetail('usageStats');
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Settings sub-tab (default) renders the Usage & Stats config body.
			const panel = screen.getByTestId('extension-settings-panel');
			expect(panel).toBeInTheDocument();
			expect(within(panel).getByText('Default lookback window')).toBeInTheDocument();
			expect(within(panel).getByLabelText('Select default lookback window')).toBeInTheDocument();

			// The capability disclosure + supervised service live behind Permissions.
			expect(screen.queryByTestId('extension-background-service')).not.toBeInTheDocument();
			selectSubTab('permissions');
			expect(screen.getAllByTestId('extension-permission').length).toBeGreaterThan(0);
			expect(screen.getByTestId('extension-background-service').getAttribute('data-service')).toBe(
				'stats.sampler'
			);
			// Back to Settings restores the config body.
			selectSubTab('settings');
			expect(screen.getByText('Default lookback window')).toBeInTheDocument();
		});

		it('Maestro Symphony tile: Settings shows Registry Sources when enabled', async () => {
			// Store default has symphony enabled.
			render(<SettingsModal {...createDefaultProps()} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.click(screen.getByTitle('Plugins'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			openExtensionDetail('symphony');
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const panel = screen.getByTestId('extension-settings-panel');
			expect(within(panel).getByText('Registry Sources')).toBeInTheDocument();
		});

		it('Maestro Symphony tile: Settings shows the disabled hint when off', async () => {
			useSettingsStore.setState({
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: false,
					maestroCue: false,
					pianola: false,
					plugins: false,
				},
			});
			render(<SettingsModal {...createDefaultProps()} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.click(screen.getByTitle('Plugins'));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			openExtensionDetail('symphony');
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			selectSubTab('settings');
			expect(screen.getByTestId('extension-settings-disabled-hint')).toBeInTheDocument();
			expect(screen.queryByText('Registry Sources')).not.toBeInTheDocument();
		});

		describe("with Director's Notes enabled", () => {
			beforeEach(() => {
				// Both sources must agree: the store drives the tile's enabled
				// state (so the config body renders), the useSettings mock drives
				// the detection hook (so the provider dropdown populates).
				mockUseSettingsOverrides = {
					encoreFeatures: { directorNotes: true, usageStats: true, symphony: true },
				};
				useSettingsStore.setState({
					encoreFeatures: {
						directorNotes: true,
						usageStats: true,
						symphony: true,
						maestroCue: false,
						pianola: false,
						plugins: false,
					},
				});
			});

			it('renders the DN config body (provider dropdown + lookback slider) in the Settings sub-tab', async () => {
				render(<SettingsModal {...createDefaultProps()} />);
				await act(async () => {
					await vi.advanceTimersByTimeAsync(50);
				});
				fireEvent.click(screen.getByTitle('Plugins'));
				await act(async () => {
					await vi.advanceTimersByTimeAsync(100);
				});

				openExtensionDetail('directorNotes');
				await act(async () => {
					await vi.advanceTimersByTimeAsync(100);
				});

				const panel = screen.getByTestId('extension-settings-panel');
				expect(within(panel).getByText('Synopsis Provider')).toBeInTheDocument();
				// detect() returns claude-code + codex; both supported → 2 options.
				const select = within(panel).getByLabelText('Select synopsis provider agent');
				expect(select.querySelectorAll('option')).toHaveLength(2);
				// Lookback slider present with the persisted value.
				const slider = within(panel).getByRole('slider');
				expect(slider).toHaveAttribute('min', '1');
				expect(slider).toHaveAttribute('max', '90');
				expect(slider).toHaveValue('7');
			});

			it('persists provider + lookback changes end-to-end via setDirectorNotesSettings', async () => {
				mockSetDirectorNotesSettings.mockClear();
				render(<SettingsModal {...createDefaultProps()} />);
				await act(async () => {
					await vi.advanceTimersByTimeAsync(50);
				});
				fireEvent.click(screen.getByTitle('Plugins'));
				await act(async () => {
					await vi.advanceTimersByTimeAsync(100);
				});

				openExtensionDetail('directorNotes');
				await act(async () => {
					await vi.advanceTimersByTimeAsync(100);
				});

				const panel = screen.getByTestId('extension-settings-panel');
				fireEvent.change(within(panel).getByLabelText('Select synopsis provider agent'), {
					target: { value: 'codex' },
				});
				expect(mockSetDirectorNotesSettings).toHaveBeenCalledWith(
					expect.objectContaining({ provider: 'codex' })
				);

				mockSetDirectorNotesSettings.mockClear();
				fireEvent.change(within(panel).getByRole('slider'), { target: { value: '30' } });
				expect(mockSetDirectorNotesSettings).toHaveBeenCalledWith(
					expect.objectContaining({ defaultLookbackDays: 30 })
				);
			});
		});
	});

	describe('settings search', () => {
		it('should render search input', () => {
			render(<SettingsModal {...createDefaultProps()} />);
			expect(screen.getByPlaceholderText('Search settings...')).toBeInTheDocument();
		});

		it('should show search results when typing a query', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'font' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Text may be split by highlight spans, so use a function matcher
			expect(
				screen.getByText(
					(_content, element) => element?.textContent === 'Fonts' && element.tagName === 'DIV'
				)
			).toBeInTheDocument();
			expect(
				screen.getByText(
					(_content, element) =>
						element?.textContent === 'Factory Reset Fonts' && element.tagName === 'DIV'
				)
			).toBeInTheDocument();
		});

		it('should show result count badge when searching', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'font' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// The count badge should be visible
			const badge = screen.getByText(/^\d+$/);
			expect(badge).toBeInTheDocument();
		});

		it('should show no results message for unmatched query', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'xyznonexistent' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(screen.getByText(/No settings found/)).toBeInTheDocument();
		});

		it('should hide sidebar and content when search is active', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'shell' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// The sidebar+content wrapper should have the hidden class
			const sidebar = screen.getByLabelText('Settings tabs');
			expect(sidebar.closest('div.flex')?.className).toContain('hidden');
		});

		it('should clear search and show clear button', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'notification' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Clear button should be visible
			const clearButton = screen.getByLabelText('Clear search');
			expect(clearButton).toBeInTheDocument();

			fireEvent.click(clearButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Search should be cleared, tab content visible again
			expect(searchInput).toHaveValue('');
		});

		it('should search across multiple tabs', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'ignore' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Results group by section: the Display-tab file-indexing entry has an inline
			// section, so it renders once as an open panel; the SSH-remote entry has no
			// inline section, so it stays a row that opens its tab.
			const panel = document.querySelector('[data-settings-search-panel="fileIndexing"]');
			expect(panel).not.toBeNull();
			expect(panel?.textContent).toContain('File Indexing & File Panel Settings');
			const row = document.querySelector('[data-settings-search-row="ssh-ignore-patterns"]');
			expect(row).not.toBeNull();
			expect(row?.textContent).toContain('SSH Remote Ignore Patterns');
		});

		it('should group results by tab label', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'ignore' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Each result names its tab: a panel in its "Tab › Section" header, a row in
			// its subtitle.
			expect(
				screen.getByLabelText('Open File Indexing & File Panel Settings in Display')
			).toBeInTheDocument();
			const row = document.querySelector('[data-settings-search-row="ssh-ignore-patterns"]');
			expect(row?.getAttribute('title')).toBe('Open in SSH Hosts');
		});
	});

	describe('small-viewport layout', () => {
		afterEach(() => {
			// Restore the jsdom default so leaked phone widths don't affect other suites.
			setViewportWidth(1024);
		});

		it('clamps the modal height so it fits small viewports', async () => {
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Height clamping is now owned by the resizable-modal system (inline
			// style, not a static Tailwind class) - it always caps at 90vh rather
			// than switching between a fixed 900px and a viewport-relative class.
			const container = screen
				.getByRole('dialog')
				.querySelector('[data-modal-resize-key="settings"]');
			expect(container).toHaveStyle({ maxHeight: '90vh' });
			expect(container?.className).not.toContain('h-[900px]');
		});

		it('renders the vertical 248px sidebar at desktop widths', async () => {
			setViewportWidth(1280);
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			const nav = screen.getByLabelText('Settings tabs');
			expect(nav.className).toContain('w-[248px]');
			expect(nav.className).not.toContain('overflow-x-auto');
		});

		it('collapses the sidebar into a horizontal tab strip on xs phones', async () => {
			setViewportWidth(390);
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Same nav landmark, but now a horizontally scrollable strip above content.
			const nav = screen.getByLabelText('Settings tabs');
			expect(nav.className).toContain('overflow-x-auto');
			expect(nav.className).not.toContain('w-[248px]');

			// The body wrapper stacks (flex-col) so the strip sits above the content.
			expect(nav.closest('div.flex')?.className).toContain('flex-col');
		});

		it('keeps tab switching working from the horizontal strip', async () => {
			setViewportWidth(390);
			render(<SettingsModal {...createDefaultProps()} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Every section is still reachable from the strip.
			expect(screen.getByTitle('Shortcuts')).toBeInTheDocument();
			fireEvent.click(screen.getByTitle('Shortcuts'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('Filter shortcuts...')).toBeInTheDocument();
		});

		it('keeps settings search working on xs phones', async () => {
			setViewportWidth(390);
			render(<SettingsModal {...createDefaultProps()} />);

			const searchInput = screen.getByPlaceholderText('Search settings...');
			fireEvent.change(searchInput, { target: { value: 'shell' } });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Search hides the strip+content wrapper just like the sidebar layout.
			const nav = screen.getByLabelText('Settings tabs');
			expect(nav.closest('div.flex')?.className).toContain('hidden');
		});
	});
});

describe('plugin settings destinations', () => {
	beforeEach(() => {
		contributionsLoading = false;
	});
	const panel: PanelContribution = {
		id: 'example.plugin/config',
		localId: 'config',
		pluginId: 'example.plugin',
		title: 'Example Preferences',
		entry: 'panel.html',
		placement: 'settings',
		size: 'default',
		hostSettings: ['media'],
	};
	it('falls back to plugin management for an unavailable or unknown plugin settings link', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [];
		render(
			<SettingsModal
				isOpen
				onClose={vi.fn()}
				theme={mockTheme}
				themes={{ dracula: mockTheme }}
				initialSettingId="plugin-settings:missing/config"
			/>
		);
		await waitFor(() =>
			expect(screen.getByRole('button', { name: 'Plugins', exact: true })).toHaveClass('font-bold')
		);
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
	});

	it('lets a plugin card destination override a management tab while settings stays open', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [panel];
		const props = {
			isOpen: true,
			onClose: vi.fn(),
			theme: mockTheme,
			themes: { dracula: mockTheme },
		};
		const view = render(<SettingsModal {...props} initialTab="general" />);
		view.rerender(
			<SettingsModal
				{...props}
				initialTab="encore"
				initialSettingId="plugin-settings:example.plugin/config"
			/>
		);
		expect(await screen.findByTestId('plugin-settings-frame')).toHaveTextContent(panel.id);
		view.rerender(
			<SettingsModal {...props} initialTab="models" initialSettingId="local-models-host-media" />
		);
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
	});

	it('navigates/searches/deep-links by stable panel identity and unmounts on removal', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [panel];
		const props = {
			isOpen: true,
			onClose: vi.fn(),
			theme: mockTheme,
			themes: { dracula: mockTheme },
			initialSettingId: 'plugin-settings:example.plugin/config',
		};
		const view = render(<SettingsModal {...props} />);
		expect(await screen.findByTestId('plugin-settings-frame')).toHaveTextContent(panel.id);
		expect(screen.getByRole('button', { name: 'Example Preferences' })).toBeInTheDocument();
		fireEvent.change(screen.getByRole('textbox', { name: 'Search settings' }), {
			target: { value: 'example.plugin' },
		});
		await waitFor(() =>
			expect(screen.getByText('Settings from example.plugin.')).toBeInTheDocument()
		);
		fireEvent.change(screen.getByRole('textbox', { name: 'Search settings' }), {
			target: { value: '' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Whisper models' }));
		expect(useModalStore.getState().getData('settings')).toMatchObject({
			tab: 'models',
			subTab: 'sources',
			settingId: 'local-models-host-media',
		});
		settingsPanels = [];
		view.rerender(<SettingsModal {...props} initialSettingId={undefined} />);
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Example Preferences' })).not.toBeInTheDocument();
	});
	it('does not replay a consumed deep link on refresh after the user changes tabs', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [panel];
		const props = {
			isOpen: true,
			onClose: vi.fn(),
			theme: mockTheme,
			themes: { dracula: mockTheme },
			initialSettingId: 'plugin-settings:example.plugin/config',
		};
		const view = render(<SettingsModal {...props} />);
		expect(await screen.findByTestId('plugin-settings-frame')).toBeInTheDocument();
		fireEvent.click(screen.getByTitle('General'));
		settingsPanels = [{ ...panel }];
		view.rerender(<SettingsModal {...props} theme={{ ...mockTheme }} />);
		expect(screen.getByTitle('General')).toHaveClass('font-bold');
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
	});

	it('resolves a deferred link once but lets a user cancel it before contributions arrive', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [];
		contributionsLoading = true;
		const props = {
			isOpen: true,
			onClose: vi.fn(),
			theme: mockTheme,
			themes: { dracula: mockTheme },
			initialSettingId: 'plugin-settings:example.plugin/config',
		};
		const view = render(<SettingsModal {...props} />);
		settingsPanels = [panel];
		contributionsLoading = false;
		view.rerender(<SettingsModal {...props} theme={{ ...mockTheme }} />);
		expect(await screen.findByTestId('plugin-settings-frame')).toBeInTheDocument();
		view.rerender(<SettingsModal {...props} isOpen={false} />);
		settingsPanels = [];
		contributionsLoading = true;
		view.rerender(<SettingsModal {...props} theme={{ ...mockTheme }} />);
		fireEvent.click(screen.getByTitle('General'));
		settingsPanels = [panel];
		contributionsLoading = false;
		view.rerender(<SettingsModal {...props} theme={{ ...mockTheme }} />);
		expect(screen.getByTitle('General')).toHaveClass('font-bold');
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
	});
	it('consumes a missing deferred link after the read settles without replaying it later', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [];
		contributionsLoading = true;
		const props = {
			isOpen: true,
			onClose: vi.fn(),
			theme: mockTheme,
			themes: { dracula: mockTheme },
			initialSettingId: 'plugin-settings:example.plugin/config',
		};
		const view = render(<SettingsModal {...props} />);
		contributionsLoading = false;
		view.rerender(<SettingsModal {...props} theme={{ ...mockTheme }} />);
		settingsPanels = [panel];
		view.rerender(<SettingsModal {...props} theme={{ ...mockTheme }} />);
		expect(screen.getByRole('button', { name: 'Plugins', exact: true })).toHaveClass('font-bold');
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
	});
	it('honors repeated external launches of the same card while Settings stays open', async () => {
		__resetLastOpenSettingsTabForTests();
		settingsPanels = [panel];
		const request = { tab: 'encore' as const, settingId: 'plugin-settings:example.plugin/config' };
		const props = {
			isOpen: true,
			onClose: vi.fn(),
			theme: mockTheme,
			themes: { dracula: mockTheme },
			initialTab: request.tab,
			initialSettingId: request.settingId,
		};
		const view = render(<SettingsModal {...props} initialNavigationRequest={request} />);
		expect(await screen.findByTestId('plugin-settings-frame')).toBeInTheDocument();
		fireEvent.click(screen.getByTitle('General'));
		view.rerender(<SettingsModal {...props} initialNavigationRequest={request} />);
		expect(screen.queryByTestId('plugin-settings-frame')).not.toBeInTheDocument();
		view.rerender(<SettingsModal {...props} initialNavigationRequest={{ ...request }} />);
		expect(await screen.findByTestId('plugin-settings-frame')).toBeInTheDocument();
	});
});

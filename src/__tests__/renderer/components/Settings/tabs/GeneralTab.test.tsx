/**
 * Tests for GeneralTab component
 *
 * Tests the general settings tab including:
 * - Section rendering (About Me, Shell, Log Level, GitHub CLI, etc.)
 * - Conductor Profile textarea with character count and 5000-char limit
 * - Shell detection, selection, and configuration
 * - Custom shell path, arguments, and environment variables
 * - Log level toggle buttons
 * - GitHub CLI path input with clear button
 * - Enter to Send toggles for AI and Terminal modes
 * - History toggle
 * - Thinking mode toggle (Off/On/Sticky)
 * - Auto-scroll toggle
 * - Automatic tab naming toggle
 * - Power management (prevent sleep) toggle
 * - Rendering options (GPU acceleration, confetti)
 * - Update settings (check on startup, beta updates)
 * - Crash reporting toggle
 * - Storage location display
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { GeneralTab } from '../../../../../renderer/components/Settings/tabs/GeneralTab';
import type { ShellInfo } from '../../../../../renderer/types';

import { mockTheme } from '../../../../helpers/mockTheme';
// Mock platformUtils
vi.mock('../../../../../renderer/utils/platformUtils', () => ({
	getOpenInLabel: vi.fn(() => 'Open in Finder'),
	isWindowsPlatform: vi.fn(() => false),
	isMacOSPlatform: vi.fn(() => false),
	isLinuxPlatform: vi.fn(() => false),
}));

vi.mock('../../../../../shared/platformDetection', () => ({
	isLinux: vi.fn(() => false),
	isMacOS: vi.fn(() => false),
	isWindows: vi.fn(() => false),
	getWhichCommand: vi.fn(() => 'which'),
}));

// Shared mock fns so tests can assert on useSettings setters
const mockSetConductorProfile = vi.fn();
const mockSetDefaultShell = vi.fn();
const mockSetCustomShellPath = vi.fn();
const mockSetShellArgs = vi.fn();
const mockSetShellEnvVars = vi.fn();
const mockSetGhPath = vi.fn();
const mockSetLogLevel = vi.fn();
const mockSetEnterToSendAI = vi.fn();
const mockSetEnterToSendAIExpanded = vi.fn();
const mockSetAutoResumeOnLimit = vi.fn();
const mockSetAutoResumeCheckIntervalHours = vi.fn();
const mockSetAutoResumeGiveUpDays = vi.fn();
const mockSetDefaultSaveToHistory = vi.fn();
const mockSetDefaultShowThinking = vi.fn();
const mockSetShowToolCalls = vi.fn();
const mockSetAutomaticTabNamingEnabled = vi.fn();
const mockSetPreventSleepEnabled = vi.fn();
const mockSetPreventDisplaySleepEnabled = vi.fn();
const mockSetDisableGpuAcceleration = vi.fn();
const mockSetDisableConfetti = vi.fn();
const mockSetCheckForUpdatesOnStartup = vi.fn();
const mockSetEnableBetaUpdates = vi.fn();
const mockSetAutoInstallUpdates = vi.fn();
const mockSetAutoInstallUpdatesMaxWaitHours = vi.fn();
const mockSetCrashReportingEnabled = vi.fn();

// Allow per-test overrides of settings
let mockUseSettingsOverrides: Record<string, any> = {};
vi.mock('../../../../../renderer/hooks/settings/useSettings', () => {
	// Sections read settings through useSettingsValues; both return the same mock.
	const useSettings = () => ({
		// Conductor Profile
		conductorProfile: '',
		setConductorProfile: mockSetConductorProfile,
		// Global show-Maestro hotkey
		globalShowHotkey: [],
		setGlobalShowHotkey: vi.fn(),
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
		// Log level
		logLevel: 'info',
		setLogLevel: mockSetLogLevel,
		// Input settings
		enterToSendAI: true,
		setEnterToSendAI: mockSetEnterToSendAI,
		enterToSendAIExpanded: false,
		setEnterToSendAIExpanded: mockSetEnterToSendAIExpanded,
		autoResumeOnLimit: false,
		setAutoResumeOnLimit: mockSetAutoResumeOnLimit,
		autoResumeCheckIntervalHours: 6,
		setAutoResumeCheckIntervalHours: mockSetAutoResumeCheckIntervalHours,
		autoResumeGiveUpDays: 21,
		setAutoResumeGiveUpDays: mockSetAutoResumeGiveUpDays,
		defaultSaveToHistory: true,
		setDefaultSaveToHistory: mockSetDefaultSaveToHistory,
		defaultShowThinking: 'off',
		setDefaultShowThinking: mockSetDefaultShowThinking,
		showToolCalls: true,
		setShowToolCalls: mockSetShowToolCalls,
		// Tab naming
		automaticTabNamingEnabled: true,
		setAutomaticTabNamingEnabled: mockSetAutomaticTabNamingEnabled,
		shortenLongTabNames: false,
		setShortenLongTabNames: vi.fn(),
		// Power management
		preventSleepEnabled: false,
		setPreventSleepEnabled: mockSetPreventSleepEnabled,
		preventDisplaySleepEnabled: false,
		setPreventDisplaySleepEnabled: mockSetPreventDisplaySleepEnabled,
		// Rendering
		disableGpuAcceleration: false,
		setDisableGpuAcceleration: mockSetDisableGpuAcceleration,
		disableConfetti: false,
		setDisableConfetti: mockSetDisableConfetti,
		// Updates
		checkForUpdatesOnStartup: true,
		setCheckForUpdatesOnStartup: mockSetCheckForUpdatesOnStartup,
		autoInstallUpdates: false,
		setAutoInstallUpdates: mockSetAutoInstallUpdates,
		autoInstallUpdatesMaxWaitHours: 6,
		setAutoInstallUpdatesMaxWaitHours: mockSetAutoInstallUpdatesMaxWaitHours,
		enableBetaUpdates: false,
		setEnableBetaUpdates: mockSetEnableBetaUpdates,
		crashReportingEnabled: true,
		setCrashReportingEnabled: mockSetCrashReportingEnabled,
		...mockUseSettingsOverrides,
	});
	return { useSettings, useSettingsValues: useSettings };
});

const mockShells: ShellInfo[] = [
	{ id: 'zsh', name: 'Zsh', path: '/bin/zsh', available: true },
	{ id: 'bash', name: 'Bash', path: '/bin/bash', available: true },
	{ id: 'fish', name: 'Fish', path: '/usr/local/bin/fish', available: false },
];

describe('GeneralTab', () => {
	beforeEach(() => {
		vi.useFakeTimers();

		// Reset window.maestro mocks
		vi.mocked(window.maestro.shells.detect).mockResolvedValue(mockShells);
		vi.mocked(window.maestro.sync.getDefaultPath).mockResolvedValue('/default/path');
		vi.mocked(window.maestro.sync.getSettings).mockResolvedValue({
			customSyncPath: undefined,
		} as any);
		vi.mocked(window.maestro.sync.getCurrentStoragePath).mockResolvedValue('/current/path');
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
		mockUseSettingsOverrides = {};
	});

	// =========================================================================
	// 1. Rendering - correct sections visible
	// =========================================================================
	describe('Rendering', () => {
		it('should render all major section headers', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Conductor Profile (aka, About Me)')).toBeInTheDocument();
			expect(screen.getByText('Default Terminal Shell')).toBeInTheDocument();
			expect(screen.getByText('System Log Level')).toBeInTheDocument();
			expect(screen.getByText('GitHub CLI (gh) Path')).toBeInTheDocument();
			expect(screen.getByText('Input Send Behavior')).toBeInTheDocument();
			expect(screen.getByText('Auto-Resume on Limit')).toBeInTheDocument();
			expect(screen.getByText('Default History Toggle')).toBeInTheDocument();
			expect(screen.getByText('Default Thinking Mode')).toBeInTheDocument();
			expect(screen.getByText('Tab Behavior')).toBeInTheDocument();
			expect(screen.getByText('Power')).toBeInTheDocument();
			expect(screen.getByText('Rendering Options')).toBeInTheDocument();
			expect(screen.getByText('Updates')).toBeInTheDocument();
			expect(screen.getByText('Privacy')).toBeInTheDocument();
			expect(screen.getByText('Storage Location')).toBeInTheDocument();
		});

		it('places the Maestro CLI section directly below the Conductor Profile', async () => {
			const { container } = render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ids = Array.from(container.querySelectorAll('[data-setting-id]')).map((el) =>
				el.getAttribute('data-setting-id')
			);
			const profileIndex = ids.indexOf('general-conductor-profile');
			expect(profileIndex).toBeGreaterThanOrEqual(0);
			expect(ids[profileIndex + 1]).toBe('general-maestro-cli');
		});

		it('should not render when isOpen is false (effects skipped)', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={false} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// The component still renders its JSX, but effects that fetch data won't fire
			// Verify the sync load effects didn't run
			expect(window.maestro.sync.getDefaultPath).not.toHaveBeenCalled();
		});
	});

	// =========================================================================
	// 2. Conductor Profile
	// =========================================================================
	describe('Conductor Profile', () => {
		it('should render the textarea with placeholder', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const textarea = screen.getByPlaceholderText(/I'm a senior developer/);
			expect(textarea).toBeInTheDocument();
			expect(screen.getByRole('textbox', { name: 'Conductor Profile' })).toBe(textarea);
		});

		it('should display character count as 0/5000 when empty', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('0/5000')).toBeInTheDocument();
		});

		it('should display character count matching profile length', async () => {
			mockUseSettingsOverrides = { conductorProfile: 'Hello world' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('11/5000')).toBeInTheDocument();
		});

		it('should have maxLength of 5000 on the textarea', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const textarea = screen.getByPlaceholderText(/I'm a senior developer/) as HTMLTextAreaElement;
			expect(textarea.maxLength).toBe(5000);
		});

		it('should call setConductorProfile when text changes', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const textarea = screen.getByPlaceholderText(/I'm a senior developer/);
			fireEvent.change(textarea, { target: { value: 'Test profile' } });

			expect(mockSetConductorProfile).toHaveBeenCalledWith('Test profile');
		});
	});

	// =========================================================================
	// 3. Shell Selection
	// =========================================================================
	describe('Shell Selection', () => {
		it('should show detect button when shells not loaded', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Detect other available shells...')).toBeInTheDocument();
		});

		it('should show current default shell before detection', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// defaultShell is 'zsh', so it should capitalize to 'Zsh'
			expect(screen.getByText('Zsh')).toBeInTheDocument();
			expect(screen.getByText('Current default')).toBeInTheDocument();
		});

		it('should load shells when detect button is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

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

		it('should load shells on mouseenter of shell button', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// First load shells via detect button
			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// After loading, shell buttons should be visible
			expect(screen.getByText('Bash')).toBeInTheDocument();
		});

		it('should call setDefaultShell when a shell is selected', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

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

		it('should show shell paths after detection', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('/bin/zsh')).toBeInTheDocument();
			expect(screen.getByText('/bin/bash')).toBeInTheDocument();
		});

		it('should show Not Found badge for unavailable shells', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Not Found')).toBeInTheDocument();
		});

		it('should show Available badge for available non-selected shells', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Bash is available but not selected (zsh is default)
			expect(screen.getByText('Available')).toBeInTheDocument();
		});
	});

	// =========================================================================
	// 4. Shell Config Expansion
	// =========================================================================
	describe('Shell Configuration Expansion', () => {
		it('should show Shell Configuration toggle button', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Shell Configuration')).toBeInTheDocument();
		});

		it('should expand to show custom path and args when clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Shell config is collapsed by default
			expect(screen.queryByPlaceholderText('/path/to/shell')).not.toBeInTheDocument();

			// Click to expand
			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('/path/to/shell')).toBeInTheDocument();
			expect(screen.getByPlaceholderText('--flag value')).toBeInTheDocument();
		});

		it('should collapse when clicked again', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const configButton = screen.getByText('Shell Configuration').closest('button');

			// Expand
			fireEvent.click(configButton!);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.getByPlaceholderText('/path/to/shell')).toBeInTheDocument();

			// Collapse
			fireEvent.click(configButton!);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.queryByPlaceholderText('/path/to/shell')).not.toBeInTheDocument();
		});
	});

	// =========================================================================
	// 5. Custom Shell Path
	// =========================================================================
	describe('Custom Shell Path', () => {
		it('should call setCustomShellPath when input changes', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Expand shell config
			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const pathInput = screen.getByPlaceholderText('/path/to/shell');
			fireEvent.change(pathInput, { target: { value: '/usr/local/bin/fish' } });

			expect(mockSetCustomShellPath).toHaveBeenCalledWith('/usr/local/bin/fish');
		});

		it('should show clear button when customShellPath has value', async () => {
			mockUseSettingsOverrides = { customShellPath: '/usr/local/bin/fish' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Expand shell config
			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Find the Clear button near the custom shell path input
			const pathInput = screen.getByDisplayValue('/usr/local/bin/fish');
			const container = pathInput.closest('.flex');
			const clearButton = container?.querySelector('button');
			expect(clearButton).toBeDefined();
			expect(clearButton?.textContent).toBe('Clear');
		});

		it('should call setCustomShellPath with empty string when clear is clicked', async () => {
			mockUseSettingsOverrides = { customShellPath: '/usr/local/bin/fish' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Expand shell config
			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const pathInput = screen.getByDisplayValue('/usr/local/bin/fish');
			const container = pathInput.closest('.flex');
			const clearButton = container?.querySelector('button');
			fireEvent.click(clearButton!);

			expect(mockSetCustomShellPath).toHaveBeenCalledWith('');
		});
	});

	// =========================================================================
	// 6. Shell Arguments
	// =========================================================================
	describe('Shell Arguments', () => {
		it('should render the shell arguments input', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Expand shell config
			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('--flag value')).toBeInTheDocument();
		});

		it('should call setShellArgs when input changes', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const argsInput = screen.getByPlaceholderText('--flag value');
			fireEvent.change(argsInput, { target: { value: '--login' } });

			expect(mockSetShellArgs).toHaveBeenCalledWith('--login');
		});

		it('should show clear button when shellArgs has value', async () => {
			mockUseSettingsOverrides = { shellArgs: '--login' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const configButton = screen.getByText('Shell Configuration').closest('button');
			fireEvent.click(configButton!);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const argsInput = screen.getByDisplayValue('--login');
			const container = argsInput.closest('.flex');
			const clearButton = container?.querySelector('button');
			expect(clearButton).toBeDefined();

			fireEvent.click(clearButton!);
			expect(mockSetShellArgs).toHaveBeenCalledWith('');
		});
	});

	// =========================================================================
	// 7. Log Level
	// =========================================================================
	describe('Log Level', () => {
		it('should call setLogLevel with debug when Debug is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Debug' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('debug');
		});

		it('should call setLogLevel with info when Info is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Info' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('info');
		});

		it('should call setLogLevel with warn when Warn is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Warn' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('warn');
		});

		it('should call setLogLevel with error when Error is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Error' }));
			expect(mockSetLogLevel).toHaveBeenCalledWith('error');
		});
	});

	// =========================================================================
	// 8. GitHub CLI Path
	// =========================================================================
	describe('GitHub CLI Path', () => {
		it('should render the gh path input with placeholder', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByPlaceholderText('/opt/homebrew/bin/gh')).toBeInTheDocument();
		});

		it('should call setGhPath when path is changed', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ghInput = screen.getByPlaceholderText('/opt/homebrew/bin/gh');
			fireEvent.change(ghInput, { target: { value: '/usr/local/bin/gh' } });

			expect(mockSetGhPath).toHaveBeenCalledWith('/usr/local/bin/gh');
		});

		it('should not show clear button when ghPath is empty', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ghInput = screen.getByPlaceholderText('/opt/homebrew/bin/gh');
			const container = ghInput.closest('.flex');
			const clearButton = container?.querySelector('button');
			expect(clearButton).toBeNull();
		});

		it('should show clear button when ghPath has value', async () => {
			mockUseSettingsOverrides = { ghPath: '/usr/local/bin/gh' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ghInput = screen.getByDisplayValue('/usr/local/bin/gh');
			const container = ghInput.closest('.flex');
			const clearButton = container?.querySelector('button');
			expect(clearButton).toBeDefined();
		});

		it('should call setGhPath with empty string when clear is clicked', async () => {
			mockUseSettingsOverrides = { ghPath: '/usr/local/bin/gh' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const ghInput = screen.getByDisplayValue('/usr/local/bin/gh');
			const container = ghInput.closest('.flex');
			const clearButton = container?.querySelector('button');
			fireEvent.click(clearButton!);

			expect(mockSetGhPath).toHaveBeenCalledWith('');
		});
	});

	// =========================================================================
	// 9. Enter to Send
	// =========================================================================
	describe('Enter to Send', () => {
		it('should display AI Interaction Mode section', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('AI Interaction Mode')).toBeInTheDocument();
		});

		it('should call setEnterToSendAI when AI toggle is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const aiModeLabel = screen.getByText('AI Interaction Mode');
			const aiModeSection = aiModeLabel.closest('.p-3');
			const toggleButton = aiModeSection?.querySelector('button');
			fireEvent.click(toggleButton!);

			expect(mockSetEnterToSendAI).toHaveBeenCalledWith(false);
		});

		it('should show correct label based on enterToSendAI value', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// enterToSendAI=true => label should be "Enter"
			const aiModeLabel = screen.getByText('AI Interaction Mode');
			const aiModeSection = aiModeLabel.closest('.p-3');
			const toggleButton = aiModeSection?.querySelector('button');
			expect(toggleButton?.textContent).toBe('Enter');
		});

		it('should show Ctrl + Enter label when enterToSendAI is false', async () => {
			mockUseSettingsOverrides = { enterToSendAI: false };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const aiModeLabel = screen.getByText('AI Interaction Mode');
			const aiModeSection = aiModeLabel.closest('.p-3');
			const toggleButton = aiModeSection?.querySelector('button');
			expect(toggleButton?.textContent).toMatch(/(Ctrl|⌘)\s*\+\s*Enter/);
		});

		it('should toggle enterToSendAI from false to true', async () => {
			mockUseSettingsOverrides = { enterToSendAI: false };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const aiModeLabel = screen.getByText('AI Interaction Mode');
			const aiModeSection = aiModeLabel.closest('.p-3');
			const toggleButton = aiModeSection?.querySelector('button');
			fireEvent.click(toggleButton!);

			expect(mockSetEnterToSendAI).toHaveBeenCalledWith(true);
		});
	});

	// =========================================================================
	// 10. History
	// =========================================================================
	describe('History', () => {
		it('should render history toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Enable "History" by default for new tabs')).toBeInTheDocument();
		});

		it('should call setDefaultSaveToHistory when toggle switch is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// SettingCheckbox uses role="button" wrapper and role="switch" toggle
			const titleElement = screen.getByText('Enable "History" by default for new tabs');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');
			expect(toggleSwitch).toBeDefined();

			fireEvent.click(toggleSwitch!);
			expect(mockSetDefaultSaveToHistory).toHaveBeenCalledWith(false);
		});

		it('should call setDefaultSaveToHistory with true when currently false', async () => {
			mockUseSettingsOverrides = { defaultSaveToHistory: false };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Enable "History" by default for new tabs');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetDefaultSaveToHistory).toHaveBeenCalledWith(true);
		});
	});

	// =========================================================================
	// 11. Thinking Mode
	// =========================================================================
	describe('Thinking Mode', () => {
		it('should render thinking mode toggle group with Off, On, Sticky', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(
				screen.getByText('Show AI thinking/reasoning content for new tabs')
			).toBeInTheDocument();
			// Scope to the thinking-mode section: the Synopsis Debounce toggle also
			// renders an "Off" button, so a bare getByRole would be ambiguous.
			const thinkingSection = screen
				.getByText('Show AI thinking/reasoning content for new tabs')
				.closest('[data-setting-id="general-thinking-mode"]') as HTMLElement;
			expect(within(thinkingSection).getByRole('button', { name: 'Off' })).toBeInTheDocument();
			expect(within(thinkingSection).getByRole('button', { name: 'On' })).toBeInTheDocument();
			expect(within(thinkingSection).getByRole('button', { name: 'Sticky' })).toBeInTheDocument();
		});

		it('should call setDefaultShowThinking with on when On is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'On' }));
			expect(mockSetDefaultShowThinking).toHaveBeenCalledWith('on');
		});

		it('should call setDefaultShowThinking with sticky when Sticky is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('button', { name: 'Sticky' }));
			expect(mockSetDefaultShowThinking).toHaveBeenCalledWith('sticky');
		});

		it('should call setDefaultShowThinking with off when Off is clicked', async () => {
			mockUseSettingsOverrides = { defaultShowThinking: 'on' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Scope to the thinking-mode section: the Synopsis Debounce toggle also
			// renders an "Off" button, so a bare getByRole would be ambiguous.
			const thinkingSection = screen
				.getByText('Show AI thinking/reasoning content for new tabs')
				.closest('[data-setting-id="general-thinking-mode"]') as HTMLElement;
			fireEvent.click(within(thinkingSection).getByRole('button', { name: 'Off' }));
			expect(mockSetDefaultShowThinking).toHaveBeenCalledWith('off');
		});

		it('should show description based on current thinking mode', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// defaultShowThinking is 'off'
			expect(screen.getByText('Thinking hidden, only final responses shown')).toBeInTheDocument();
		});

		it('should show on description when thinking mode is on', async () => {
			mockUseSettingsOverrides = { defaultShowThinking: 'on' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Thinking streams live, clears on completion')).toBeInTheDocument();
		});

		it('should show sticky description when thinking mode is sticky', async () => {
			mockUseSettingsOverrides = { defaultShowThinking: 'sticky' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Thinking streams live and stays visible')).toBeInTheDocument();
		});
	});

	describe('Tool Calls', () => {
		it('renders the tool calls toggle under the thinking-mode section', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.getByText('Show tool calls in responses')).toBeInTheDocument();
			// The tool-calls control is now grouped inside the Default Thinking Mode
			// section rather than its own heading.
			const toolCalls = screen
				.getByText('Show tool calls in responses')
				.closest('[data-setting-id="general-tool-calls"]') as HTMLElement;
			expect(toolCalls.closest('[data-setting-id="general-thinking-mode"]')).not.toBeNull();
		});

		it('calls setShowToolCalls when toggled', async () => {
			mockUseSettingsOverrides = { showToolCalls: true, defaultShowThinking: 'on' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			fireEvent.click(screen.getByRole('switch', { name: 'Show tool calls in responses' }));
			// Clicking the switch fires exactly once; the wrapper onClick must not
			// also fire (ToggleSwitch stops propagation).
			expect(mockSetShowToolCalls).toHaveBeenCalledWith(false);
			expect(mockSetShowToolCalls).toHaveBeenCalledTimes(1);
		});

		it('toggles once when the row is activated by keyboard', async () => {
			mockUseSettingsOverrides = { showToolCalls: true, defaultShowThinking: 'on' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			const section = screen
				.getByText('Show tool calls in responses')
				.closest('[data-setting-id="general-tool-calls"]') as HTMLElement;
			// Enter on the row toggles once; the target-guard in onKeyDown keeps a
			// focused nested switch from also triggering the row handler.
			fireEvent.keyDown(within(section).getByRole('button'), { key: 'Enter' });
			expect(mockSetShowToolCalls).toHaveBeenCalledTimes(1);
		});

		it('stays usable when the default thinking mode is off', async () => {
			// The two settings are independent: tool-call visibility must be
			// controllable whatever the thinking mode is, so the switch is never
			// ghosted and both the switch and the row still toggle it.
			mockUseSettingsOverrides = { showToolCalls: true, defaultShowThinking: 'off' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			const toggle = screen.getByRole('switch', { name: 'Show tool calls in responses' });
			expect(toggle).not.toBeDisabled();
			expect(toggle).toBeChecked();
			fireEvent.click(toggle);
			expect(mockSetShowToolCalls).toHaveBeenCalledWith(false);

			mockSetShowToolCalls.mockClear();
			const section = screen
				.getByText('Show tool calls in responses')
				.closest('[data-setting-id="general-tool-calls"]') as HTMLElement;
			fireEvent.keyDown(within(section).getByRole('button'), { key: 'Enter' });
			expect(mockSetShowToolCalls).toHaveBeenCalledTimes(1);
		});

		it('reflects the off state independently of the thinking mode', async () => {
			mockUseSettingsOverrides = { showToolCalls: false, defaultShowThinking: 'sticky' };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			const toggle = screen.getByRole('switch', { name: 'Show tool calls in responses' });
			expect(toggle).not.toBeChecked();
			fireEvent.click(toggle);
			expect(mockSetShowToolCalls).toHaveBeenCalledWith(true);
		});
	});

	// =========================================================================
	// 12. Auto-scroll
	// =========================================================================
	// 13. Tab Naming
	// =========================================================================
	describe('Tab Naming', () => {
		it('should render automatic tab naming toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(
				screen.getByText('Automatically name tabs based on first message')
			).toBeInTheDocument();
		});

		it('should call setAutomaticTabNamingEnabled when toggle is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Automatically name tabs based on first message');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetAutomaticTabNamingEnabled).toHaveBeenCalledWith(false);
		});
	});

	// =========================================================================
	// 14. Power Management
	// =========================================================================
	describe('Power Management', () => {
		it('should render prevent sleep toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Prevent sleep while working')).toBeInTheDocument();
		});

		it('should call setPreventSleepEnabled when toggle switch is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Prevent sleep while working');
			const parentSection = titleElement.closest('[role="button"]');
			const toggleSwitch = parentSection?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetPreventSleepEnabled).toHaveBeenCalledWith(true);
		});

		it('should call setPreventSleepEnabled via the clickable row', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Prevent sleep while working');
			const parentRow = titleElement.closest('[role="button"]');
			fireEvent.click(parentRow!);

			expect(mockSetPreventSleepEnabled).toHaveBeenCalledWith(true);
		});

		it('should toggle prevent sleep from enabled to disabled', async () => {
			mockUseSettingsOverrides = { preventSleepEnabled: true };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Prevent sleep while working');
			const parentSection = titleElement.closest('[role="button"]');
			const toggleSwitch = parentSection?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetPreventSleepEnabled).toHaveBeenCalledWith(false);
		});

		it('should show Linux-specific note when on Linux platform', async () => {
			const { isLinux } = await import('../../../../../shared/platformDetection');
			vi.mocked(isLinux).mockReturnValue(true);

			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(
				screen.getByText(/limited support on some Linux desktop environments/)
			).toBeInTheDocument();

			vi.mocked(isLinux).mockReturnValue(false);
		});

		it('should not show Linux-specific note on non-Linux platforms', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(
				screen.queryByText(/limited support on some Linux desktop environments/)
			).not.toBeInTheDocument();
		});

		it('should disable the display toggle while sleep prevention is off', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const toggle = screen.getByRole('switch', { name: 'Keep the display awake' });
			expect(toggle).toBeDisabled();

			fireEvent.click(screen.getByText('Keep the display awake').closest('[role="button"]')!);
			expect(mockSetPreventDisplaySleepEnabled).not.toHaveBeenCalled();
		});

		it('should toggle keep display awake when sleep prevention is on', async () => {
			mockUseSettingsOverrides = { preventSleepEnabled: true };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			fireEvent.click(screen.getByRole('switch', { name: 'Keep the display awake' }));
			expect(mockSetPreventDisplaySleepEnabled).toHaveBeenCalledWith(true);
		});

		it('should warn about paused macOS maintenance when the option is on', async () => {
			const { isMacOSPlatform } = await import('../../../../../renderer/utils/platformUtils');
			vi.mocked(isMacOSPlatform).mockReturnValue(true);
			mockUseSettingsOverrides = {
				preventSleepEnabled: true,
				preventDisplaySleepEnabled: true,
			};

			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText(/housekeeping stays parked/)).toBeInTheDocument();

			vi.mocked(isMacOSPlatform).mockReturnValue(false);
		});

		it('should not warn about macOS maintenance on other platforms', async () => {
			mockUseSettingsOverrides = {
				preventSleepEnabled: true,
				preventDisplaySleepEnabled: true,
			};

			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.queryByText(/housekeeping stays parked/)).not.toBeInTheDocument();
		});
	});

	// =========================================================================
	// 15. Rendering Settings
	// =========================================================================
	describe('Rendering Settings', () => {
		it('should render GPU acceleration toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Disable GPU acceleration')).toBeInTheDocument();
		});

		it('should call setDisableGpuAcceleration when GPU toggle switch is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable GPU acceleration');
			const parentRow = titleElement.closest('[role="button"]');
			const toggleSwitch = parentRow?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetDisableGpuAcceleration).toHaveBeenCalledWith(true);
		});

		it('should call setDisableGpuAcceleration via the clickable row', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable GPU acceleration');
			const parentRow = titleElement.closest('[role="button"]');
			fireEvent.click(parentRow!);

			expect(mockSetDisableGpuAcceleration).toHaveBeenCalledWith(true);
		});

		it('should render confetti toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Disable confetti animations')).toBeInTheDocument();
		});

		it('should call setDisableConfetti when confetti toggle switch is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable confetti animations');
			const parentRow = titleElement.closest('[role="button"]');
			const toggleSwitch = parentRow?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetDisableConfetti).toHaveBeenCalledWith(true);
		});

		it('should call setDisableConfetti via the clickable row', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable confetti animations');
			const parentRow = titleElement.closest('[role="button"]');
			fireEvent.click(parentRow!);

			expect(mockSetDisableConfetti).toHaveBeenCalledWith(true);
		});

		it('should toggle GPU acceleration from enabled to disabled', async () => {
			mockUseSettingsOverrides = { disableGpuAcceleration: true };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable GPU acceleration');
			const parentRow = titleElement.closest('[role="button"]');
			const toggleSwitch = parentRow?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetDisableGpuAcceleration).toHaveBeenCalledWith(false);
		});

		it('should toggle confetti from enabled to disabled', async () => {
			mockUseSettingsOverrides = { disableConfetti: true };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable confetti animations');
			const parentRow = titleElement.closest('[role="button"]');
			const toggleSwitch = parentRow?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetDisableConfetti).toHaveBeenCalledWith(false);
		});
	});

	// =========================================================================
	// 16. Updates
	// =========================================================================
	describe('Updates', () => {
		it('should render check for updates toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Check for updates automatically')).toBeInTheDocument();
		});

		it('should call setCheckForUpdatesOnStartup when toggle is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Check for updates automatically');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetCheckForUpdatesOnStartup).toHaveBeenCalledWith(false);
		});

		it('should call setAutoInstallUpdates when the automatic install toggle is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Install updates automatically');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetAutoInstallUpdates).toHaveBeenCalledWith(true);
			// The wait window only shows once automatic install is on.
			expect(screen.queryByLabelText(/Wait for Auto Runs that finish within/)).toBeNull();
		});

		it('hides automatic install while update checks are off', async () => {
			mockUseSettingsOverrides = { checkForUpdatesOnStartup: false };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.queryByText('Install updates automatically')).toBeNull();
		});

		it('edits the Auto Run wait window when automatic install is on', async () => {
			mockUseSettingsOverrides = { autoInstallUpdates: true };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const input = screen.getByLabelText(/Wait for Auto Runs that finish within/);
			expect(input).toHaveValue(6);
			fireEvent.change(input, { target: { value: '12' } });
			expect(mockSetAutoInstallUpdatesMaxWaitHours).toHaveBeenCalledWith(12);
		});

		it('should render beta updates toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Include beta and release candidate updates')).toBeInTheDocument();
		});

		it('should call setEnableBetaUpdates when beta toggle is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Include beta and release candidate updates');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetEnableBetaUpdates).toHaveBeenCalledWith(true);
		});
	});

	// =========================================================================
	// 17. Crash Reporting
	// =========================================================================
	describe('Crash Reporting', () => {
		it('should render crash reporting toggle', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Send anonymous crash reports')).toBeInTheDocument();
		});

		it('should call setCrashReportingEnabled when toggle is clicked', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Send anonymous crash reports');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetCrashReportingEnabled).toHaveBeenCalledWith(false);
		});

		it('should toggle crash reporting from disabled to enabled', async () => {
			mockUseSettingsOverrides = { crashReportingEnabled: false };
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Send anonymous crash reports');
			const toggleContainer = titleElement.closest('[role="button"]');
			const toggleSwitch = toggleContainer?.querySelector('button[role="switch"]');

			fireEvent.click(toggleSwitch!);
			expect(mockSetCrashReportingEnabled).toHaveBeenCalledWith(true);
		});
	});

	// =========================================================================
	// 20. Shell Detection Failure
	// =========================================================================
	describe('Shell Detection Failure', () => {
		it('should handle shell detection failure gracefully', async () => {
			vi.mocked(window.maestro.shells.detect).mockRejectedValue(new Error('Detection failed'));

			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Click detect button
			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			// Component should still show the detect button area without crashing
			// Since the promise rejects, shells remain empty and shellsLoaded remains false
			// The component falls back to showing the current default shell
			expect(screen.getByText('Zsh')).toBeInTheDocument();
		});

		it('should show loading state during shell detection', async () => {
			// Mock shells.detect to never resolve (stays loading)
			vi.mocked(window.maestro.shells.detect).mockImplementation(() => new Promise(() => {}));

			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const detectButton = screen.getByText('Detect other available shells...');
			fireEvent.click(detectButton);

			// Loading state should appear
			expect(screen.getByText('Loading shells...')).toBeInTheDocument();
		});
	});

	// =========================================================================
	// Storage Location
	// =========================================================================
	describe('Storage Location', () => {
		it('should load sync settings when modal is open', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(window.maestro.sync.getDefaultPath).toHaveBeenCalled();
			expect(window.maestro.sync.getSettings).toHaveBeenCalled();
			expect(window.maestro.sync.getCurrentStoragePath).toHaveBeenCalled();
		});

		it('should display the default storage path', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('/default/path')).toBeInTheDocument();
		});

		it('should show Choose Folder button', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Choose Folder...')).toBeInTheDocument();
		});

		it('should display Open in Finder button', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			expect(screen.getByText('Open in Finder')).toBeInTheDocument();
		});
	});

	// =========================================================================
	// Keyboard accessibility
	// =========================================================================
	describe('Keyboard accessibility', () => {
		it('should toggle prevent sleep on Enter key', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Prevent sleep while working');
			const parentRow = titleElement.closest('[role="button"]');

			fireEvent.keyDown(parentRow!, { key: 'Enter' });
			expect(mockSetPreventSleepEnabled).toHaveBeenCalledWith(true);
		});

		it('should toggle prevent sleep on Space key', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Prevent sleep while working');
			const parentRow = titleElement.closest('[role="button"]');

			fireEvent.keyDown(parentRow!, { key: ' ' });
			expect(mockSetPreventSleepEnabled).toHaveBeenCalledWith(true);
		});

		it('should toggle GPU acceleration on Enter key', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable GPU acceleration');
			const parentRow = titleElement.closest('[role="button"]');

			fireEvent.keyDown(parentRow!, { key: 'Enter' });
			expect(mockSetDisableGpuAcceleration).toHaveBeenCalledWith(true);
		});

		it('should toggle confetti on Space key', async () => {
			render(<GeneralTab theme={mockTheme} isOpen={true} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});

			const titleElement = screen.getByText('Disable confetti animations');
			const parentRow = titleElement.closest('[role="button"]');

			fireEvent.keyDown(parentRow!, { key: ' ' });
			expect(mockSetDisableConfetti).toHaveBeenCalledWith(true);
		});
	});
});

/**
 * Tests for useAppInitialization hook (Phase 2G)
 *
 * Covers: splash screen, GitHub CLI check, Windows warning, gist URLs,
 * beta updates sync, update check, leaderboard sync, SpecKit/OpenSpec loading,
 * SSH configs, stats DB check, notification sync, playground debug, saveFileGistUrl
 */

import { createElement, StrictMode } from 'react';
import { useOnboardingSeriesStore } from '../../../renderer/stores/onboardingSeriesStore';
import { useModalStore, type ModalId } from '../../../renderer/stores/modalStore';
import { renderHook, act } from '@testing-library/react';
import { useAppInitialization } from '../../../renderer/hooks/ui/useAppInitialization';

// ============================================================================
// Mock stores
// ============================================================================

const mockSettingsState: Record<string, unknown> = {
	settingsLoaded: false,
	suppressWindowsWarning: false,
	typographyPromptSeen: false,
	themePromptSeen: false,
	updatesPromptSeen: false,
	agentPowersPromptSeen: false,
	activeThemeId: 'dracula',
	enableBetaUpdates: false,
	checkForUpdatesOnStartup: false,
	leaderboardRegistration: null,
	toastDuration: 5000,
	audioFeedbackEnabled: false,
	audioFeedbackCommand: '',
	osNotificationsEnabled: false,
	idleNotificationEnabled: false,
	idleNotificationCommand: '',
	speckitEnabled: true,
	openspecEnabled: true,
	bmadEnabled: true,
	autoRunStats: {
		cumulativeTimeMs: 0,
		totalRuns: 0,
		currentBadgeLevel: 0,
		longestRunMs: 0,
		longestRunTimestamp: 0,
		lastBadgeUnlockLevel: 0,
		lastAcknowledgedBadgeLevel: 0,
	},
	setAutoRunStats: vi.fn(),
};

vi.mock('../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(
		(selector: (s: Record<string, unknown>) => unknown) => selector(mockSettingsState),
		{
			getState: () => mockSettingsState,
			setState: vi.fn(),
			subscribe: vi.fn(() => vi.fn()),
		}
	),
}));

const mockSessionState: Record<string, unknown> = {
	sessionsLoaded: false,
	initialFileTreeReady: false,
	// The first-run series reads this to tell a fresh install from an upgrade.
	sessions: [],
};

vi.mock('../../../renderer/stores/sessionStore', () => ({
	useSessionStore: Object.assign(
		(selector: (s: Record<string, unknown>) => unknown) => selector(mockSessionState),
		{
			getState: () => mockSessionState,
			setState: vi.fn(),
			subscribe: vi.fn(() => vi.fn()),
		}
	),
}));

const mockWizardState = { isOpen: false };
vi.mock('../../../renderer/components/Wizard/WizardContext', () => ({
	useWizard: () => ({ state: mockWizardState }),
}));

const mockSetWindowsWarningModalOpen = vi.fn();
const mockSetUpdateCheckModalOpen = vi.fn();
const mockSetPlaygroundOpen = vi.fn();

vi.mock('../../../renderer/stores/modalStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/modalStore')>()),
	getModalActions: () => ({
		setWindowsWarningModalOpen: mockSetWindowsWarningModalOpen,
		setUpdateCheckModalOpen: mockSetUpdateCheckModalOpen,
		setPlaygroundOpen: mockSetPlaygroundOpen,
	}),
}));

const mockSetFileGistUrls = vi.fn();
const mockTabStoreState: Record<string, unknown> = {
	fileGistUrls: {},
	setFileGistUrls: mockSetFileGistUrls,
};

vi.mock('../../../renderer/stores/tabStore', () => ({
	useTabStore: Object.assign(
		(selector: (s: Record<string, unknown>) => unknown) => selector(mockTabStoreState),
		{
			getState: () => mockTabStoreState,
			setState: vi.fn(),
			subscribe: vi.fn(() => vi.fn()),
		}
	),
}));

const mockSetDefaultDuration = vi.fn();
const mockSetAudioFeedback = vi.fn();
const mockSetOsNotifications = vi.fn();
const mockSetIdleNotification = vi.fn();

vi.mock('../../../renderer/stores/notificationStore', () => ({
	useNotificationStore: Object.assign(vi.fn(), {
		getState: () => ({
			setDefaultDuration: mockSetDefaultDuration,
			setAudioFeedback: mockSetAudioFeedback,
			setOsNotifications: mockSetOsNotifications,
			setIdleNotification: mockSetIdleNotification,
			setHistoryEnabled: vi.fn(),
		}),
		setState: vi.fn(),
		subscribe: vi.fn(() => vi.fn()),
	}),
	notifyToast: vi.fn(),
}));

// ============================================================================
// Mock services
// ============================================================================

const mockSpeckitCommands = [
	{ name: 'speckit-cmd-1', prompt: 'test prompt 1', description: 'desc 1' },
];
const mockOpenspecCommands = [
	{ name: 'openspec-cmd-1', prompt: 'test prompt 2', description: 'desc 2' },
];

vi.mock('../../../renderer/services/speckit', () => ({
	getSpeckitCommands: vi.fn(() => Promise.resolve(mockSpeckitCommands)),
}));

const mockFlushOutbox = vi.fn(() => Promise.resolve({ sent: 0, pending: 0 }));
const mockRecoverUncommitted = vi.fn(() => Promise.resolve(0));
const mockReportDrift = vi.fn(() => Promise.resolve());

vi.mock('../../../renderer/services/leaderboard', () => ({
	flushLeaderboardOutbox: (...args: unknown[]) => mockFlushOutbox(...(args as [])),
	recoverUncommittedAutoRunCredit: (...args: unknown[]) => mockRecoverUncommitted(...(args as [])),
	reportLeaderboardDrift: (...args: unknown[]) => mockReportDrift(...(args as [])),
}));

// No WindowProvider in these tests; the hook treats that as the main window.
let mockIsLifecycleOwner = true;
vi.mock('../../../renderer/contexts/WindowContext', () => ({
	useWindowContextOptional: () => null,
	useIsLifecycleOwner: () => mockIsLifecycleOwner,
}));

vi.mock('../../../renderer/services/openspec', () => ({
	getOpenSpecCommands: vi.fn(() => Promise.resolve(mockOpenspecCommands)),
}));

// ============================================================================
// Mock components
// ============================================================================

const mockExposeWindowsWarningModalDebug = vi.fn();
vi.mock('../../../renderer/components/WindowsWarningModal', () => ({
	exposeWindowsWarningModalDebug: (...args: unknown[]) =>
		mockExposeWindowsWarningModalDebug(...args),
}));

const mockExposeOnboardingSeriesDebug = vi.fn();
const mockStartOnboardingSeries = vi.fn();
vi.mock('../../../renderer/stores/onboardingSeriesStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/onboardingSeriesStore')>()),
	exposeOnboardingSeriesDebug: (...args: unknown[]) => mockExposeOnboardingSeriesDebug(...args),
	startOnboardingSeries: (...args: unknown[]) => mockStartOnboardingSeries(...args),
}));

// ============================================================================
// Mock window.maestro
// ============================================================================

const mockCheckGhCli = vi.fn();
const mockGetStatus = vi.fn();
const mockSettingsGet = vi.fn();
const mockSettingsSet = vi.fn();
const mockSetAllowPrerelease = vi.fn();
const mockUpdatesCheck = vi.fn();
const mockUpdatesCheckin = vi.fn();
const mockLeaderboardSync = vi.fn();
const mockGetSshConfigs = vi.fn();
const mockGetInitializationResult = vi.fn();
const mockClearInitializationResult = vi.fn();

beforeAll(() => {
	(window as any).maestro = {
		git: { checkGhCli: mockCheckGhCli },
		power: { getStatus: mockGetStatus },
		settings: { get: mockSettingsGet, set: mockSettingsSet },
		updates: {
			setAllowPrerelease: mockSetAllowPrerelease,
			check: mockUpdatesCheck,
			checkin: mockUpdatesCheckin,
		},
		leaderboard: { sync: mockLeaderboardSync },
		sshRemote: { getConfigs: mockGetSshConfigs },
		stats: {
			getInitializationResult: mockGetInitializationResult,
			clearInitializationResult: mockClearInitializationResult,
		},
	};
	(window as any).__hideSplash = vi.fn();
	(window as any).__updateSplash = vi.fn();
});

// ============================================================================
// Helpers
// ============================================================================

function resetStores() {
	useOnboardingSeriesStore.getState().stop();
	useModalStore.setState({ modals: new Map() });
	mockWizardState.isOpen = false;
	mockSettingsState.didYouKnowEnabled = true;
	mockSettingsState.settingsLoaded = false;
	mockSettingsState.suppressWindowsWarning = false;
	mockSettingsState.enableBetaUpdates = false;
	mockSettingsState.checkForUpdatesOnStartup = false;
	mockSettingsState.leaderboardRegistration = null;
	mockSettingsState.toastDuration = 5000;
	mockSettingsState.audioFeedbackEnabled = false;
	mockSettingsState.audioFeedbackCommand = '';
	mockSettingsState.osNotificationsEnabled = false;
	mockSettingsState.idleNotificationEnabled = false;
	mockSettingsState.idleNotificationCommand = '';
	mockSettingsState.speckitEnabled = true;
	mockSettingsState.openspecEnabled = true;
	mockSettingsState.bmadEnabled = true;
	mockSettingsState.autoRunStats = {
		cumulativeTimeMs: 0,
		totalRuns: 0,
		currentBadgeLevel: 0,
		longestRunMs: 0,
		longestRunTimestamp: 0,
		lastBadgeUnlockLevel: 0,
		lastAcknowledgedBadgeLevel: 0,
	};

	mockSettingsState.typographyPromptSeen = false;
	mockSettingsState.themePromptSeen = false;
	mockSettingsState.updatesPromptSeen = false;
	mockSettingsState.agentPowersPromptSeen = false;
	mockSettingsState.activeThemeId = 'dracula';
	mockSessionState.sessionsLoaded = false;
	mockSessionState.initialFileTreeReady = false;
	mockSessionState.sessions = [];
	mockTabStoreState.fileGistUrls = {};
}

function flushPromises() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
	resetStores();
	mockIsLifecycleOwner = true;
	mockCheckGhCli.mockResolvedValue({ installed: false, authenticated: false });
	mockGetStatus.mockResolvedValue({ platform: 'darwin' });
	mockSettingsGet.mockResolvedValue(null);
	mockUpdatesCheck.mockResolvedValue({ updateAvailable: false });
	mockLeaderboardSync.mockResolvedValue({ success: false });
	mockGetSshConfigs.mockResolvedValue({ success: false, configs: [] });
	mockGetInitializationResult.mockResolvedValue(null);
});

afterEach(() => {
	vi.useRealTimers();
});

// ============================================================================
// Tests
// ============================================================================

describe('useAppInitialization', () => {
	// --- Return values ---
	describe('initial return values', () => {
		it('should return default values on mount', () => {
			const { result } = renderHook(() => useAppInitialization());

			expect(result.current.ghCliAvailable).toBe(false);
			expect(result.current.sshRemoteConfigs).toEqual([]);
			expect(result.current.speckitCommands).toEqual([]);
			expect(result.current.openspecCommands).toEqual([]);
			expect(typeof result.current.saveFileGistUrl).toBe('function');
		});
	});

	// --- Splash screen ---
	describe('splash screen coordination', () => {
		it('should not call __hideSplash when settings are not loaded', () => {
			mockSettingsState.settingsLoaded = false;
			mockSessionState.sessionsLoaded = true;
			renderHook(() => useAppInitialization());

			expect((window as any).__hideSplash).not.toHaveBeenCalled();
		});

		it('should call __updateSplash with progress when only sessions loaded', () => {
			mockSettingsState.settingsLoaded = false;
			mockSessionState.sessionsLoaded = true;
			renderHook(() => useAppInitialization());

			expect((window as any).__updateSplash).toHaveBeenCalledWith(60, 'Warming up the ensemble...');
			expect((window as any).__hideSplash).not.toHaveBeenCalled();
		});

		it('should call __updateSplash with progress when only settings loaded', () => {
			mockSettingsState.settingsLoaded = true;
			mockSessionState.sessionsLoaded = false;
			renderHook(() => useAppInitialization());

			expect((window as any).__updateSplash).toHaveBeenCalledWith(60, 'Warming up the ensemble...');
			expect((window as any).__hideSplash).not.toHaveBeenCalled();
		});

		it('should show file tree loading progress when sessions loaded but file tree not ready', () => {
			mockSettingsState.settingsLoaded = true;
			mockSessionState.sessionsLoaded = true;
			mockSessionState.initialFileTreeReady = false;
			renderHook(() => useAppInitialization());

			expect((window as any).__updateSplash).toHaveBeenCalledWith(80, 'Indexing the score...');
			expect((window as any).__hideSplash).not.toHaveBeenCalled();
		});

		it('should call __hideSplash after rAF + delay when all three gates pass', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSessionState.sessionsLoaded = true;
			mockSessionState.initialFileTreeReady = true;
			renderHook(() => useAppInitialization());

			// Should update to 90% first
			expect((window as any).__updateSplash).toHaveBeenCalledWith(90, 'The concertmaster rises...');

			// __hideSplash not called yet (waiting for rAF + timeout)
			expect((window as any).__hideSplash).not.toHaveBeenCalled();

			// Advance time to flush double rAF (fake timers mock requestAnimationFrame)
			// Each rAF fires at ~16ms intervals, so 50ms covers the double rAF
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			// Should update to 95%
			expect((window as any).__updateSplash).toHaveBeenCalledWith(
				95,
				'Maestro takes the podium...'
			);

			// Advance past the 150ms delay
			await act(async () => {
				await vi.advanceTimersByTimeAsync(200);
			});

			expect((window as any).__hideSplash).toHaveBeenCalledTimes(1);
		});
	});

	// --- GitHub CLI ---
	describe('GitHub CLI availability check', () => {
		it('should set ghCliAvailable to true when installed and authenticated', async () => {
			mockCheckGhCli.mockResolvedValue({ installed: true, authenticated: true });
			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.ghCliAvailable).toBe(true);
		});

		it('should set ghCliAvailable to false when not installed', async () => {
			mockCheckGhCli.mockResolvedValue({ installed: false, authenticated: false });
			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.ghCliAvailable).toBe(false);
		});

		it('should set ghCliAvailable to false when installed but not authenticated', async () => {
			mockCheckGhCli.mockResolvedValue({ installed: true, authenticated: false });
			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.ghCliAvailable).toBe(false);
		});

		it('should handle checkGhCli error gracefully', async () => {
			mockCheckGhCli.mockRejectedValue(new Error('failed'));
			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.ghCliAvailable).toBe(false);
		});
	});

	describe('Did You Know launch tip', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSessionState.sessionsLoaded = true;
			mockSessionState.initialFileTreeReady = true;
		});

		it.each([false, true])('does not replace or reopen a manual tip (closed=%s)', async (close) => {
			renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(600));
			act(() => {
				useModalStore.getState().openModal('didYouKnow', { startTipId: 'auto-run' });
				if (close) useModalStore.getState().closeModal('didYouKnow');
			});
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(!close);
			if (!close)
				expect(useModalStore.getState().getData('didYouKnow')).toEqual({ startTipId: 'auto-run' });
		});

		it('does not auto-open in secondary windows or web desktop clients', async () => {
			mockIsLifecycleOwner = false;
			renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
		});

		it('opens after 1200ms and only once, including StrictMode effect replay', async () => {
			renderHook(() => useAppInitialization(), {
				wrapper: ({ children }) => createElement(StrictMode, null, children),
			});
			await act(() => vi.advanceTimersByTimeAsync(1199));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			await act(() => vi.advanceTimersByTimeAsync(1));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
			// Launch leaves startTipId unset so the card uses the normal tip rotation.
			expect(useModalStore.getState().getData('didYouKnow')).toBeUndefined();
			act(() => {
				useModalStore.getState().closeModal('didYouKnow');
				useModalStore.getState().openModal('tour');
			});
			act(() => useModalStore.getState().closeModal('tour'));
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
		});

		it.each([
			[mockSettingsState, 'settingsLoaded'],
			[mockSessionState, 'sessionsLoaded'],
			[mockSessionState, 'initialFileTreeReady'],
			[mockSettingsState, 'didYouKnowEnabled'],
		] as const)('waits for %s.%s', async (store, key) => {
			store[key] = false;
			const { rerender } = renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			store[key] = true;
			rerender();
			await act(() => vi.advanceTimersByTimeAsync(1200));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
		});

		it.each<ModalId>([
			'wizardResume',
			'windowsWarning',
			'tour',
			'quitConfirm',
			'agentError',
			'reauth',
			'updateCheck',
		])('defers while %s is open, including interruptions during the delay', async (id) => {
			useModalStore.getState().openModal(id);
			renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			act(() => useModalStore.getState().closeModal(id));
			await act(() => vi.advanceTimersByTimeAsync(600));
			act(() => useModalStore.getState().openModal(id));
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			act(() => useModalStore.getState().closeModal(id));
			await act(() => vi.advanceTimersByTimeAsync(1200));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
		});

		it('waits for the entire onboarding series and restarts an interrupted delay', async () => {
			renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(600));
			act(() =>
				useOnboardingSeriesStore.getState().start({
					audience: 'returning',
					queue: ['typography', 'theme', 'updates', 'agentPowers'],
				})
			);
			for (let step = 0; step < 4; step++) {
				await act(() => vi.advanceTimersByTimeAsync(2000));
				expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
				act(() => useOnboardingSeriesStore.getState().advance());
			}
			await act(() => vi.advanceTimersByTimeAsync(1199));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			await act(() => vi.advanceTimersByTimeAsync(1));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
		});

		it('waits for the wizard to close', async () => {
			mockWizardState.isOpen = true;
			const { rerender } = renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			mockWizardState.isOpen = false;
			rerender();
			await act(() => vi.advanceTimersByTimeAsync(1200));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
		});

		it('cancels on unmount and allows a fresh window instance to show a tip', async () => {
			const { unmount } = renderHook(() => useAppInitialization());
			unmount();
			await act(() => vi.advanceTimersByTimeAsync(2000));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
			renderHook(() => useAppInitialization());
			await act(() => vi.advanceTimersByTimeAsync(1200));
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
		});
	});

	// --- Windows warning modal ---
	describe('Windows warning modal', () => {
		it('should expose debug function for Windows warning modal', () => {
			renderHook(() => useAppInitialization());

			expect(mockExposeWindowsWarningModalDebug).toHaveBeenCalledWith(
				mockSetWindowsWarningModalOpen
			);
		});

		it('should not show Windows warning when settings not loaded', async () => {
			mockSettingsState.settingsLoaded = false;
			mockGetStatus.mockResolvedValue({ platform: 'win32' });
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetWindowsWarningModalOpen).not.toHaveBeenCalledWith(true);
		});

		it('should not show Windows warning when suppressed', async () => {
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.suppressWindowsWarning = true;
			mockGetStatus.mockResolvedValue({ platform: 'win32' });
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetWindowsWarningModalOpen).not.toHaveBeenCalledWith(true);
		});

		it('should show Windows warning on Windows platform', async () => {
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.suppressWindowsWarning = false;
			mockGetStatus.mockResolvedValue({ platform: 'win32' });
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetWindowsWarningModalOpen).toHaveBeenCalledWith(true);
		});

		it('should not show Windows warning on non-Windows platform', async () => {
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.suppressWindowsWarning = false;
			mockGetStatus.mockResolvedValue({ platform: 'darwin' });
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetWindowsWarningModalOpen).not.toHaveBeenCalledWith(true);
		});

		it('should handle platform detection error gracefully', async () => {
			mockSettingsState.settingsLoaded = true;
			mockGetStatus.mockRejectedValue(new Error('platform error'));
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetWindowsWarningModalOpen).not.toHaveBeenCalledWith(true);
		});
	});

	// --- First-run modal series ---
	describe('first-run series', () => {
		function loaded() {
			mockSettingsState.settingsLoaded = true;
			mockSessionState.sessionsLoaded = true;
		}

		it('exposes the debug entry point', () => {
			renderHook(() => useAppInitialization());

			expect(mockExposeOnboardingSeriesDebug).toHaveBeenCalled();
		});

		it('starts the series once settings and sessions have loaded', () => {
			loaded();
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).toHaveBeenCalledTimes(1);
		});

		it('waits for sessions, since that is what tells a returning user apart', () => {
			mockSettingsState.settingsLoaded = true;
			mockSessionState.sessionsLoaded = false;
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).not.toHaveBeenCalled();
		});

		it('waits for settings, so a default flag cannot be mistaken for an answer', () => {
			mockSettingsState.settingsLoaded = false;
			mockSessionState.sessionsLoaded = true;
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).not.toHaveBeenCalled();
		});

		it('passes every seen flag, so each step can be gated on its own', () => {
			// One flag for the whole series would stop a later step from ever
			// reaching users who answered the earlier ones.
			loaded();
			mockSettingsState.typographyPromptSeen = true;
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).toHaveBeenCalledWith(
				expect.objectContaining({
					seen: { typography: true, theme: false, updates: false, agentPowers: false },
				})
			);
		});

		it('reports a fresh install as a new user', () => {
			loaded();
			mockSessionState.sessions = [];
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).toHaveBeenCalledWith(
				expect.objectContaining({ audience: 'new' })
			);
		});

		it('reports an install that already has agents as returning', () => {
			loaded();
			mockSessionState.sessions = [{ id: 'a' }];
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).toHaveBeenCalledWith(
				expect.objectContaining({ audience: 'returning' })
			);
		});

		it('passes the active theme, which gates the theme step', () => {
			loaded();
			mockSettingsState.activeThemeId = 'nord';
			renderHook(() => useAppInitialization());

			expect(mockStartOnboardingSeries).toHaveBeenCalledWith(
				expect.objectContaining({ activeThemeId: 'nord' })
			);
		});

		it('starts at most once per mount', () => {
			// The flag writes come back through the store as state changes, and
			// the series must not restart on the re-render that follows.
			loaded();
			const { rerender } = renderHook(() => useAppInitialization());
			rerender();
			rerender();

			expect(mockStartOnboardingSeries).toHaveBeenCalledTimes(1);
		});
	});

	// --- File gist URLs ---
	describe('file gist URL loading', () => {
		it('should load file gist URLs from settings on mount', async () => {
			const savedUrls = { 'file.ts': { url: 'https://gist.github.com/123', id: '123' } };
			mockSettingsGet.mockResolvedValue(savedUrls);
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSettingsGet).toHaveBeenCalledWith('fileGistUrls');
			expect(mockSetFileGistUrls).toHaveBeenCalledWith(savedUrls);
		});

		it('should not set gist URLs if settings returns null', async () => {
			mockSettingsGet.mockResolvedValue(null);
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetFileGistUrls).not.toHaveBeenCalled();
		});

		it('should handle gist URL loading error gracefully', async () => {
			mockSettingsGet.mockRejectedValue(new Error('load error'));
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetFileGistUrls).not.toHaveBeenCalled();
		});
	});

	// --- saveFileGistUrl ---
	describe('saveFileGistUrl', () => {
		it('should update tab store and persist to settings', () => {
			mockTabStoreState.fileGistUrls = { 'existing.ts': { url: 'https://old', id: 'old' } };
			const { result } = renderHook(() => useAppInitialization());
			const gistInfo = { url: 'https://gist.github.com/456', id: '456' };

			act(() => {
				result.current.saveFileGistUrl('new.ts', gistInfo as any);
			});

			expect(mockSetFileGistUrls).toHaveBeenCalledWith({
				'existing.ts': { url: 'https://old', id: 'old' },
				'new.ts': gistInfo,
			});
			expect(mockSettingsSet).toHaveBeenCalledWith('fileGistUrls', {
				'existing.ts': { url: 'https://old', id: 'old' },
				'new.ts': gistInfo,
			});
		});
	});

	// --- Beta updates sync ---
	describe('beta updates sync', () => {
		it('should sync beta updates setting when settings loaded', () => {
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.enableBetaUpdates = true;
			renderHook(() => useAppInitialization());

			expect(mockSetAllowPrerelease).toHaveBeenCalledWith(true);
		});

		it('should not sync beta updates when settings not loaded', () => {
			mockSettingsState.settingsLoaded = false;
			mockSettingsState.enableBetaUpdates = true;
			renderHook(() => useAppInitialization());

			expect(mockSetAllowPrerelease).not.toHaveBeenCalled();
		});
	});

	// --- Update check on startup ---
	describe('update check on startup', () => {
		it('should check for updates when enabled and settings loaded', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.checkForUpdatesOnStartup = true;
			mockUpdatesCheck.mockResolvedValue({ updateAvailable: true });

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(2500);
			});

			expect(mockUpdatesCheck).toHaveBeenCalled();
			expect(mockSetUpdateCheckModalOpen).toHaveBeenCalledWith(true);
		});

		it('should not check for updates when disabled', () => {
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.checkForUpdatesOnStartup = false;
			renderHook(() => useAppInitialization());

			expect(mockUpdatesCheck).not.toHaveBeenCalled();
		});

		it('should not open modal when no update available', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.checkForUpdatesOnStartup = true;
			mockUpdatesCheck.mockResolvedValue({ updateAvailable: false });

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(2500);
			});

			expect(mockSetUpdateCheckModalOpen).not.toHaveBeenCalled();
		});

		it('should handle update check error gracefully', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.checkForUpdatesOnStartup = true;
			mockUpdatesCheck.mockRejectedValue(new Error('check failed'));

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(2500);
			});

			expect(mockSetUpdateCheckModalOpen).not.toHaveBeenCalled();
		});

		it('should re-check daily for long-running sessions', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.checkForUpdatesOnStartup = true;
			mockUpdatesCheck.mockResolvedValue({ updateAvailable: false });

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(2500);
			});
			expect(mockUpdatesCheck).toHaveBeenCalledTimes(1);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
			});
			expect(mockUpdatesCheck).toHaveBeenCalledTimes(2);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
			});
			expect(mockUpdatesCheck).toHaveBeenCalledTimes(3);
		});

		it('should clear daily interval on unmount', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.checkForUpdatesOnStartup = true;
			mockUpdatesCheck.mockResolvedValue({ updateAvailable: false });

			const { unmount } = renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(2500);
			});
			expect(mockUpdatesCheck).toHaveBeenCalledTimes(1);

			unmount();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
			});
			expect(mockUpdatesCheck).toHaveBeenCalledTimes(1);
		});
	});

	// --- Leaderboard startup sync ---
	describe('leaderboard startup sync', () => {
		it('should sync stats from server when registered', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = {
				authToken: 'token123',
				email: 'user@example.com',
			};
			mockSettingsState.autoRunStats = {
				cumulativeTimeMs: 100,
				totalRuns: 1,
				currentBadgeLevel: 0,
				longestRunMs: 50,
				longestRunTimestamp: 0,
				lastBadgeUnlockLevel: 0,
				lastAcknowledgedBadgeLevel: 0,
			};
			mockLeaderboardSync.mockResolvedValue({
				success: true,
				found: true,
				data: {
					cumulativeTimeMs: 500,
					totalRuns: 5,
					badgeLevel: 2,
					longestRunMs: 200,
					longestRunDate: '2024-01-01',
				},
			});

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			expect(mockLeaderboardSync).toHaveBeenCalledWith({
				email: 'user@example.com',
				authToken: 'token123',
			});
			expect(mockSettingsState.setAutoRunStats).toHaveBeenCalled();
		});

		// A web-desktop client reads as the main window too, and shares the same
		// leaderboard outbox; a second flush would submit every queued delta twice.
		it('should not sync or flush outside the lifecycle owner', async () => {
			vi.useFakeTimers();
			mockIsLifecycleOwner = false;
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = {
				authToken: 'token123',
				email: 'user@example.com',
			};

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			expect(mockFlushOutbox).not.toHaveBeenCalled();
			expect(mockLeaderboardSync).not.toHaveBeenCalled();
		});

		it('should not sync when no auth token', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = { email: 'user@example.com' };

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			expect(mockLeaderboardSync).not.toHaveBeenCalled();
		});

		it('should report drift instead of silently skipping when server is behind local', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = {
				authToken: 'token123',
				email: 'user@example.com',
			};
			mockSettingsState.autoRunStats = {
				cumulativeTimeMs: 3_693_225_045,
				totalRuns: 10,
				currentBadgeLevel: 3,
				longestRunMs: 500,
				longestRunTimestamp: 0,
				lastBadgeUnlockLevel: 3,
				lastAcknowledgedBadgeLevel: 3,
			};
			mockLeaderboardSync.mockResolvedValue({
				success: true,
				found: true,
				data: { cumulativeTimeMs: 3_555_745_597, totalRuns: 9, badgeLevel: 3 },
			});

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			// Everything owed ships before the comparison, so the gap is real drift.
			expect(mockRecoverUncommitted).toHaveBeenCalled();
			expect(mockFlushOutbox).toHaveBeenCalled();
			expect(mockReportDrift).toHaveBeenCalledWith(3_693_225_045, 3_555_745_597);
			// Never overwrite the user's local total behind their back.
			expect(mockSettingsState.setAutoRunStats).not.toHaveBeenCalled();
		});

		it('should not report drift when the server is ahead', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = {
				authToken: 'token123',
				email: 'user@example.com',
			};
			mockSettingsState.autoRunStats = {
				cumulativeTimeMs: 100,
				totalRuns: 1,
				currentBadgeLevel: 0,
				longestRunMs: 50,
				longestRunTimestamp: 0,
				lastBadgeUnlockLevel: 0,
				lastAcknowledgedBadgeLevel: 0,
			};
			mockLeaderboardSync.mockResolvedValue({
				success: true,
				found: true,
				data: { cumulativeTimeMs: 500, totalRuns: 5, badgeLevel: 2 },
			});

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			expect(mockReportDrift).not.toHaveBeenCalled();
			expect(mockSettingsState.setAutoRunStats).toHaveBeenCalled();
		});

		it('should not update when server stats are lower', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = {
				authToken: 'token123',
				email: 'user@example.com',
			};
			mockSettingsState.autoRunStats = {
				cumulativeTimeMs: 1000,
				totalRuns: 10,
				currentBadgeLevel: 3,
				longestRunMs: 500,
				longestRunTimestamp: 0,
				lastBadgeUnlockLevel: 3,
				lastAcknowledgedBadgeLevel: 3,
			};
			mockLeaderboardSync.mockResolvedValue({
				success: true,
				found: true,
				data: {
					cumulativeTimeMs: 500,
					totalRuns: 5,
					badgeLevel: 2,
				},
			});

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			expect(mockSettingsState.setAutoRunStats).not.toHaveBeenCalled();
		});

		it('should handle sync failure gracefully', async () => {
			vi.useFakeTimers();
			mockSettingsState.settingsLoaded = true;
			mockSettingsState.leaderboardRegistration = {
				authToken: 'token123',
				email: 'user@example.com',
			};
			mockLeaderboardSync.mockRejectedValue(new Error('sync failed'));

			renderHook(() => useAppInitialization());

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3500);
			});

			// Should not throw
			expect(mockSettingsState.setAutoRunStats).not.toHaveBeenCalled();
		});
	});

	// --- SpecKit commands ---
	describe('SpecKit commands loading', () => {
		it('should load SpecKit commands on mount', async () => {
			mockSettingsState.settingsLoaded = true;
			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.speckitCommands).toEqual(mockSpeckitCommands);
		});

		it('should handle SpecKit loading error gracefully', async () => {
			mockSettingsState.settingsLoaded = true;
			const { getSpeckitCommands } = await import('../../../renderer/services/speckit');
			(getSpeckitCommands as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
				new Error('load failed')
			);

			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.speckitCommands).toEqual([]);
		});
	});

	// --- OpenSpec commands ---
	describe('OpenSpec commands loading', () => {
		it('should load OpenSpec commands on mount', async () => {
			mockSettingsState.settingsLoaded = true;
			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.openspecCommands).toEqual(mockOpenspecCommands);
		});

		it('should handle OpenSpec loading error gracefully', async () => {
			mockSettingsState.settingsLoaded = true;
			const { getOpenSpecCommands } = await import('../../../renderer/services/openspec');
			(getOpenSpecCommands as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
				new Error('load failed')
			);

			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.openspecCommands).toEqual([]);
		});
	});

	// --- SSH remote configs ---
	describe('SSH remote configs loading', () => {
		it('should load SSH configs on mount', async () => {
			const configs = [
				{ id: 'remote-1', name: 'My Server' },
				{ id: 'remote-2', name: 'Dev Box' },
			];
			mockGetSshConfigs.mockResolvedValue({ success: true, configs });

			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.sshRemoteConfigs).toEqual(configs);
		});

		it('should handle SSH config loading failure', async () => {
			mockGetSshConfigs.mockResolvedValue({ success: false, configs: [] });

			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.sshRemoteConfigs).toEqual([]);
		});

		it('should handle SSH config loading error', async () => {
			mockGetSshConfigs.mockRejectedValue(new Error('SSH error'));

			const { result } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(result.current.sshRemoteConfigs).toEqual([]);
		});
	});

	// --- Stats DB corruption check ---
	describe('stats DB corruption check', () => {
		it('should show toast when stats DB has corruption message', async () => {
			const { notifyToast: mockNotifyToast } =
				await import('../../../renderer/stores/notificationStore');
			mockGetInitializationResult.mockResolvedValue({
				userMessage: 'Database was reset due to corruption',
			});

			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockNotifyToast).toHaveBeenCalledWith({
				color: 'yellow',
				title: 'Usage Statistics Reset',
				message: 'Database was reset due to corruption',
				dismissible: true,
			});
			expect(mockClearInitializationResult).toHaveBeenCalled();
		});

		it('leaves the notice to the lifecycle owner so it is shown once', async () => {
			const { notifyToast: mockNotifyToast } =
				await import('../../../renderer/stores/notificationStore');
			mockIsLifecycleOwner = false;
			mockGetInitializationResult.mockResolvedValue({
				userMessage: 'Database was reset due to corruption',
			});

			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockGetInitializationResult).not.toHaveBeenCalled();
			expect(mockNotifyToast).not.toHaveBeenCalled();
			expect(mockClearInitializationResult).not.toHaveBeenCalled();
		});

		it('should not show toast when no corruption', async () => {
			const { notifyToast: mockNotifyToast } =
				await import('../../../renderer/stores/notificationStore');
			mockGetInitializationResult.mockResolvedValue(null);

			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockNotifyToast).not.toHaveBeenCalled();
		});
	});

	// --- Notification settings sync ---
	describe('notification settings sync', () => {
		it('should sync toast duration to notification store', async () => {
			mockSettingsState.toastDuration = 8000;
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetDefaultDuration).toHaveBeenCalledWith(8000);
		});

		it('should sync audio feedback settings', async () => {
			mockSettingsState.audioFeedbackEnabled = true;
			mockSettingsState.audioFeedbackCommand = 'afplay /sound.wav';
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetAudioFeedback).toHaveBeenCalledWith(true, 'afplay /sound.wav');
		});

		it('should sync OS notifications setting', async () => {
			mockSettingsState.osNotificationsEnabled = true;
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetOsNotifications).toHaveBeenCalledWith(true);
		});

		it('should sync idle notification settings', async () => {
			mockSettingsState.idleNotificationEnabled = true;
			mockSettingsState.idleNotificationCommand = 'say Maestro is idle';
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(mockSetIdleNotification).toHaveBeenCalledWith(true, 'say Maestro is idle');
		});
	});

	// --- Playground debug function ---
	describe('playground debug function', () => {
		it('should expose playground() on window', async () => {
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(typeof (window as any).playground).toBe('function');
		});

		it('should open playground when called', async () => {
			renderHook(() => useAppInitialization());
			await act(flushPromises);

			(window as any).playground();

			expect(mockSetPlaygroundOpen).toHaveBeenCalledWith(true);
		});

		it('should clean up playground on unmount', async () => {
			const { unmount } = renderHook(() => useAppInitialization());
			await act(flushPromises);

			expect(typeof (window as any).playground).toBe('function');

			unmount();

			expect((window as any).playground).toBeUndefined();
		});
	});
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useAppInitialization } from '../../../../renderer/hooks/ui/useAppInitialization';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useOnboardingSeriesStore } from '../../../../renderer/stores/onboardingSeriesStore';
import { openRandomDidYouKnowTip } from '../../../../renderer/services/didYouKnow';
import { LAUNCH_TIP_MIN_HANDS_ON_MS } from '../../../../shared/didYouKnow';
import { createMockSession } from '../../../helpers/mockSession';

const mockRuntime = vi.hoisted(() => ({
	isWebDesktop: false,
	isMainWindow: true,
	isLifecycleOwner: true,
	wizardOpen: false,
}));

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => mockRuntime.isWebDesktop,
}));

vi.mock('../../../../renderer/contexts/WindowContext', () => ({
	useWindowContextOptional: () => ({ isMainWindow: mockRuntime.isMainWindow }),
	useIsLifecycleOwner: () => mockRuntime.isLifecycleOwner,
}));

vi.mock('../../../../renderer/components/Wizard/WizardContext', () => ({
	useWizard: () => ({ state: { isOpen: mockRuntime.wizardOpen } }),
}));

vi.mock('../../../../renderer/services/speckit', () => ({
	getSpeckitCommands: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../../renderer/services/openspec', () => ({
	getOpenSpecCommands: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../../renderer/services/bmad', () => ({
	getBmadCommands: vi.fn().mockResolvedValue([]),
}));

describe('useAppInitialization onboarding & DidYouKnow deferral', () => {
	const originalRic = window.requestIdleCallback;
	const originalCancelRic = window.cancelIdleCallback;
	const originalRaf = window.requestAnimationFrame;
	const originalCancelRaf = window.cancelAnimationFrame;

	let hideSplashMock: ReturnType<typeof vi.fn>;
	let updateSplashMock: ReturnType<typeof vi.fn>;
	let rafCallbacks: Map<number, FrameRequestCallback>;
	let nextRafId: number;
	let idleCallbacks: Map<number, { cb: IdleRequestCallback; options?: IdleRequestOptions }>;
	let nextIdleId: number;

	function flushRaf(): void {
		const entries = [...rafCallbacks.entries()];
		rafCallbacks.clear();
		for (const [, cb] of entries) {
			cb(performance.now());
		}
	}

	function flushIdle(): void {
		const entries = [...idleCallbacks.entries()];
		idleCallbacks.clear();
		for (const [, entry] of entries) {
			entry.cb({ didTimeout: false, timeRemaining: () => 50 });
		}
	}

	const ALL_ONBOARDING_SEEN = {
		typographyPromptSeen: true,
		themePromptSeen: true,
		updatesPromptSeen: true,
		agentPowersPromptSeen: true,
	};

	/** The state a launch loads: how many agents exist and the lifetime usage. */
	function loadUser({ agents, handsOnTimeMs }: { agents: number; handsOnTimeMs: number }): void {
		useSettingsStore.setState({ totalActiveTimeMs: handsOnTimeMs });
		useSessionStore.setState({
			sessions: Array.from({ length: agents }, (_, i) => createMockSession({ id: `agent-${i}` })),
		});
	}

	/** Run every launch gate to its end: splash, onboarding idle, tip delay, tip idle. */
	async function settleLaunch(): Promise<void> {
		await act(async () => {
			flushRaf();
		});
		await act(async () => {
			flushIdle();
		});
		await act(async () => {
			vi.advanceTimersByTime(1200);
		});
		await act(async () => {
			flushIdle();
		});
	}

	const isTipOpen = () => useModalStore.getState().isOpen('didYouKnow');

	beforeEach(() => {
		vi.useFakeTimers();
		mockRuntime.isWebDesktop = false;
		mockRuntime.isMainWindow = true;
		mockRuntime.isLifecycleOwner = true;
		mockRuntime.wizardOpen = false;

		hideSplashMock = vi.fn();
		updateSplashMock = vi.fn();
		window.__hideSplash = hideSplashMock;
		window.__updateSplash = updateSplashMock;

		rafCallbacks = new Map();
		nextRafId = 1;
		window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
			const id = nextRafId++;
			rafCallbacks.set(id, cb);
			return id;
		});
		window.cancelAnimationFrame = vi.fn((id: number) => {
			rafCallbacks.delete(id);
		});

		idleCallbacks = new Map();
		nextIdleId = 1;
		window.requestIdleCallback = vi.fn((cb: IdleRequestCallback, options?: IdleRequestOptions) => {
			const id = nextIdleId++;
			idleCallbacks.set(id, { cb, options });
			return id;
		});
		window.cancelIdleCallback = vi.fn((id: number) => {
			idleCallbacks.delete(id);
		});

		Object.assign(window.maestro, {
			git: { checkGhCli: vi.fn().mockResolvedValue({ installed: false, authenticated: false }) },
			power: { getStatus: vi.fn().mockResolvedValue({ platform: 'darwin' }) },
			settings: {
				get: vi.fn().mockResolvedValue(undefined),
				set: vi.fn().mockResolvedValue(undefined),
			},
			updates: {
				setAllowPrerelease: vi.fn(),
				checkin: vi.fn().mockResolvedValue(undefined),
				check: vi.fn().mockResolvedValue({ updateAvailable: false }),
			},
			sshRemote: { getConfigs: vi.fn().mockResolvedValue({ success: true, configs: [] }) },
			stats: {
				getInitializationResult: vi.fn().mockResolvedValue(null),
				clearInitializationResult: vi.fn().mockResolvedValue(undefined),
			},
		});

		useOnboardingSeriesStore.getState().stop();
		useModalStore.setState({ modals: new Map() });
		useSettingsStore.setState({
			settingsLoaded: true,
			suppressWindowsWarning: true,
			typographyPromptSeen: false,
			themePromptSeen: false,
			updatesPromptSeen: false,
			agentPowersPromptSeen: false,
			activeThemeId: 'dracula',
			didYouKnowEnabled: true,
			totalActiveTimeMs: 0,
			checkForUpdatesOnStartup: false,
			speckitEnabled: false,
			openspecEnabled: false,
			bmadEnabled: false,
		});
		useSessionStore.setState({
			sessionsLoaded: true,
			initialFileTreeReady: true,
			sessions: [],
		});
	});

	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		window.requestIdleCallback = originalRic;
		window.cancelIdleCallback = originalCancelRic;
		window.requestAnimationFrame = originalRaf;
		window.cancelAnimationFrame = originalCancelRaf;
		delete window.__hideSplash;
		delete window.__updateSplash;
		useOnboardingSeriesStore.getState().stop();
		useModalStore.setState({ modals: new Map() });
	});

	it('defers onboarding series until after splash dismissal and post-paint idle', () => {
		renderHook(() => useAppInitialization());

		// Before splash dismissal: onboarding must not start or even schedule yet.
		expect(hideSplashMock).not.toHaveBeenCalled();
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
		expect(idleCallbacks.size).toBe(0);

		// Dismiss splash via animation frame.
		act(() => {
			flushRaf();
		});
		expect(hideSplashMock).toHaveBeenCalledTimes(1);
		// Still not started synchronously right after splash dismissal; scheduled on idle with timeout 800.
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
		expect(idleCallbacks.size).toBe(1);
		expect([...idleCallbacks.values()][0].options).toEqual({ timeout: 800 });

		// Once idle fires, onboarding starts for a new empty-profile user.
		act(() => {
			flushIdle();
		});
		expect(useOnboardingSeriesStore.getState().audience).toBe('new');
		expect(useOnboardingSeriesStore.getState().queue.length).toBeGreaterThan(0);
	});

	it('falls back to a 250ms timer when requestIdleCallback is unavailable', () => {
		// @ts-expect-error simulating environment without requestIdleCallback
		window.requestIdleCallback = undefined;

		useSessionStore.setState({
			sessionsLoaded: true,
			initialFileTreeReady: true,
			sessions: [createMockSession({ id: 'existing-1' })],
		});

		renderHook(() => useAppInitialization());

		act(() => {
			flushRaf();
		});
		expect(hideSplashMock).toHaveBeenCalledTimes(1);
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);

		act(() => {
			vi.advanceTimersByTime(249);
		});
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);

		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(useOnboardingSeriesStore.getState().audience).toBe('returning');
		expect(useOnboardingSeriesStore.getState().queue.length).toBeGreaterThan(0);
	});

	it('skips onboarding on web-desktop and secondary windows', () => {
		mockRuntime.isWebDesktop = true;
		const { unmount } = renderHook(() => useAppInitialization());
		act(() => {
			flushRaf();
			flushIdle();
		});
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
		unmount();

		mockRuntime.isWebDesktop = false;
		mockRuntime.isMainWindow = false;
		renderHook(() => useAppInitialization());
		act(() => {
			flushRaf();
			flushIdle();
		});
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
	});

	it('gates DidYouKnow on splash dismissal, onboarding evaluation, delay, and idle', async () => {
		// Returning user with all onboarding steps already seen.
		useSettingsStore.setState(ALL_ONBOARDING_SEEN);
		loadUser({ agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS });

		renderHook(() => useAppInitialization());

		// Even if 2s passes while splash has not dismissed, DidYouKnow must not open.
		await act(async () => {
			vi.advanceTimersByTime(2000);
			await Promise.resolve();
		});
		// Note: the 32ms fallback timer dismissed splash, so onboarding scheduled on idle,
		// and DidYouKnow must wait until onboarding evaluation finishes.
		expect(hideSplashMock).toHaveBeenCalledTimes(1);
		expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);

		// Run onboarding idle evaluation (empty queue).
		await act(async () => {
			flushIdle();
		});
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
		expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);

		// Advance DidYouKnow 1200ms delay -> schedules idle callback.
		await act(async () => {
			vi.advanceTimersByTime(1200);
		});
		expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);

		// Run DidYouKnow idle callback -> opens modal.
		await act(async () => {
			flushIdle();
		});
		expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
	});

	it('keeps DidYouKnow blocked when a blocking modal is open', async () => {
		useSettingsStore.setState(ALL_ONBOARDING_SEEN);
		loadUser({ agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS });
		useModalStore.getState().openModal('tour');

		renderHook(() => useAppInitialization());

		await act(async () => {
			flushRaf();
			flushIdle();
			vi.advanceTimersByTime(2000);
			await Promise.resolve();
			flushIdle();
		});

		expect(useModalStore.getState().isOpen('didYouKnow')).toBe(false);
	});

	it.each([
		['no agents', { agents: 0, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS }, false],
		['too little usage', { agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS - 1 }, false],
		['agents and usage', { agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS }, true],
	])('opens the launch tip only for an established user: %s', async (_label, user, opens) => {
		useSettingsStore.setState(ALL_ONBOARDING_SEEN);
		loadUser(user);

		renderHook(() => useAppInitialization());
		await settleLaunch();

		expect(isTipOpen()).toBe(opens);
	});

	it('waits for the next launch when the user becomes eligible mid-session', async () => {
		useSettingsStore.setState(ALL_ONBOARDING_SEEN);
		loadUser({ agents: 0, handsOnTimeMs: 0 });

		const { unmount } = renderHook(() => useAppInitialization());
		// Eligible before the other launch gates clear, and again after.
		act(() => loadUser({ agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS }));
		await settleLaunch();
		act(() => loadUser({ agents: 2, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS * 2 }));
		await settleLaunch();
		expect(isTipOpen()).toBe(false);

		unmount();
		renderHook(() => useAppInitialization());
		await settleLaunch();
		expect(isTipOpen()).toBe(true);
	});

	it('decides eligibility only after both settings and agents have loaded', async () => {
		useSettingsStore.setState({ ...ALL_ONBOARDING_SEEN, settingsLoaded: false });
		useSessionStore.setState({ sessionsLoaded: false });

		renderHook(() => useAppInitialization());
		act(() => useSettingsStore.setState({ settingsLoaded: true }));
		act(() => {
			loadUser({ agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS });
			useSessionStore.setState({ sessionsLoaded: true });
		});
		await settleLaunch();

		expect(isTipOpen()).toBe(true);
	});

	it('shows a new user no tip in the launch that runs first-run onboarding', async () => {
		renderHook(() => useAppInitialization());
		await settleLaunch();
		expect(useOnboardingSeriesStore.getState().audience).toBe('new');

		// They finish onboarding, create an agent, and keep working.
		act(() => {
			useOnboardingSeriesStore.getState().stop();
			loadUser({ agents: 1, handsOnTimeMs: LAUNCH_TIP_MIN_HANDS_ON_MS });
		});
		await settleLaunch();

		expect(isTipOpen()).toBe(false);
	});

	it('still opens a tip by hand for a user who is not eligible for launch tips', async () => {
		useSettingsStore.setState(ALL_ONBOARDING_SEEN);

		renderHook(() => useAppInitialization());
		await settleLaunch();
		expect(isTipOpen()).toBe(false);

		act(() => openRandomDidYouKnowTip());
		expect(isTipOpen()).toBe(true);
	});
});

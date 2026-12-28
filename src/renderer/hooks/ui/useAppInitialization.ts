/**
 * useAppInitialization - extracted from App.tsx (Phase 2G)
 *
 * Owns one-time startup effects that run on mount or when settings load.
 * Reads from Zustand stores via selectors for React-driven effects.
 *
 * Effects:
 *   - Splash screen coordination (wait for settings + sessions)
 *   - GitHub CLI availability check
 *   - Windows warning modal for Windows users
 *   - Did You Know launch tip (held back until the user has agents and real usage)
 *   - First-run modal series (typography, theme, agent powers)
 *   - File gist URLs loading from settings
 *   - Beta updates setting sync
 *   - Update check on startup
 *   - Leaderboard stats sync from server
 *   - SpecKit + OpenSpec + BMAD command loading
 *   - SSH remote configs loading
 *   - Stats DB corruption check
 *   - Notification settings sync to notificationStore
 *   - Playground debug function exposure
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpecKitCommand, OpenSpecCommand, BmadCommand } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { useWizard } from '../../components/Wizard/WizardContext';
import { useTabStore } from '../../stores/tabStore';
import { loadThisComputerName } from '../../services/thisComputer';
import { useNotificationStore, notifyToast } from '../../stores/notificationStore';
import { getSpeckitCommands } from '../../services/speckit';
import { getOpenSpecCommands } from '../../services/openspec';
import { getBmadCommands } from '../../services/bmad';
import { captureException } from '../../utils/sentry';
import { exposeWindowsWarningModalDebug } from '../../components/windowsWarningDebug';
import type { GistInfo } from '../../components/GistPublishModal';
import {
	exposeOnboardingSeriesDebug,
	startOnboardingSeries,
	useOnboardingSeriesStore,
} from '../../stores/onboardingSeriesStore';
import {
	flushLeaderboardOutbox,
	recoverUncommittedAutoRunCredit,
	reportLeaderboardDrift,
} from '../../services/leaderboard';
import { getLiveSessionsSnapshot } from '../session/useLiveSessions';
import { useIsLifecycleOwner, useWindowContextOptional } from '../../contexts/WindowContext';
import { logger } from '../../utils/logger';
import { isWebDesktop } from '../../utils/runtimeContext';
import { downloadUpdateForAutoInstall } from '../../services/autoUpdate';
import { isLaunchTipEligible } from '../../../shared/didYouKnow';

// ============================================================================
// Return type
// ============================================================================

export interface AppInitializationReturn {
	/** Whether GitHub CLI is installed and authenticated */
	ghCliAvailable: boolean;
	/** SSH remote configurations for participant cards */
	sshRemoteConfigs: Array<{ id: string; name: string }>;
	/** Loaded SpecKit commands */
	speckitCommands: SpecKitCommand[];
	/** Loaded OpenSpec commands */
	openspecCommands: OpenSpecCommand[];
	/** Loaded BMAD commands */
	bmadCommands: BmadCommand[];
	/** Save a gist URL for a file path (persisted to settings) */
	saveFileGistUrl: (filePath: string, gistInfo: GistInfo) => void;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Schedule non-critical startup UI (onboarding series, launch tips) after the
 * shell has painted and the main thread has an idle window, falling back to a
 * short timer in environments without requestIdleCallback.
 */
function schedulePostPaintIdle(run: () => void): () => void {
	if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
		const id = window.requestIdleCallback(() => run(), { timeout: 800 });
		return () => {
			if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
				window.cancelIdleCallback(id);
			}
		};
	}
	const id = setTimeout(run, 250);
	return () => clearTimeout(id);
}

/**
 * Load a bundled methodology command set once settings have hydrated and the
 * bundle is enabled. On web-desktop, defer these 670KB+ prompt bundles off the
 * critical boot path so the active thread renders first without competing on
 * the shared WebSocket.
 */
function useDeferredSpecCommands<T>(
	settingsLoaded: boolean,
	enabled: boolean,
	loader: () => Promise<T[]>,
	onError: (error: unknown) => void
): T[] {
	const [commands, setCommands] = useState<T[]>([]);
	const loaderRef = useRef(loader);
	const onErrorRef = useRef(onError);
	loaderRef.current = loader;
	onErrorRef.current = onError;

	useEffect(() => {
		if (!settingsLoaded) return;
		if (!enabled) {
			setCommands([]);
			return;
		}
		let cancelled = false;
		const load = async () => {
			try {
				const loaded = await loaderRef.current();
				if (!cancelled) setCommands(loaded);
			} catch (error) {
				onErrorRef.current(error);
			}
		};
		if (isWebDesktop()) {
			const timer = setTimeout(() => void load(), 12_000);
			return () => {
				cancelled = true;
				clearTimeout(timer);
			};
		}
		void load();
		return () => {
			cancelled = true;
		};
	}, [settingsLoaded, enabled]);

	return commands;
}

// ============================================================================
// Hook
// ============================================================================

export function useAppInitialization(): AppInitializationReturn {
	// --- Store selectors ---
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	const initialFileTreeReady = useSessionStore((s) => s.initialFileTreeReady);
	const suppressWindowsWarning = useSettingsStore((s) => s.suppressWindowsWarning);
	const typographyPromptSeen = useSettingsStore((s) => s.typographyPromptSeen);
	const themePromptSeen = useSettingsStore((s) => s.themePromptSeen);
	const updatesPromptSeen = useSettingsStore((s) => s.updatesPromptSeen);
	const agentPowersPromptSeen = useSettingsStore((s) => s.agentPowersPromptSeen);
	const activeThemeId = useSettingsStore((s) => s.activeThemeId);
	// "Does this user already have agents" is the only signal that separates a
	// fresh install from one that predates these steps, and it needs no new
	// persisted state.
	const hasAnySession = useSessionStore((s) => s.sessions.length > 0);
	const enableBetaUpdates = useSettingsStore((s) => s.enableBetaUpdates);
	const checkForUpdatesOnStartup = useSettingsStore((s) => s.checkForUpdatesOnStartup);
	const autoInstallUpdates = useSettingsStore((s) => s.autoInstallUpdates);
	const leaderboardAuthToken = useSettingsStore((s) => s.leaderboardRegistration?.authToken);
	const toastDuration = useSettingsStore((s) => s.toastDuration);
	const audioFeedbackEnabled = useSettingsStore((s) => s.audioFeedbackEnabled);
	const audioFeedbackCommand = useSettingsStore((s) => s.audioFeedbackCommand);
	const osNotificationsEnabled = useSettingsStore((s) => s.osNotificationsEnabled);
	const idleNotificationEnabled = useSettingsStore((s) => s.idleNotificationEnabled);
	const idleNotificationCommand = useSettingsStore((s) => s.idleNotificationCommand);
	const notificationCenterEnabled = useSettingsStore((s) => s.notificationCenterEnabled);
	const speckitEnabled = useSettingsStore((s) => s.speckitEnabled);
	const openspecEnabled = useSettingsStore((s) => s.openspecEnabled);
	const bmadEnabled = useSettingsStore((s) => s.bmadEnabled);

	// Outside a WindowProvider (web build) there is only one renderer, so treat
	// it as the main window.
	const isMainWindow = useWindowContextOptional()?.isMainWindow ?? true;
	// Narrower than isMainWindow: a web-desktop client also reads as the main
	// window, and it shares the same settings file and leaderboard outbox.
	const isLifecycleOwner = useIsLifecycleOwner();

	// --- Local state ---
	const [ghCliAvailable, setGhCliAvailable] = useState(false);
	const [sshRemoteConfigs, setSshRemoteConfigs] = useState<Array<{ id: string; name: string }>>([]);

	// --- Splash screen coordination ---
	// Dismiss as soon as settings and sessions are hydrated and React paints the
	// workspace shell; the file tree populates asynchronously in the Right Panel
	// so large Windows repos never hold the entire app behind the splash screen.
	// Race requestAnimationFrame against a short timer so occluded/hidden windows
	// (where Chromium pauses rAF) still dismiss the splash promptly.
	const splashDismissedRef = useRef(false);
	const [splashDismissed, setSplashDismissed] = useState(false);
	useEffect(() => {
		if (splashDismissedRef.current) {
			setSplashDismissed(true);
			return;
		}
		if (settingsLoaded && !sessionsLoaded) {
			window.__updateSplash?.(60, 'Warming up the ensemble...');
		}
		if (!settingsLoaded && sessionsLoaded) {
			window.__updateSplash?.(60, 'Warming up the ensemble...');
		}
		if (settingsLoaded && sessionsLoaded) {
			window.__updateSplash?.(95, 'Maestro takes the podium...');
			let cancelled = false;
			const dismiss = () => {
				if (cancelled || splashDismissedRef.current) return;
				splashDismissedRef.current = true;
				window.__hideSplash?.();
				setSplashDismissed(true);
			};
			// When the window starts occluded/hidden on Windows, Chromium pauses rAF
			// and clamps setTimeout to 1000ms. React has already committed the shell
			// DOM by the time useEffect runs, so dismiss via microtask immediately.
			if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
				queueMicrotask(dismiss);
				return () => {
					cancelled = true;
				};
			}
			const rafId = requestAnimationFrame(dismiss);
			const fallbackTimer = setTimeout(dismiss, 32);
			return () => {
				cancelled = true;
				cancelAnimationFrame(rafId);
				clearTimeout(fallbackTimer);
			};
		}
	}, [settingsLoaded, sessionsLoaded]);

	// --- GitHub CLI availability check (deferred off critical cold-start path) ---
	// Every message sent from here carries this computer's name.
	useEffect(() => {
		void loadThisComputerName();
	}, []);

	useEffect(() => {
		const timer = setTimeout(() => {
			window.maestro.git
				.checkGhCli()
				.then((status) => {
					setGhCliAvailable(status.installed && status.authenticated);
				})
				.catch(() => {
					setGhCliAvailable(false);
				});
		}, 1500);
		return () => clearTimeout(timer);
	}, []);

	// --- Windows warning modal ---
	const windowsWarningShownRef = useRef(false);
	useEffect(() => {
		if (isWebDesktop()) return;
		const setWindowsWarningModalOpen = (open: boolean) => {
			const store = useModalStore.getState();
			if (open) store.openModal('windowsWarning');
			else store.closeModal('windowsWarning');
		};
		exposeWindowsWarningModalDebug(setWindowsWarningModalOpen);

		if (!settingsLoaded) return;
		if (suppressWindowsWarning) return;
		if (windowsWarningShownRef.current) return;

		window.maestro.power
			.getStatus()
			.then((status) => {
				if (status.platform === 'win32') {
					windowsWarningShownRef.current = true;
					setWindowsWarningModalOpen(true);
				}
			})
			.catch((error) => {
				logger.error('[App] Failed to detect platform for Windows warning:', undefined, error);
			});
	}, [settingsLoaded, suppressWindowsWarning]);

	// --- Did You Know launch tip ---
	const onboardingSeriesActive = useOnboardingSeriesStore((s) => s.queue.length > 0);
	const [onboardingEvaluated, setOnboardingEvaluated] = useState(false);
	const onboardingReady = isWebDesktop() || !isMainWindow || onboardingEvaluated;
	const didYouKnowEnabled = useSettingsStore((s) => s.didYouKnowEnabled);
	// The wizard owns its visibility in context; the other surfaces use modalStore.
	const { state: wizardState } = useWizard();
	const didYouKnowBlocked = useModalStore(
		(s) =>
			s.isOpen('wizardResume') ||
			s.isOpen('windowsWarning') ||
			s.isOpen('tour') ||
			s.isOpen('quitConfirm') ||
			s.isOpen('agentError') ||
			s.isOpen('reauth') ||
			s.isOpen('updateCheck')
	);
	// Only the desktop lifecycle owner shows the automatic tip once per launch.
	const didYouKnowShownRef = useRef(false);
	useEffect(() => {
		// Subscribe synchronously: even an open/close in the same React batch
		// counts as this launch's tip and must cancel the pending auto-opening.
		if (useModalStore.getState().isOpen('didYouKnow')) didYouKnowShownRef.current = true;
		return useModalStore.subscribe((state) => {
			if (state.isOpen('didYouKnow')) didYouKnowShownRef.current = true;
		});
	}, []);
	// Decided once, from the values as loaded: creating the first agent or crossing
	// the usage threshold mid-session must wait for the next launch, not interrupt.
	const launchTipEligibleRef = useRef<boolean | null>(null);
	useEffect(() => {
		if (!settingsLoaded || !sessionsLoaded) return;
		launchTipEligibleRef.current ??= isLaunchTipEligible({
			agentCount: getLiveSessionsSnapshot().length,
			handsOnTimeMs: useSettingsStore.getState().totalActiveTimeMs,
		});
		if (!launchTipEligibleRef.current) return;
		if (!initialFileTreeReady || !splashDismissed || !onboardingReady) return;
		if (!isLifecycleOwner || !didYouKnowEnabled || didYouKnowShownRef.current) return;
		if (wizardState.isOpen || onboardingSeriesActive || didYouKnowBlocked) return;

		let cancelIdle: (() => void) | null = null;
		const timeout = setTimeout(() => {
			cancelIdle = schedulePostPaintIdle(() => {
				if (didYouKnowShownRef.current) return;
				if (useOnboardingSeriesStore.getState().queue.length > 0) return;
				didYouKnowShownRef.current = true;
				useModalStore.getState().openModal('didYouKnow');
			});
		}, 1200);

		return () => {
			clearTimeout(timeout);
			cancelIdle?.();
		};
	}, [
		settingsLoaded,
		sessionsLoaded,
		initialFileTreeReady,
		splashDismissed,
		onboardingReady,
		isLifecycleOwner,
		didYouKnowEnabled,
		wizardState.isOpen,
		onboardingSeriesActive,
		didYouKnowBlocked,
	]);

	// --- First-run modal series (typography -> theme -> updates -> agent powers) ---
	// Each step carries its own seen flag, so this fires whenever ANY of them is
	// still unshown - which is what lets a later step reach users who already
	// answered the earlier ones. Every flag is false on a fresh install and on
	// every install predating its step, so one gate serves both audiences; the
	// modals change their own copy.
	//
	// Gated on sessionsLoaded because "does this user already have agents" is
	// what tells a new user from a returning one, on isMainWindow so a second
	// window does not ask the same questions again, and on splashDismissed +
	// post-paint idle so the empty app shell becomes interactive before
	// onboarding chunks load and mount.
	const onboardingSeriesStartedRef = useRef(false);
	useEffect(() => {
		// Attaching to a host is not a new native installation. Host setup stays on the host.
		if (isWebDesktop()) return;
		exposeOnboardingSeriesDebug();

		if (!settingsLoaded || !sessionsLoaded || !splashDismissed) return;
		if (!isMainWindow) return;
		if (onboardingSeriesStartedRef.current) return;

		return schedulePostPaintIdle(() => {
			if (onboardingSeriesStartedRef.current) return;
			onboardingSeriesStartedRef.current = true;

			startOnboardingSeries({
				audience: hasAnySession ? 'returning' : 'new',
				seen: {
					typography: typographyPromptSeen,
					theme: themePromptSeen,
					updates: updatesPromptSeen,
					agentPowers: agentPowersPromptSeen,
				},
				activeThemeId,
			});
			setOnboardingEvaluated(true);
		});
	}, [
		settingsLoaded,
		sessionsLoaded,
		splashDismissed,
		isMainWindow,
		hasAnySession,
		typographyPromptSeen,
		themePromptSeen,
		updatesPromptSeen,
		agentPowersPromptSeen,
		activeThemeId,
	]);

	// --- Load file gist URLs from settings (deferred off critical cold-start path) ---
	useEffect(() => {
		const timer = setTimeout(() => {
			window.maestro.settings
				.get('fileGistUrls')
				.then((savedUrls) => {
					if (savedUrls && typeof savedUrls === 'object') {
						useTabStore.getState().setFileGistUrls(savedUrls as Record<string, GistInfo>);
					}
				})
				.catch((error) => {
					logger.debug('[useAppInitialization] Failed to load fileGistUrls:', undefined, error);
				});
		}, 500);
		return () => clearTimeout(timer);
	}, []);

	// --- Save file gist URL helper ---
	const saveFileGistUrl = useCallback((filePath: string, gistInfo: GistInfo) => {
		const { fileGistUrls: current } = useTabStore.getState();
		const updated = { ...current, [filePath]: gistInfo };
		useTabStore.getState().setFileGistUrls(updated);
		window.maestro.settings.set('fileGistUrls', updated);
	}, []);

	// --- Sync beta updates setting to electron-updater ---
	useEffect(() => {
		if (settingsLoaded && !isWebDesktop()) {
			window.maestro.updates.setAllowPrerelease(enableBetaUpdates);
		}
	}, [settingsLoaded, enableBetaUpdates]);

	// --- Check for updates on startup, then daily for long-running sessions ---
	useEffect(() => {
		if (isWebDesktop() || !settingsLoaded || !checkForUpdatesOnStartup) return;

		const runCheck = async () => {
			// Fire the anonymous DAU/MAU check-in ping alongside the update check.
			// Gated by the same checkForUpdatesOnStartup preference as this effect,
			// so opting out of update checks also opts out of the ping. Fire-and-
			// forget: it never blocks the update check and swallows its own errors.
			void window.maestro.updates.checkin();

			try {
				const result = await window.maestro.updates.check(enableBetaUpdates);
				if (result.updateAvailable && !result.error) {
					// Automatic updates download without asking (one window only, so two
					// never download at once); `useAutoInstallUpdates` restarts into it.
					// Until the release's assets are published, fall back to the modal.
					const autoTag =
						autoInstallUpdates && result.assetsReady ? result.releases[0]?.tag_name : undefined;
					if (autoTag) {
						if (isLifecycleOwner) await downloadUpdateForAutoInstall(autoTag);
					} else {
						useModalStore.getState().openModal('updateCheck');
					}
				}
			} catch (error) {
				logger.error('Failed to check for updates:', undefined, error);
			}
		};

		let intervalId: ReturnType<typeof setInterval> | undefined;
		const timer = setTimeout(() => {
			void runCheck();
			intervalId = setInterval(runCheck, 24 * 60 * 60 * 1000);
		}, 2000);

		return () => {
			clearTimeout(timer);
			if (intervalId) clearInterval(intervalId);
		};
	}, [
		settingsLoaded,
		checkForUpdatesOnStartup,
		enableBetaUpdates,
		autoInstallUpdates,
		isLifecycleOwner,
	]);

	// --- Leaderboard startup sync ---
	useEffect(() => {
		if (!settingsLoaded) return;
		const { leaderboardRegistration } = useSettingsStore.getState();
		const authToken = leaderboardRegistration?.authToken;
		const email = leaderboardRegistration?.email;
		if (!authToken || !email) return;

		// Only the desktop's main window syncs. Every window and every web-desktop
		// client runs this hook, and a flush from two of them would submit the
		// same queued deltas twice.
		if (!isLifecycleOwner) return;

		const timer = setTimeout(async () => {
			try {
				// Ship everything owed BEFORE reading the server total, so the
				// comparison below describes real drift and not a queue that simply
				// had not been drained yet.
				await recoverUncommittedAutoRunCredit();
				await flushLeaderboardOutbox();

				const result = await window.maestro.leaderboard.sync({ email, authToken });

				if (result.success && result.found && result.data) {
					// Read fresh autoRunStats at call time
					const currentStats = useSettingsStore.getState().autoRunStats;
					if (result.data.cumulativeTimeMs < currentStats.cumulativeTimeMs) {
						// The server aggregates every device, so it can only be BELOW
						// this machine's total when deltas were dropped. Silently
						// skipping here is what latched the sync off for good.
						void reportLeaderboardDrift(
							currentStats.cumulativeTimeMs,
							result.data.cumulativeTimeMs
						);
					}
					if (result.data.cumulativeTimeMs > currentStats.cumulativeTimeMs) {
						const longestRunTimestamp = result.data.longestRunDate
							? new Date(result.data.longestRunDate).getTime()
							: currentStats.longestRunTimestamp;

						useSettingsStore.getState().setAutoRunStats({
							...currentStats,
							cumulativeTimeMs: result.data.cumulativeTimeMs,
							totalRuns: result.data.totalRuns,
							currentBadgeLevel: result.data.badgeLevel,
							longestRunMs: result.data.longestRunMs ?? currentStats.longestRunMs,
							longestRunTimestamp,
							lastBadgeUnlockLevel: result.data.badgeLevel,
							lastAcknowledgedBadgeLevel: result.data.badgeLevel,
						});
					}
				}
			} catch (error) {
				logger.debug('[Leaderboard] Startup sync failed (non-critical):', undefined, error);
			}
		}, 3000);

		return () => clearTimeout(timer);
	}, [settingsLoaded, leaderboardAuthToken, isLifecycleOwner]);

	// --- SpecKit / OpenSpec / BMAD commands loading ---
	const speckitCommands = useDeferredSpecCommands(
		settingsLoaded,
		speckitEnabled,
		getSpeckitCommands,
		(error) => logger.error('[SpecKit] Failed to load commands:', undefined, error)
	);
	const openspecCommands = useDeferredSpecCommands(
		settingsLoaded,
		openspecEnabled,
		getOpenSpecCommands,
		(error) => logger.error('[OpenSpec] Failed to load commands:', undefined, error)
	);
	const bmadCommands = useDeferredSpecCommands(
		settingsLoaded,
		bmadEnabled,
		getBmadCommands,
		(error) => captureException(error, { extra: { context: 'useAppInitialization - BMAD load' } })
	);

	// --- SSH remote configs loading (deferred off critical cold-start path) ---
	// Non-critical: SSH may not be configured. Failures are logged but not
	// reported to Sentry since the app functions fully without SSH remotes.
	useEffect(() => {
		const timer = setTimeout(() => {
			window.maestro?.sshRemote
				?.getConfigs()
				.then((result) => {
					if (result.success && result.configs) {
						setSshRemoteConfigs(
							result.configs.map((c: { id: string; name: string }) => ({
								id: c.id,
								name: c.name,
							}))
						);
					}
				})
				.catch((error) => {
					logger.warn(
						'[useAppInitialization] Failed to load SSH remote configs:',
						undefined,
						error
					);
				});
		}, 400);
		return () => clearTimeout(timer);
	}, []);

	// --- Stats DB corruption check (deferred off critical cold-start path) ---
	// Main reports a damaged stats database it had to replace (restored from a
	// backup, or started fresh) exactly once: the lifecycle owner shows it and
	// clears it, so a secondary window or a reload does not repeat the notice.
	useEffect(() => {
		if (!isLifecycleOwner) return;
		const timer = setTimeout(() => {
			window.maestro?.stats
				?.getInitializationResult()
				.then((result) => {
					if (!result?.userMessage) return;
					notifyToast({
						color: 'yellow',
						title: 'Usage Statistics Reset',
						message: result.userMessage,
						// Sticky: it explains missing dashboard history, so it must not
						// vanish before it is read.
						dismissible: true,
					});
					return window.maestro?.stats?.clearInitializationResult();
				})
				.catch((error) => {
					captureException(error, { extra: { operation: 'stats:initializationResult' } });
				});
		}, 600);
		return () => clearTimeout(timer);
	}, [isLifecycleOwner]);

	// --- Notification settings sync ---
	useEffect(() => {
		useNotificationStore.getState().setDefaultDuration(toastDuration);
	}, [toastDuration]);

	useEffect(() => {
		useNotificationStore.getState().setAudioFeedback(audioFeedbackEnabled, audioFeedbackCommand);
	}, [audioFeedbackEnabled, audioFeedbackCommand]);

	useEffect(() => {
		useNotificationStore.getState().setOsNotifications(osNotificationsEnabled);
	}, [osNotificationsEnabled]);

	useEffect(() => {
		useNotificationStore
			.getState()
			.setIdleNotification(idleNotificationEnabled, idleNotificationCommand);
	}, [idleNotificationEnabled, idleNotificationCommand]);

	useEffect(() => {
		useNotificationStore.getState().setHistoryEnabled(notificationCenterEnabled);
	}, [notificationCenterEnabled]);

	// --- Playground debug function ---
	useEffect(() => {
		(window as unknown as { playground: () => void }).playground = () => {
			useModalStore.getState().openModal('playground');
		};
		return () => {
			delete (window as unknown as { playground?: () => void }).playground;
		};
	}, []);

	return {
		ghCliAvailable,
		sshRemoteConfigs,
		speckitCommands,
		openspecCommands,
		bmadCommands,
		saveFileGistUrl,
	};
}

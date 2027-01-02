/**
 * Application quit handler.
 * Manages quit confirmation flow and cleanup on application exit.
 */

import { spawn } from 'child_process';
import { accessSync, constants } from 'fs';
import { app, ipcMain, BrowserWindow } from 'electron';
import type Store from 'electron-store';
import { logger } from '../utils/logger';
import { resolveAppImagePath } from '../utils/app-image';
import type { ProcessManager } from '../process-manager';
import type { WebServer } from '../web-server';
import type { WindowState } from '../stores/types';
import type { WindowRegistry } from '../window-registry';
import { saveAllWindowStates } from '../window-state-persistence';
import { tunnelManager as tunnelManagerInstance } from '../tunnel-manager';
import { getLiveModeController } from '../web-server/live-mode';
import type { HistoryManager } from '../history-manager';
import { isWebContentsAvailable } from '../utils/safe-send';
import { deleteCliServerInfo } from '../../shared/cli-server-discovery';
import { stopAllCueRuns } from '../cue/cue-executor';
import { captureException, captureMessage, flushSentry } from '../utils/sentry';
import { powerManager as powerManagerInstance } from '../power-manager';
import { isLinux, isMacOS } from '../../shared/platformDetection';
import { ATTACH_HOST_FLAG } from '../../shared/hostAttach';
import { isMaestroDeepLinkUrl, redactDeepLinkUrl } from '../../shared/deep-link-urls';
import { flushTranscriptMirrorsSync } from '../storage/starred-transcript-mirror';
import { flushPendingSessionWritesSync } from '../stores';
import { flushCotConfigStoreSync } from '../cot-export/config-store';
import { shutdownCrewIfLoaded } from '../crew/lifecycle';

/**
 * Safety timeout for quit confirmation from the renderer.
 * If the renderer doesn't respond within this time (e.g., window already closing,
 * renderer crashed), force-quit to prevent the app from lingering in the background.
 */
const QUIT_CONFIRMATION_TIMEOUT_MS = 5000;

/**
 * Deadline for a renderer that is saving sessions before confirming a quit.
 * Intentionally 5 s longer than the renderer's `QUIT_SAVE_MAX_MS` (30 s) in
 * `src/renderer/services/confirmQuit.ts` because `app:quitSavePending` arms this
 * timer before the renderer starts its own cap: the renderer must expire first
 * so it can report a stuck save, while a crashed or frozen renderer still lets
 * main complete the quit.
 */
export const QUIT_SAVE_TIMEOUT_MS = 35_000;

/**
 * Deadline for post-flush restart preparation checks (Cue, terminal scan,
 * checkpoint commit). Unlike {@link QUIT_SAVE_TIMEOUT_MS}, expiry disarms the
 * pending state and keeps Maestro open instead of force-quitting.
 */
export const RESTART_PREP_TIMEOUT_MS = QUIT_SAVE_TIMEOUT_MS;

/**
 * Grace window between running cleanup and hard-exiting on a normal user quit.
 *
 * After performCleanup() the only work left is fire-and-forget (telemetry POST,
 * the tunnel's SIGTERM->exit, web-server socket close). The critical teardown
 * (PTY SIGKILL, stats DB close) already ran synchronously. We let those tails
 * make progress for this long, then hardExit() the process. Kept short so quit
 * still feels instant; the trade is a sub-second delay for a guaranteed exit.
 */
const FORCE_EXIT_GRACE_MS = 750;

/**
 * Grace window for the macOS and Linux update-install paths before hard-exiting.
 *
 * By the time before-quit fires, `autoUpdater.quitAndInstall()` has already
 * done its part: on macOS it spawned Squirrel.Mac's ShipIt helper, which only
 * waits for our PID to die before swapping the .app bundle and relaunching. On
 * Linux the .deb/.rpm/pacman updaters ran the package manager synchronously and
 * armed `app.relaunch()` (a helper that waits for our PID), and the AppImage
 * updater moved the new file into place and spawned it. None of them needs our
 * in-process teardown. We give them a slightly longer settle window than a
 * normal quit (the cost of a failed update is high), then hardExit() to dodge
 * the native-addon finalizer deadlock that the *graceful* teardown hits (see
 * hardExit() and the before-quit handler).
 */
const UPDATE_EXIT_GRACE_MS = 2000;

/**
 * The longest a quit waits for {@link QuitHandlerDependencies.flushPendingRemoteWrites}
 * before the hard exit. Those writes go over SSH, so they cannot be landed
 * synchronously like the stores; a dead connection must not hold the quit.
 */
export const REMOTE_WRITE_FLUSH_MAX_MS = 5000;

/**
 * After {@link REMOTE_WRITE_FLUSH_MAX_MS} runs out, the longest the quit waits
 * for its report of the unsent copies to reach Sentry before the hard exit.
 */
export const REMOTE_WRITE_REPORT_MAX_MS = 1000;

/**
 * Terminates the process immediately, bypassing Electron's Node-environment
 * teardown.
 *
 * Why not app.exit()/process.exit(): both still run node::FreeEnvironment ->
 * Environment::CleanupHandles, which finalizes native-addon ThreadSafeFunctions.
 * A node-pty / fsevents TSFN whose underlying mutex is already gone deadlocks
 * there on uv_mutex_lock and hangs the process forever, forcing the user to kill
 * it from Activity Monitor (MAESTRO-3B). Confirmed via `sample`: on quit the main
 * thread parks in napi_release_threadsafe_function -> uv_mutex_lock ->
 * __psynch_mutexwait and never returns, even after app.exit(0) is called.
 *
 * SIGKILL to self is kernel-enforced, uncatchable, and runs no finalizers, so it
 * cannot deadlock. On Windows, Node maps 'SIGKILL' to TerminateProcess on the
 * target, which is the equivalent hard kill. All durable state (stats DB,
 * unflushed telemetry rows in SQLite) was already persisted synchronously in
 * performCleanup before the grace window, so nothing is lost.
 */
function hardExit(): void {
	try {
		process.kill(process.pid, 'SIGKILL');
	} catch (err) {
		// process.kill should never throw when signalling self, but if it does
		// fall back to app.exit() so we still attempt to terminate rather than
		// linger in the background.
		logger.error(`Hard exit via SIGKILL failed, falling back to app.exit: ${err}`, 'Shutdown');
		app.exit(0);
	}
}

/** Result returned by `app:relaunch` IPC handler. */
export interface RelaunchResult {
	success: boolean;
	/** True when relaunch was declined because live work (e.g. a Cue run) is active. */
	busy?: boolean;
	/** True when `busy` was caused by active main-side work that a forced restart can override. */
	work?: boolean;
	error?: string;
}

/** One-shot flags stripped when relaunching the app. */
const ONE_SHOT_LAUNCH_FLAGS = new Set([
	// Restarting an app that runs beside a headless host is how it takes the host over.
	ATTACH_HOST_FLAG,
	'--updated',
	'--squirrel-install',
	'--squirrel-updated',
	'--squirrel-uninstall',
	'--squirrel-obsolete',
	'--squirrel-firstrun',
]);

/**
 * Resolve the executable and arguments used to launch a fresh instance of
 * Maestro after cleanup and before `hardExit()`.
 *
 * - Linux AppImage: `resolveAppImagePath()` (because `process.env.APPIMAGE`
 *   is inherited by child processes and `process.execPath` points into the
 *   ephemeral `/tmp/.mount_...` squashfs mount).
 * - macOS `.app` bundle: `open -n <bundle.app>` so LaunchServices activates the
 *   new instance properly, refreshes Dock/window association, and handles a
 *   bundle replaced in place. Falls back to `process.execPath` if not inside a
 *   standard `.app/Contents/MacOS/` layout.
 * - Windows portable: `process.env.PORTABLE_EXECUTABLE_FILE` (because the
 *   portable launcher extracts to a temp folder and sets `process.execPath` to
 *   that copy, not the wrapper `.exe` replaced on disk).
 * - Linux deb/rpm & Windows NSIS: `process.execPath`.
 */
export function resolveRelaunchCommand(
	options: {
		platform?: NodeJS.Platform;
		execPath?: string;
		argv?: string[];
		appImage?: string;
		appDir?: string;
		portableExecutableFile?: string;
	} = {}
): { command: string; args: string[]; targetPath: string } {
	const platform = options.platform ?? process.platform;
	const execPath = options.execPath ?? process.execPath;
	const rawArgs = options.argv ?? process.argv.slice(1);
	const args = rawArgs.filter(
		(arg) => !ONE_SHOT_LAUNCH_FLAGS.has(arg) && !isMaestroDeepLinkUrl(arg)
	);

	if (platform === 'linux') {
		const appImage = resolveAppImagePath({
			execPath,
			...('appImage' in options && { appImage: options.appImage }),
			...('appDir' in options && { appDir: options.appDir }),
		});
		if (appImage) {
			return { command: appImage, args, targetPath: appImage };
		}
	}

	if (platform === 'win32') {
		const portableFile =
			'portableExecutableFile' in options
				? options.portableExecutableFile
				: process.env.PORTABLE_EXECUTABLE_FILE;
		if (portableFile) {
			return { command: portableFile, args, targetPath: portableFile };
		}
	}

	if (platform === 'darwin') {
		const match = execPath.match(/^(.+\.app)\/Contents\/MacOS\/[^/]+$/);
		if (match) {
			const bundlePath = match[1];
			return {
				command: '/usr/bin/open',
				args: args.length > 0 ? ['-n', bundlePath, '--args', ...args] : ['-n', bundlePath],
				targetPath: bundlePath,
			};
		}
	}

	return { command: execPath, args, targetPath: execPath };
}

/** Dependencies for quit handler */
export interface QuitHandlerDependencies {
	/** Function to get the main window */
	getMainWindow: () => BrowserWindow | null;
	/** Function to get the process manager */
	getProcessManager: () => ProcessManager | null;
	/** Function to get the web server (may be null if not started) */
	getWebServer: () => WebServer | null;
	/** Function to get the history manager */
	getHistoryManager: () => HistoryManager;
	/** Tunnel manager instance */
	tunnelManager: typeof tunnelManagerInstance;
	/** Function to close the stats database */
	closeStatsDB: () => void;
	/** Function to close the semantic index's embedding store */
	closeEmbeddingStore: () => void;
	/** Function to stop the Maestro model server, the whole process tree, at once */
	stopModelServer?: () => void;
	/** Synchronous permanent authority fence, only after quit is confirmed. */
	stopPluginToolAuthority?: () => void;
	/**
	 * Tells every window to send `bot.presence {online:false}` for its shared
	 * sketches and close their room sockets. Runs first in cleanup, so the
	 * windows have the whole exit grace window to get the frame out.
	 */
	notifySketchRoomsQuitting?: () => void;
	/** Function to stop CLI watcher (optional, may not be started yet) */
	stopCliWatcher?: () => void;
	/** Function to stop settings file watcher (optional, may not be started yet) */
	stopSettingsWatcher?: () => void;
	/** Releases the data-dir lock the desktop took at startup (see data-dir-guard.ts). */
	releaseDataDirLock?: () => void;
	/** Power manager instance for clearing sleep prevention on shutdown */
	powerManager: typeof powerManagerInstance;
	/** Function to stop group chat moderator cleanup interval */
	stopSessionCleanup?: () => void;
	/**
	 * Returns the persisted session list (StoredSession[]) so the quit path can
	 * flush every open starred tab's transcript to Maestro's mirror before exit.
	 */
	getPersistedSessions?: () => Array<Record<string, unknown>>;
	/**
	 * Window-state store. When provided alongside {@link getWindowRegistry}, the
	 * full multi-window layout (bounds, display mode, owned agents, panel state)
	 * is snapshotted to it during quit cleanup so the next launch can restore it.
	 * Optional for the phased multi-window rollout and for tests that don't
	 * exercise persistence.
	 */
	windowStateStore?: Store<WindowState>;
	/** Registry of every open window, the source of truth for the saved layout. */
	getWindowRegistry?: () => WindowRegistry | null;
	/**
	 * Send the changes the user saved in opened remote copies that have not
	 * reached the remote yet. The hard exit waits for it, at most
	 * {@link REMOTE_WRITE_FLUSH_MAX_MS}.
	 */
	flushPendingRemoteWrites?: () => Promise<unknown>;
	/**
	 * The remote copies whose change is still not sent, named when the quit stops
	 * waiting: those changes stay only in the copies on this machine.
	 */
	listPendingRemoteWrites?: () => string[];
	/**
	 * Optional override for spawning the relaunched process (used by tests).
	 */
	spawnRelaunch?: () => void;
	/**
	 * Optional override for validating the relaunch target exists and can be
	 * executed (used by tests).
	 */
	checkRelaunchTarget?: (targetPath: string) => RelaunchResult;
	/**
	 * Optional main-side check for active work (Cue runs, in-flight command-card
	 * runs from any window). Returns a human-readable reason when busy, or null.
	 */
	getActiveWorkReason?: () => string | null;
}

/** Quit handler state */
interface QuitHandlerState {
	/** Whether quit has been confirmed by user (or no busy agents) */
	quitConfirmed: boolean;
	/** Whether we're currently waiting for quit confirmation from renderer */
	isRequestingConfirmation: boolean;
	/** Whether the renderer has entered the pre-quit save phase (prevents duplicate deadline resets) */
	isSavingForQuit: boolean;
	/** `webContents.id` of the renderer that started the active save phase, if known. */
	saveOwnerWebContentsId: number | null;
	/** True only when the active save phase was started by a deferred restart preparation. */
	saveIsRestartPrep: boolean;
	/** Safety timeout for quit confirmation - forces quit if renderer never responds */
	confirmationTimeout: ReturnType<typeof setTimeout> | null;
	/**
	 * Whether this quit is the auto-updater installing an update. On macOS and
	 * Linux it hard-exits after {@link UPDATE_EXIT_GRACE_MS}; on Windows the
	 * graceful will-quit/quit teardown runs for the NSIS handoff.
	 */
	installingUpdate: boolean;
	/** Guards against re-entrant before-quit running cleanup / arming the timer twice. */
	cleanupStarted: boolean;
	/**
	 * This process ends by its own hard exit (the loop is held open for it). A
	 * re-entrant before-quit must hold it open too, or it ends the process
	 * before the remote-copy writes the exit waits for.
	 */
	controlledExit: boolean;
	/**
	 * A Windows/Linux update install is held until the remote-copy writes land;
	 * a re-entrant before-quit is held too, then the quit goes on.
	 */
	awaitingRemoteWrites: boolean;
	/**
	 * Whether this quit was requested as a restart into the build on disk.
	 * Launches a detached replacement after cleanup and lock release, just
	 * before `hardExit()`.
	 */
	relaunchOnExit: boolean;
	/**
	 * True once a relaunch or update install is committed in main. Used by
	 * `process:spawn` to refuse new turns during the final handoff, and cleared
	 * if an update install fails and leaves the app running.
	 */
	restartCommitted: boolean;
	/**
	 * What the pending confirmation will do once the renderer answers: quit the
	 * app, or only close the main window (the red X / Alt+F4). Closing the main
	 * window kills every agent process too (macOS `window-all-closed`, and the
	 * quit that follows on Windows/Linux), so it needs the same confirmation.
	 */
	pendingIntent: ConfirmationIntent;
	/** One-shot pass for the main window's next 'close', set once that close is confirmed. */
	windowCloseConfirmed: boolean;
	/**
	 * Detaches the listeners that end a pending confirmation when the renderer
	 * asked reloads or crashes. Without them, a modal lost that way leaves
	 * `isRequestingConfirmation` set after `app:quitConfirmationPending` disarmed
	 * the timeout, and every later quit or close is ignored.
	 */
	detachRendererWatch: (() => void) | null;
	/**
	 * A user quit or main-window close that arrived while `isSavingForQuit` was
	 * active. Replayed if the save aborts via `app:quitSaveCancelled`.
	 */
	queuedIntentDuringSave: ConfirmationIntent | null;
}

/** What a confirmed request does. */
type ConfirmationIntent = 'quit' | 'close-window';

/** The part of Electron's 'close' event the main-window guard uses. */
interface PreventableEvent {
	preventDefault: () => void;
}

/** Quit handler instance */
export interface QuitHandler {
	/** Set up quit-related IPC handlers and before-quit event */
	setup: () => void;
	/** Check if quit has been confirmed */
	isQuitConfirmed: () => boolean;
	/** Check if a restart or update install is currently committed in main */
	isRestartCommitted: () => boolean;
	/** Mark quit as confirmed (for programmatic quit) */
	confirmQuit: () => void;
	/** Clear install confirmation if quitAndInstall fails and the app keeps running */
	resetInstallConfirmation: () => void;
	/**
	 * Guard for the main window's 'close' event. Closing the main window ends
	 * every running agent, so unless a quit or this close is already confirmed it
	 * cancels the close and asks the renderer, exactly like a quit.
	 */
	handleMainWindowClose: (event: PreventableEvent) => void;
}

/**
 * Creates a quit handler that manages application quit flow.
 *
 * The quit flow:
 * 1. User attempts to quit (Cmd+Q, menu, etc.)
 * 2. before-quit is intercepted if not confirmed
 * 3. Renderer is asked to check for busy agents
 * 4. User confirms or cancels via IPC
 * 5. On confirm, cleanup runs and app quits
 *
 * @param deps - Dependencies for quit handling
 * @returns QuitHandler instance
 */
export function createQuitHandler(deps: QuitHandlerDependencies): QuitHandler {
	const {
		getMainWindow,
		getProcessManager,
		getWebServer,
		getHistoryManager,
		tunnelManager,
		closeStatsDB,
		closeEmbeddingStore,
		stopModelServer,
		stopPluginToolAuthority,
		notifySketchRoomsQuitting,
		stopCliWatcher,
		stopSettingsWatcher,
		releaseDataDirLock,
		powerManager,
		stopSessionCleanup,
		getPersistedSessions,
		windowStateStore,
		getWindowRegistry,
		flushPendingRemoteWrites,
		listPendingRemoteWrites,
		spawnRelaunch,
		checkRelaunchTarget,
		getActiveWorkReason,
	} = deps;

	/** A deferred quit holds the execution queues in every window (`app:setQuitQueueHold`). */
	let queueHeldForQuit = false;
	/** The window whose deferred quit set the hold. Only it can release the hold. */
	let queueHoldOwnerId: number | null = null;

	/**
	 * Start the remote-copy writes, bounded: `done` resolves when they settle or
	 * the bound runs out, and `settled` says which has happened by now. Null when
	 * there is nothing to flush.
	 */
	function startRemoteWriteFlush(): { settled: boolean; done: Promise<void> } | null {
		if (!flushPendingRemoteWrites) return null;
		const flush = { settled: false, done: Promise.resolve() };
		flush.done = new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(bound);
				flush.settled = true;
				resolve();
			};
			/** The bound ran out and the report is going: only it ends the wait now. */
			let reporting = false;
			const bound = setTimeout(() => {
				reporting = true;
				void reportUnsentRemoteWrites().finally(finish);
			}, REMOTE_WRITE_FLUSH_MAX_MS);
			void Promise.resolve()
				.then(flushPendingRemoteWrites)
				.catch((err) =>
					logger.error(`Error flushing remote copy writes on quit: ${err}`, 'Shutdown')
				)
				.finally(() => {
					if (!reporting) finish();
				});
		});
		return flush;
	}

	/**
	 * The bound ran out: name the copies whose change did not reach the remote
	 * (it stays in the copy, and the next Open keeps it beside the fetched file).
	 * Sentry hears the count only, never the user's paths. Resolves once the
	 * report was sent, or after {@link REMOTE_WRITE_REPORT_MAX_MS}: the hard exit
	 * that follows would drop it from Sentry's queue.
	 */
	async function reportUnsentRemoteWrites(): Promise<void> {
		let unsent: string[] = [];
		try {
			unsent = listPendingRemoteWrites?.() ?? [];
		} catch (err) {
			logger.warn(`Could not list unsent remote copy writes: ${err}`, 'Shutdown');
		}
		logger.warn('Quit stopped waiting for remote copy writes', 'Shutdown', {
			waitedMs: REMOTE_WRITE_FLUSH_MAX_MS,
			unsent,
		});
		let giveUp: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			(async () => {
				await captureMessage('Quit stopped waiting for remote copy writes', 'warning', {
					waitedMs: REMOTE_WRITE_FLUSH_MAX_MS,
					unsentCount: unsent.length,
				});
				await flushSentry(REMOTE_WRITE_REPORT_MAX_MS);
			})(),
			new Promise<void>((resolve) => (giveUp = setTimeout(resolve, REMOTE_WRITE_REPORT_MAX_MS))),
		]);
		clearTimeout(giveUp);
	}

	const state: QuitHandlerState = {
		quitConfirmed: false,
		isRequestingConfirmation: false,
		isSavingForQuit: false,
		saveOwnerWebContentsId: null,
		saveIsRestartPrep: false,
		confirmationTimeout: null,
		installingUpdate: false,
		cleanupStarted: false,
		controlledExit: false,
		awaitingRemoteWrites: false,
		relaunchOnExit: false,
		restartCommitted: false,
		pendingIntent: 'quit',
		windowCloseConfirmed: false,
		detachRendererWatch: null,
		queuedIntentDuringSave: null,
	};

	/**
	 * Validate that a relaunch can succeed before starting quit cleanup.
	 * Checks `app.isPackaged` and verifies the resolved target exists (and is
	 * executable on Linux), since `spawn()` reports ENOENT/EACCES asynchronously
	 * after `hardExit()` has already run.
	 */
	function checkRelaunch(): RelaunchResult {
		if (!app.isPackaged) {
			logger.info('Refusing app:relaunch in unpackaged dev build', 'Window');
			return {
				success: false,
				error: 'Restarting Maestro into a new build is only available in packaged builds.',
			};
		}
		const { targetPath } = resolveRelaunchCommand();
		if (checkRelaunchTarget) {
			return checkRelaunchTarget(targetPath);
		}
		try {
			const mode =
				process.platform === 'win32'
					? constants.F_OK
					: process.platform === 'darwin'
						? constants.R_OK
						: constants.X_OK;
			accessSync(targetPath, mode);
			return { success: true };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			logger.warn(`Refusing app:relaunch: target unavailable (${targetPath})`, 'Window', {
				error: String(err),
			});
			return {
				success: false,
				error:
					code === 'ENOENT'
						? `Cannot restart: launch target was not found (${targetPath}).`
						: `Cannot restart: launch target is not accessible (${targetPath}).`,
			};
		}
	}

	/** Reset pre-quit save/confirmation state when a relaunch request is refused or a deferred restart save is canceled. */
	function resetPendingQuitState(): void {
		if (state.quitConfirmed || state.cleanupStarted) return;
		clearConfirmationTimeout();
		state.isRequestingConfirmation = false;
		state.isSavingForQuit = false;
		state.saveOwnerWebContentsId = null;
		state.saveIsRestartPrep = false;
		state.queuedIntentDuringSave = null;
	}

	return {
		setup: () => {
			// Handle quit confirmation from renderer
			ipcMain.on('app:quitConfirmed', () => {
				logger.info('Quit confirmed by renderer', 'Window');
				endPendingConfirmation();
				proceed(state.pendingIntent);
			});

			// Pre-flight check so the renderer can refuse before saving or arming
			// the pre-quit save timer.
			ipcMain.handle('app:canRelaunch', (): RelaunchResult => checkRelaunch());

			// Relaunch into the build currently on disk (local/manual builds).
			// Refuses in dev builds or when the launch target is missing/unusable.
			// On any refusal, clears a pending pre-quit save timer so the app does
			// not force-quit itself after QUIT_SAVE_TIMEOUT_MS.
			ipcMain.handle('app:relaunch', (): RelaunchResult => {
				if (state.quitConfirmed || state.cleanupStarted) {
					return {
						success: false,
						error: 'Maestro is already shutting down.',
					};
				}
				const check = checkRelaunch();
				if (!check.success) {
					const queuedIntent = state.queuedIntentDuringSave;
					resetPendingQuitState();
					if (queuedIntent) {
						requestConfirmation(queuedIntent);
					}
					return check;
				}
				const activeWorkReason = getActiveWorkReason?.() ?? null;
				if (activeWorkReason) {
					const queuedIntent = state.queuedIntentDuringSave;
					logger.info(`Refusing app:relaunch: ${activeWorkReason}`, 'Window');
					resetPendingQuitState();
					if (queuedIntent) {
						requestConfirmation(queuedIntent);
					}
					return {
						success: false,
						busy: true,
						work: true,
						error: activeWorkReason,
					};
				}
				// A user quit (Cmd+Q) that arrived while the restart was preparing
				// wins: the sessions are saved and no work is running, so quit now
				// and do not reopen. A queued main-window close needs nothing: the
				// restart closes every window anyway.
				const quitQueuedDuringPrep = state.queuedIntentDuringSave === 'quit';
				logger.info(
					quitQueuedDuringPrep
						? 'Relaunch confirmed by renderer, but a quit arrived during preparation - quitting without relaunch'
						: 'Relaunch confirmed by renderer',
					'Window'
				);
				clearConfirmationTimeout();
				state.isRequestingConfirmation = false;
				state.isSavingForQuit = false;
				state.saveOwnerWebContentsId = null;
				state.saveIsRestartPrep = false;
				state.queuedIntentDuringSave = null;
				state.relaunchOnExit = !quitQueuedDuringPrep;
				state.restartCommitted = true;
				state.quitConfirmed = true;
				app.quit();
				return { success: true };
			});

			// Handle quit cancellation (user declined)
			ipcMain.on('app:quitCancelled', () => {
				if (state.isSavingForQuit) {
					logger.info('Ignoring quit cancellation during active save phase', 'Window');
					return;
				}
				logger.info('Quit cancelled by renderer', 'Window');
				endPendingConfirmation();
				state.pendingIntent = 'quit';
				// Nothing to do - app stays running
			});

			// "Quit after active agents finish" holds every execution queue until the
			// app exits. Each window drains the queues of its own agents, so the hold
			// one window sets reaches the others here, and a window opened later reads it.
			// Cancel in another window goes to the owner, which refuses it once its quit
			// saves: a queue released then would start turns that the quit cuts.
			ipcMain.handle('app:getQuitQueueHold', (): boolean => queueHeldForQuit);
			ipcMain.on('app:setQuitQueueHold', (event, held: unknown) => {
				if (queueHeldForQuit === (held === true)) return;
				// No release once the quit saves, not even for an owner that reloaded: the
				// save deadline still quits.
				if (queueHeldForQuit && (state.isSavingForQuit || state.quitConfirmed)) return;
				const windows = (getWindowRegistry?.()?.getAppWindows() ?? []).filter(({ browserWindow }) =>
					isWebContentsAvailable(browserWindow)
				);
				// With the owner gone, the window that asked for the release gets it back, too.
				const fromOwner = !queueHeldForQuit || event.sender.id === queueHoldOwnerId;
				if (!fromOwner) {
					const owner = windows.find((w) => w.browserWindow.webContents.id === queueHoldOwnerId);
					if (owner) {
						owner.browserWindow.webContents.send('app:quitQueueHold', false);
						return;
					}
				}
				queueHeldForQuit = held === true;
				queueHoldOwnerId = queueHeldForQuit ? event.sender.id : null;
				logger.info(`Execution queues ${queueHeldForQuit ? 'held' : 'released'}`, 'Window');
				for (const { browserWindow } of windows) {
					if (fromOwner && browserWindow.webContents.id === event.sender.id) continue;
					browserWindow.webContents.send('app:quitQueueHold', queueHeldForQuit);
				}
			});

			// Renderer is showing the quit-confirmation modal and is waiting on the
			// user. Disarm the dead-renderer safety timeout so we don't force-quit
			// out from under an open dialog. We keep isRequestingConfirmation set so
			// repeat quit attempts stay suppressed; the eventual confirm/cancel from
			// the modal clears it.
			ipcMain.on('app:quitConfirmationPending', () => {
				if (state.isSavingForQuit) return;
				logger.info('Quit confirmation pending - user deciding, disarming timeout', 'Window');
				clearConfirmationTimeout();
			});

			// Renderer is flushing session state before sending app:quitConfirmed.
			// Re-arm (or start, for Quit when idle after cancelQuit()) the safety timeout
			// to the longer save deadline instead of disarming it so a renderer crash or
			// freeze during the save still lets the app quit.
			ipcMain.on('app:quitSavePending', (event, options?: { restartPrep?: boolean }) => {
				if (state.quitConfirmed || state.cleanupStarted || state.isSavingForQuit) return;
				logger.info(
					state.isRequestingConfirmation
						? 'Quit save pending - extending confirmation timeout'
						: 'Quit save pending - starting save deadline timeout',
					'Window'
				);
				state.isRequestingConfirmation = true;
				state.isSavingForQuit = true;
				state.saveOwnerWebContentsId = event?.sender?.id ?? null;
				state.saveIsRestartPrep = options?.restartPrep === true;
				if (state.saveIsRestartPrep) {
					armRestartPrepTimeout(
						RESTART_PREP_TIMEOUT_MS,
						'Restart preparation timed out - disarming save state without quitting'
					);
				} else {
					armConfirmationTimeout(
						QUIT_SAVE_TIMEOUT_MS,
						'Quit save timed out - renderer did not confirm, forcing quit'
					);
				}
			});

			// Deferred restart finished flushing sessions and is now running post-flush
			// safety checks (Cue, terminal scan, checkpoint commit). Replace the
			// forced-quit save timeout with a restart-prep deadline whose expiry
			// disarms the pending state instead of closing Maestro without relaunching.
			// Only accepted for a restart-preparation save from the same sender so an
			// ordinary user quit save or another window cannot have its deadline altered.
			ipcMain.on('app:restartPrepPending', (event) => {
				if (
					state.quitConfirmed ||
					state.cleanupStarted ||
					!state.isSavingForQuit ||
					!state.saveIsRestartPrep
				) {
					return;
				}
				if (
					state.saveOwnerWebContentsId !== null &&
					event?.sender?.id !== state.saveOwnerWebContentsId
				) {
					logger.warn('Ignoring app:restartPrepPending from non-owner sender', 'Window');
					return;
				}
				logger.info(
					'Restart preparation pending - replacing forced-quit save deadline with abort deadline',
					'Window'
				);
				armRestartPrepTimeout(
					RESTART_PREP_TIMEOUT_MS,
					'Restart preparation timed out - disarming save state without quitting'
				);
			});

			// Deferred restart aborted during its session flush (user canceled,
			// flush failed, or new work arrived). Disarm the save deadline so main
			// does not force-quit after QUIT_SAVE_TIMEOUT_MS. Only accepted for a
			// restart-preparation save from the same sender; never cancels a user quit.
			ipcMain.on('app:quitSaveCancelled', (event) => {
				if (
					state.quitConfirmed ||
					state.cleanupStarted ||
					!state.isSavingForQuit ||
					!state.saveIsRestartPrep
				) {
					return;
				}
				if (
					state.saveOwnerWebContentsId !== null &&
					event?.sender?.id !== state.saveOwnerWebContentsId
				) {
					logger.warn('Ignoring app:quitSaveCancelled from non-owner sender', 'Window');
					return;
				}
				const queuedIntent = state.queuedIntentDuringSave;
				logger.info('Quit save cancelled by renderer - disarming save deadline', 'Window');
				resetPendingQuitState();
				if (queuedIntent) {
					requestConfirmation(queuedIntent);
				}
			});

			// IMPORTANT: This handler must be synchronous for event.preventDefault() to work!
			// Async handlers return a Promise immediately, which breaks preventDefault in Electron.
			app.on('before-quit', (event) => {
				// If quit not yet confirmed, intercept and ask renderer
				if (!state.quitConfirmed) {
					event.preventDefault();
					requestConfirmation('quit');
					return;
				}

				// Quit confirmed. Guard against a re-entrant before-quit (e.g. another
				// path calling app.quit() during the grace window) running cleanup or
				// arming the timer twice.
				if (state.cleanupStarted) {
					if (state.controlledExit || state.awaitingRemoteWrites) event.preventDefault();
					return;
				}
				state.cleanupStarted = true;

				// Start the remote-copy writes first: they run over SSH while cleanup
				// runs, and the hard exit below waits for them (bounded).
				const remoteWrites = startRemoteWriteFlush();

				// Proceed with cleanup (async operations are fire-and-forget).
				performCleanup();

				// Take control of the exit on every path that can deadlock: hold the
				// event loop open (preventDefault) and hardExit() after a grace window.
				// This dodges the native Node-environment teardown that can hang the
				// process forever on node-pty / fsevents ThreadSafeFunction finalizers
				// (see hardExit() and FORCE_EXIT_GRACE_MS).
				//
				// The update-install path used to opt out of this and let Electron's
				// graceful teardown run "so electron-updater can apply the update". On
				// macOS that was wrong: Squirrel.Mac applies the update from an external
				// ShipIt helper that quitAndInstall already spawned before this handler
				// fires - it only needs our PID to die, not a graceful exit. Routing it
				// through the graceful path instead reintroduced the very deadlock the
				// hardExit() change was made to avoid, leaving "Maestro (not responding)"
				// after "Restart to Update" until the user force-quit. So on macOS we
				// hard-exit here too (after a longer settle window).
				//
				// Linux is the same: its updaters finish their work inside
				// quitAndInstall (package manager run + app.relaunch() armed, or the
				// new AppImage spawned). The graceful path only added ways to fail:
				// Electron cancels the quit when any window's close is refused (a
				// page's beforeunload), leaving the update modal open and Maestro
				// running (#2223), and the teardown can hit the same deadlock.
				// Windows keeps the graceful teardown its NSIS handoff is written against.
				const forceExitOnInstall = state.installingUpdate && (isMacOS() || isLinux());
				if (state.installingUpdate && !forceExitOnInstall) {
					// The Windows updater already spawned its installer, which
					// waits for this process to exit. Its graceful teardown still runs,
					// but only once the remote-copy writes land (or their bound runs
					// out): a save in its debounce or mid-SSH would be lost otherwise.
					// Then app.quit() again: the cleanupStarted guard lets it through.
					if (remoteWrites && !remoteWrites.settled) {
						state.awaitingRemoteWrites = true;
						event.preventDefault();
						void remoteWrites.done.then(() => {
							state.awaitingRemoteWrites = false;
							app.quit();
						});
					}
					return;
				}
				state.controlledExit = true;
				event.preventDefault();
				const graceMs = state.installingUpdate ? UPDATE_EXIT_GRACE_MS : FORCE_EXIT_GRACE_MS;
				const exit = () => {
					if (state.relaunchOnExit) {
						try {
							app.releaseSingleInstanceLock();
							if (spawnRelaunch) {
								spawnRelaunch();
							} else {
								const { command, args } = resolveRelaunchCommand();
								logger.info(`Spawning relaunched instance: ${command}`, 'Shutdown', {
									args: args.map(redactDeepLinkUrl),
								});
								const child = spawn(command, args, {
									detached: true,
									stdio: 'ignore',
								});
								child.unref();
							}
						} catch (err) {
							logger.error(`Failed to spawn relaunched instance: ${err}`, 'Shutdown');
						}
					}
					logger.info(
						forceExitOnInstall
							? 'Hard-exiting after update-install grace window (installer handoff armed; dodging teardown deadlock)'
							: state.relaunchOnExit
								? 'Hard-exiting after relaunch spawn and cleanup grace window'
								: 'Hard-exiting after cleanup grace window',
						'Shutdown'
					);
					hardExit();
				};
				setTimeout(() => {
					// A remote-copy write still going holds the exit until it lands
					// (or its bound runs out); otherwise exit now.
					if (!remoteWrites || remoteWrites.settled) exit();
					else void remoteWrites.done.then(exit);
				}, graceMs);
			});
		},

		isQuitConfirmed: () => state.quitConfirmed,

		isRestartCommitted: () => state.restartCommitted,

		confirmQuit: () => {
			clearConfirmationTimeout();
			state.quitConfirmed = true;
			// confirmQuit() is only invoked from the auto-updater's
			// onBeforeQuitAndInstall hook (the renderer's user-quit path goes through
			// the 'app:quitConfirmed' IPC handler instead). Mark this so the
			// before-quit handler uses the update grace window (macOS, Linux) or the
			// graceful will-quit/quit teardown (Windows).
			state.installingUpdate = true;
			state.restartCommitted = true;
		},

		resetInstallConfirmation: () => {
			if (state.cleanupStarted) return;
			state.quitConfirmed = false;
			state.installingUpdate = false;
			state.restartCommitted = false;
		},

		handleMainWindowClose: (event) => {
			// A confirmed quit closes every window; let those closes through.
			if (state.quitConfirmed) return;
			// This close was already confirmed (or needed no confirmation).
			if (state.windowCloseConfirmed) {
				state.windowCloseConfirmed = false;
				return;
			}
			event.preventDefault();
			requestConfirmation('close-window');
		},
	};

	/**
	 * Asks the renderer whether anything is running, so it can confirm or show
	 * the quit-confirmation modal. `intent` is what happens once it confirms.
	 */
	function requestConfirmation(intent: ConfirmationIntent): void {
		const mainWindow = getMainWindow();

		// Prevent multiple confirmation requests (race condition protection). A
		// quit that arrives while a window close is pending upgrades it, so the
		// user's later "Quit Anyway" really quits.
		if (state.isRequestingConfirmation) {
			if (intent === 'quit') state.pendingIntent = 'quit';
			if (state.isSavingForQuit) {
				state.queuedIntentDuringSave = state.queuedIntentDuringSave === 'quit' ? 'quit' : intent;
			}
			logger.debug('Quit confirmation already in progress, ignoring duplicate request', 'Window');
			return;
		}

		if (!isWebContentsAvailable(mainWindow)) {
			// No renderer to ask: proceed
			proceed(intent);
			return;
		}

		state.isRequestingConfirmation = true;
		state.pendingIntent = intent;

		// Arm safety timeout BEFORE send() so it's always active even if
		// send() throws (e.g., renderer disposed between the availability
		// check and the actual IPC call). Prevents the app from lingering
		// in the background with no window (issue #623).
		armConfirmationTimeout(
			QUIT_CONFIRMATION_TIMEOUT_MS,
			'Quit confirmation timed out - renderer did not respond, proceeding'
		);

		// A renderer that reloads or crashes takes its modal with it, and never
		// answers. Treat that as a cancel so the next quit or close asks again.
		const contents = mainWindow.webContents;
		const abandon = (reason: string) => () => {
			if (!state.isRequestingConfirmation) return;
			logger.warn(`Quit confirmation abandoned: renderer ${reason}`, 'Window');
			endPendingConfirmation();
			state.pendingIntent = 'quit';
		};
		const onGone = abandon('process gone');
		const onReload = abandon('reloaded');
		contents.once('render-process-gone', onGone);
		contents.once('did-start-loading', onReload);
		state.detachRendererWatch = () => {
			if (contents.isDestroyed()) return;
			contents.removeListener('render-process-gone', onGone);
			contents.removeListener('did-start-loading', onReload);
		};

		logger.info(`Requesting ${intent} confirmation from renderer`, 'Window');
		mainWindow.webContents.send('app:requestQuitConfirmation');
	}

	/** Carries out a confirmed request: quit the app or close the main window. */
	function proceed(intent: ConfirmationIntent): void {
		state.pendingIntent = 'quit';
		if (intent === 'close-window') {
			const mainWindow = getMainWindow();
			if (mainWindow && !mainWindow.isDestroyed()) {
				state.windowCloseConfirmed = true;
				mainWindow.close();
			}
			return;
		}
		state.quitConfirmed = true;
		app.quit();
	}

	/** Ends the pending confirmation: no timeout, no renderer watch, not requesting or saving. */
	function endPendingConfirmation(): void {
		clearConfirmationTimeout();
		state.detachRendererWatch?.();
		state.detachRendererWatch = null;
		state.isRequestingConfirmation = false;
		state.isSavingForQuit = false;
		state.saveOwnerWebContentsId = null;
		state.saveIsRestartPrep = false;
		state.queuedIntentDuringSave = null;
	}

	/** Clears the quit confirmation safety timeout if active. */
	function clearConfirmationTimeout(): void {
		if (state.confirmationTimeout) {
			clearTimeout(state.confirmationTimeout);
			state.confirmationTimeout = null;
		}
	}

	/**
	 * Replaces the quit confirmation safety timeout with a new deadline. When it
	 * fires, the pending request goes ahead: a quit quits, a window close closes.
	 */
	function armConfirmationTimeout(timeoutMs: number, message: string): void {
		clearConfirmationTimeout();
		state.confirmationTimeout = setTimeout(() => {
			if (state.isRequestingConfirmation) {
				logger.warn(message, 'Window');
				endPendingConfirmation();
				proceed(state.pendingIntent);
			}
		}, timeoutMs);
	}

	/**
	 * Replaces the confirmation timeout with a restart-preparation deadline.
	 * Unlike `armConfirmationTimeout`, expiry never force-quits Maestro: it
	 * resets the pending save state and replays any user quit that arrived
	 * during preparation.
	 */
	function armRestartPrepTimeout(timeoutMs: number, message: string): void {
		clearConfirmationTimeout();
		state.confirmationTimeout = setTimeout(() => {
			if (state.quitConfirmed || state.cleanupStarted || !state.isSavingForQuit) return;
			const queuedIntent = state.queuedIntentDuringSave;
			logger.warn(message, 'Window');
			resetPendingQuitState();
			if (queuedIntent) {
				requestConfirmation(queuedIntent);
			}
		}, timeoutMs);
	}

	/**
	 * Performs cleanup operations before app quits.
	 * Called synchronously from before-quit, so async operations are fire-and-forget.
	 */
	function performCleanup(): void {
		// Retire before persistence/watch/process callbacks can reenter tool ingress.
		// A failed private-file cleanup must not prevent the rest of shutdown.
		try {
			stopPluginToolAuthority?.();
		} catch {
			logger.warn('Plugin tool authority retirement failed', 'Shutdown');
		}
		logger.info('Application shutting down', 'Shutdown');

		// Sketch Book rooms first: the windows send the bot offline frame and close
		// their sockets while the rest of cleanup runs (wire contract obligation 5).
		try {
			notifySketchRoomsQuitting?.();
		} catch (err) {
			logger.error(`Error taking sketch rooms offline on quit: ${err}`, 'Shutdown');
			void captureException(err, { operation: 'shutdown:sketchPresence' });
		}

		// Land the last sessions write before anything else. Session persistence is
		// normally deferred behind a short coalescing timer so it can't block the
		// UI thread (see stores/deferred-writes.ts), but this path force-exits the
		// process a moment from now, so that timer will never fire. Runs first so a
		// throw further down cleanup can't cost the user their agent list.
		try {
			flushPendingSessionWritesSync();
		} catch (err) {
			logger.error(`Error flushing sessions on quit: ${err}`, 'Shutdown');
		}

		// The per-device state store saves behind a short timer for the same
		// reason, so its last write is landed here too, before anything further
		// down can throw.
		try {
			flushCotConfigStoreSync();
		} catch (err) {
			logger.error(`Error flushing device state on quit: ${err}`, 'Shutdown');
		}

		// Snapshot the multi-window layout while every window is still open and its
		// bounds are valid (windows are destroyed after before-quit). This is
		// additive to the legacy per-window 'close' save in window-manager.ts and
		// never throws, so it can't disrupt the rest of cleanup. Skipped when the
		// window-state store / registry weren't injected (phased rollout, tests).
		const windowRegistry = getWindowRegistry?.();
		if (windowStateStore && windowRegistry) {
			saveAllWindowStates(windowStateStore, windowRegistry);
		}

		// Stop history manager watcher
		getHistoryManager().stopWatching();

		// Helper to access an optional lazy module synchronously ONLY if it was
		// already loaded during this session (avoids loading unused heavy modules
		// during shutdown and ensures active handles close synchronously).
		const getLoadedModule = <T>(modulePath: string): T | null => {
			if (typeof require === 'undefined' || !require.cache) return null;
			try {
				const resolved = require.resolve(modulePath);
				const cached = require.cache[resolved];
				return cached ? (cached.exports as T) : null;
			} catch {
				return null;
			}
		};

		// Stop every Dataview watcher, poller, and idle timer. Only run if Dataview
		// was actually loaded in this session.
		const dataviewMod = getLoadedModule<typeof import('../dataview/dataview-service')>(
			'../dataview/dataview-service'
		);
		if (dataviewMod) {
			void dataviewMod.shutdownDataviewService();
		} else if (process.env.VITEST) {
			void import('../dataview/dataview-service')
				.then((m) => m.shutdownDataviewService())
				.catch(() => {});
		}

		// Synchronously tear down Crew watchers, timers, SQLite read handles, live taps,
		// active setup installs, and cache DB ONLY if Crew was actually loaded in this session.
		shutdownCrewIfLoaded();

		// Close any pooled POSIX OpenSSH ControlMaster sockets if the pool was loaded.
		const sshPoolMod = getLoadedModule<typeof import('../../shared/sshControlPool')>(
			'../../shared/sshControlPool'
		);
		if (sshPoolMod) {
			try {
				sshPoolMod.closeAllSshControlMasters();
			} catch {
				// Best-effort cleanup during shutdown.
			}
		}

		// End the Federation ssh forwards. The Federation stop is asynchronous and this process
		// exits before it finishes, which left one `ssh -N` per host running after every quit. The
		// signal is sent before the first await, so there is nothing to wait for.
		const sshForwardMod = getLoadedModule<
			typeof import('../../shared/maestro-lib/client/ssh-forward')
		>('../../shared/maestro-lib/client/ssh-forward');
		if (sshForwardMod) {
			void sshForwardMod.disposeSshForwardManager().catch((error: unknown) => {
				logger.warn('A Federation ssh forward may still be running', 'Shutdown', {
					error: String(error),
				});
			});
		}

		// End the browser tunnels to remote machines, for the same reason.
		const browserTunnelMod =
			getLoadedModule<typeof import('../browser-tunnel')>('../browser-tunnel');
		if (browserTunnelMod) {
			void browserTunnelMod.disposeBrowserTunnels().catch((error: unknown) => {
				logger.warn('A browser tunnel may still be running', 'Shutdown', {
					error: String(error),
				});
			});
		}

		// Flush every open starred tab's transcript to Maestro's own mirror. Done
		// synchronously (not fire-and-forget) because the process is SIGKILLed
		// shortly after cleanup - async copies could be cut off. Each copy is
		// mtime-gated, so unchanged transcripts cost only a stat.
		if (getPersistedSessions) {
			try {
				flushTranscriptMirrorsSync(getPersistedSessions());
			} catch (err) {
				logger.error(`Error flushing starred transcripts on quit: ${err}`, 'Shutdown');
			}
		}

		// Stop CLI activity watcher
		if (stopCliWatcher) {
			stopCliWatcher();
		}

		// Stop settings file watcher
		if (stopSettingsWatcher) {
			stopSettingsWatcher();
		}

		// Stop group chat moderator cleanup interval
		if (stopSessionCleanup) {
			stopSessionCleanup();
		}

		// Kill all active Cue processes (tracked separately from ProcessManager)
		logger.info('Killing active Cue processes', 'Shutdown');
		stopAllCueRuns();

		// A goal run's verify command is not a ProcessManager process either
		const goalVerifyMod = getLoadedModule<typeof import('../utils/goal-verify-runner')>(
			'../utils/goal-verify-runner'
		);
		if (goalVerifyMod) {
			goalVerifyMod.cancelAllGoalVerify();
		} else if (process.env.VITEST) {
			void import('../utils/goal-verify-runner').then((m) => m.cancelAllGoalVerify());
		}

		// Flush Cue telemetry outbox before quit only when Cue telemetry was loaded
		// in this session (unflushed rows survive in SQLite for the next session).
		const cueTelemetryMod =
			getLoadedModule<typeof import('../cue/cue-telemetry')>('../cue/cue-telemetry');
		if (cueTelemetryMod) {
			void cueTelemetryMod.flushTelemetry({ reason: 'app-quit' }).catch((error) => {
				captureException(error, {
					context: 'quit-handler.performCleanup.flushTelemetry',
				});
			});
		} else if (process.env.VITEST) {
			void import('../cue/cue-telemetry')
				.then((m) => m.flushTelemetry({ reason: 'app-quit' }))
				.catch((error) => {
					captureException(error, {
						context: 'quit-handler.performCleanup.flushTelemetry',
					});
				});
		}

		// Clean up all running processes. shutdown:true makes PTYs SIGKILL
		// immediately (no SIGTERM grace, no escalation timer, no onExit
		// listener) so node-pty's worker threads exit and release their
		// N-API ThreadSafeFunctions before Electron tears down the Node
		// environment. Otherwise CleanupHandles can finalize a TSFN whose
		// underlying mutex is already gone, aborting the main process
		// (Sentry MAESTRO-3B).
		logger.info('Killing all running processes', 'Shutdown');
		getProcessManager()?.killAll({ shutdown: true });

		// The model server and each model's process under it. It holds no state
		// to write, so the whole tree goes at once.
		if (stopModelServer) {
			try {
				stopModelServer();
			} catch (err) {
				logger.error(`Error stopping the model server on quit: ${err}`, 'Shutdown');
			}
		}

		// Once more, now that nothing is running: a line a process printed on its
		// way out can have moved that store after the save near the top.
		try {
			flushCotConfigStoreSync();
		} catch (err) {
			logger.error(`Error flushing device state on quit: ${err}`, 'Shutdown');
		}

		// Clear power save blocker AFTER killAll() to prevent late process output
		// from re-arming the blocker via addBlockReason()
		powerManager.clearAllReasons();

		// Stop tunnel and web server (fire and forget). The stable link relay is
		// told first, so its page says offline rather than forwarding to a dead tunnel.
		getLiveModeController()?.markStableLinkOffline();
		logger.info('Stopping tunnel', 'Shutdown');
		tunnelManager.stop().catch((err: unknown) => {
			logger.error(`Error stopping tunnel: ${err}`, 'Shutdown');
		});

		const webServer = getWebServer();
		logger.info('Stopping web server', 'Shutdown');
		webServer?.stop().catch((err: unknown) => {
			logger.error(`Error stopping web server: ${err}`, 'Shutdown');
		});

		// Delete CLI server discovery file so CLI knows we're gone
		logger.info('Deleting CLI server discovery file', 'Shutdown');
		deleteCliServerInfo();

		// Close stats database
		logger.info('Closing stats database', 'Shutdown');
		closeStatsDB();

		// Close the embedding store (a no-op when semantic search never opened it)
		closeEmbeddingStore();
		// Last: the stores are flushed, so a TUI waiting to host may now take the directory.
		releaseDataDirLock?.();

		logger.info('Shutdown complete', 'Shutdown');
	}
}

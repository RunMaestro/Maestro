/**
 * Auto-updater module for Maestro
 * Uses electron-updater to download and install updates from GitHub releases
 *
 * Note: electron-updater accesses electron.app at module load time, so we use
 * lazy initialization to avoid "Cannot read properties of undefined" errors
 * when the module is imported before app.whenReady().
 */

import type { UpdateInfo, ProgressInfo, AppUpdater, UpdateDownloadedEvent } from 'electron-updater';
import { app, BrowserWindow, ipcMain } from 'electron';
import { readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { isLinux } from '../shared/platformDetection';
import { logger } from './utils/logger';
import { captureException } from './utils/sentry';
import { discardAutoRunRestartAttempt } from './autorun-restart-resume';
import { isWebContentsAvailable } from './utils/safe-send';
import { shellEscape } from './utils/shell-escape';
import { getReleaseDownloadFeedUrl, rollbackTargetRefusal } from './update-checker';
import { isRollbackTarget, normalizeReleaseTag } from '../shared/updateRollback';

export interface UpdateStatus {
	status:
		| 'idle'
		| 'checking'
		| 'available'
		| 'not-available'
		| 'downloading'
		| 'downloaded'
		| 'error';
	info?: UpdateInfo;
	progress?: ProgressInfo;
	error?: string;
}

let mainWindow: BrowserWindow | null = null;
let currentStatus: UpdateStatus = { status: 'idle' };
let ipcHandlersRegistered = false;
let onBeforeQuitAndInstall: (() => void) | null = null;
let onInstallFailed: (() => void) | null = null;
let getActiveWorkReason: (() => string | null) | null = null;
/**
 * Tracks a `quitAndInstall()` handoff that returned normally (e.g. macOS
 * MacUpdater waiting on the native updater). If an asynchronous `error` event
 * arrives later, the permanent error listener resets install admission and
 * discards this attempt's checkpoints.
 */
let pendingInstallActive = false;
let pendingInstallAttemptId: string | null = null;
let inFlightUpdaterOps = 0;
export const INSTALL_PENDING_ERROR = 'An update installation is already in progress.';
const UPDATER_OP_IN_FLIGHT_ERROR =
	'An update check or download is already in progress. Please wait for it to finish before restarting.';

/** Whether `updates:install` has handed off to the native updater and is awaiting exit or error. */
export function isUpdateInstallPending(): boolean {
	return pendingInstallActive;
}

export interface InstallUpdateOptions {
	/** When true (deferred/unattended restarts), refuse as busy if main-side work (Cue or command-card runs) is active. */
	requireCueIdle?: boolean;
	/** Downloaded version approved by the deferred watcher; refuses as busy if currentStatus differs. */
	expectedVersion?: string;
	/** Deferred restart attempt id, discarded if a late asynchronous installer error arrives. */
	attemptId?: string;
}

export interface InstallUpdateResult {
	accepted: boolean;
	/** True when install was declined because live work (e.g. a Cue run) is active. */
	busy?: boolean;
	/** True when `busy` was caused by active main-side work that a forced restart can override. */
	work?: boolean;
	error?: string;
}
/** Where electron-updater put the last package it downloaded (kept after a failed install). */
let downloadedFile: string | null = null;
/**
 * The package on disk that the next install applies. A check only changes what
 * the status shows; this changes when a download finishes or a new one starts.
 */
let downloadedInfo: UpdateInfo | null = null;
/** Whether the pending install was started from Connection (`connectionUpdateAction('install')`). */
let pendingInstallFromConnection = false;

/** Number of attempts (1 initial + retries) for transient GitHub failures. */
const UPDATE_MAX_ATTEMPTS = 3;
/** Base backoff between retries; doubles each attempt (1s, 2s). */
const UPDATE_RETRY_BASE_DELAY_MS = 1000;

/**
 * Detect transient network failures worth retrying. electron-updater fetches
 * `releases.atom` from GitHub, which intermittently returns 5xx gateway errors
 * (notably 504 Gateway Time-out) or drops the connection. These resolve on their
 * own, so a short backoff-retry sails through them instead of failing the update.
 */
function isTransientUpdateError(error: unknown): boolean {
	const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
	// HTTP gateway / server / overload statuses that GitHub serves transiently.
	if (/\b(408|425|429|500|502|503|504)\b/.test(message)) return true;
	// Node socket-level failures.
	if (
		/(etimedout|esockettimedout|econnreset|econnrefused|enotfound|eai_again|enetunreach|epipe)/.test(
			message
		)
	) {
		return true;
	}
	// Generic phrasing emitted by various layers.
	return /(timed out|timeout|gateway time-?out|socket hang up|network|temporarily unavailable)/.test(
		message
	);
}

/**
 * Expected late-install failures (transient network errors, user-cancelled
 * elevation prompts, or OS permission denials) are surfaced to the user without
 * paging Sentry.
 */
function isExpectedLateInstallError(error: unknown): boolean {
	if (isTransientUpdateError(error)) return true;
	const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
	return /\b(cancel(l)?ed|aborted)\b|user did not grant|authentication (was )?cancel(l)?ed|(eacces|eperm|permission denied|no_new_privs)/.test(
		message
	);
}

/**
 * Turn a raw updater error into a concise, user-facing message. GitHub 504s
 * arrive as a wall of HTML plus response headers and cookies; surfacing that
 * verbatim is noise. Collapse transient failures to a plain "try again" line and
 * strip any embedded HTML body from everything else.
 */
function describeUpdateError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const statusMatch = raw.match(/\b(408|425|429|500|502|503|504)\b/);
	if (isTransientUpdateError(error)) {
		const code = statusMatch ? ` (HTTP ${statusMatch[1]})` : '';
		return `GitHub is temporarily unavailable${code}. This is usually brief - try again in a moment, or download manually from GitHub.`;
	}
	// Drop any HTML payload (e.g. an error page) and trailing header/cookie dumps.
	const htmlIndex = raw.search(/<html|<!doctype/i);
	const trimmed = htmlIndex >= 0 ? raw.slice(0, htmlIndex) : raw;
	return trimmed.replace(/\s+/g, ' ').trim() || 'Unknown error';
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether this process is an x64 build running under Rosetta 2 on Apple Silicon.
 * `sysctl.proc_translated` is `1` only when macOS is translating x86_64 to arm64.
 * Any failure (non-macOS, missing binary, non-zero exit) is treated as native.
 */
export function isRunningUnderRosetta(): boolean {
	try {
		return (
			execFileSync('sysctl', ['-n', 'sysctl.proc_translated'], {
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
			}).trim() === '1'
		);
	} catch {
		return false;
	}
}

/** The path portion of a file URL, ignoring query strings and fragments. */
function urlPathname(url: string): string {
	try {
		return new URL(url, 'https://example.invalid/').pathname;
	} catch {
		return url.split(/[?#]/, 1)[0];
	}
}

/**
 * Why electron-updater cannot install `info` on this Mac, or null when it can.
 *
 * electron-updater's MacUpdater filters update files itself: on Apple Silicon
 * it prefers files whose URL contains "arm64", and on Intel it drops those
 * files and then skips `.pkg`/`.dmg` assets when looking for a downloadable
 * ZIP. A `latest-mac.yml` written by an arm64-only build therefore leaves an
 * Intel Mac with no files at all, and electron-updater fails with the opaque
 * "No files provided" error (#2437). Check the manifest before downloading so
 * the person gets told which architecture is missing instead.
 *
 * An x64 build running under Rosetta reports `process.arch === 'x64'` on Apple
 * Silicon; MacUpdater detects that and installs the arm64 ZIP, so do not
 * refuse it.
 */
export function incompatibleMacUpdateMessage(
	info: { version?: string; path?: string; files?: ReadonlyArray<{ url: string }> },
	platform: string = process.platform,
	arch: string = process.arch,
	rosettaCheck: () => boolean = isRunningUnderRosetta
): string | null {
	if (platform !== 'darwin' || arch !== 'x64') return null;
	if (rosettaCheck()) return null;
	const urls = info.files?.length
		? info.files.map((file) => file.url)
		: info.path
			? [info.path]
			: [];
	// An empty manifest is electron-updater's own "No files provided" case.
	if (urls.length === 0) return null;
	// Match MacUpdater's file selection: drop arm64 URLs, then accept only a
	// non-arm64 file that is not a `.pkg` or `.dmg` (e.g. the macOS `.zip`).
	const hasNativeMacFile = urls.some((url) => {
		const lowercase = url.toLowerCase();
		if (lowercase.includes('arm64')) return false;
		const pathname = urlPathname(url).toLowerCase();
		return !pathname.endsWith('.pkg') && !pathname.endsWith('.dmg');
	});
	if (hasNativeMacFile) return null;
	const version = info.version ? `v${info.version}` : 'This release';
	return `${version} has no macOS Intel (x64) build available. Download the installer from ${RELEASES_URL}`;
}

/**
 * Run a GitHub-hitting updater operation, retrying transient failures with
 * exponential backoff. Non-transient errors (and the final attempt) rethrow so
 * the caller surfaces them.
 */
async function withUpdateRetry<T>(label: string, operation: () => Promise<T>): Promise<T> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= UPDATE_MAX_ATTEMPTS; attempt++) {
		try {
			return await operation();
		} catch (error) {
			lastError = error;
			if (attempt >= UPDATE_MAX_ATTEMPTS || !isTransientUpdateError(error)) {
				throw error;
			}
			const wait = UPDATE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
			logger.warn(
				`${label} hit a transient error (attempt ${attempt}/${UPDATE_MAX_ATTEMPTS}), retrying in ${wait}ms: ${
					error instanceof Error ? error.message.slice(0, 120) : String(error)
				}`,
				'AutoUpdater'
			);
			await delay(wait);
		}
	}
	// Unreachable: the loop either returns or throws, but satisfies the type checker.
	throw lastError;
}

/**
 * Which Linux package this build was installed from, as electron-updater
 * decides it: an AppImage sets `APPIMAGE`, and the .deb/.rpm/pacman builds
 * ship `resources/package-type`. Logged at install so a failed update says
 * which installer path it took.
 */
function linuxPackageType(): string {
	if (process.env.APPIMAGE) return 'AppImage';
	try {
		return readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
	} catch {
		return 'unknown';
	}
}

const RELEASES_URL = 'https://github.com/RunMaestro/Maestro/releases';

/**
 * Whether a `/proc/<pid>/status` text has the `no_new_privs` flag set. With it
 * set, setuid helpers (sudo, pkexec, and the gksudo/kdesudo/beesu wrappers
 * around them) cannot gain root, so a .deb/.rpm/pacman install cannot elevate.
 */
export function statusHasNoNewPrivs(statusText: string): boolean {
	return /^NoNewPrivs:\s*1\s*$/m.test(statusText);
}

function processHasNoNewPrivs(): boolean {
	try {
		return statusHasNoNewPrivs(readFileSync('/proc/self/status', 'utf8'));
	} catch {
		return false;
	}
}

/** The command a person runs to install a downloaded Linux package by hand. */
export function manualLinuxInstallCommand(packageType: string, file: string): string | null {
	const quoted = shellEscape(file);
	switch (packageType) {
		case 'deb':
			return `sudo apt install ${quoted}`;
		case 'rpm':
			return `sudo rpm -U ${quoted}`;
		case 'pacman':
			return `sudo pacman -U ${quoted}`;
		default:
			return null;
	}
}

/**
 * The error a person sees when a Linux package install could not run: why,
 * where the downloaded package is, and how to install it by hand.
 */
export function describeLinuxInstallFailure(
	reason: string,
	packageType: string,
	file: string | null
): string {
	const parts = [`Maestro could not install the update: ${reason}.`];
	const command = file ? manualLinuxInstallCommand(packageType, file) : null;
	if (file) parts.push(`The downloaded package is kept at ${file}.`);
	if (command) {
		parts.push(`To install it, run this in a terminal outside Maestro, then restart: ${command}`);
	}
	parts.push(`Or download the package from ${RELEASES_URL}`);
	return parts.join(' ');
}

// Lazy-loaded autoUpdater instance and persisted prerelease preference.
// Keeping `desiredAllowPrerelease` in memory lets the renderer sync the setting
// at boot without pulling in `electron-updater` / `semver` / `builder-util-runtime`
// (~89 modules) until an actual update check, download, or install needs it.
let _autoUpdater: AppUpdater | null = null;
let desiredAllowPrerelease = false;
let listenersAttachedTo: AppUpdater | null = null;

function attachUpdaterListeners(autoUpdater: AppUpdater): void {
	if (listenersAttachedTo === autoUpdater) return;
	listenersAttachedTo = autoUpdater;

	autoUpdater.on('update-available', (info: UpdateInfo) => {
		logger.info(`Update available: ${info.version}`, 'AutoUpdater');
		// A downloaded package still installs on the next restart, so a check
		// (Connection's, say) must not turn the status back to "available".
		if (downloadedInfo) return;
		currentStatus = { status: 'available', info };
		sendStatusToRenderer();
	});

	autoUpdater.on('update-not-available', (info: UpdateInfo) => {
		logger.info(
			`No update available via electron-updater (current: ${info.version})`,
			'AutoUpdater'
		);
		if (downloadedInfo) return;
		currentStatus = { status: 'not-available', info };
		sendStatusToRenderer();
	});

	autoUpdater.on('download-progress', (progress: ProgressInfo) => {
		currentStatus = { ...currentStatus, status: 'downloading', progress };
		sendStatusToRenderer();
	});

	autoUpdater.on('update-downloaded', (info: UpdateDownloadedEvent) => {
		downloadedFile = info.downloadedFile || null;
		downloadedInfo = info;
		logger.info(`Update downloaded: ${info.version}`, 'AutoUpdater');
		currentStatus = { status: 'downloaded', info };
		sendStatusToRenderer();
	});

	autoUpdater.on('error', (err: Error) => {
		logger.error(`Auto-update error: ${err.message}`, 'AutoUpdater', {
			stack: err.stack,
		});
		if (pendingInstallActive) {
			const failedAttemptId = pendingInstallAttemptId;
			const fromConnection = pendingInstallFromConnection;
			pendingInstallActive = false;
			pendingInstallAttemptId = null;
			pendingInstallFromConnection = false;
			onInstallFailed?.();
			// Connection keeps its own status; without this it would still say the
			// update is downloaded and ready to install, with no word of the failure.
			if (fromConnection) recordConnectionUpdateFailure(err);
			if (!isExpectedLateInstallError(err)) {
				void captureException(err instanceof Error ? err : new Error(String(err)), {
					module: 'AutoUpdater',
					operation: 'updates:install',
					phase: 'late-error',
					attemptId: failedAttemptId ?? undefined,
					platform: process.platform,
				});
			}
			if (failedAttemptId) {
				void discardAutoRunRestartAttempt(failedAttemptId).catch((discardErr) => {
					logger.warn(
						'Could not discard Auto Run checkpoints after late install error',
						'AutoUpdater',
						{
							attemptId: failedAttemptId,
							error: String(discardErr),
						}
					);
				});
			}
		}
		currentStatus = { status: 'error', error: describeUpdateError(err) };
		sendStatusToRenderer();
	});
}

/**
 * Get the autoUpdater instance, initializing it lazily
 * This is necessary because electron-updater accesses electron.app at import time
 */
function getAutoUpdater(): AppUpdater {
	if (!_autoUpdater) {
		// Dynamic require to defer the module load
		const { autoUpdater } = require('electron-updater');
		_autoUpdater = autoUpdater;
		// Configure defaults
		_autoUpdater!.autoDownload = false;
		_autoUpdater!.autoInstallOnAppQuit = true;
		_autoUpdater!.allowPrerelease = desiredAllowPrerelease;
		// electron-updater logs to the console by default, which a packaged build
		// never keeps. Route it to Maestro's log so an install that goes wrong
		// (which package manager ran, what it printed) shows up in a debug package.
		_autoUpdater!.logger = {
			info: (message?: unknown) => logger.info(String(message), 'electron-updater'),
			warn: (message?: unknown) => logger.warn(String(message), 'electron-updater'),
			error: (message?: unknown) => logger.error(String(message), 'electron-updater'),
			debug: (message: string) => logger.debug(message, 'electron-updater'),
		};
		logger.info('electron-updater initialized', 'AutoUpdater', {
			autoDownload: false,
			autoInstallOnAppQuit: true,
			allowPrerelease: desiredAllowPrerelease,
		});
	}
	attachUpdaterListeners(_autoUpdater!);
	return _autoUpdater!;
}

/**
 * @internal Test-only: inject a mock autoUpdater. The real implementation is
 * loaded via dynamic `require` to defer electron.app access, which sidesteps
 * vitest's module mocker - this hook lets tests provide a stand-in.
 *
 * Hard-gated to non-production builds: the symbol still exists in production
 * bundles (TS can't conditionally export) but the body is a no-op there, so
 * a stray call can't subvert the real updater singleton.
 */
export function __setAutoUpdaterForTesting(updater: AppUpdater | null): void {
	if (process.env.NODE_ENV === 'production') return;
	_autoUpdater = updater;
	listenersAttachedTo = null;
	if (!updater) {
		desiredAllowPrerelease = false;
	}
}

/**
 * Options for initializing the auto-updater.
 */
export interface InitAutoUpdaterOptions {
	/**
	 * Called immediately before `autoUpdater.quitAndInstall()` runs (i.e. when the
	 * user clicks "Install Update"). Lets the host bypass the busy-agent quit
	 * confirmation gate so the Windows installer - which spawns waiting on our PID
	 * - isn't orphaned by `before-quit` preventDefault.
	 */
	onBeforeQuitAndInstall?: () => void;
	/**
	 * Called if `autoUpdater.quitAndInstall()` fails and the app keeps running,
	 * so the quit handler clears the install/restart confirmation flags.
	 */
	onInstallFailed?: () => void;
	/**
	 * Optional main-side check for active work (Cue runs, in-flight command-card
	 * runs from any window); used when `updates:install` passes `requireCueIdle`.
	 */
	getActiveWorkReason?: () => string | null;
}

/**
 * Initialize the auto-updater and set up event handlers
 */
export function initAutoUpdater(window: BrowserWindow, options?: InitAutoUpdaterOptions): void {
	mainWindow = window;
	onBeforeQuitAndInstall = options?.onBeforeQuitAndInstall ?? null;
	onInstallFailed = options?.onInstallFailed ?? null;
	getActiveWorkReason = options?.getActiveWorkReason ?? null;
	pendingInstallActive = false;
	pendingInstallAttemptId = null;

	// If a test injected a mock updater before initAutoUpdater(), attach listeners
	// immediately so existing test harnesses can emit updater events directly.
	if (_autoUpdater) {
		attachUpdaterListeners(_autoUpdater);
	}

	// Set up IPC handlers immediately without loading electron-updater eagerly;
	// electron-updater is loaded on demand inside getAutoUpdater() on first use.
	setupIpcHandlers();
}

/**
 * Send current status to every live desktop window (primary and secondary) so
 * secondary windows also receive download completion and error events.
 */
function sendStatusToRenderer(): void {
	const targets = new Set<BrowserWindow>();
	if (typeof BrowserWindow?.getAllWindows === 'function') {
		for (const win of BrowserWindow.getAllWindows()) {
			targets.add(win);
		}
	}
	if (mainWindow) {
		targets.add(mainWindow);
	}
	for (const win of targets) {
		if (isWebContentsAvailable(win)) {
			win.webContents.send('updates:status', currentStatus);
		}
	}
}

/**
 * Invoke `quitAndInstall(false, true)` while capturing both synchronous throws
 * and synchronous `'error'` events emitted by electron-updater.
 */
function runQuitAndInstall(
	autoUpdater: AppUpdater,
	context: { operation: string; version?: string; attemptId?: string | null }
): Error | null {
	const appImage = isLinux() && Boolean(process.env.APPIMAGE);
	const install: { error: Error | null } = { error: null };
	const noteInstallError = (err?: unknown) => {
		install.error = err instanceof Error ? err : new Error(String(err ?? 'unknown error'));
	};
	// The AppImage updater spawns the new AppImage from inside quitAndInstall,
	// while this process still holds the single-instance lock. The new process
	// would find the lock taken, hand its argv to us, and exit, so Maestro
	// closed without relaunching (#2223). Release the lock first, and take it
	// back if the install failed and this process keeps running.
	if (appImage) app.releaseSingleInstanceLock();
	autoUpdater.once('error', noteInstallError);
	try {
		autoUpdater.quitAndInstall(false, true);
	} catch (err) {
		noteInstallError(err);
		void captureException(err instanceof Error ? err : new Error(String(err)), {
			module: 'AutoUpdater',
			operation: context.operation,
			...(context.version !== undefined && { version: context.version }),
			platform: process.platform,
		});
	} finally {
		autoUpdater.removeListener('error', noteInstallError);
		if (appImage && install.error) app.requestSingleInstanceLock();
	}
	if (!install.error) {
		// Keep tracking the install after quitAndInstall() returns so a late
		// asynchronous error (e.g. macOS MacUpdater failing after handoff) resets
		// restart admission and discards this attempt's checkpoints, and any second
		// install attempt from either updates:install or connectionUpdateAction is refused.
		pendingInstallActive = true;
		pendingInstallAttemptId = context.attemptId ?? null;
		pendingInstallFromConnection = context.operation === 'connection:install';
	}
	return install.error;
}

/**
 * Set up IPC handlers for update operations
 */
function setupIpcHandlers(): void {
	if (ipcHandlersRegistered) {
		return;
	}
	ipcHandlersRegistered = true;

	// Check for updates using electron-updater (different from manual GitHub API check)
	ipcMain.handle('updates:checkAutoUpdater', async () => {
		if (pendingInstallActive) {
			return { success: false, error: INSTALL_PENDING_ERROR };
		}
		try {
			inFlightUpdaterOps++;
			const autoUpdater = getAutoUpdater();
			logger.info(
				`Checking for updates via electron-updater (allowPrerelease: ${autoUpdater.allowPrerelease})`,
				'AutoUpdater'
			);
			if (!downloadedInfo) {
				currentStatus = { status: 'checking' };
				sendStatusToRenderer();
			}
			const result = await withUpdateRetry('electron-updater check', () =>
				autoUpdater.checkForUpdates()
			);
			logger.info(
				`electron-updater check result: ${result?.updateInfo ? `v${result.updateInfo.version} available` : 'no update'}`,
				'AutoUpdater',
				result?.updateInfo
					? { version: result.updateInfo.version, releaseDate: result.updateInfo.releaseDate }
					: undefined
			);
			return { success: true, updateInfo: result?.updateInfo };
		} catch (error) {
			const errorMessage = describeUpdateError(error);
			logger.error(`electron-updater check failed: ${errorMessage}`, 'AutoUpdater', {
				stack: error instanceof Error ? error.stack : undefined,
			});
			currentStatus = { status: 'error', error: errorMessage };
			sendStatusToRenderer();
			return { success: false, error: errorMessage };
		} finally {
			inFlightUpdaterOps--;
		}
	});

	// Download update. The UI uses the GitHub API check, not electron-updater's,
	// so the renderer hands over the exact release tag it is offering.
	ipcMain.handle('updates:download', async (_event, targetTag?: string) =>
		downloadRelease(targetTag)
	);

	// Download an OLDER release so the next restart installs it (rollback).
	ipcMain.handle('updates:rollback', async (_event, targetTag: string) =>
		downloadRollback(targetTag)
	);

	// Install update (quit and install)
	ipcMain.handle(
		'updates:install',
		(_event, options?: InstallUpdateOptions): InstallUpdateResult => {
			if (pendingInstallActive) {
				logger.info(
					'Refusing updates:install: an update installation is already in progress',
					'AutoUpdater'
				);
				return {
					accepted: false,
					error: INSTALL_PENDING_ERROR,
				};
			}
			if (inFlightUpdaterOps > 0) {
				logger.info(
					'Refusing updates:install: an updater check or download is already in progress',
					'AutoUpdater'
				);
				return {
					accepted: false,
					busy: true,
					error: UPDATER_OP_IN_FLIGHT_ERROR,
				};
			}
			if (options?.expectedVersion) {
				if (downloadedInfo?.version !== options.expectedVersion) {
					logger.info(
						`Refusing updates:install: expected downloaded version ${options.expectedVersion}, got ${downloadedInfo?.version ?? 'none'} (status ${currentStatus.status})`,
						'AutoUpdater'
					);
					return {
						accepted: false,
						busy: true,
						error: 'Downloaded update changed before installation.',
					};
				}
			}
			if (options?.requireCueIdle) {
				const activeWorkReason = getActiveWorkReason?.() ?? null;
				if (activeWorkReason) {
					logger.info(`Refusing updates:install: ${activeWorkReason}`, 'AutoUpdater');
					return {
						accepted: false,
						busy: true,
						work: true,
						error: activeWorkReason,
					};
				}
			}
			const autoUpdater = getAutoUpdater();
			const appImage = isLinux() && Boolean(process.env.APPIMAGE);
			const packageType = isLinux() ? linuxPackageType() : '';
			// A .deb/.rpm/pacman install runs the package manager through sudo or
			// pkexec unless Maestro already runs as root.
			const systemPackage = isLinux() && !appImage;
			// Only a non-root install runs the package manager through sudo or pkexec.
			const elevates = systemPackage && process.getuid?.() !== 0;
			// The fields go in the message, not the data argument: the debug package's
			// log sanitizer drops `data`, and a support trace is often the only place
			// these values reach us.
			const linuxPackage = isLinux() ? ` (${packageType})` : '';
			const version = currentStatus.info?.version ?? 'unknown';
			// Under no_new_privs no elevation helper can gain root, so the install
			// cannot succeed (#2349). Say so before arming the quit, and keep the
			// downloaded package where the person can install it by hand.
			if (elevates && processHasNoNewPrivs()) {
				const error = describeLinuxInstallFailure(
					'this process runs with the no_new_privs flag, which stops sudo and pkexec from getting administrator rights',
					packageType,
					downloadedFile
				);
				logger.warn(
					`Not installing update ${version}${linuxPackage}: no_new_privs is set, elevation is impossible`,
					'AutoUpdater'
				);
				currentStatus = { status: 'error', info: currentStatus.info, error };
				sendStatusToRenderer();
				return { accepted: false, error };
			}
			logger.info(
				`Installing update ${version} - quitting and restarting app on ${process.platform}${linuxPackage}`,
				'AutoUpdater'
			);
			// Bypass the busy-agent quit confirmation gate. The user already opted in
			// via the update modal, and on Windows quitAndInstall spawns the NSIS
			// installer bound to our PID - if before-quit preventDefaults the quit, the
			// installer is orphaned waiting for a parent exit that may never come.
			try {
				onBeforeQuitAndInstall?.();
			} catch (err) {
				logger.warn(
					`onBeforeQuitAndInstall hook threw: ${err instanceof Error ? err.message : String(err)}`,
					'AutoUpdater'
				);
				void captureException(err instanceof Error ? err : new Error(String(err)), {
					module: 'AutoUpdater',
					hook: 'onBeforeQuitAndInstall',
					operation: 'updates:install',
				});
			}
			// Watch synchronous updater error events on every platform (including
			// Windows and macOS) so a failed quitAndInstall never returns accepted: true
			// and leaves restartCommitted stuck set while the app stays open.
			const installError = runQuitAndInstall(autoUpdater, {
				operation: 'updates:install',
				version,
				attemptId: options?.attemptId ?? null,
			});
			// electron-updater reports a failed package manager run as a bare
			// "Command sudo exited with code 1" and does not quit. Replace it with
			// the steps that still get the update installed.
			if (installError) {
				onInstallFailed?.();
				if (systemPackage) {
					const error = describeLinuxInstallFailure(
						`the package manager did not finish (${installError.message})`,
						packageType,
						downloadedFile
					);
					currentStatus = {
						status: 'error',
						info: currentStatus.info,
						error,
					};
					sendStatusToRenderer();
					return { accepted: false, error };
				}
				return { accepted: false, error: installError.message };
			}
			return { accepted: true };
		}
	);

	// Get current status
	ipcMain.handle('updates:getStatus', () => {
		return currentStatus;
	});
}

/**
 * Called right before electron-updater starts a download, which replaces the
 * package on disk.
 *
 * electron-updater's MacUpdater also marks Squirrel.Mac's staged package as ready
 * (`squirrelDownloadedUpdate`) and never clears the mark (6.8.x). After a second
 * download in one session (a newer release or a rollback), an install before
 * Squirrel had staged the new package relaunched into the one it staged first.
 * Clearing the mark makes quitAndInstall wait for Squirrel to stage this one.
 */
function beginPackageDownload(updater: AppUpdater): void {
	downloadedInfo = null;
	if ('squirrelDownloadedUpdate' in updater) {
		(updater as AppUpdater & { squirrelDownloadedUpdate: boolean }).squirrelDownloadedUpdate =
			false;
	}
}

export interface DownloadReleaseResult {
	success: boolean;
	/** The version electron-updater downloaded, when it succeeded. */
	version?: string;
	error?: string;
}

/**
 * Download a release so the next restart installs it. The one download path:
 * the modal's Download button, its Roll Back button, and `maestro-cli
 * rollback` all land here, and progress reaches every open modal through
 * `updates:status`.
 *
 * When `targetTag` is given, electron-updater is pointed at that release's
 * CDN-served asset directory via a generic provider. This bypasses the default
 * GitHub provider's `releases.atom` lookup, which intermittently (sometimes
 * persistently) returns 504 Gateway Time-out. Without a tag it falls back to the
 * bundled GitHub provider (background auto-update paths).
 *
 * `allowDowngrade` lets the target be OLDER than the running version. It is
 * switched on for this one check-and-download and always switched back off, so
 * an ordinary update check afterwards can never offer a downgrade.
 */
export async function downloadRelease(
	targetTag?: string,
	options: { allowDowngrade?: boolean } = {}
): Promise<DownloadReleaseResult> {
	if (pendingInstallActive) {
		return { success: false, error: INSTALL_PENDING_ERROR };
	}
	const allowDowngrade = options.allowDowngrade === true;
	let autoUpdater: AppUpdater | undefined;
	try {
		inFlightUpdaterOps++;
		const updater = getAutoUpdater();
		autoUpdater = updater;
		if (targetTag) {
			const feedUrl = getReleaseDownloadFeedUrl(targetTag);
			updater.setFeedURL({ provider: 'generic', url: feedUrl });
			logger.info(
				`Pointing electron-updater at CDN release assets for ${targetTag} (bypasses releases.atom): ${feedUrl}`,
				'AutoUpdater'
			);
		} else {
			logger.info(
				`Pre-download check via default GitHub provider (allowPrerelease: ${updater.allowPrerelease}) - no target tag supplied`,
				'AutoUpdater'
			);
		}
		updater.allowDowngrade = allowDowngrade;
		// electron-updater only downloads what its own check reported, so the
		// check runs first even though the UI already knows the version.
		const checkResult = await withUpdateRetry('pre-download check', () =>
			updater.checkForUpdates()
		);

		// A check that found the running version (or, without allowDowngrade, an
		// older one) reports `isUpdateAvailable: false` and leaves nothing to download.
		if (!checkResult?.updateInfo || checkResult.isUpdateAvailable === false) {
			const error = allowDowngrade
				? `${targetTag ?? 'That release'} cannot be installed over this version`
				: 'No update available to download';
			logger.error(
				`No update found during pre-download check - electron-updater found nothing to download`,
				'AutoUpdater',
				{ allowPrerelease: updater.allowPrerelease, allowDowngrade, targetTag }
			);
			currentStatus = { status: 'error', error };
			sendStatusToRenderer();
			return { success: false, error };
		}

		const version = checkResult.updateInfo.version;
		const incompatible = incompatibleMacUpdateMessage(checkResult.updateInfo);
		if (incompatible) {
			logger.error(`Download refused: ${incompatible}`, 'AutoUpdater', {
				version,
				platform: process.platform,
				arch: process.arch,
				targetTag,
			});
			currentStatus = { status: 'error', error: incompatible };
			sendStatusToRenderer();
			return { success: false, error: incompatible };
		}
		logger.info(
			`Starting download of v${version}${allowDowngrade ? ' (rollback)' : ''}`,
			'AutoUpdater',
			{
				version,
				releaseDate: checkResult.updateInfo.releaseDate,
				files: checkResult.updateInfo.files?.map((f) => f.url),
			}
		);
		beginPackageDownload(updater);
		currentStatus = {
			status: 'downloading',
			progress: { percent: 0, bytesPerSecond: 0, total: 0, transferred: 0, delta: 0 },
		};
		sendStatusToRenderer();
		await withUpdateRetry('download', () => updater.downloadUpdate());
		logger.info(`Download of v${version} completed successfully`, 'AutoUpdater');
		return { success: true, version };
	} catch (error) {
		const errorMessage = describeUpdateError(error);
		logger.error(`Download failed: ${errorMessage}`, 'AutoUpdater', {
			stack: error instanceof Error ? error.stack : undefined,
		});
		currentStatus = { status: 'error', error: errorMessage };
		sendStatusToRenderer();
		return { success: false, error: errorMessage };
	} finally {
		if (autoUpdater) {
			autoUpdater.allowDowngrade = false;
		}
		inFlightUpdaterOps--;
	}
}

/**
 * Download an earlier release so the next restart rolls Maestro back to it.
 * Accepts `1.0.3` or `v1.0.3`, and refuses anything that is not a release tag
 * strictly older than the running version: a newer one is an update, not a
 * rollback, and a malformed one must never reach the feed URL.
 */
export async function downloadRollback(version: string): Promise<DownloadReleaseResult> {
	if (pendingInstallActive) {
		return { success: false, error: INSTALL_PENDING_ERROR };
	}
	const currentVersion = app.getVersion();
	const tag = normalizeReleaseTag(typeof version === 'string' ? version : '');
	if (!isRollbackTarget(tag, currentVersion)) {
		const error = `${tag} is not an earlier release than the running v${currentVersion}`;
		logger.warn(`Rollback refused: ${error}`, 'AutoUpdater');
		return { success: false, error };
	}
	// The cheap tag check above keeps a malformed tag off the network; this one
	// applies the rollback list's rules (channel file, code signing) to a tag
	// typed by hand, so a build the updater would reject is never downloaded.
	const refusal = await rollbackTargetRefusal(tag, currentVersion);
	if (refusal) {
		logger.warn(`Rollback refused: ${refusal}`, 'AutoUpdater');
		return { success: false, error: refusal };
	}
	logger.info(`Rolling back from v${currentVersion} to ${tag}`, 'AutoUpdater');
	return downloadRelease(tag, { allowDowngrade: true });
}

/**
 * Configure whether to include prerelease/beta versions in updates
 * This should be called when the user setting changes
 */
export function setAllowPrerelease(allow: boolean): void {
	desiredAllowPrerelease = allow;
	if (_autoUpdater) {
		_autoUpdater.allowPrerelease = allow;
	}
	logger.info(`Auto-updater prerelease mode: ${allow ? 'enabled' : 'disabled'}`, 'AutoUpdater');
}
/** User-driven connection repair, shared by full host and the isolated Lite picker.
 * Never downloads on check, installs on exit, or takes an update URL from a remote host. */
let connectionUpdate: { status: string; message: string; version?: string } = {
	status: 'idle',
	message: '',
};
let connectionUpdateBusy = false;
function recordConnectionUpdateFailure(error: unknown): void {
	connectionUpdate = {
		status: 'error',
		message:
			'Update could not complete: ' +
			describeUpdateError(error) +
			' Retry the check; no remote host was changed.',
	};
}
export async function connectionUpdateAction(action: string): Promise<typeof connectionUpdate> {
	if (action === 'status') return { ...connectionUpdate };
	if (!['check', 'download', 'install'].includes(action)) throw new Error('Unknown update action.');
	if (pendingInstallActive) {
		return { status: 'error', message: INSTALL_PENDING_ERROR };
	}
	if (connectionUpdateBusy) return { ...connectionUpdate };
	connectionUpdateBusy = true;
	const tracksInFlight = action === 'check' || action === 'download';
	try {
		if (tracksInFlight) inFlightUpdaterOps++;
		const updater = getAutoUpdater();
		if (action === 'check') {
			connectionUpdate = { status: 'checking', message: 'Checking official Maestro releases…' };
			const result = await withUpdateRetry('connection update check', () =>
				updater.checkForUpdates()
			);
			const current = app.getVersion();
			const newer =
				result?.updateInfo?.version && require('semver').gt(result.updateInfo.version, current);
			connectionUpdate = newer
				? {
						status: 'available',
						version: result!.updateInfo.version,
						message:
							'A Maestro update is available. Download on both computers, then explicitly restart to install. Running host work must finish first.',
					}
				: {
						status: 'not-available',
						message:
							'No newer published update is available. For an unpublished review build, install the supplied matched host and Lite packages on both computers. An older host without discovery must be updated locally; it cannot be identified safely from a missing endpoint.',
					};
		} else if (action === 'download') {
			if (connectionUpdate.status !== 'available')
				throw new Error('Check for an available update first.');
			// This flow promises an explicit restart, not installation on a later ordinary quit.
			updater.autoInstallOnAppQuit = false;
			connectionUpdate = {
				...connectionUpdate,
				status: 'downloading',
				message: 'Downloading the official update. This app will not restart automatically.',
			};
			beginPackageDownload(updater);
			await withUpdateRetry('connection update download', () => updater.downloadUpdate());
			connectionUpdate = {
				...connectionUpdate,
				status: 'downloaded',
				message:
					'Download verified by the updater. Finish running work, then choose Restart and install. Remote computers are not updated by this action.',
			};
		} else {
			if (connectionUpdate.status !== 'downloaded') throw new Error('Download an update first.');
			if (inFlightUpdaterOps > 0) {
				return { status: 'error', message: UPDATER_OP_IN_FLIGHT_ERROR };
			}
			onBeforeQuitAndInstall?.();
			const installError = runQuitAndInstall(updater, { operation: 'connection:install' });
			if (installError) {
				onInstallFailed?.();
				throw installError;
			}
		}
	} catch (error) {
		recordConnectionUpdateFailure(error);
	} finally {
		if (tracksInFlight) inFlightUpdaterOps--;
		connectionUpdateBusy = false;
	}
	return { ...connectionUpdate };
}

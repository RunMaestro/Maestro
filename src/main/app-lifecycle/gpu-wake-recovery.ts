/**
 * GPU wake recovery.
 *
 * On macOS 27 with Electron 41 the GPU process survives a sleep/wake but stops
 * delivering frames, so the primary window shows only its background color
 * (pure black) while the renderer underneath keeps working. Reproduced twice on
 * 2026-10-14: the renderer sat idle, nothing was logged, and a quit confirmation
 * drawn into that window looked like a hang. Restarting the GPU process alone
 * repainted the window with every tab and transcript intact and no page reload.
 *
 * A display that sleeps and wakes while the system stays up does the same thing
 * without a `powerMonitor` `resume` (reproduced 2026-10-26), so a display wake
 * triggers the same probe.
 *
 * After each wake this module waits for the compositor to settle, probes the
 * primary window with one `capturePage`, and restarts the GPU process only
 * when the probe times out, errors, or comes back as a single flat color. A
 * healthy machine pays one capture per wake and nothing else.
 *
 * The probe reads the whole window, never a corner of it: a corner can be
 * legitimately flat (a collapsed Left Bar, a full-window overlay), and that
 * would restart a healthy GPU process on every wake. A painted window always
 * holds some text or a border, so the whole of it is never one color.
 *
 * Two guards keep the cure from being worse than the bug. On 2026-12-01 a
 * closed lid bounced the Mac through six short wakes in 13 minutes; each one
 * probed, timed out, and killed the GPU process, and on the sixth Chromium
 * logged "GPU process isn't usable. Goodbye." and exited the whole app.
 *   1. Nothing is probed until a person is at the machine (screen unlocked,
 *      recent input). A wake nobody is watching costs nothing, and a suspend
 *      cancels the wait.
 *   2. Restarts are budgeted well under what Chromium was seen to tolerate.
 *      Past the budget the window is left as it is and the log says so.
 */

import { app, powerMonitor } from 'electron';
import type { BrowserWindow, NativeImage } from 'electron';
import { logger } from '../utils/logger';
import { isWebContentsAvailable } from '../utils/safe-send';
import { isMacOS } from '../../shared/platformDetection';

const LOG_CONTEXT = 'GpuWakeRecovery';

/** Give the compositor a moment after wake before judging it. */
export const PROBE_DELAY_MS = 1500;

/** A stuck compositor never answers a capture, so do not wait on it forever. */
export const PROBE_TIMEOUT_MS = 2000;

/**
 * How long to give the restarted GPU process before the confirmation probe.
 * 2.5 s was enough on three wakes and too short on a fourth (the capture hit
 * UnknownVizError while the new process was still coming up), so 5 s.
 */
export const VERIFY_DELAY_MS = 5000;

/** How often to look for a person after a wake, until one shows up or the system suspends. */
export const PRESENCE_POLL_MS = 2000;

/** Input within this many seconds, on an unlocked screen, counts as a person being there. */
export const PRESENCE_IDLE_SECONDS = 10;

/**
 * At most this many GPU restarts per rolling window. Chromium ended the app on
 * the sixth kill in 13 minutes; its exact thresholds were not looked up, so
 * the budget sits far below what was observed.
 */
export const MAX_RESTARTS_PER_WINDOW = 2;
export const RESTART_WINDOW_MS = 60 * 60 * 1000;

export type ProbeVerdict = 'healthy' | 'blank' | 'empty' | 'timeout' | 'error';

export interface ProcessMetricLike {
	pid: number;
	type: string;
}

export interface GpuWakeRecoveryDeps {
	getMainWindow: () => BrowserWindow | null;
	/** Defaults to Electron's `app.getAppMetrics()`. */
	getAppMetrics?: () => ProcessMetricLike[];
	/** Defaults to `process.kill(pid, 'SIGKILL')`. */
	killProcess?: (pid: number) => void;
	/** Defaults to `isMacOS()`. Injected so tests can run on any OS. */
	isAffectedPlatform?: () => boolean;
	/** Defaults to `powerMonitor.getSystemIdleState(PRESENCE_IDLE_SECONDS)`. */
	getIdleState?: () => string;
	/** Defaults to `Date.now`. */
	now?: () => number;
}

export interface GpuWakeRecoveryResult {
	verdict: ProbeVerdict;
	restarted: boolean;
}

export interface GpuWakeRecovery {
	/** Call from `powerMonitor` `resume`. No-op off macOS; idempotent while a probe is pending. */
	onResume: () => void;
	/** Call from `powerMonitor` `suspend`. Drops a probe that is still waiting for a person. */
	onSuspend: () => void;
	/** Call when the displays wake without a system resume. Same probe, same guards. */
	onDisplayWake: () => void;
	/** Probe now and restart the GPU process if the window is blank. */
	recoverNow: () => Promise<GpuWakeRecoveryResult>;
	dispose: () => void;
}

/** True when every pixel of a BGRA bitmap equals the first one. */
export function isFlatBitmap(bitmap: Buffer, bytesPerPixel = 4): boolean {
	if (bitmap.length < bytesPerPixel) return true;
	for (let offset = bytesPerPixel; offset < bitmap.length; offset += bytesPerPixel) {
		for (let channel = 0; channel < bytesPerPixel; channel++) {
			if (bitmap[offset + channel] !== bitmap[channel]) return false;
		}
	}
	return true;
}

async function probeWindow(win: BrowserWindow): Promise<ProbeVerdict> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<'timeout'>((resolve) => {
		timer = setTimeout(() => resolve('timeout'), PROBE_TIMEOUT_MS);
	});
	try {
		const result = await Promise.race([win.webContents.capturePage(), timeout]);
		if (result === 'timeout') return 'timeout';
		const image = result as NativeImage;
		if (image.isEmpty()) return 'empty';
		return isFlatBitmap(image.toBitmap()) ? 'blank' : 'healthy';
	} catch (err) {
		logger.warn(`Window probe failed: ${err}`, LOG_CONTEXT);
		return 'error';
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Verdicts that mean the window is not showing what the renderer painted. */
function needsRestart(verdict: ProbeVerdict): boolean {
	return verdict === 'blank' || verdict === 'timeout' || verdict === 'error';
}

export function createGpuWakeRecovery(deps: GpuWakeRecoveryDeps): GpuWakeRecovery {
	const getAppMetrics = deps.getAppMetrics ?? (() => app.getAppMetrics());
	const killProcess = deps.killProcess ?? ((pid: number) => process.kill(pid, 'SIGKILL'));
	const isAffectedPlatform = deps.isAffectedPlatform ?? isMacOS;
	const getIdleState =
		deps.getIdleState ?? (() => powerMonitor.getSystemIdleState(PRESENCE_IDLE_SECONDS));
	const now = deps.now ?? Date.now;

	/** When each recent restart happened, oldest first. */
	let restartTimes: number[] = [];

	const restartBudgetLeft = (): boolean => {
		const cutoff = now() - RESTART_WINDOW_MS;
		restartTimes = restartTimes.filter((time) => time > cutoff);
		return restartTimes.length < MAX_RESTARTS_PER_WINDOW;
	};

	let pendingProbe: NodeJS.Timeout | null = null;
	let pendingVerify: NodeJS.Timeout | null = null;
	let inFlight: Promise<GpuWakeRecoveryResult> | null = null;

	const restartGpuProcess = (): boolean => {
		const gpuProcesses = getAppMetrics().filter((metric) => metric.type === 'GPU');
		if (gpuProcesses.length === 0) {
			logger.warn('No GPU process found to restart', LOG_CONTEXT);
			return false;
		}
		restartTimes.push(now());
		for (const metric of gpuProcesses) {
			try {
				killProcess(metric.pid);
			} catch (err) {
				// The process can exit on its own between the metrics read and the
				// kill (ESRCH). Chromium starts a new one either way, so the
				// follow-up probe still has to run and say whether the window is back.
				logger.warn(`Could not kill GPU process ${metric.pid}: ${err}`, LOG_CONTEXT);
			}
		}
		logger.warn('Restarted the GPU process to repaint a blank window after wake', LOG_CONTEXT, {
			pids: gpuProcesses.map((metric) => metric.pid),
		});
		return true;
	};

	const scheduleVerification = (win: BrowserWindow) => {
		if (pendingVerify) clearTimeout(pendingVerify);
		pendingVerify = setTimeout(() => {
			pendingVerify = null;
			if (!isWebContentsAvailable(win)) return;
			void probeWindow(win).then((verdict) => {
				logger.info(`Window probe after GPU restart: ${verdict}`, LOG_CONTEXT);
			});
		}, VERIFY_DELAY_MS);
	};

	const recoverNow = (): Promise<GpuWakeRecoveryResult> => {
		if (inFlight) return inFlight;
		inFlight = (async () => {
			const win = deps.getMainWindow();
			if (!isWebContentsAvailable(win)) {
				return { verdict: 'empty' as const, restarted: false };
			}
			const verdict = await probeWindow(win);
			if (!needsRestart(verdict)) {
				logger.info(`Window probe after wake: ${verdict}`, LOG_CONTEXT);
				return { verdict, restarted: false };
			}
			logger.warn(`Window probe after wake came back ${verdict}`, LOG_CONTEXT);
			if (!restartBudgetLeft()) {
				logger.warn(
					`Leaving the GPU process alone: ${restartTimes.length} restarts in the last hour, and more could make Chromium exit the app`,
					LOG_CONTEXT
				);
				return { verdict, restarted: false };
			}
			const restarted = restartGpuProcess();
			if (restarted) scheduleVerification(win);
			return { verdict, restarted };
		})().finally(() => {
			inFlight = null;
		});
		return inFlight;
	};

	/** Probe once a person is there; until then look again every PRESENCE_POLL_MS. */
	const probeWhenPresent = () => {
		pendingProbe = null;
		// 'locked' and 'idle' both mean nobody is looking at the window. Anything
		// else ('active', or 'unknown' where the OS cannot say) goes ahead.
		const state = getIdleState();
		if (state === 'locked' || state === 'idle') {
			pendingProbe = setTimeout(probeWhenPresent, PRESENCE_POLL_MS);
			return;
		}
		void recoverNow();
	};

	const scheduleProbe = () => {
		if (!isAffectedPlatform()) return;
		if (pendingProbe) return;
		pendingProbe = setTimeout(probeWhenPresent, PROBE_DELAY_MS);
	};

	const cancelPendingProbe = () => {
		if (pendingProbe) clearTimeout(pendingProbe);
		pendingProbe = null;
	};

	const dispose = () => {
		cancelPendingProbe();
		if (pendingVerify) clearTimeout(pendingVerify);
		pendingVerify = null;
	};

	return {
		onResume: scheduleProbe,
		onSuspend: cancelPendingProbe,
		onDisplayWake: scheduleProbe,
		recoverNow,
		dispose,
	};
}

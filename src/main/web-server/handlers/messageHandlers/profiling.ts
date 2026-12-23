/**
 * Profiling domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: profiling_start,
 * profiling_status, profiling_stop.
 */

import path from 'path';
import fs from 'fs/promises';
import { app } from 'electron';
import { logger } from '../../../utils/logger';
import {
	startProfiling,
	stopProfiling,
	getProfilingStatus,
	finalizeCapture,
	handOffProfileToAgent,
} from '../../../profiling';
import type { MessageHandlerFn } from './shared';
import { readProfilingStartOptions } from '../../../../shared/profilingOptions';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

/**
 * Handle profiling_start - begin a Chromium contentTracing capture.
 *
 * contentTracing is an Electron main-process API, so the CLI (a plain bundle
 * with no Electron) cannot drive it directly - it routes through here. Mirrors
 * the desktop debug:startProfiling handler but with no renderer/dialog coupling
 * so it works headlessly for external instrumentation loops.
 */
export async function handleProfilingStart(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	try {
		// `--max` and `--send-to` carry the same options the desktop start dialog
		// does, and they stay with the recording, so every stop path honors them.
		const options = readProfilingStartOptions(message);
		// A plain CLI capture is 'cli' origin: the buffer watchdog must NOT end it
		// through the desktop flow, which would write the bundle somewhere the
		// caller never looks. It sees `autoStopRequested` in `profiling status` and
		// stops itself. With a time cap or a target agent the caller has asked the
		// APP to finish the capture (the cap ends it; the bundle goes to an agent,
		// not to a script), so it ends through the same auto-stop path a desktop
		// capture uses: saved to the Desktop, then handed off.
		const appFinished = options.maxDurationMs !== null || options.sendTo !== null;
		const status = await startProfiling(undefined, appFinished ? 'desktop' : 'cli', options);
		ctx.send(client, {
			type: 'profiling_start_result',
			success: true,
			active: status.active,
			startedAt: status.startedAt,
			categories: status.categories,
			bufferSizeKb: status.bufferSizeKb,
			maxDurationMs: status.maxDurationMs,
			sendTo: status.sendTo,
			requestId: message.requestId,
		});
	} catch (error) {
		const errMsg = error instanceof Error ? error.message : String(error);
		ctx.send(client, {
			type: 'profiling_start_result',
			success: false,
			error: `Failed to start profiling: ${errMsg}`,
			requestId: message.requestId,
		});
	}
}

/**
 * Handle profiling_status - report whether a capture is in flight.
 */
export function handleProfilingStatus(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const status = getProfilingStatus();
	ctx.send(client, {
		type: 'profiling_status_result',
		success: true,
		active: status.active,
		startedAt: status.startedAt,
		elapsedMs: status.elapsedMs,
		categories: status.categories,
		// Buffer pressure, and whether the watchdog has already decided this
		// recording should end. A scripted capture loop polls this to decide when
		// to stop; without it the loop can only guess a duration, which is how
		// truncated bundles got analyzed as if they were whole.
		bufferPercent: status.bufferPercent,
		peakBufferPercent: status.peakBufferPercent,
		bufferSizeKb: status.bufferSizeKb,
		autoStopRequested: status.autoStopRequested,
		autoStopReason: status.autoStopReason,
		maxDurationMs: status.maxDurationMs,
		remainingMs: status.remainingMs,
		sendTo: status.sendTo,
		unavailableReason: status.unavailableReason,
		requestId: message.requestId,
	});
}

/**
 * Handle profiling_stop - stop the capture and write the bundle to `outputPath`.
 *
 * Unlike the desktop flow (which prompts for a save location), the CLI supplies
 * an absolute output path so external scripts can capture -> analyze -> loop
 * unattended. The trace is flushed to a temp file first (ending the recording
 * overhead immediately), then compressed into the .zip bundle at `outputPath`.
 */
export async function handleProfilingStop(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sendResult = (success: boolean, extra?: Record<string, unknown>) => {
		ctx.send(client, {
			type: 'profiling_stop_result',
			success,
			...extra,
			requestId: message.requestId,
		});
	};

	const outputPath = typeof message.outputPath === 'string' ? message.outputPath : '';
	if (!outputPath) {
		sendResult(false, { error: 'Missing outputPath' });
		return;
	}
	// The CLI resolves to an absolute path (it knows the user's cwd); the app's
	// cwd is unrelated, so reject relative paths rather than guess.
	if (!path.isAbsolute(outputPath)) {
		sendResult(false, { error: `outputPath must be absolute, got: ${outputPath}` });
		return;
	}

	if (!getProfilingStatus().active) {
		sendResult(false, { error: 'No active profiling recording to stop' });
		return;
	}

	const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const tracePath = path.join(app.getPath('temp'), `maestro-trace-${timestamp}.json`);

	try {
		const outcome = await stopProfiling(tracePath);
		const { durationMs } = outcome;
		// Ensure the destination directory exists so callers can point at a fresh
		// output dir per loop iteration without pre-creating it.
		await fs.mkdir(path.dirname(outputPath), { recursive: true });
		const finalized = await finalizeCapture(tracePath, outputPath, outcome);
		logger.info(`[Profiling] CLI capture saved: ${finalized.path} (${durationMs}ms trace)`);
		// A target chosen at start is honored when the CLI stops, too.
		const sendNewTab = ctx.callbacks.newAITabWithPrompt;
		const handoff =
			outcome.sendTo && sendNewTab
				? await handOffProfileToAgent(finalized.path, outcome.sendTo, sendNewTab)
				: outcome.sendTo
					? {
							...outcome.sendTo,
							delivered: false,
							error: 'Maestro desktop cannot open agent tabs right now',
						}
					: null;
		// An unattended capture -> analyze loop has nobody watching a modal, so
		// completeness travels in the result. A caller that keeps analyzing
		// truncated bundles without knowing it is the failure mode this whole
		// change exists to end.
		sendResult(true, {
			path: finalized.path,
			bundleSizeBytes: finalized.bundleSizeBytes,
			traceSizeBytes: finalized.traceSizeBytes,
			durationMs,
			peakBufferPercent: outcome.peakBufferPercent,
			autoStopped: outcome.autoStopped,
			autoStopReason: outcome.autoStopReason,
			bufferExhausted: outcome.bufferExhausted,
			handoff,
		});
	} catch (error) {
		const errMsg = error instanceof Error ? error.message : String(error);
		sendResult(false, { error: `Failed to save profile: ${errMsg}` });
	} finally {
		await fs.rm(tracePath, { force: true }).catch(() => {});
	}
}

export const PROFILING_HANDLERS: Record<string, MessageHandlerFn> = {
	profiling_start: handleProfilingStart,
	profiling_stop: handleProfilingStop,
	profiling_status: handleProfilingStatus,
};

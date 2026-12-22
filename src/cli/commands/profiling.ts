// Profiling commands - start/stop/status a Chromium performance capture in the
// running Maestro desktop app, driven externally so scripts can capture ->
// analyze -> loop while iterating on performance.
//
// contentTracing is an Electron main-process API; the CLI has no Electron, so
// every subcommand routes through the desktop app over the WS bridge.

import { withMaestroClient } from '../services/maestro-client';
import { readSessions, resolveAgentId } from '../services/storage';
import { resolveCliPath } from '../utils/parse';
import {
	parseProfilingMaxDuration,
	profilingMaxDurationMs,
	type ProfilingHandoffResult,
	type ProfilingSendTarget,
	type ProfilingStartOptions,
} from '../../shared/profilingOptions';

/**
 * Stopping a capture compresses the raw trace (can be hundreds of MB) into the
 * .zip bundle, which takes tens of seconds for a long recording. Give the stop
 * command far more headroom than the default 10s command timeout.
 */
const STOP_TIMEOUT_MS = 180_000;

interface StartOptions {
	max?: string;
	sendTo?: string;
	json?: boolean;
}

interface StopOptions {
	output?: string;
	json?: boolean;
}

interface StatusOptions {
	json?: boolean;
}

/** Seconds as the dialog writes them: "30s", "2m". */
function formatCap(ms: number): string {
	const seconds = Math.round(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

/**
 * Turn `--max` / `--send-to` into the options the desktop start dialog sends.
 * Throws with a user-facing message on a bad value or an unknown agent.
 */
export function resolveProfilingStartOptions(options: StartOptions): ProfilingStartOptions {
	let maxDurationMs: number | null = null;
	if (options.max !== undefined) {
		const parsed = parseProfilingMaxDuration(options.max);
		if ('error' in parsed) throw new Error(parsed.error);
		maxDurationMs = profilingMaxDurationMs(parsed.id);
	}
	let sendTo: ProfilingSendTarget | null = null;
	if (options.sendTo !== undefined) {
		const agentId = resolveAgentId(options.sendTo);
		const agentName = readSessions().find((s) => s.id === agentId)?.name || agentId;
		sendTo = { agentId, agentName };
	}
	return { maxDurationMs, sendTo };
}

function fail(errMsg: string, json?: boolean): never {
	if (json) {
		console.log(JSON.stringify({ success: false, error: errMsg }));
	} else {
		console.error(`Error: ${errMsg}`);
	}
	process.exit(1);
}

export async function profilingStart(options: StartOptions): Promise<void> {
	let startOptions: ProfilingStartOptions;
	try {
		startOptions = resolveProfilingStartOptions(options);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
	// Either option hands the END of the capture to the app: the cap (or a full
	// buffer) ends it, and it is saved to the Desktop and given to the agent.
	const appFinished = startOptions.maxDurationMs !== null || startOptions.sendTo !== null;

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<{
				success: boolean;
				active?: boolean;
				startedAt?: number;
				categories?: string[];
				maxDurationMs?: number | null;
				sendTo?: ProfilingSendTarget | null;
				error?: string;
			}>(
				{
					type: 'profiling_start',
					maxDurationMs: startOptions.maxDurationMs,
					sendTo: startOptions.sendTo,
				},
				'profiling_start_result'
			)
		);

		if (result.success) {
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						active: result.active,
						maxDurationMs: result.maxDurationMs ?? null,
						sendTo: result.sendTo ?? null,
					})
				);
			} else if (appFinished) {
				console.log('Performance profiling started. Reproduce the slowness.');
				console.log(
					startOptions.maxDurationMs !== null
						? `  Ends after ${formatCap(startOptions.maxDurationMs)}, or sooner if the trace buffer fills.`
						: '  Ends when the trace buffer fills.'
				);
				console.log('  The app saves the profile to your Desktop when it ends.');
				if (startOptions.sendTo) {
					console.log(`  Then ${startOptions.sendTo.agentName} gets it in a new tab for analysis.`);
				}
				console.log('  Stop sooner with: maestro-cli profiling stop --output <path.zip>');
			} else {
				console.log('Performance profiling started. Reproduce the slowness, then run:');
				console.log('  maestro-cli profiling stop --output <path.zip>');
				// How long a capture can run is set by trace-buffer pressure, not by
				// the clock: a busy app fills the buffer in a fraction of the time a
				// quiet one takes, and everything past full is dropped without a word.
				// Point at the one command that can actually answer "is it time yet".
				console.log('');
				console.log('Watch buffer pressure with `maestro-cli profiling status` and stop');
				console.log('before it reaches 85% - past that, events are dropped.');
			}
		} else {
			const errMsg = result.error || 'Failed to start profiling';
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: errMsg }));
			} else {
				console.error(`Error: ${errMsg}`);
			}
			process.exit(1);
		}
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function profilingStop(options: StopOptions): Promise<void> {
	if (!options.output || !options.output.trim()) {
		console.error('Error: --output <path> is required (where the .zip bundle is written)');
		process.exit(1);
	}

	const outputPath = resolveCliPath(options.output);

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<{
				success: boolean;
				path?: string;
				bundleSizeBytes?: number;
				traceSizeBytes?: number;
				durationMs?: number;
				peakBufferPercent?: number;
				autoStopped?: boolean;
				bufferExhausted?: boolean;
				handoff?: ProfilingHandoffResult | null;
				error?: string;
			}>({ type: 'profiling_stop', outputPath }, 'profiling_stop_result', STOP_TIMEOUT_MS)
		);

		if (result.success) {
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						path: result.path,
						bundleSizeBytes: result.bundleSizeBytes,
						traceSizeBytes: result.traceSizeBytes,
						durationMs: result.durationMs,
						peakBufferPercent: result.peakBufferPercent,
						bufferExhausted: result.bufferExhausted,
						handoff: result.handoff ?? null,
					})
				);
			} else {
				console.log(`Profile saved: ${result.path}`);
				if (typeof result.durationMs === 'number') {
					console.log(`  Recording: ${(result.durationMs / 1000).toFixed(1)}s`);
				}
				// Say whether the bundle is whole. A scripted loop that keeps feeding
				// truncated captures to the analyzer gets confident answers about a
				// fragment, and nothing in the numbers reveals that.
				const peakPct = Math.round((result.peakBufferPercent ?? 0) * 100);
				if (result.bufferExhausted) {
					console.log(
						`  INCOMPLETE: trace buffer peaked at ${peakPct}% - events were dropped and ` +
							'this trace covers less time than the recording ran for.'
					);
				} else if (typeof result.peakBufferPercent === 'number') {
					console.log(`  Complete: peak trace-buffer usage ${peakPct}%, no events dropped.`);
				}
				if (result.handoff) {
					console.log(
						result.handoff.delivered
							? `  Sent to ${result.handoff.agentName} for analysis in a new tab.`
							: `  Not sent to ${result.handoff.agentName}: ${result.handoff.error || 'the agent did not accept it'}. The file is kept.`
					);
				}
			}
		} else {
			const errMsg = result.error || 'Failed to save profile';
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: errMsg }));
			} else {
				console.error(`Error: ${errMsg}`);
			}
			process.exit(1);
		}
	} catch (error) {
		const errMsg = error instanceof Error ? error.message : String(error);
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: errMsg }));
		} else {
			console.error(`Error: ${errMsg}`);
		}
		process.exit(1);
	}
}

export async function profilingStatus(options: StatusOptions): Promise<void> {
	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<{
				success: boolean;
				active?: boolean;
				startedAt?: number;
				elapsedMs?: number;
				categories?: string[];
				bufferPercent?: number;
				peakBufferPercent?: number;
				autoStopRequested?: boolean;
				autoStopReason?: 'buffer-full' | 'time-limit' | null;
				maxDurationMs?: number | null;
				remainingMs?: number | null;
				sendTo?: ProfilingSendTarget | null;
				unavailableReason?: string | null;
				error?: string;
			}>({ type: 'profiling_status' }, 'profiling_status_result')
		);

		if (options.json) {
			console.log(
				JSON.stringify({
					success: result.success,
					active: result.active ?? false,
					elapsedMs: result.elapsedMs ?? 0,
					// The field a polling loop should branch on: once this is true the
					// recording is at the edge of dropping events and should be stopped.
					bufferPercent: result.bufferPercent ?? 0,
					autoStopRequested: result.autoStopRequested ?? false,
					autoStopReason: result.autoStopReason ?? null,
					maxDurationMs: result.maxDurationMs ?? null,
					remainingMs: result.remainingMs ?? null,
					sendTo: result.sendTo ?? null,
					// Set when `profiling start` would be refused until the app restarts.
					unavailableReason: result.unavailableReason ?? null,
				})
			);
		} else if (result.active) {
			const secs = ((result.elapsedMs ?? 0) / 1000).toFixed(1);
			const bufferPct = Math.round((result.bufferPercent ?? 0) * 100);
			console.log(`Profiling is ACTIVE (recording for ${secs}s, trace buffer ${bufferPct}% full)`);
			if (typeof result.maxDurationMs === 'number') {
				const left = Math.ceil((result.remainingMs ?? 0) / 1000);
				console.log(`  Time cap ${formatCap(result.maxDurationMs)}, ${left}s left`);
			} else {
				console.log('  No time cap: runs until the trace buffer fills');
			}
			if (result.sendTo) {
				console.log(`  Result goes to ${result.sendTo.agentName}`);
			}
			if (result.autoStopRequested) {
				console.log(
					result.autoStopReason === 'time-limit'
						? '  Time cap reached: the app is ending and saving the capture.'
						: '  STOP NOW: the buffer is full enough that events are about to be dropped.'
				);
			}
		} else {
			console.log('Profiling is not active');
		}
		if (!options.json && result.unavailableReason) {
			console.log(`  ${result.unavailableReason}`);
		}
	} catch (error) {
		const errMsg = error instanceof Error ? error.message : String(error);
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: errMsg }));
		} else {
			console.error(`Error: ${errMsg}`);
		}
		process.exit(1);
	}
}

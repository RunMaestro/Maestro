/**
 * Recording state machine around Electron's `contentTracing`, plus the buffer
 * watchdog that decides when a recording has to end.
 *
 * contentTracing is a process-global singleton: only one recording can be in
 * flight across the whole app at a time. This module owns that single bit of
 * state so the IPC layer and the renderer always agree on whether profiling is
 * active. Nothing here runs while profiling is off, so the feature has no
 * steady-state cost.
 *
 * ## The buffer watchdog
 *
 * Chromium records into a fixed per-process ring of `TRACE_BUFFER_SIZE_KB`.
 * When it fills, events are dropped, and NOTHING in the app or the resulting
 * file says so - the trace simply covers less time than the recording ran for,
 * and every question asked of it is silently answered from a fragment.
 *
 * That is not hypothetical. Two field captures (Sep 2026) retained 22% and 43%
 * of their recordings. The guidance at the time was "keep captures short",
 * which asks a person to estimate trace-buffer pressure by looking at an app
 * window. Nobody can do that.
 *
 * So the buffer is polled while recording. Usage is reported live (the UI shows
 * it), and at {@link BUFFER_STOP_THRESHOLD} the watchdog calls the registered
 * auto-stop handler, which drives the same stop-and-save flow the user's own
 * "End Performance Profiling" does. The recording ends while its data is still
 * complete, instead of degrading into a fragment nobody knows to distrust.
 *
 * ## The tracing helper guard
 *
 * Chromium records through a helper process that starts with the first capture
 * and stays alive after it. If that helper dies, the next `startRecording()` in
 * the same app process aborts the MAIN process (a native PERFETTO_CHECK in
 * shared_memory_arbiter_impl.cc), which no try/catch can stop. So the helper is
 * remembered from the first capture on, and once it is lost every later start is
 * refused until the app restarts. The first capture in a process is always safe.
 */

import { app, contentTracing } from 'electron';
import { logger } from '../utils/logger';
import { buildTraceConfig, DEFAULT_TRACE_CATEGORIES, TRACE_BUFFER_SIZE_KB } from './categories';
import type { ProfilingStatus, StopProfilingOutcome } from './types';
import type {
	ProfilingAutoStopReason,
	ProfilingSendTarget,
	ProfilingStartOptions,
} from '../../shared/profilingOptions';

const LOG_CONTEXT = '[Profiling]';

/** Chromium's name for the helper process that `contentTracing` records through. */
const TRACING_SERVICE_NAME = 'tracing.mojom.TracingService';

/** Why a start is refused once the tracing helper is lost. Shown to the user as is. */
export const TRACING_HELPER_LOST_MESSAGE =
	'Performance capture is unavailable until Maestro restarts, because the tracing helper process stopped.';

/**
 * Fraction of the trace buffer at which a recording is stopped.
 *
 * Headroom matters more than squeezing out the last few percent: between two
 * polls a busy renderer can add tens of megabytes, and everything past 1.0 is
 * lost rather than merely unrecorded. Ending at 85% costs a few seconds of
 * window and guarantees the window is whole.
 */
export const BUFFER_STOP_THRESHOLD = 0.85;

/** How often buffer usage is sampled while recording. */
export const BUFFER_POLL_INTERVAL_MS = 1_000;

/**
 * Peak usage above which events were probably dropped.
 *
 * Deliberately far above {@link BUFFER_STOP_THRESHOLD}. A recording the
 * watchdog stopped on purpose peaks just past 85% and is COMPLETE - that is the
 * whole point of stopping there. Only a buffer that got close to actually full
 * (because usage jumped between two one-second polls, or because nothing was
 * watching) indicates loss.
 *
 * The first watchdog-stopped capture (Sep 18 2026) peaked at 87.6%, covered
 * 100% of its 53s recording, and still labelled itself INCOMPLETE - because
 * this used to be the stop threshold, which every successful auto-stop crosses
 * by definition. A flag that is always true says nothing.
 */
export const BUFFER_EXHAUSTED_THRESHOLD = 0.98;

/**
 * Who asked for this recording, which decides what happens when the buffer
 * fills.
 *
 * A desktop capture ends through the UI (save dialog, progress modal). A CLI
 * capture is unattended and already knows where its bundle goes, so raising a
 * save dialog in its face would hijack a scripted capture -> analyze loop and
 * write the bundle somewhere the script is not looking. CLI callers see
 * `autoStopRequested` in `profiling status` instead and stop themselves.
 */
export type ProfilingOrigin = 'desktop' | 'cli';

interface RecordingState {
	startedAt: number;
	origin: ProfilingOrigin;
	categories: string[];
	/** Most recent sampled buffer usage, 0-1. */
	bufferPercent: number;
	/** Highest usage seen during this recording, 0-1. */
	peakBufferPercent: number;
	/** True once the watchdog or the time cap has asked for a stop (only ever once). */
	autoStopRequested: boolean;
	/** Which of the two asked, so the message the user reads names the real reason. */
	autoStopReason: ProfilingAutoStopReason | null;
	pollTimer: NodeJS.Timeout | null;
	/** Time cap in ms chosen at start, or null for "until the buffer fills". */
	maxDurationMs: number | null;
	capTimer: NodeJS.Timeout | null;
	/** Agent that receives the saved bundle, whoever stops the recording. */
	sendTo: ProfilingSendTarget | null;
}

let recording: RecordingState | null = null;

/** True from the first start on; until then there is no helper to lose. */
let helperInUse = false;
/** Pid of the helper the first capture started, or null if it was not listed. */
let helperPid: number | null = null;
/** Never cleared: a replacement helper does not make the next start safe. */
let helperLost = false;

function findHelperPid(): number | null {
	return app.getAppMetrics().find((m) => m.serviceName === TRACING_SERVICE_NAME)?.pid ?? null;
}

/** Watch for the helper's death. Runs once, before the first capture starts it. */
function watchHelper(): void {
	if (helperInUse) return;
	helperInUse = true;
	app.on('child-process-gone', (_event, details) => {
		if (details.serviceName === TRACING_SERVICE_NAME) helperLost = true;
	});
}

/**
 * Whether the helper earlier captures used is gone. The pid check covers a death
 * whose event has not arrived yet. With no pid on record, the event decides alone.
 */
function isHelperLost(): boolean {
	if (!helperLost && helperPid !== null && findHelperPid() !== helperPid) helperLost = true;
	return helperLost;
}

/**
 * Called when the buffer watchdog decides the recording must end now.
 *
 * The handler is expected to drive the normal stop-and-save flow rather than
 * stopping the recording itself, so an automatic stop and a user-initiated one
 * take byte-identical paths - including the save dialog, the progress modal,
 * and the bundling. Registered once by the IPC layer.
 */
let autoStopHandler: ((reason: ProfilingAutoStopReason) => void) | null = null;

/** Register the auto-stop handler. Passing null clears it. */
export function setProfilingAutoStopHandler(
	handler: ((reason: ProfilingAutoStopReason) => void) | null
): void {
	autoStopHandler = handler;
}

export function isProfiling(): boolean {
	return recording !== null;
}

export function getProfilingStatus(): ProfilingStatus {
	const unavailableReason = isHelperLost() ? TRACING_HELPER_LOST_MESSAGE : null;
	if (!recording) {
		return {
			active: false,
			startedAt: 0,
			elapsedMs: 0,
			categories: [],
			bufferPercent: 0,
			peakBufferPercent: 0,
			bufferSizeKb: TRACE_BUFFER_SIZE_KB,
			autoStopRequested: false,
			autoStopReason: null,
			maxDurationMs: null,
			remainingMs: null,
			sendTo: null,
			unavailableReason,
		};
	}
	const elapsedMs = Date.now() - recording.startedAt;
	return {
		active: true,
		startedAt: recording.startedAt,
		elapsedMs,
		categories: recording.categories,
		bufferPercent: recording.bufferPercent,
		peakBufferPercent: recording.peakBufferPercent,
		bufferSizeKb: TRACE_BUFFER_SIZE_KB,
		autoStopRequested: recording.autoStopRequested,
		autoStopReason: recording.autoStopReason,
		maxDurationMs: recording.maxDurationMs,
		remainingMs:
			recording.maxDurationMs === null ? null : Math.max(0, recording.maxDurationMs - elapsedMs),
		sendTo: recording.sendTo,
		unavailableReason,
	};
}

/**
 * Sample buffer usage once and trip the watchdog if the recording is close to
 * losing data.
 *
 * Failures are swallowed deliberately. A usage probe that throws (the tracing
 * service went away, the API is unavailable on this platform) must not kill the
 * recording it is only supposed to be observing - it just means the capture
 * runs unsupervised, which is exactly where this feature started.
 */
async function sampleBuffer(): Promise<void> {
	if (!recording) return;

	let percentage: number;
	try {
		const usage = await contentTracing.getTraceBufferUsage();
		percentage = usage?.percentage ?? 0;
	} catch (err) {
		logger.warn(`${LOG_CONTEXT} getTraceBufferUsage failed; capture is unsupervised`, undefined, {
			error: err instanceof Error ? err.message : String(err),
		});
		return;
	}

	// The recording may have been stopped while the probe was in flight.
	if (!recording) return;

	recording.bufferPercent = percentage;
	if (percentage > recording.peakBufferPercent) {
		recording.peakBufferPercent = percentage;
	}

	if (percentage < BUFFER_STOP_THRESHOLD || recording.autoStopRequested) return;

	logger.info(
		`${LOG_CONTEXT} Trace buffer at ${(percentage * 100).toFixed(0)}% after ` +
			`${Date.now() - recording.startedAt}ms; requesting auto-stop to keep the capture complete`
	);
	requestAutoStop('buffer-full');
}

/**
 * Ask for the recording to end now. The one path for both triggers - the buffer
 * watchdog and the time cap - so a capped capture ends exactly the way a full
 * buffer ends it: through the registered handler, which runs the ordinary
 * stop-and-save flow. Only the first request counts.
 */
function requestAutoStop(reason: ProfilingAutoStopReason): void {
	if (!recording || recording.autoStopRequested) return;
	recording.autoStopRequested = true;
	recording.autoStopReason = reason;

	if (recording.origin === 'cli') {
		// Nothing to do but flag it. The CLI owns its own output path and its own
		// stop call; taking the recording out from under it would be worse than a
		// truncated trace, because the bundle would land somewhere it never looks.
		logger.info(
			`${LOG_CONTEXT} CLI-owned capture: flagged autoStopRequested, waiting for the caller to stop`
		);
		return;
	}

	if (!autoStopHandler) {
		logger.warn(
			`${LOG_CONTEXT} No auto-stop handler registered; the buffer will overflow and ` +
				`the capture will be truncated`
		);
		return;
	}
	try {
		autoStopHandler(reason);
	} catch (err) {
		logger.error(`${LOG_CONTEXT} auto-stop handler threw`, undefined, err);
	}
}

function startBufferWatchdog(): void {
	if (!recording || recording.pollTimer) return;
	const timer = setInterval(() => {
		void sampleBuffer();
	}, BUFFER_POLL_INTERVAL_MS);
	// Never hold the process open for a profiling poll.
	timer.unref?.();
	recording.pollTimer = timer;
}

function stopBufferWatchdog(state: RecordingState): void {
	if (state.pollTimer) {
		clearInterval(state.pollTimer);
		state.pollTimer = null;
	}
	if (state.capTimer) {
		clearTimeout(state.capTimer);
		state.capTimer = null;
	}
}

/** End the recording through the auto-stop path once its time cap runs out. */
function startCapTimer(): void {
	if (!recording || recording.maxDurationMs === null || recording.capTimer) return;
	const { maxDurationMs } = recording;
	const timer = setTimeout(() => {
		if (!recording) return;
		recording.capTimer = null;
		logger.info(`${LOG_CONTEXT} Time limit of ${maxDurationMs}ms reached; requesting auto-stop`);
		requestAutoStop('time-limit');
	}, maxDurationMs);
	timer.unref?.();
	recording.capTimer = timer;
}

/**
 * Begin a recording. Returns the resulting status. No-ops (returns the existing
 * active status) if a recording is already in flight, so a double "Start" can
 * never desync the singleton.
 *
 * `options` carry the time cap and the agent that receives the bundle. They
 * stay with the recording, so whichever path stops it honors them.
 *
 * Throws {@link TRACING_HELPER_LOST_MESSAGE} without touching `contentTracing`
 * once the tracing helper is lost, because that call would abort the app.
 */
export async function startProfiling(
	categories: string[] = DEFAULT_TRACE_CATEGORIES,
	origin: ProfilingOrigin = 'desktop',
	options: ProfilingStartOptions = { maxDurationMs: null, sendTo: null }
): Promise<ProfilingStatus> {
	if (recording) {
		logger.warn(`${LOG_CONTEXT} startProfiling called while already recording; ignoring`);
		return getProfilingStatus();
	}

	if (isHelperLost()) {
		logger.warn(`${LOG_CONTEXT} Start refused: the tracing helper is gone`, undefined, {
			helperPid,
		});
		throw new Error(TRACING_HELPER_LOST_MESSAGE);
	}

	watchHelper();
	await contentTracing.startRecording(buildTraceConfig(categories));
	helperPid ??= findHelperPid();
	recording = {
		startedAt: Date.now(),
		origin,
		categories,
		bufferPercent: 0,
		peakBufferPercent: 0,
		autoStopRequested: false,
		autoStopReason: null,
		pollTimer: null,
		maxDurationMs:
			typeof options.maxDurationMs === 'number' && options.maxDurationMs > 0
				? options.maxDurationMs
				: null,
		capTimer: null,
		sendTo: options.sendTo,
	};
	startBufferWatchdog();
	startCapTimer();
	logger.info(
		`${LOG_CONTEXT} Recording started (${categories.length} categories, origin ${origin}` +
			`${recording.maxDurationMs !== null ? `, cap ${recording.maxDurationMs}ms` : ''}` +
			`${recording.sendTo ? `, send to ${recording.sendTo.agentName}` : ''})`
	);
	return getProfilingStatus();
}

/**
 * Stop the active recording and flush it to `outputPath`.
 *
 * The returned {@link StopProfilingOutcome} carries what the capture knows
 * about its own completeness. That travels into the bundle's metadata so a
 * trace can state whether it is whole, rather than leaving a reader to infer it
 * from a covered-window calculation that only ever produced a suspicion.
 *
 * Throws if nothing was recording so callers do not silently produce an empty
 * trace.
 */
export async function stopProfiling(outputPath: string): Promise<StopProfilingOutcome> {
	if (!recording) {
		throw new Error('No active profiling recording to stop');
	}

	const state = recording;
	const durationMs = Date.now() - state.startedAt;
	// Clear state before awaiting so a failure can't leave us wedged "recording",
	// and stop the watchdog so it cannot fire against a dead recording.
	stopBufferWatchdog(state);
	recording = null;

	try {
		await contentTracing.stopRecording(outputPath);
	} catch (err) {
		logger.error(`${LOG_CONTEXT} stopRecording failed`, undefined, err);
		throw err;
	}

	const outcome: StopProfilingOutcome = {
		durationMs,
		categories: state.categories,
		peakBufferPercent: state.peakBufferPercent,
		autoStopped: state.autoStopRequested,
		autoStopReason: state.autoStopReason,
		sendTo: state.sendTo,
		// Only a near-full buffer means loss. Crossing the STOP threshold is the
		// watchdog succeeding, not failing. Usage is sampled once a second, so
		// this cannot be certain either way - the analyzer corroborates it by
		// comparing the trace's covered window against the recording duration,
		// which is the one measurement that can actually see dropped events.
		bufferExhausted: state.peakBufferPercent >= BUFFER_EXHAUSTED_THRESHOLD,
	};

	logger.info(
		`${LOG_CONTEXT} Recording stopped after ${durationMs}ms ` +
			`(peak buffer ${(state.peakBufferPercent * 100).toFixed(0)}%` +
			`${state.autoStopRequested ? ', auto-stopped' : ''}) -> ${outputPath}`
	);
	return outcome;
}

/**
 * @file wake-stall-guard.ts
 * @description Gets agent turns moving again after the machine wakes from sleep.
 *
 * A turn that was waiting on its provider when the lid closed holds an HTTPS
 * stream the server gave up on long ago. The laptop never heard the server
 * close it (it was asleep), so on wake the provider CLI sits reading a dead
 * socket: no output, no error, no exit, until its own request timeout fires
 * minutes later, if it fires at all. The tab shows Thinking forever, an Auto Run
 * stops advancing, and everything queued behind the turn waits with it.
 *
 * A turn that FAILED across the sleep needs nothing from here: the CLI reports
 * a connection error, which classifies as `network_error`, and Agent Resilience
 * resends it (or resumes the Auto Run) like any other outage. This guard covers
 * only the turn that stays silent.
 *
 * After a real sleep (`MIN_SLEEP_MS`), every renderer-owned turn that existed
 * before the sleep and was waiting on the model gets a probe. Any output at all
 * within `GRACE_MS` proves the stream survived and drops the probe. Silence past
 * it fails the turn through the normal error path, as a `network_error` stamped
 * `interruption: 'system-sleep'`, and then kills the process. From there the
 * renderer's existing machinery takes over: a chat turn is resent with a note
 * telling the agent to continue rather than start over, an Auto Run resumes its
 * current task, and an agent with auto-retry off shows the error instead of a
 * spinner that never ends.
 *
 * A turn running a local tool at sleep time is left alone. Its tool kept running
 * on its own clock and its next model call opens a fresh connection, so silence
 * there means a long build or test run, not a dead stream.
 *
 * Electron-free so it can be unit tested; wired to `powerMonitor` in
 * `src/main/index.ts`.
 */

import type { AgentError, ManagedProcess } from './types';
import { AGENT_LIVENESS_EVENTS } from '../utils/agent-liveness';
import { REGEX_AI_TAB_ID, REGEX_BATCH_SESSION } from '../constants';

/** Sleeps shorter than this usually leave the provider connection intact. */
export const WAKE_STALL_MIN_SLEEP_MS = 60 * 1000;

/**
 * How long a turn may stay silent after wake before it is declared stalled.
 * Long enough for a slow extended-thinking block to land, short enough that the
 * user is not left staring at a dead Thinking pill.
 */
export const WAKE_STALL_GRACE_MS = 3 * 60 * 1000;

/** Message the user sees on the outage card and in the error, if retry is off. */
export const WAKE_STALL_MESSAGE =
	'The connection to the provider was lost while the computer slept. Restarting the turn.';

/**
 * Process events that prove output arrived. The liveness list plus the raw
 * streams: any byte at all means the connection is alive.
 */
const WAKE_LIVENESS_EVENTS = [...AGENT_LIVENESS_EVENTS, 'raw-stdout', 'stderr'] as const;

type Listener = (sessionId: string, ...rest: unknown[]) => void;

/** The slice of ProcessManager the guard needs. */
export interface WakeStallProcessSource {
	getAll(): ManagedProcess[];
	get(sessionId: string): ManagedProcess | undefined;
	on(event: string, listener: Listener): unknown;
	off(event: string, listener: Listener): unknown;
	failStalledTurn(sessionId: string, error: AgentError): boolean;
}

export interface WakeStallGuardDeps {
	processManager: WakeStallProcessSource;
	logger: {
		info(message: string, context?: string, data?: unknown): void;
		warn(message: string, context?: string, data?: unknown): void;
	};
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	graceMs?: number;
	minSleepMs?: number;
}

export interface WakeStallGuard {
	/** Call from `powerMonitor` `resume` with the measured sleep gap. */
	noteResume(sleptMs: number): void;
	/** Call from `powerMonitor` `suspend`: a probe must not span a second sleep. */
	noteSuspend(): void;
	/** Session ids currently being watched. For tests and logging. */
	watching(): string[];
	dispose(): void;
}

const CONTEXT = 'WakeStallGuard';

/**
 * Whether this process is a turn the renderer owns and Agent Resilience can
 * recover: a chat tab (`{agentId}-ai-{tabId}`) or an Auto Run task
 * (`{agentId}-batch-{ts}`). Group Chat, consults, Cue and the background
 * helpers have their own watchdogs and their own recovery.
 */
function isRecoverableTurn(proc: ManagedProcess): boolean {
	if (proc.isTerminal) return false;
	const id = proc.sessionId;
	if (id.startsWith('group-chat-')) return false;
	return REGEX_AI_TAB_ID.test(id) || REGEX_BATCH_SESSION.test(id);
}

/** True when the turn is waiting on the model rather than finished or in a local tool. */
function isAwaitingModel(proc: ManagedProcess): boolean {
	if (proc.resultEmitted || proc.errorEmitted || proc.interrupted) return false;
	return (proc.emittedToolCallIds?.size ?? 0) === 0;
}

export function createWakeStallGuard(deps: WakeStallGuardDeps): WakeStallGuard {
	const { processManager, logger } = deps;
	const now = deps.now ?? Date.now;
	const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
	const graceMs = deps.graceMs ?? WAKE_STALL_GRACE_MS;
	const minSleepMs = deps.minSleepMs ?? WAKE_STALL_MIN_SLEEP_MS;

	/** Watched session id -> the exact process probed (a respawn is not the same turn). */
	const probes = new Map<string, ManagedProcess>();
	let timer: unknown = null;
	let listening = false;

	const onLiveness: Listener = (sessionId) => {
		if (probes.delete(sessionId)) {
			logger.info('Turn produced output after wake; connection is alive', CONTEXT, {
				sessionId,
			});
			if (probes.size === 0) stop();
		}
	};

	function listen(): void {
		if (listening) return;
		for (const event of WAKE_LIVENESS_EVENTS) processManager.on(event, onLiveness);
		listening = true;
	}

	function stop(): void {
		if (timer !== null) clearTimer(timer);
		timer = null;
		if (listening) {
			for (const event of WAKE_LIVENESS_EVENTS) processManager.off(event, onLiveness);
			listening = false;
		}
		probes.clear();
	}

	function expire(): void {
		timer = null;
		const stalled = [...probes.entries()];
		stop();
		for (const [sessionId, probed] of stalled) {
			const current = processManager.get(sessionId);
			// Exited, or replaced by a newer spawn: that turn is not ours to fail.
			if (current !== probed || !isAwaitingModel(current)) continue;
			logger.warn('Turn stayed silent after wake; failing it so it can be recovered', CONTEXT, {
				sessionId,
				toolType: current.toolType,
				graceMs,
			});
			processManager.failStalledTurn(sessionId, {
				type: 'network_error',
				message: WAKE_STALL_MESSAGE,
				recoverable: true,
				agentId: current.toolType,
				sessionId,
				timestamp: now(),
				interruption: 'system-sleep',
			});
		}
	}

	return {
		noteResume(sleptMs) {
			// Duplicate resume events from one wake measure 0 and land here harmlessly.
			if (sleptMs < minSleepMs) return;
			stop();
			const sleptSince = now() - sleptMs;
			for (const proc of processManager.getAll()) {
				// Only turns that were in flight across the sleep.
				if (proc.startTime > sleptSince) continue;
				if (!isRecoverableTurn(proc) || !isAwaitingModel(proc)) continue;
				probes.set(proc.sessionId, proc);
			}
			if (probes.size === 0) return;
			logger.info(
				`Watching ${probes.size} turn(s) that were waiting on the model across a ${Math.round(sleptMs / 1000)}s sleep`,
				CONTEXT,
				{ sessionIds: [...probes.keys()], graceMs }
			);
			listen();
			timer = setTimer(expire, graceMs);
		},
		noteSuspend() {
			stop();
		},
		watching() {
			return [...probes.keys()];
		},
		dispose() {
			stop();
		},
	};
}

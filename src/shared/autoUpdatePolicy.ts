/**
 * Automatic updates: when an unattended restart into a downloaded update may
 * happen, and what it must save first.
 *
 * The rules, in order:
 *
 * 1. An interactive turn in flight (or queued work waiting) holds the restart
 *    until it is idle. A turn killed mid-flight cannot be replayed safely: the
 *    provider session survives the restart, but re-sending the prompt would run
 *    its tool calls a second time. Interactive turns take minutes, so waiting
 *    costs little.
 * 2. Nothing running: restart now.
 * 3. An Auto Run projected to finish within the wait window holds the restart
 *    until it ends. A restart re-runs the task in flight, so a short wait is
 *    cheaper than a resume.
 * 4. Every remaining Auto Run is projected to run longer than the window (or
 *    cannot be projected at all: goal runs, unbounded loops, a run parked on an
 *    error): restart now ONLY if every one of them resumes after the restart
 *    with its elapsed clock and Usage Dashboard row (see
 *    `autorunRestartResume.ts`). A run this client cannot save (a mirror of
 *    another client's run, one already stopping) holds the restart until it ends.
 *
 * Pure and import-light so the renderer hook, its tests and any CLI read share
 * one definition.
 */

import { estimateAutoRunEta, type AutoRunEtaInput } from './autorunProgress';

/** Default wait window, in hours, for Auto Runs that will finish soon. */
export const AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS = 6;

/** Longest wait window the setting accepts (30 days). */
export const AUTO_UPDATE_MAX_WAIT_HOURS_CAP = 24 * 30;

const HOUR_MS = 60 * 60 * 1000;

/**
 * The wait window a stored value means: whole hours, 0 to the cap. 0 means
 * "never wait for an Auto Run that can resume". A missing or broken value falls
 * back to the default.
 */
export function normalizeAutoUpdateMaxWaitHours(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS;
	}
	return Math.min(AUTO_UPDATE_MAX_WAIT_HOURS_CAP, Math.max(0, Math.floor(value)));
}

/** The run-state fields a projection reads (a structural subset of `BatchRunState`). */
export interface AutoRunProjectionInput extends AutoRunEtaInput {
	loopEnabled?: boolean;
	/** 0-based loop pass in flight. */
	loopIteration?: number;
	/** Loop cap; null or undefined loops forever. */
	maxLoops?: number | null;
	/** Parked on an agent error, waiting for the user. */
	errorPaused?: boolean;
}

export type AutoRunProjection =
	/** Projected active time left, across every pass still to run. */
	| { kind: 'eta'; remainingMs: number }
	/** Too few tasks done in this run to project its pace yet. */
	| { kind: 'warming-up' }
	/** No finish can be projected: goal run, unbounded loop, or parked on an error. */
	| { kind: 'unbounded' };

/**
 * How long a run has left. A looping run with a cap adds one full pass per
 * pass still to run, at this run's own pace; an uncapped loop never ends on
 * its own, so it is unbounded.
 */
export function projectAutoRunRemaining(input: AutoRunProjectionInput): AutoRunProjection {
	if (input.errorPaused) return { kind: 'unbounded' };
	if (input.loopEnabled && (input.maxLoops === null || input.maxLoops === undefined)) {
		return { kind: 'unbounded' };
	}
	const eta = estimateAutoRunEta(input);
	if (!eta.available) {
		return eta.reason === 'warming-up' ? { kind: 'warming-up' } : { kind: 'unbounded' };
	}
	let remainingMs = eta.remainingMs;
	if (input.loopEnabled && typeof input.maxLoops === 'number') {
		const passesAfterThis = Math.max(0, input.maxLoops - (input.loopIteration ?? 0) - 1);
		remainingMs += passesAfterThis * input.totalTasksAcrossAllDocs * eta.msPerTask;
	}
	return { kind: 'eta', remainingMs };
}

export interface AutoUpdateRunInput {
	/** Agent the run executes on. */
	sessionId: string;
	/**
	 * This client can save the run, and the next launch continues it with its
	 * elapsed clock and Usage Dashboard row (`selectResumableAutoRunIds`).
	 */
	resumable: boolean;
	projection: AutoRunProjection;
}

export interface AutoUpdateRestartInput {
	/** A turn outside Auto Run is in flight, or queued work is waiting to run. */
	interactiveWork: boolean;
	runs: AutoUpdateRunInput[];
	/** Wait window for Auto Runs that will finish soon, in hours. */
	maxWaitHours: number;
}

export type AutoUpdateWaitReason =
	/** An interactive turn or queued work is in flight. */
	| 'interactive-work'
	/** At least one Auto Run is projected to finish within the wait window. */
	| 'auto-runs-finishing'
	/** A long Auto Run would not survive the restart. */
	| 'auto-run-not-resumable';

export type AutoUpdateRestartDecision =
	| {
			action: 'restart';
			/** Auto Runs to save before the restart so the next launch continues them. */
			resumeSessionIds: string[];
	  }
	| {
			action: 'wait';
			reason: AutoUpdateWaitReason;
			/** Auto Runs the restart is waiting on, when it waits on runs. */
			sessionIds: string[];
	  };

/** Decide whether an update restart may happen now. */
export function decideAutoUpdateRestart(
	input: AutoUpdateRestartInput,
	options?: { skipAutoRunWait?: boolean }
): AutoUpdateRestartDecision {
	if (input.interactiveWork) {
		return { action: 'wait', reason: 'interactive-work', sessionIds: [] };
	}

	if (!options?.skipAutoRunWait) {
		const maxWaitMs = normalizeAutoUpdateMaxWaitHours(input.maxWaitHours) * HOUR_MS;
		// A run still warming up gets the benefit of the doubt: it will have a
		// projection within a few tasks. A 0-hour window waits for nothing.
		const finishingSoon = input.runs.filter(
			({ projection }) =>
				(projection.kind === 'warming-up' && maxWaitMs > 0) ||
				(projection.kind === 'eta' && projection.remainingMs <= maxWaitMs)
		);
		if (finishingSoon.length > 0) {
			return {
				action: 'wait',
				reason: 'auto-runs-finishing',
				sessionIds: finishingSoon.map((run) => run.sessionId),
			};
		}
	}

	const notResumable = input.runs.filter((run) => !run.resumable);
	if (notResumable.length > 0) {
		return {
			action: 'wait',
			reason: 'auto-run-not-resumable',
			sessionIds: notResumable.map((run) => run.sessionId),
		};
	}

	return { action: 'restart', resumeSessionIds: input.runs.map((run) => run.sessionId) };
}

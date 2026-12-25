import { clearPendingSteeringNotes } from '../../../services/autoRunSteering';
import { untrackAutoRunLaunch } from '../../../services/autoRunRestartResume';
import { logger } from '../../../utils/logger';
import type { MutableRefObject } from 'react';
import type { ErrorResolutionEntry } from './useBatchControlActions';
import type { UseTimeTrackingReturn } from '../useTimeTracking';

/** One launch, as its runner tells {@link guardAutoRun} how far it got. */
export interface AutoRunLaunch {
	/** The run is on screen and holds what a run holds. Until then the runner's setup undoes itself. */
	published: boolean;
	/** What only this kind of run holds, given back when it ends. */
	release?: () => Promise<void>;
}

export interface AutoRunGuardDeps {
	stopRequestedRefs: MutableRefObject<Record<string, boolean>>;
	errorResolutionRefs: MutableRefObject<Record<string, ErrorResolutionEntry>>;
	timeTracking: UseTimeTrackingReturn;
	isMountedRef: MutableRefObject<boolean>;
	onProcessQueueAfterCompletion?: (sessionId: string) => void;
	/** Reports the run as failed and takes it off the screen; see `useBatchKillAction`. */
	endFailedRun: (sessionId: string, error: unknown) => Promise<void>;
}

/**
 * Run an Auto Run to its end and give back what it holds, also when it throws. An error the loop
 * did not expect otherwise leaves the agent "already active" and the computer awake until the app
 * restarts. The error still reaches the caller.
 */
export async function guardAutoRun(
	sessionId: string,
	deps: AutoRunGuardDeps,
	body: (launch: AutoRunLaunch) => Promise<void>
): Promise<void> {
	const launch: AutoRunLaunch = { published: false };
	const release = async () => {
		deps.timeTracking.stopTracking(sessionId);
		delete deps.errorResolutionRefs.current[sessionId];
		delete deps.stopRequestedRefs.current[sessionId];
		window.maestro.power.removeReason(`autorun:${sessionId}`);
		untrackAutoRunLaunch(sessionId);
		await launch.release?.();
	};
	try {
		await body(launch);
	} catch (error) {
		if (!launch.published) throw error;
		logger.error('[AutoRun] The run ended on an unexpected error:', undefined, error);
		clearPendingSteeringNotes(sessionId);
		// It reads the elapsed time before its first await, so the release can follow at once: the
		// report can wait for processes to exit, and by then a newer run may own what is released.
		const reported = deps.endFailedRun(sessionId, error).catch((endError) => {
			logger.error('[AutoRun] Could not report the failed run:', undefined, endError);
		});
		await release();
		await reported;
		const processQueue = deps.onProcessQueueAfterCompletion;
		if (deps.isMountedRef.current && processQueue) setTimeout(() => processQueue(sessionId), 0);
		throw error;
	}
	if (launch.published) await release();
}

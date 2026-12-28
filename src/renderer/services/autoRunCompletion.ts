/**
 * What the end of an Auto Run raises, for every run this window draws: the
 * "Auto-Run Complete" toast, and the report that fires Cue's
 * `autorun.completed` subscriptions (`reportAutoRunCompletedToCue()`).
 *
 * A run this window drives raises it from its own end (`onComplete` in `useBatchHandlers`). A run a
 * Federation host drives for a hosted agent is drawn here as a mirror (`applyAutoRunMirrorFrame()`),
 * and its end is the host's last frame: the host sync (`hostedAgentSync.ts`) raises the same toast,
 * with the same words, from the last state the mirror drew. Only the toast and the Cue report: a
 * desktop host credits its own run (achievements, leaderboard), so this window must not count it a
 * second time.
 */

import type { CueAutoRunEndStatus } from '../../shared/cue/contracts';
import type { BatchRunState } from '../types';
import type { BatchCompleteInfo } from '../hooks/batch/useBatchProcessor';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import { notifyToast } from '../stores/notificationStore';
import { useSessionStore } from '../stores/sessionStore';
import { queueAutoRunReview } from './autoRunProgramme';
import { cueService } from './cue';

/** What the toast and the Cue report read off a finished run. */
export type AutoRunCompleteToastInfo = Pick<
	BatchCompleteInfo,
	| 'sessionId'
	| 'sessionName'
	| 'completedTasks'
	| 'totalTasks'
	| 'wasStopped'
	| 'elapsedTimeMs'
	| 'documents'
	| 'failed'
	| 'halted'
> &
	Partial<Pick<BatchCompleteInfo, 'programmeEntryId' | 'cueRunId'>>;

/**
 * How a finished run reads to Cue: ended on an agent error, ended early (Stop, Kill, or the
 * agent's own halt marker), or ran out.
 */
export function autoRunEndStatus(
	info: Pick<BatchCompleteInfo, 'wasStopped' | 'failed' | 'halted'>
): CueAutoRunEndStatus {
	if (info.failed) return 'failed';
	return info.wasStopped || info.halted ? 'stopped' : 'completed';
}

/**
 * Tell Cue an Auto Run ended, so `autorun.completed` subscriptions fire. Once per run, from the
 * same two places that raise the toast: a run this window drives, and a hosted run's last frame.
 * Fire and forget: the answer (how many subscriptions fired) is nothing the run's end waits on.
 */
export function reportAutoRunCompletedToCue(info: AutoRunCompleteToastInfo): void {
	void cueService.notifyAutoRunCompleted({
		sessionId: info.sessionId,
		documents: info.documents ?? [],
		completedTasks: info.completedTasks,
		totalTasks: info.totalTasks,
		status: autoRunEndStatus(info),
		elapsedTimeMs: info.elapsedTimeMs,
		...(info.cueRunId ? { cueRunId: info.cueRunId } : {}),
	});
}

/**
 * The group a toast names for an agent, falling back to the parent's group for a worktree child
 * whose groupId may not be in sync.
 */
export function resolveAutoRunGroupName(
	sessionId: string,
	sessions: { id: string; groupId?: string; parentSessionId?: string }[],
	groups: { id: string; name: string }[]
): string {
	const session = sessions.find((s) => s.id === sessionId);
	const effectiveGroupId =
		session?.groupId ||
		(session?.parentSessionId
			? sessions.find((s) => s.id === session.parentSessionId)?.groupId
			: undefined);
	const group = effectiveGroupId ? groups.find((g) => g.id === effectiveGroupId) : null;
	return group?.name || 'Ungrouped';
}

/**
 * Raise the "Auto-Run Complete" toast for a finished run, and queue its review.
 * Each run gets its own toast (and inbox entry) carrying its own run id, and
 * its own place in the review queue: runs that finish together never replace
 * one another. Nothing opens here: the queue opens by itself once the user is
 * not typing or dictating (`useAutoRunReviewAutoOpen()`).
 */
export function notifyAutoRunComplete(info: AutoRunCompleteToastInfo): void {
	if (info.programmeEntryId) {
		queueAutoRunReview({ sessionId: info.sessionId, entryId: info.programmeEntryId });
	}
	const { sessions, groups } = useSessionStore.getState();
	const allDone = info.completedTasks === info.totalTasks;
	const type = info.wasStopped ? 'warning' : allDone ? 'success' : 'info';
	let message: string;
	if (info.wasStopped) {
		message = `Stopped after completing ${info.completedTasks} of ${info.totalTasks} tasks`;
	} else if (allDone) {
		message = `All ${info.totalTasks} ${info.totalTasks === 1 ? 'task' : 'tasks'} completed successfully`;
	} else {
		message = `Completed ${info.completedTasks} of ${info.totalTasks} tasks`;
	}
	notifyToast({
		type,
		title: 'Auto-Run Complete',
		message,
		group: resolveAutoRunGroupName(info.sessionId, sessions, groups),
		project: info.sessionName,
		taskDuration: info.elapsedTimeMs,
		sessionId: info.sessionId,
		// Another way into the programme, for when its automatic open was dismissed.
		...(info.programmeEntryId
			? {
					actionLabel: 'View programme',
					actionClick: {
						kind: 'open-autorun-programme' as const,
						sessionId: info.sessionId,
						entryId: info.programmeEntryId,
					},
				}
			: {}),
	});
}

/**
 * The toast's facts for a mirrored run that just ended, from the last state the mirror drew, as the
 * local runners count them: a goal run on its 0 to 100 scale, a task run by the tasks done in THIS
 * run (tasks checked before it do not count) over the run's task total.
 */
export function mirroredRunCompleteInfo(
	sessionId: string,
	sessionName: string,
	last: BatchRunState,
	now: number = Date.now()
): AutoRunCompleteToastInfo {
	const elapsedTimeMs = last.startTime ? autoRunActiveElapsedMs(last, now) : 0;
	if (last.goalMode) {
		return {
			sessionId,
			sessionName,
			completedTasks: Math.round(Math.min(100, Math.max(0, last.goalProgress ?? 0))),
			totalTasks: 100,
			wasStopped: last.isStopping === true,
			elapsedTimeMs,
			documents: [],
		};
	}
	const completedTasks = Math.max(
		0,
		last.completedTasksAcrossAllDocs - (last.initialCompletedTasks ?? 0)
	);
	return {
		sessionId,
		sessionName,
		completedTasks,
		totalTasks: Math.max(last.totalTasksAcrossAllDocs, completedTasks),
		wasStopped: last.isStopping === true,
		elapsedTimeMs,
		documents: last.documents,
	};
}

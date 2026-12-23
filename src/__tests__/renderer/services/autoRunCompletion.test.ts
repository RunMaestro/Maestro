/**
 * What an Auto Run's end raises: the Cue report (`autorun.completed`), and the
 * finished notice with its queued review, one per run however close together
 * the runs finish.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
	autoRunEndStatus,
	notifyAutoRunComplete,
	reportAutoRunCompletedToCue,
} from '../../../renderer/services/autoRunCompletion';
import { useAutoRunReviewStore } from '../../../renderer/stores/autoRunReviewStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { resetStore } from '../../helpers/resetStores';
import type { ToastClickAction } from '../../../shared/toastClickAction';

const notifyAutoRunCompleted = vi.fn();

beforeEach(() => {
	notifyAutoRunCompleted.mockReset();
	notifyAutoRunCompleted.mockResolvedValue(0);
	(window as unknown as { maestro: Record<string, unknown> }).maestro = {
		...(window as unknown as { maestro?: Record<string, unknown> }).maestro,
		cue: { notifyAutoRunCompleted },
	};
});

const info = {
	sessionId: 'worker',
	sessionName: 'Worker',
	completedTasks: 3,
	totalTasks: 5,
	wasStopped: false,
	elapsedTimeMs: 42_000,
};

describe('autoRunEndStatus', () => {
	it('reads completed, stopped, and failed off a finished run', () => {
		expect(autoRunEndStatus({ wasStopped: false })).toBe('completed');
		expect(autoRunEndStatus({ wasStopped: true })).toBe('stopped');
		// Ending a run from an agent error pause also stops it: failed wins.
		expect(autoRunEndStatus({ wasStopped: true, failed: true })).toBe('failed');
		// A run that ran out with an agent error unresolved was never stopped.
		expect(autoRunEndStatus({ wasStopped: false, failed: true })).toBe('failed');
	});

	it("reads the agent's halt marker as stopped, though the run does not count as stopped", () => {
		expect(autoRunEndStatus({ wasStopped: false, halted: true })).toBe('stopped');
		expect(autoRunEndStatus({ wasStopped: false, halted: true, failed: true })).toBe('failed');
	});
});

describe('reportAutoRunCompletedToCue', () => {
	it('sends the run to Cue once, with its documents and status', () => {
		reportAutoRunCompletedToCue({ ...info, documents: ['phase-1', 'phase-2'] });

		expect(notifyAutoRunCompleted).toHaveBeenCalledTimes(1);
		expect(notifyAutoRunCompleted).toHaveBeenCalledWith({
			sessionId: 'worker',
			documents: ['phase-1', 'phase-2'],
			completedTasks: 3,
			totalTasks: 5,
			status: 'completed',
			elapsedTimeMs: 42_000,
		});
	});

	it('names the Cue run that launched the run, when one did', () => {
		reportAutoRunCompletedToCue({ ...info, cueRunId: 'cue-run-7' });

		expect(notifyAutoRunCompleted).toHaveBeenCalledWith(
			expect.objectContaining({ cueRunId: 'cue-run-7' })
		);
	});

	it('reports a goal run with no documents, and an error-ended run as failed', () => {
		reportAutoRunCompletedToCue({ ...info, wasStopped: true, failed: true });

		expect(notifyAutoRunCompleted).toHaveBeenCalledWith(
			expect.objectContaining({ documents: [], status: 'failed' })
		);
	});

	it('never throws into the end of the run when the report fails', async () => {
		notifyAutoRunCompleted.mockRejectedValue(new Error('bridge down'));

		expect(() => reportAutoRunCompletedToCue(info)).not.toThrow();
		// Let the rejected call settle inside the service's own handler.
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
});

describe('notifyAutoRunComplete: runs that finish together', () => {
	beforeEach(() => {
		resetStore(useAutoRunReviewStore);
		resetStore(useModalStore);
		resetStore(useNotificationStore);
		useNotificationStore.setState((state) => ({
			config: { ...state.config, historyEnabled: true, osNotificationsEnabled: false },
		}));
	});

	afterEach(() => {
		useNotificationStore.getState().clearToasts();
	});

	it('raises one notice and one inbox entry per run, each opening its own run, and queues each review', () => {
		const runs = ['run-1', 'run-2', 'run-3', 'run-4'];
		for (const [index, entryId] of runs.entries()) {
			notifyAutoRunComplete({ ...info, sessionId: `agent-${index}`, programmeEntryId: entryId });
		}

		const { toasts, history } = useNotificationStore.getState();
		const opened = (records: ReadonlyArray<{ actionClick?: ToastClickAction }>) =>
			records.map((toast) =>
				toast.actionClick?.kind === 'open-autorun-programme' ? toast.actionClick.entryId : null
			);
		expect(toasts).toHaveLength(4);
		expect(new Set(toasts.map((toast) => toast.id)).size).toBe(4);
		expect(opened(toasts)).toEqual(runs);
		expect(opened(history).sort()).toEqual(runs);

		expect(useAutoRunReviewStore.getState().queue.reviews.map((review) => review.entryId)).toEqual(
			runs
		);
		// Nothing opens here: each agent waits to open its run once the user is on it and free.
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
		expect(useAutoRunReviewStore.getState().pendingAutoOpen).toEqual({
			'agent-0': 'run-1',
			'agent-1': 'run-2',
			'agent-2': 'run-3',
			'agent-3': 'run-4',
		});
	});

	it('queues nothing for a run with no programme (a hosted run, or one from before programmes)', () => {
		notifyAutoRunComplete(info);
		expect(useNotificationStore.getState().toasts).toHaveLength(1);
		expect(useAutoRunReviewStore.getState().queue.reviews).toEqual([]);
	});
});

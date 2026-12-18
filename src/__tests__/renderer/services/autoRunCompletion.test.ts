/**
 * The Cue report an Auto Run's end raises (`autorun.completed`).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
	autoRunEndStatus,
	reportAutoRunCompletedToCue,
} from '../../../renderer/services/autoRunCompletion';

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

import { describe, it, expect } from 'vitest';
import {
	AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS,
	AUTO_UPDATE_MAX_WAIT_HOURS_CAP,
	decideAutoUpdateRestart,
	normalizeAutoUpdateMaxWaitHours,
	projectAutoRunRemaining,
	type AutoRunProjection,
	type AutoUpdateRunInput,
} from '../../shared/autoUpdatePolicy';

const HOUR = 60 * 60 * 1000;

function run(
	sessionId: string,
	projection: AutoRunProjection,
	resumable = true
): AutoUpdateRunInput {
	return { sessionId, resumable, projection };
}

describe('normalizeAutoUpdateMaxWaitHours', () => {
	it('keeps whole hours inside the range', () => {
		expect(normalizeAutoUpdateMaxWaitHours(6)).toBe(6);
		expect(normalizeAutoUpdateMaxWaitHours(2.9)).toBe(2);
		expect(normalizeAutoUpdateMaxWaitHours(0)).toBe(0);
	});

	it('clamps negatives to 0 and huge values to the cap', () => {
		expect(normalizeAutoUpdateMaxWaitHours(-3)).toBe(0);
		expect(normalizeAutoUpdateMaxWaitHours(1e9)).toBe(AUTO_UPDATE_MAX_WAIT_HOURS_CAP);
	});

	it('falls back to the default for a missing or broken value', () => {
		expect(normalizeAutoUpdateMaxWaitHours(undefined)).toBe(AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS);
		expect(normalizeAutoUpdateMaxWaitHours(Number.NaN)).toBe(AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS);
		expect(normalizeAutoUpdateMaxWaitHours('6')).toBe(AUTO_UPDATE_DEFAULT_MAX_WAIT_HOURS);
	});
});

describe('projectAutoRunRemaining', () => {
	const base = {
		totalTasksAcrossAllDocs: 10,
		completedTasksAcrossAllDocs: 4,
		initialCompletedTasks: 0,
		activeElapsedMs: 4 * HOUR, // 1 hour per task
	};

	it('projects remaining tasks times this run pace', () => {
		expect(projectAutoRunRemaining(base)).toEqual({ kind: 'eta', remainingMs: 6 * HOUR });
	});

	it('adds a full pass per capped loop pass still to run', () => {
		// Pass 0 of 3: this pass has 6 tasks left, then two more passes of 10.
		expect(
			projectAutoRunRemaining({ ...base, loopEnabled: true, loopIteration: 0, maxLoops: 3 })
		).toEqual({ kind: 'eta', remainingMs: 26 * HOUR });
		// Last pass: nothing after it.
		expect(
			projectAutoRunRemaining({ ...base, loopEnabled: true, loopIteration: 2, maxLoops: 3 })
		).toEqual({ kind: 'eta', remainingMs: 6 * HOUR });
	});

	it('treats an uncapped loop, a goal run and an error-parked run as unbounded', () => {
		expect(projectAutoRunRemaining({ ...base, loopEnabled: true, maxLoops: null })).toEqual({
			kind: 'unbounded',
		});
		expect(projectAutoRunRemaining({ ...base, goalMode: true })).toEqual({ kind: 'unbounded' });
		expect(projectAutoRunRemaining({ ...base, errorPaused: true })).toEqual({ kind: 'unbounded' });
		expect(projectAutoRunRemaining({ ...base, initialCompletedTasks: undefined })).toEqual({
			kind: 'unbounded',
		});
	});

	it('reports a run with too few tasks done as warming up', () => {
		expect(projectAutoRunRemaining({ ...base, completedTasksAcrossAllDocs: 1 })).toEqual({
			kind: 'warming-up',
		});
	});
});

describe('decideAutoUpdateRestart', () => {
	it('restarts at once when nothing is running', () => {
		expect(decideAutoUpdateRestart({ interactiveWork: false, runs: [], maxWaitHours: 6 })).toEqual({
			action: 'restart',
			resumeSessionIds: [],
		});
	});

	it('waits for an interactive turn, even with nothing else running', () => {
		expect(decideAutoUpdateRestart({ interactiveWork: true, runs: [], maxWaitHours: 6 })).toEqual({
			action: 'wait',
			reason: 'interactive-work',
			sessionIds: [],
		});
	});

	it('waits for Auto Runs projected to finish within the window', () => {
		const decision = decideAutoUpdateRestart({
			interactiveWork: false,
			runs: [run('a', { kind: 'eta', remainingMs: 5 * HOUR })],
			maxWaitHours: 6,
		});
		expect(decision).toEqual({ action: 'wait', reason: 'auto-runs-finishing', sessionIds: ['a'] });
	});

	it('waits for a short run before restarting a long one alongside it', () => {
		const decision = decideAutoUpdateRestart({
			interactiveWork: false,
			runs: [
				run('short', { kind: 'eta', remainingMs: HOUR }),
				run('long', { kind: 'eta', remainingMs: 72 * HOUR }),
			],
			maxWaitHours: 6,
		});
		expect(decision).toEqual({
			action: 'wait',
			reason: 'auto-runs-finishing',
			sessionIds: ['short'],
		});
	});

	it('waits while a run warms up, unless the window is 0', () => {
		const runs = [run('a', { kind: 'warming-up' })];
		expect(decideAutoUpdateRestart({ interactiveWork: false, runs, maxWaitHours: 6 }).action).toBe(
			'wait'
		);
		expect(decideAutoUpdateRestart({ interactiveWork: false, runs, maxWaitHours: 0 })).toEqual({
			action: 'restart',
			resumeSessionIds: ['a'],
		});
	});

	it('restarts now and resumes runs that outlast the window when every one can resume', () => {
		const decision = decideAutoUpdateRestart({
			interactiveWork: false,
			runs: [
				run('days', { kind: 'eta', remainingMs: 48 * HOUR }),
				run('goal', { kind: 'unbounded' }),
			],
			maxWaitHours: 6,
		});
		expect(decision).toEqual({ action: 'restart', resumeSessionIds: ['days', 'goal'] });
	});

	it('keeps waiting when a long run cannot resume', () => {
		const decision = decideAutoUpdateRestart({
			interactiveWork: false,
			runs: [
				run('days', { kind: 'eta', remainingMs: 48 * HOUR }),
				run('mirror', { kind: 'unbounded' }, false),
			],
			maxWaitHours: 6,
		});
		expect(decision).toEqual({
			action: 'wait',
			reason: 'auto-run-not-resumable',
			sessionIds: ['mirror'],
		});
	});

	it('normalizes a broken window to the default', () => {
		const decision = decideAutoUpdateRestart({
			interactiveWork: false,
			runs: [run('a', { kind: 'eta', remainingMs: 5 * HOUR })],
			maxWaitHours: Number.NaN,
		});
		expect(decision.action).toBe('wait');
	});
});

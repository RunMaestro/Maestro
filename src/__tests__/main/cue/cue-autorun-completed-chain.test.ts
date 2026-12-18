/**
 * `autorun.completed` + `action: autorun`: a trigger whose action starts the
 * next Auto Run. The Auto Run Cue started carries the chain of the run that
 * started it, so the depth limit ends the loop; a run the user started does not.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CueEvent, CueRunResult } from '../../../main/cue/cue-types';

const cueMocks = await vi.hoisted(async () => {
	const { createCueEngineMockBundle } = await import('./cue-test-helpers');
	return createCueEngineMockBundle();
});
const { mockLoadCueConfig } = cueMocks;

vi.mock('../../../main/cue/cue-yaml-loader', () => cueMocks.yamlLoader);
vi.mock('../../../main/cue/cue-file-watcher', () => cueMocks.fileWatcher);
vi.mock('../../../main/cue/cue-engine-lock', () => cueMocks.engineLock);
vi.mock('../../../main/cue/cue-db', () => cueMocks.cueDb);
vi.mock('../../../main/cue/cue-reconciler', () => cueMocks.reconciler);
vi.mock('crypto', () => cueMocks.crypto);

import { CueEngine, type CueEngineDeps } from '../../../main/cue/cue-engine';
import { createMockSession, createMockConfig, createMockDeps } from './cue-test-helpers';

const WORKER = createMockSession({
	id: 'worker',
	name: 'Worker',
	cwd: '/proj/worker',
	projectRoot: '/proj/worker',
});

const runEnd = {
	sessionId: WORKER.id,
	documents: ['phase'],
	completedTasks: 1,
	totalTasks: 1,
	status: 'completed' as const,
	elapsedTimeMs: 1000,
};

function startEngine(launchStatus: CueRunResult['status'] = 'completed') {
	mockLoadCueConfig.mockImplementation((projectRoot) =>
		projectRoot === '/proj/worker'
			? createMockConfig({
					subscriptions: [
						{
							name: 'run-again',
							event: 'autorun.completed',
							enabled: true,
							prompt: '',
							source_session: 'Worker',
							action: 'autorun',
							auto_run: { documents: ['/proj/worker/phase.md'] },
						},
					],
				})
			: null
	);
	// The launch of the next Auto Run: accepted (or not) by the renderer.
	const onCueRun = vi.fn(
		async (request: {
			runId: string;
			sessionId: string;
			subscriptionName: string;
			event: CueEvent;
		}): Promise<CueRunResult> => ({
			runId: request.runId,
			sessionId: request.sessionId,
			sessionName: 'Worker',
			subscriptionName: request.subscriptionName,
			event: request.event,
			status: launchStatus,
			stdout: '',
			stderr: '',
			exitCode: launchStatus === 'completed' ? 0 : 1,
			durationMs: 5,
			startedAt: new Date().toISOString(),
			endedAt: new Date().toISOString(),
		})
	);
	const deps = createMockDeps({
		getSessions: vi.fn(() => [WORKER]),
		onCueRun: onCueRun as CueEngineDeps['onCueRun'],
	});
	const engine = new CueEngine(deps);
	engine.start();
	return { engine, onCueRun, deps };
}

describe('autorun.completed that starts the next Auto Run', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		cueMocks.resetWatchers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('stops at the chain depth limit instead of looping forever', async () => {
		const { engine, onCueRun, deps } = startEngine();
		await vi.advanceTimersByTimeAsync(0);

		// The user's own run ends, then every run Cue started in turn.
		let fired = 0;
		for (let end = 0; end < 15; end++) {
			fired += engine.notifyAutoRunCompleted(runEnd);
			await vi.advanceTimersByTimeAsync(0);
		}

		// Ten launches (depths 0 to 9), then the limit, then a new root: the run
		// reported after the refusal has no Cue run behind it.
		expect(vi.mocked(deps.onLog).mock.calls).toContainEqual([
			'error',
			expect.stringContaining('Max chain depth'),
		]);
		expect(fired).toBe(14);
		expect(onCueRun).toHaveBeenCalledTimes(14);
		const depths = onCueRun.mock.calls.map(
			([request]) => (request as { chainDepth?: number }).chainDepth ?? 0
		);
		expect(depths).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3]);

		engine.stop();
	});

	it('keeps a run the user started a new chain root when the launch before it failed', async () => {
		const { engine, onCueRun } = startEngine('failed');
		await vi.advanceTimersByTimeAsync(0);

		for (let end = 0; end < 3; end++) {
			engine.notifyAutoRunCompleted(runEnd);
			await vi.advanceTimersByTimeAsync(0);
		}

		// No launch was accepted, so no Auto Run of Cue's ever ran: each end is the user's.
		const depths = onCueRun.mock.calls.map(
			([request]) => (request as { chainDepth?: number }).chainDepth ?? 0
		);
		expect(depths).toEqual([0, 0, 0]);

		engine.stop();
	});
});

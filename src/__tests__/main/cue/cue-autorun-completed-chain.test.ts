/**
 * `autorun.completed` + `action: autorun`: a trigger whose action starts the
 * next Auto Run. The Auto Run Cue started carries the id of the Cue run that
 * started it and reports it back at its end, so its event continues that chain
 * and the depth limit ends the loop; a run the user started names no Cue run.
 *
 * The engine runs here over the real run manager and the real Auto Run
 * executor. Only the renderer is faked: `launch` is the round trip that accepts
 * a launch, and `endOf()` is the report a run makes when it ends.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CueConfig, CueSubscription } from '../../../main/cue/cue-types';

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
import {
	executeCueAutoRun,
	type CueAutoRunLaunchParams,
	type CueAutoRunLaunchResult,
} from '../../../main/cue/cue-autorun-executor';
import { createMockSession, createMockConfig, createMockDeps } from './cue-test-helpers';

const WORKER = createMockSession({
	id: 'worker',
	name: 'Worker',
	cwd: '/proj/worker',
	projectRoot: '/proj/worker',
});
// A worktree agent of the worker. It has no cue.yaml of its own.
const TREE = createMockSession({
	id: 'tree',
	name: 'Tree',
	cwd: '/proj/tree',
	projectRoot: '/proj/tree',
});
const SESSIONS = [WORKER, TREE];

type AutoRun = NonNullable<CueSubscription['auto_run']>;

/** The worker's cue.yaml: either agent ending an Auto Run starts the next one. */
function workerConfig(worktree?: AutoRun['worktree']): CueConfig {
	return createMockConfig({
		subscriptions: [
			{
				name: 'run-again',
				event: 'autorun.completed',
				enabled: true,
				prompt: '',
				source_session: ['Worker', 'Tree'],
				action: 'autorun',
				auto_run: {
					documents: ['/proj/worker/phase.md'],
					...(worktree ? { worktree } : {}),
				},
			},
		],
	});
}

/** What a run reports when it ends: its agent, and the Cue run that launched it, if one did. */
const endOf = (sessionId: string, launch?: CueAutoRunLaunchParams) => ({
	sessionId,
	documents: ['phase'],
	completedTasks: 1,
	totalTasks: 1,
	status: 'completed' as const,
	elapsedTimeMs: 1000,
	...(launch?.cueRunId ? { cueRunId: launch.cueRunId } : {}),
});

function startEngine(
	options: {
		worktree?: AutoRun['worktree'];
		/** The renderer's answer to a launch request. Accepts by default. */
		accept?: () => Promise<CueAutoRunLaunchResult>;
	} = {}
) {
	let config = workerConfig(options.worktree);
	mockLoadCueConfig.mockImplementation((projectRoot) =>
		projectRoot === WORKER.projectRoot ? config : null
	);
	// Every launch request the renderer was sent, in order.
	const launches: CueAutoRunLaunchParams[] = [];
	const accept = options.accept ?? (async () => ({ success: true }));
	const launch = vi.fn((params: CueAutoRunLaunchParams) => {
		launches.push(params);
		return accept();
	});
	const onCueRun = vi.fn((request: Parameters<CueEngineDeps['onCueRun']>[0]) =>
		executeCueAutoRun({
			runId: request.runId,
			session: SESSIONS.find((session) => session.id === request.sessionId)!,
			subscription: { name: request.subscriptionName } as CueSubscription,
			event: request.event,
			autoRun: request.autoRun!,
			launch,
			onLog: vi.fn(),
		})
	);
	const deps = createMockDeps({
		getSessions: vi.fn(() => SESSIONS),
		onCueRun: onCueRun as CueEngineDeps['onCueRun'],
	});
	const engine = new CueEngine(deps);
	engine.start();
	/** Rewrite the worker's cue.yaml and have the engine load it. */
	const reload = (worktree?: AutoRun['worktree']) => {
		config = workerConfig(worktree);
		engine.refreshSession(WORKER.id, WORKER.projectRoot);
	};
	/** An Auto Run ends in `sessionId`; `launchedBy` is the launch that started it, if Cue did. */
	const end = async (sessionId: string, launchedBy?: CueAutoRunLaunchParams) => {
		const fired = engine.notifyAutoRunCompleted(endOf(sessionId, launchedBy));
		await vi.advanceTimersByTimeAsync(0);
		return fired;
	};
	return { engine, onCueRun, launches, deps, reload, end };
}

/** The chain depth each launched run carried, in launch order. */
const depthsOf = (onCueRun: ReturnType<typeof startEngine>['onCueRun']) =>
	onCueRun.mock.calls.map(([request]) => request.chainDepth ?? 0);

describe('autorun.completed that starts the next Auto Run', () => {
	// The engine falls back to the boundary preset saved in the data directory
	// for its chain depth limit. Without a data directory of its own the suite
	// reads the machine's live settings, and a saved preset with a higher limit
	// (power-user allows 12 hops) moves the depth this suite asserts.
	let userDataDir: string;
	let prevUserData: string | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		cueMocks.resetWatchers();
		userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-autorun-chain-userdata-'));
		prevUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = userDataDir;
	});

	afterEach(() => {
		vi.useRealTimers();
		if (prevUserData === undefined) delete process.env.MAESTRO_USER_DATA;
		else process.env.MAESTRO_USER_DATA = prevUserData;
		fs.rmSync(userDataDir, { recursive: true, force: true });
	});

	it('hands each launch the id of the Cue run making it', async () => {
		const { engine, onCueRun, launches, end } = startEngine();
		await vi.advanceTimersByTimeAsync(0);

		await end(WORKER.id);

		expect(launches).toHaveLength(1);
		expect(launches[0].cueRunId).toBe(onCueRun.mock.calls[0][0].runId);

		engine.stop();
	});

	it('stops at the chain depth limit instead of looping forever', async () => {
		const { engine, onCueRun, launches, deps, end } = startEngine();
		await vi.advanceTimersByTimeAsync(0);

		// The user's own run ends, then every run Cue started in turn. Once a
		// launch is refused there is no new run of Cue's, and the next end is the
		// user's own again.
		let fired = 0;
		let reported = 0;
		for (let run = 0; run < 15; run++) {
			const startedByCue = launches.length > reported ? launches[launches.length - 1] : undefined;
			reported = launches.length;
			fired += await end(WORKER.id, startedByCue);
		}

		// Ten launches (depths 0 to 9), then the limit, then a new root.
		expect(vi.mocked(deps.onLog).mock.calls).toContainEqual([
			'error',
			expect.stringContaining('Max chain depth'),
		]);
		expect(fired).toBe(14);
		expect(depthsOf(onCueRun)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3]);

		engine.stop();
	});

	it('keeps a run the user started a new chain root when the launch before it was refused', async () => {
		const { engine, onCueRun, end } = startEngine({
			accept: async () => ({ success: false, error: 'renderer did not accept the launch' }),
		});
		await vi.advanceTimersByTimeAsync(0);

		for (let run = 0; run < 3; run++) await end(WORKER.id);

		expect(depthsOf(onCueRun)).toEqual([0, 0, 0]);

		engine.stop();
	});

	it('keeps a run the user started a new chain root when an accepted launch started no run', async () => {
		const { engine, onCueRun, launches, end } = startEngine();
		await vi.advanceTimersByTimeAsync(0);

		// Each of the user's runs ends and Cue launches the next one, which the
		// renderer accepts and then does not start: the document has no unchecked
		// task left. Nothing ever reports those launches back.
		for (let run = 0; run < 12; run++) await end(WORKER.id);

		// Every one of the user's runs is a root. None inherits a launch that came
		// to nothing, so none is ever refused at the depth limit.
		expect(launches).toHaveLength(12);
		expect(depthsOf(onCueRun)).toEqual(new Array(12).fill(0));

		engine.stop();
	});

	it('keeps two launches into the same agent apart', async () => {
		const { engine, onCueRun, launches, end } = startEngine();
		await vi.advanceTimersByTimeAsync(0);

		// A chain two hops in: the user's run, then the run Cue started.
		await end(WORKER.id);
		await end(WORKER.id, launches[0]);
		// A second launch into the worker (depth 0) before the first's run ends...
		await end(TREE.id);
		expect(depthsOf(onCueRun)).toEqual([0, 1, 0]);

		// ...and each run still ends in its own chain, whichever ends first.
		await end(WORKER.id, launches[2]);
		await end(WORKER.id, launches[1]);
		expect(depthsOf(onCueRun)).toEqual([0, 1, 0, 1, 2]);

		engine.stop();
	});

	it('continues the chain through a worktree the launch itself creates', async () => {
		const { engine, onCueRun, launches, end } = startEngine({
			worktree: { mode: 'create-new', branch: 'nightly' },
		});
		await vi.advanceTimersByTimeAsync(0);

		await end(WORKER.id);
		// The run executes in an agent that did not exist when it was launched.
		await end('agent-made-by-the-launch', launches[0]);

		// It matches no source of the subscription, so nothing fires for it...
		expect(depthsOf(onCueRun)).toEqual([0]);
		// ...but had it been the worker's own run, it would have been a hop deeper.
		await end(WORKER.id);
		await end(TREE.id, launches[1]);
		expect(depthsOf(onCueRun)).toEqual([0, 0, 1]);

		engine.stop();
	});

	it('ties a run to the launch that started it, whatever cue.yaml says by the time it ends', async () => {
		let acceptLaunch: (result: CueAutoRunLaunchResult) => void = () => {};
		const { engine, onCueRun, launches, reload, end } = startEngine({
			worktree: { mode: 'existing-open', agent_id: TREE.id },
			accept: () =>
				new Promise<CueAutoRunLaunchResult>((resolve) => {
					acceptLaunch = resolve;
				}),
		});
		await vi.advanceTimersByTimeAsync(0);

		// The launch into the worktree agent is with the renderer...
		await end(WORKER.id);
		expect(launches).toHaveLength(1);
		// ...when cue.yaml is saved with the same subscription aimed at the worker.
		reload();
		await vi.advanceTimersByTimeAsync(0);
		acceptLaunch({ success: true });
		await vi.advanceTimersByTimeAsync(0);

		// The worker runs nothing of Cue's: an Auto Run ending there is the user's.
		await end(WORKER.id);
		acceptLaunch({ success: true });
		await vi.advanceTimersByTimeAsync(0);
		// The worktree agent runs the one Cue started, a hop past its launcher.
		await end(TREE.id, launches[0]);

		expect(depthsOf(onCueRun)).toEqual([0, 0, 1]);

		engine.stop();
	});

	it('starts a new chain when the engine was stopped while the Auto Run was going', async () => {
		const { engine, onCueRun, launches, end } = startEngine();
		await vi.advanceTimersByTimeAsync(0);

		// Cue starts an Auto Run in the worker...
		await end(WORKER.id);
		// ...and is switched off and on again before that run ends.
		engine.stop();
		engine.start();
		await vi.advanceTimersByTimeAsync(0);

		await end(WORKER.id, launches[0]);

		// Not depth 1: the engine forgot the launch when it stopped.
		expect(depthsOf(onCueRun)).toEqual([0, 0]);

		engine.stop();
	});
});

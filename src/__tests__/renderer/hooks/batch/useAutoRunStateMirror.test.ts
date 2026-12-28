import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	applyAutoRunMirrorFrame,
	buildMirroredBatchState,
	reapStaleMirrors,
	resetMirrorFrameClock,
	skipSleepInMirroredClocks,
} from '../../../../renderer/hooks/batch/useAutoRunStateMirror';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import type { AutoRunBroadcastState } from '../../../../shared/autoRunBroadcast';
import type { BatchRunState } from '../../../../renderer/types';
import { autoRunActiveElapsedMs } from '../../../../renderer/hooks/batch/useTimeTracking';
import {
	recordSystemSleep,
	resetSystemSleepTracking,
} from '../../../../renderer/services/systemSleep';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createModeSession } from '../../../helpers';

const mkFrame = (over: Partial<AutoRunBroadcastState> = {}): AutoRunBroadcastState => ({
	isRunning: true,
	totalTasks: 4,
	completedTasks: 1,
	currentTaskIndex: 1,
	...over,
});

const mkLocalRun = (over: Partial<BatchRunState> = {}): BatchRunState => ({
	...DEFAULT_BATCH_STATE,
	isRunning: true,
	...over,
});

beforeEach(() => {
	useBatchStore.setState({ batchRunStates: {}, customPrompts: {} });
	resetMirrorFrameClock();
});

describe('buildMirroredBatchState', () => {
	it('stamps the entry as mirrored so every mutator and control can refuse it', () => {
		expect(buildMirroredBatchState(mkFrame()).mirrored).toBe(true);
	});

	it('carries the full desktop card, not just the progress bar', () => {
		const state = buildMirroredBatchState(
			mkFrame({
				documents: ['plan', 'cleanup'],
				lockedDocuments: ['plan'],
				currentDocumentIndex: 1,
				currentDocTasksTotal: 3,
				currentDocTasksCompleted: 2,
				worktreeActive: true,
				worktreeBranch: 'auto/plan',
				loopEnabled: true,
				loopIteration: 2,
			})
		);

		expect(state.documents).toEqual(['plan', 'cleanup']);
		expect(state.lockedDocuments).toEqual(['plan']);
		expect(state.currentDocumentIndex).toBe(1);
		expect(state.currentDocTasksCompleted).toBe(2);
		expect(state.worktreeActive).toBe(true);
		expect(state.worktreeBranch).toBe('auto/plan');
		expect(state.loopEnabled).toBe(true);
		expect(state.loopIteration).toBe(2);
	});

	it("keeps the owner's start time rather than stamping the moment this client saw the run", () => {
		const ownerStart = 1_700_000_000_000;
		expect(buildMirroredBatchState(mkFrame({ startTime: ownerStart })).startTime).toBe(ownerStart);
	});

	it("carries the owner's ETA baseline and keeps it when a later frame omits it", () => {
		const first = buildMirroredBatchState(mkFrame({ initialCompletedTasks: 12 }));
		expect(first.initialCompletedTasks).toBe(12);
		expect(buildMirroredBatchState(mkFrame(), first).initialCompletedTasks).toBe(12);
	});

	it('falls back to the previous mirror for a field a later frame omits', () => {
		const first = buildMirroredBatchState(mkFrame({ startTime: 123, documents: ['plan'] }));
		const second = buildMirroredBatchState(mkFrame({ completedTasks: 2 }), first);

		expect(second.startTime).toBe(123);
		expect(second.documents).toEqual(['plan']);
		expect(second.completedTasks).toBe(2);
	});

	it('rebuilds an error object from the flattened wire scalars', () => {
		const state = buildMirroredBatchState(
			mkFrame({
				errorPaused: true,
				errorMessage: 'rate limited',
				errorType: 'rate_limit',
				errorRecoverable: true,
			})
		);

		expect(state.errorPaused).toBe(true);
		expect(state.error?.message).toBe('rate limited');
		expect(state.error?.type).toBe('rate_limit');
		expect(state.error?.recoverable).toBe(true);
	});

	it('leaves error undefined when the frame carries no error', () => {
		expect(buildMirroredBatchState(mkFrame()).error).toBeUndefined();
	});

	describe('the ELAPSED clock', () => {
		const start = Date.UTC(2026, 10, 26, 12, 0, 0);
		const min = 60_000;
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it('counts from the run start, never from the default of 0', () => {
			vi.setSystemTime(start + 3 * min);
			const state = buildMirroredBatchState(mkFrame({ startTime: start }));
			expect(autoRunActiveElapsedMs(state, start + 3 * min)).toBe(3 * min);
		});

		it('holds still while the owner has the run paused, and counts on after the resume', () => {
			vi.setSystemTime(start + 1 * min);
			let state = buildMirroredBatchState(mkFrame({ startTime: start }));
			// Paused at 12:01 for an agent error.
			state = buildMirroredBatchState(
				mkFrame({ startTime: start, errorPaused: true }),
				state,
				start + 1 * min
			);
			expect(autoRunActiveElapsedMs(state, start + 11 * min)).toBe(1 * min);
			// A frame while still paused keeps the clock where it stopped.
			state = buildMirroredBatchState(
				mkFrame({ startTime: start, errorPaused: true }),
				state,
				start + 6 * min
			);
			expect(autoRunActiveElapsedMs(state, start + 11 * min)).toBe(1 * min);
			// Resumed at 12:11: at 12:12 the run has been active for two minutes.
			state = buildMirroredBatchState(mkFrame({ startTime: start }), state, start + 11 * min);
			expect(autoRunActiveElapsedMs(state, start + 12 * min)).toBe(2 * min);
			state = buildMirroredBatchState(mkFrame({ startTime: start }), state, start + 12 * min);
			expect(autoRunActiveElapsedMs(state, start + 13 * min)).toBe(3 * min);
		});

		it('starts a new run with a fresh clock', () => {
			vi.setSystemTime(start + 20 * min);
			let state = buildMirroredBatchState(mkFrame({ startTime: start }));
			state = buildMirroredBatchState(
				mkFrame({ startTime: start, errorPaused: true }),
				state,
				start + 5 * min
			);
			const next = start + 20 * min;
			const fresh = buildMirroredBatchState(mkFrame({ startTime: next }), state, next);
			expect(fresh.accumulatedElapsedMs).toBeUndefined();
			expect(fresh.lastActiveTimestamp).toBeUndefined();
			expect(autoRunActiveElapsedMs(fresh, next)).toBe(0);
		});

		it('leaves a machine sleep out of the span a resume started', () => {
			vi.setSystemTime(start + 1 * min);
			let state = buildMirroredBatchState(mkFrame({ startTime: start }));
			state = buildMirroredBatchState(
				mkFrame({ startTime: start, errorPaused: true }),
				state,
				start + 1 * min
			);
			state = buildMirroredBatchState(mkFrame({ startTime: start }), state, start + 2 * min);
			useBatchStore.setState({ batchRunStates: { row: state } });
			// The viewer slept from 12:03 to 12:13; at 12:14 the run has been active for 3 minutes.
			skipSleepInMirroredClocks(10 * min, start + 13 * min);
			const after = useBatchStore.getState().batchRunStates.row!;
			expect(autoRunActiveElapsedMs(after, start + 14 * min)).toBe(3 * min);
		});

		// A hosted agent's run is on another machine, which ran on while this one slept: the lid
		// closed for an hour reads an hour more of the run when it opens.
		describe('a run on a Federation host', () => {
			afterEach(() => {
				resetSystemSleepTracking();
				useSettingsStore.setState({ federationHostedAgents: false });
				useSessionStore.setState({ sessions: [] });
			});

			it('keeps the time this machine slept in the clock', () => {
				vi.setSystemTime(start + 10 * min);
				const state = buildMirroredBatchState(
					mkFrame({ startTime: start }),
					undefined,
					start + 10 * min,
					true
				);
				recordSystemSleep(60 * min);
				vi.setSystemTime(start + 70 * min);
				expect(autoRunActiveElapsedMs(state, start + 70 * min)).toBe(70 * min);
			});

			it('still holds still while the host has the run paused', () => {
				vi.setSystemTime(start + 5 * min);
				const paused = buildMirroredBatchState(
					mkFrame({ startTime: start, errorPaused: true }),
					undefined,
					start + 5 * min,
					true
				);
				expect(autoRunActiveElapsedMs(paused, start + 30 * min)).toBe(5 * min);
				const resumed = buildMirroredBatchState(
					mkFrame({ startTime: start }),
					paused,
					start + 30 * min,
					true
				);
				expect(autoRunActiveElapsedMs(resumed, start + 32 * min)).toBe(7 * min);
			});

			it('a sleep of this machine leaves a hosted run alone, and still shifts a local mirror', () => {
				useSettingsStore.setState({ federationHostedAgents: true });
				useSessionStore.setState({
					sessions: [
						createModeSession('hosted', { id: 'hosted' }),
						createModeSession('local', { id: 'local' }),
					],
				});
				const running = buildMirroredBatchState(
					mkFrame({ startTime: start }),
					undefined,
					start,
					true
				);
				const mirror = { ...running, lastActiveTimestamp: start };
				useBatchStore.setState({ batchRunStates: { hosted: running, local: mirror } });

				skipSleepInMirroredClocks(10 * min, start + 13 * min);

				const states = useBatchStore.getState().batchRunStates;
				expect(autoRunActiveElapsedMs(states.hosted!, start + 14 * min)).toBe(14 * min);
				expect(autoRunActiveElapsedMs(states.local!, start + 14 * min)).toBe(4 * min);
			});
		});
	});
});

describe('applyAutoRunMirrorFrame', () => {
	it('creates a mirrored entry for a run this client has never seen', () => {
		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 3 }));

		const entry = useBatchStore.getState().batchRunStates['agent-1'];
		expect(entry.isRunning).toBe(true);
		expect(entry.mirrored).toBe(true);
		expect(entry.completedTasks).toBe(3);
	});

	it('updates an existing mirror in place', () => {
		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 1 }));
		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 2 }));

		expect(useBatchStore.getState().batchRunStates['agent-1'].completedTasks).toBe(2);
	});

	it('never overwrites a run this client OWNS - the owner hears its own broadcasts back', () => {
		useBatchStore.setState({
			batchRunStates: { 'agent-1': mkLocalRun({ completedTasks: 7, folderPath: '/local' }) },
		});

		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 1 }));

		const entry = useBatchStore.getState().batchRunStates['agent-1'];
		expect(entry.mirrored).toBeUndefined();
		expect(entry.completedTasks).toBe(7);
		expect(entry.folderPath).toBe('/local');
	});

	it('removes the mirror when the owner clears the run', () => {
		applyAutoRunMirrorFrame('agent-1', mkFrame());
		applyAutoRunMirrorFrame('agent-1', null);

		expect(useBatchStore.getState().batchRunStates['agent-1']).toBeUndefined();
	});

	it('removes the mirror when the run finishes rather than leaving a stopped card', () => {
		applyAutoRunMirrorFrame('agent-1', mkFrame());
		applyAutoRunMirrorFrame('agent-1', mkFrame({ isRunning: false, completedTasks: 4 }));

		expect(useBatchStore.getState().batchRunStates['agent-1']).toBeUndefined();
	});

	it('leaves a locally owned run alone when a clearing frame arrives for it', () => {
		useBatchStore.setState({ batchRunStates: { 'agent-1': mkLocalRun({ completedTasks: 7 }) } });

		applyAutoRunMirrorFrame('agent-1', null);

		expect(useBatchStore.getState().batchRunStates['agent-1'].completedTasks).toBe(7);
	});

	it('does not create an entry for a clearing frame it has nothing to clear', () => {
		applyAutoRunMirrorFrame('agent-1', null);
		expect(useBatchStore.getState().batchRunStates).toEqual({});
	});

	it('adopts an agent whose LOCAL run has already finished - COMPLETE_BATCH leaves the key behind', () => {
		// `COMPLETE_BATCH` resets the entry in place instead of deleting it, so a
		// client that has run Auto Run once keeps a non-mirrored `isRunning: false`
		// entry forever. Reading that as ownership made mirroring permanently dead
		// for exactly the agents the user had already used it on.
		useBatchStore.setState({
			batchRunStates: { 'agent-1': mkLocalRun({ isRunning: false, completedTasks: 0 }) },
		});

		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 3 }));

		const entry = useBatchStore.getState().batchRunStates['agent-1'];
		expect(entry.mirrored).toBe(true);
		expect(entry.isRunning).toBe(true);
		expect(entry.completedTasks).toBe(3);
	});

	it('does not seed a new mirror from a finished local run left behind by the reducer', () => {
		useBatchStore.setState({
			batchRunStates: {
				'agent-1': mkLocalRun({ isRunning: false, documents: ['stale'], startTime: 111 }),
			},
		});

		applyAutoRunMirrorFrame('agent-1', mkFrame());

		const entry = useBatchStore.getState().batchRunStates['agent-1'];
		expect(entry.documents).toEqual([]);
		expect(entry.startTime).toBeUndefined();
	});

	it("leaves a finished local run in place rather than deleting the reducer's entry", () => {
		useBatchStore.setState({
			batchRunStates: { 'agent-1': mkLocalRun({ isRunning: false, sessionIds: ['s1'] }) },
		});

		applyAutoRunMirrorFrame('agent-1', null);

		expect(useBatchStore.getState().batchRunStates['agent-1']?.sessionIds).toEqual(['s1']);
	});

	it('mirrors each agent independently', () => {
		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 1 }));
		applyAutoRunMirrorFrame('agent-2', mkFrame({ completedTasks: 5 }));
		applyAutoRunMirrorFrame('agent-1', null);

		expect(useBatchStore.getState().batchRunStates['agent-1']).toBeUndefined();
		expect(useBatchStore.getState().batchRunStates['agent-2'].completedTasks).toBe(5);
	});
});

describe('mirrored runs light up the shared Auto Run surfaces', () => {
	it('counts toward the Left Bar / command palette active-batch selector', async () => {
		const { selectActiveBatchSessionIds, isMirroredBatchRun } =
			await import('../../../../renderer/stores/batchStore');

		applyAutoRunMirrorFrame('agent-1', mkFrame());

		expect(selectActiveBatchSessionIds(useBatchStore.getState())).toEqual(['agent-1']);
		expect(isMirroredBatchRun('agent-1')).toBe(true);
		expect(isMirroredBatchRun('agent-2')).toBe(false);
	});
});

describe('control actions refuse a mirrored run', () => {
	// The batch controls reach the run loop through refs that live in the owning
	// client. Acting on a mirror would dispatch a local state change and
	// re-broadcast it, overwriting the owner's state in main's tracker with a
	// stop that never happens.
	it('stopBatchRun leaves the mirror untouched and broadcasts nothing', async () => {
		const broadcastMock = vi.fn();
		(window as unknown as { maestro: unknown }).maestro = {
			web: { broadcastAutoRunState: broadcastMock },
			logger: { autorun: vi.fn() },
		};

		const { renderHook, act } = await import('@testing-library/react');
		const { useBatchControlActions } =
			await import('../../../../renderer/hooks/batch/internal/useBatchControlActions');

		applyAutoRunMirrorFrame('agent-1', mkFrame());

		const dispatch = vi.fn();
		const { result } = renderHook(() =>
			useBatchControlActions({
				broadcastAutoRunState: broadcastMock,
				dispatch,
				errorResolutionRefs: { current: {} },
				resumedErrorRefs: { current: {} },
				stopRequestedRefs: { current: {} },
				isMountedRef: { current: true },
				timeTracking: { pauseTracking: vi.fn(), resumeTracking: vi.fn() },
			})
		);

		act(() => {
			result.current.stopBatchRun('agent-1');
			result.current.resumeAfterError('agent-1');
			result.current.abortBatchOnError('agent-1');
			result.current.skipCurrentDocument('agent-1');
		});

		expect(dispatch).not.toHaveBeenCalled();
		expect(broadcastMock).not.toHaveBeenCalled();
		expect(useBatchStore.getState().batchRunStates['agent-1'].isStopping).toBe(false);
	});

	it('still acts on a run this client owns', async () => {
		const broadcastMock = vi.fn();
		(window as unknown as { maestro: unknown }).maestro = {
			web: { broadcastAutoRunState: broadcastMock },
			logger: { autorun: vi.fn() },
		};

		const { renderHook, act } = await import('@testing-library/react');
		const { useBatchControlActions } =
			await import('../../../../renderer/hooks/batch/internal/useBatchControlActions');

		useBatchStore.setState({ batchRunStates: { 'agent-1': mkLocalRun() } });

		const dispatch = vi.fn();
		const stopRequestedRefs = { current: {} as Record<string, boolean> };
		const { result } = renderHook(() =>
			useBatchControlActions({
				broadcastAutoRunState: broadcastMock,
				dispatch,
				errorResolutionRefs: { current: {} },
				resumedErrorRefs: { current: {} },
				stopRequestedRefs,
				isMountedRef: { current: true },
				timeTracking: { pauseTracking: vi.fn(), resumeTracking: vi.fn() },
			})
		);

		act(() => {
			result.current.stopBatchRun('agent-1');
		});

		expect(stopRequestedRefs.current['agent-1']).toBe(true);
		expect(dispatch).toHaveBeenCalledWith({ type: 'SET_STOPPING', sessionId: 'agent-1' });
	});
});

describe('reapStaleMirrors', () => {
	// Nothing tells main that a renderer holding a live run went away, so a
	// desktop reload mid-run leaves `isRunning: true` stored forever and replayed
	// to every client that connects. A mirroring client cannot clear that itself -
	// Stop is disabled and every mutator refuses a mirror - so the card would
	// stay up permanently while `useInputProcessing` queued every message behind
	// a run that will never drain.
	const STALE = 5 * 60_000 + 1_000;

	const setActiveProcesses = (processes: Array<{ sessionId: string }>) => {
		(window as unknown as { maestro: unknown }).maestro = {
			process: { getActiveProcesses: vi.fn().mockResolvedValue(processes) },
		};
	};

	it('drops a mirror that has gone quiet with no Auto Run process left', async () => {
		setActiveProcesses([]);
		applyAutoRunMirrorFrame('agent-1', mkFrame());

		await reapStaleMirrors(Date.now() + STALE);

		expect(useBatchStore.getState().batchRunStates['agent-1']).toBeUndefined();
	});

	it('keeps a quiet mirror whose agent still has a live Auto Run process', async () => {
		setActiveProcesses([{ sessionId: 'agent-1-batch-1700000000000' }]);
		applyAutoRunMirrorFrame('agent-1', mkFrame());

		await reapStaleMirrors(Date.now() + STALE);

		expect(useBatchStore.getState().batchRunStates['agent-1']?.mirrored).toBe(true);
	});

	it('keeps a valid error or HITL pause even though no batch process is active', async () => {
		setActiveProcesses([]);
		applyAutoRunMirrorFrame(
			'agent-1',
			mkFrame({ errorPaused: true, errorMessage: 'Waiting for approval' })
		);

		await reapStaleMirrors(Date.now() + STALE);

		expect(useBatchStore.getState().batchRunStates['agent-1']?.mirrored).toBe(true);
		expect(window.maestro.process.getActiveProcesses).not.toHaveBeenCalled();
	});

	it('keeps a hosted run quiet through a long task: its process is on the host, not here (#2290)', async () => {
		// A Federation host sends a frame only when the run moves, and its `-batch-` process runs
		// on the host, so this machine's probe never sees it. Reaping it turned the dot green.
		const { useSessionStore } = await import('../../../../renderer/stores/sessionStore');
		const { useSettingsStore } = await import('../../../../renderer/stores/settingsStore');
		const sessions = useSessionStore.getState().sessions;
		const hostedOn = useSettingsStore.getState().federationHostedAgents;
		useSessionStore.setState({
			sessions: [
				{
					id: 'hosted-1',
					liftedTo: { peer: 'johnny5', agentId: 'h1', at: 1 },
				} as unknown as (typeof sessions)[number],
			],
		});
		useSettingsStore.setState({ federationHostedAgents: true });
		try {
			setActiveProcesses([]);
			applyAutoRunMirrorFrame('hosted-1', mkFrame());
			applyAutoRunMirrorFrame('agent-1', mkFrame());

			await reapStaleMirrors(Date.now() + STALE);

			expect(useBatchStore.getState().batchRunStates['hosted-1']?.mirrored).toBe(true);
			// A local mirror with no process anywhere is still reaped.
			expect(useBatchStore.getState().batchRunStates['agent-1']).toBeUndefined();
		} finally {
			useSessionStore.setState({ sessions });
			useSettingsStore.setState({ federationHostedAgents: hostedOn });
		}
	});

	it('keeps a mirror that is still receiving frames', async () => {
		setActiveProcesses([]);
		applyAutoRunMirrorFrame('agent-1', mkFrame());

		await reapStaleMirrors(Date.now());

		expect(useBatchStore.getState().batchRunStates['agent-1']?.mirrored).toBe(true);
	});

	it('keeps every mirror when the probe fails - that is "could not find out", not "nothing is running"', async () => {
		(window as unknown as { maestro: unknown }).maestro = {
			process: { getActiveProcesses: vi.fn().mockRejectedValue(new Error('bridge down')) },
		};
		applyAutoRunMirrorFrame('agent-1', mkFrame());

		await reapStaleMirrors(Date.now() + STALE);

		expect(useBatchStore.getState().batchRunStates['agent-1']?.mirrored).toBe(true);
	});

	it('never touches a run this client owns', async () => {
		setActiveProcesses([]);
		useBatchStore.setState({ batchRunStates: { 'agent-1': mkLocalRun({ completedTasks: 7 }) } });

		await reapStaleMirrors(Date.now() + STALE);

		expect(useBatchStore.getState().batchRunStates['agent-1']?.completedTasks).toBe(7);
	});

	it('matches the batch process by agent id, not by substring', async () => {
		// `agent-1-batch-...` must not keep `agent-11`'s mirror alive.
		setActiveProcesses([{ sessionId: 'agent-1-batch-1700000000000' }]);
		applyAutoRunMirrorFrame('agent-11', mkFrame());

		await reapStaleMirrors(Date.now() + STALE);

		expect(useBatchStore.getState().batchRunStates['agent-11']).toBeUndefined();
	});

	it('keeps a mirror refreshed while the process probe is pending', async () => {
		let finishProbe!: (processes: Array<{ sessionId: string }>) => void;
		const getActiveProcesses = vi.fn(
			() =>
				new Promise<Array<{ sessionId: string }>>((resolve) => {
					finishProbe = resolve;
				})
		);
		(window as unknown as { maestro: unknown }).maestro = {
			process: { getActiveProcesses },
		};
		const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 1 }));

		const reaping = reapStaleMirrors(1_000 + STALE);
		await vi.waitFor(() => expect(getActiveProcesses).toHaveBeenCalledTimes(1));
		clock.mockReturnValue(2_000);
		applyAutoRunMirrorFrame('agent-1', mkFrame({ completedTasks: 2 }));
		finishProbe([]);
		await reaping;

		expect(useBatchStore.getState().batchRunStates['agent-1']?.completedTasks).toBe(2);
	});
});

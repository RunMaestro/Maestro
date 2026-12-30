import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useBatchKillAction } from '../../../../renderer/hooks/batch/internal/useBatchKillAction';
import { KILLED_PROCESS_EXIT_WAIT_MS } from '../../../../renderer/hooks/batch/internal/processExitWatch';
import type { AutoRunFlushState } from '../../../../renderer/hooks/batch/internal/batchFlushState';
import type { ErrorResolutionEntry } from '../../../../renderer/hooks/batch/internal/useBatchControlActions';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import {
	noteAutoRunEndingOnAgentError,
	takeAutoRunEndedOnAgentError,
	useBatchStore,
} from '../../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { AgentError } from '../../../../renderer/types';
import { logger } from '../../../../renderer/utils/logger';
import { createMockSession } from '../../../helpers/mockSession';

const endAutoRun = vi.fn(async () => undefined);
const getActiveProcesses = vi.fn(async () => [] as Array<{ sessionId: string }>);
const killProcess = vi.fn(async (_processId: string) => true);
const removeReason = vi.fn();
const getHistory = vi.fn(async () => [] as unknown[]);

// `process:exit`, as main announces it once a process is really gone.
const exitListeners = new Set<(processId: string, code: number) => void>();
const onExit = vi.fn((listener: (processId: string, code: number) => void) => {
	exitListeners.add(listener);
	return () => {
		exitListeners.delete(listener);
	};
});
const emitExit = (processId: string) => {
	for (const listener of [...exitListeners]) listener(processId, 0);
};
/** A kill that starts termination and answers, with the process still alive. */
const killWithoutExit = async () => true;

beforeEach(() => {
	endAutoRun.mockReset();
	endAutoRun.mockResolvedValue(undefined);
	getActiveProcesses.mockReset();
	getActiveProcesses.mockResolvedValue([]);
	// By default a killed process dies at once, as one does on SIGTERM.
	killProcess.mockReset();
	killProcess.mockImplementation(async (processId: string) => {
		emitExit(processId);
		return true;
	});
	exitListeners.clear();
	onExit.mockClear();
	removeReason.mockReset();
	getHistory.mockReset();
	getHistory.mockResolvedValue([]);
	useBatchStore.setState({ batchRunStates: {} });
	(window as unknown as { maestro: unknown }).maestro = {
		stats: { endAutoRun },
		process: { getActiveProcesses, kill: killProcess, onExit },
		power: { addReason: vi.fn(), removeReason },
		logger: { autorun: vi.fn(), log: vi.fn() },
		history: { getAll: getHistory },
	};
});

const mkFlush = (over: Partial<AutoRunFlushState> = {}): AutoRunFlushState => ({
	statsAutoRunId: 'stats-1',
	sessionName: 'demo',
	projectPath: '/repo',
	carriedElapsedMs: 0,
	getCompletedTasks: () => 3,
	getTotalTasks: () => 5,
	getInputTokens: () => 100,
	getOutputTokens: () => 50,
	getTotalCost: () => 0.01,
	getDocumentsProcessed: () => 1,
	...over,
});

const setupHook = (override: { flushAtStart?: AutoRunFlushState | null } = {}) => {
	const broadcastAutoRunState = vi.fn();
	const flushDebouncedUpdate = vi.fn();
	const dispatch = vi.fn();
	const timeTracking = {
		startTracking: vi.fn(),
		stopTracking: vi.fn(),
		getElapsedTime: vi.fn(() => 12_345),
	};
	const autoRunFlushStateRefs = { current: {} as Record<string, AutoRunFlushState> };
	if (override.flushAtStart !== null) {
		autoRunFlushStateRefs.current.sess = override.flushAtStart ?? mkFlush();
	}
	const errorResolutionRefs = { current: {} as Record<string, ErrorResolutionEntry> };
	const stopRequestedRefs = { current: {} as Record<string, boolean> };
	const isMountedRef = { current: true };
	const onAddHistoryEntry = vi.fn();
	const onComplete = vi.fn();

	const hook = renderHook(() =>
		useBatchKillAction({
			broadcastAutoRunState,
			flushDebouncedUpdate,
			dispatch,
			timeTracking: timeTracking as never,
			autoRunFlushStateRefs,
			errorResolutionRefs,
			stopRequestedRefs,
			isMountedRef,
			onAddHistoryEntry,
			onComplete,
		})
	);

	return {
		hook,
		broadcastAutoRunState,
		flushDebouncedUpdate,
		dispatch,
		timeTracking,
		autoRunFlushStateRefs,
		errorResolutionRefs,
		stopRequestedRefs,
		isMountedRef,
		onAddHistoryEntry,
		onComplete,
	};
};

describe('useBatchKillAction', () => {
	it('claims the flush state, captures elapsed time, and writes the killed history entry', async () => {
		const { hook, autoRunFlushStateRefs, onAddHistoryEntry } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		// Flush ref is consumed.
		expect(autoRunFlushStateRefs.current.sess).toBeUndefined();
		// History entry written with the captured elapsed time, not zero.
		const entry = onAddHistoryEntry.mock.calls[0][0];
		expect(entry.summary).toContain('Auto Run killed');
		expect(entry.elapsedTimeMs).toBe(12_345);
		expect(entry.success).toBe(false);
	});

	it('carries the run programme on the killed entry and names that entry to onComplete', async () => {
		const programme = {
			kind: 'spec-driven' as const,
			title: 'Ship it',
			agentType: 'claude-code',
			acts: [{ name: 'Plan', elapsedMs: 1000, tasksCompleted: 1, tasksTotal: 3 }],
		};
		const { hook, onAddHistoryEntry, onComplete } = setupHook({
			flushAtStart: mkFlush({ getProgramme: () => programme }),
		});

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		const entry = onAddHistoryEntry.mock.calls[0][0];
		expect(entry.autoRunProgramme).toEqual(programme);
		expect(typeof entry.id).toBe('string');
		expect(onComplete.mock.calls[0][0].programmeEntryId).toBe(entry.id);
	});

	it('calls stats.endAutoRun with the captured elapsed time before stopTracking', async () => {
		const { hook, timeTracking } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(endAutoRun).toHaveBeenCalledWith('stats-1', 12_345, 3);
		// stopTracking happens AFTER endAutoRun in the runtime; assert ordering by call order.
		expect(endAutoRun.mock.invocationCallOrder[0]).toBeLessThan(
			timeTracking.stopTracking.mock.invocationCallOrder[0]
		);
	});

	it('fires onComplete with non-zero elapsed time and the snapshot stats', async () => {
		const { hook, onComplete } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(onComplete).toHaveBeenCalledWith({
			sessionId: 'sess',
			sessionName: 'demo',
			completedTasks: 3,
			totalTasks: 5,
			wasStopped: true,
			elapsedTimeMs: 12_345,
			carriedElapsedMs: 0,
			inputTokens: 100,
			outputTokens: 50,
			totalCostUsd: 0.01,
			documentsProcessed: 1,
			documents: [],
			failed: false,
			result: 'Auto Run stopped: completed 3 of 5 tasks across 1 document(s).',
		});
	});

	it("reports the run's documents, and a kill during an agent error pause as failed", async () => {
		const { hook, onComplete } = setupHook({
			flushAtStart: mkFlush({ getDocuments: () => ['phase-1', 'phase-2'] }),
		});
		useBatchStore.setState({
			batchRunStates: {
				sess: {
					...DEFAULT_BATCH_STATE,
					isRunning: true,
					errorPaused: true,
					error: { type: 'agent_crashed', message: 'boom' } as AgentError,
				},
			},
		});

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				documents: ['phase-1', 'phase-2'],
				wasStopped: true,
				failed: true,
			})
		);
	});

	it('carries the kind the runner registered in its flush state', async () => {
		const { hook, onComplete } = setupHook({ flushAtStart: mkFlush({ kind: 'goal-driven' }) });

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ kind: 'goal-driven' }));
	});

	it('carries the Cue run that launched the run, so a killed run still ends in its chain', async () => {
		const { hook, onComplete } = setupHook({ flushAtStart: mkFlush({ cueRunId: 'cue-run-7' }) });

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ cueRunId: 'cue-run-7' }));
	});

	it('names no Cue run for a run the user started', async () => {
		const { hook, onComplete } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete.mock.calls[0][0]).not.toHaveProperty('cueRunId');
	});

	it('leaves kind undefined when the flush state has none', async () => {
		const { hook, onComplete } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete.mock.calls[0][0].kind).toBeUndefined();
	});

	it('forwards the time a resumed run carried across a quit, so the leaderboard skips it', async () => {
		// The tracker was seeded with 10_000 ms of pre-quit time; that time already
		// reached the leaderboard through the uncommitted-credit recovery.
		const { hook, onComplete } = setupHook({ flushAtStart: mkFlush({ carriedElapsedMs: 10_000 }) });

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledWith(
			expect.objectContaining({ elapsedTimeMs: 12_345, carriedElapsedMs: 10_000 })
		);
	});

	it.each([
		['codex', 1000],
		['claude-code', 700],
	] as const)(
		'counts the history of a %s run as that agent reports its input',
		async (toolType, expected) => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 'sess', toolType })] });
			getHistory.mockResolvedValue([
				{
					type: 'AUTO',
					timestamp: 1000,
					summary: 'task',
					usageStats: { inputTokens: 700, outputTokens: 50, cacheCreationInputTokens: 300 },
				},
			]);
			const { hook, onAddHistoryEntry } = setupHook({
				flushAtStart: mkFlush({ getInputTokens: () => 10 }),
			});

			try {
				await act(async () => {
					await hook.result.current.killBatchRun('sess');
				});
			} finally {
				useSessionStore.setState({ sessions: [] });
			}

			expect(onAddHistoryEntry.mock.calls[0][0].usageStats.inputTokens).toBe(expected);
		}
	);

	it('uses persisted session history when it exceeds the in-memory kill snapshot', async () => {
		getHistory.mockResolvedValue([
			{
				type: 'AUTO',
				timestamp: 1000,
				summary: 'older task',
				elapsedTimeMs: 20_000,
				usageStats: {
					inputTokens: 500,
					outputTokens: 250,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 1.25,
					contextWindow: 0,
				},
			},
			{
				type: 'AUTO',
				timestamp: 2000,
				summary: 'newer task',
				elapsedTimeMs: 30_000,
				usageStats: {
					inputTokens: 700,
					outputTokens: 350,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 2.5,
					contextWindow: 0,
				},
			},
		]);
		const { hook, onAddHistoryEntry, onComplete } = setupHook({
			flushAtStart: mkFlush({
				getCompletedTasks: () => 1,
				getTotalTasks: () => 1,
				getInputTokens: () => 10,
				getOutputTokens: () => 5,
				getTotalCost: () => 0.01,
			}),
		});

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(getHistory).toHaveBeenCalledWith(undefined, 'sess');
		expect(endAutoRun).toHaveBeenCalledWith('stats-1', 50_000, 2);
		const entry = onAddHistoryEntry.mock.calls[0][0];
		expect(entry.summary).toContain('Auto Run killed: 2 tasks in');
		expect(entry.elapsedTimeMs).toBe(50_000);
		expect(entry.usageStats).toMatchObject({
			inputTokens: 1200,
			outputTokens: 600,
			totalCostUsd: 3.75,
		});
		expect(onComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				completedTasks: 2,
				totalTasks: 2,
				elapsedTimeMs: 50_000,
				inputTokens: 1200,
				outputTokens: 600,
				totalCostUsd: 3.75,
			})
		);
	});

	it('reports a run stopped from an agent error pause, then killed, as failed', async () => {
		const { hook, onComplete } = setupHook();
		useBatchStore.setState({
			batchRunStates: {
				sess: {
					...DEFAULT_BATCH_STATE,
					isRunning: true,
					errorPaused: true,
					error: { type: 'agent_crashed', message: 'boom' } as AgentError,
				},
			},
		});
		// Stop records the pause and clears the error; the kill comes after.
		noteAutoRunEndingOnAgentError('sess');
		useBatchStore.setState({
			batchRunStates: { sess: { ...DEFAULT_BATCH_STATE, isRunning: true, isStopping: true } },
		});

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ failed: true }));
		// Spent: nothing is left over for the agent's next run.
		expect(takeAutoRunEndedOnAgentError('sess')).toBe(false);
	});

	it('reads how the run ended with its claim, so nothing that runs during its awaits can lose it', async () => {
		const { hook, onComplete } = setupHook();
		// Stop from an agent error pause recorded the pause and cleared the error.
		useBatchStore.setState({
			batchRunStates: {
				sess: {
					...DEFAULT_BATCH_STATE,
					isRunning: true,
					errorPaused: true,
					error: { type: 'agent_crashed', message: 'boom' } as AgentError,
				},
			},
		});
		noteAutoRunEndingOnAgentError('sess');
		useBatchStore.setState({
			batchRunStates: { sess: { ...DEFAULT_BATCH_STATE, isRunning: true, isStopping: true } },
		});
		// The task in flight settles while the kill awaits history: the loop's own
		// cleanup runs, and whatever it does to the record must not reach the report.
		getHistory.mockImplementation(async () => {
			takeAutoRunEndedOnAgentError('sess');
			useBatchStore.setState({ batchRunStates: { sess: DEFAULT_BATCH_STATE } });
			return [];
		});

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ failed: true }));
	});

	describe('reporting the run once its killed processes have exited', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

		/**
		 * Start a kill and let it run until it has nothing left to do but wait for
		 * exits. The kill's promise comes back inside an object: an async function
		 * that returned it bare would wait for the whole kill.
		 */
		const killUntilWaiting = async (hook: ReturnType<typeof setupHook>['hook']) => {
			let killing: Promise<void> = Promise.resolve();
			await act(async () => {
				killing = hook.result.current.killBatchRun('sess');
				await vi.advanceTimersByTimeAsync(0);
			});
			return { killing };
		};

		it('clears the run at once and reports it only when the killed process has exited', async () => {
			getActiveProcesses.mockResolvedValue([{ sessionId: 'sess-batch-1' }]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete, dispatch, broadcastAutoRunState, timeTracking } = setupHook();

			const { killing } = await killUntilWaiting(hook);
			// The kill has answered and the run is cleared, as a kill always did...
			expect(killProcess).toHaveBeenCalledWith('sess-batch-1');
			expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'COMPLETE_BATCH' }));
			expect(broadcastAutoRunState).toHaveBeenLastCalledWith('sess', null);
			expect(timeTracking.stopTracking).toHaveBeenCalledWith('sess');
			// ...but the worker can still write files: no subscriber is told yet.
			expect(onComplete).not.toHaveBeenCalled();

			await act(async () => {
				emitExit('sess-batch-1');
				await killing;
			});
			// The totals are the ones captured before the kill.
			expect(onComplete).toHaveBeenCalledWith(
				expect.objectContaining({ completedTasks: 3, totalTasks: 5, elapsedTimeMs: 12_345 })
			);
			// Neither the exit listener nor the timer outlives the wait.
			expect(exitListeners.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('touches no run state after the wait, so a run started meanwhile is left alone', async () => {
			getActiveProcesses.mockResolvedValue([{ sessionId: 'sess-batch-1' }]);
			killProcess.mockImplementation(killWithoutExit);
			const mocks = setupHook();
			const { hook, onComplete, dispatch, broadcastAutoRunState, flushDebouncedUpdate } = mocks;

			const { killing } = await killUntilWaiting(hook);
			// A new run starts in the agent while the old one's process is dying.
			mocks.autoRunFlushStateRefs.current.sess = mkFlush();
			mocks.stopRequestedRefs.current.sess = false;
			const before = {
				dispatch: dispatch.mock.calls.length,
				broadcast: broadcastAutoRunState.mock.calls.length,
				flush: flushDebouncedUpdate.mock.calls.length,
				stopTracking: mocks.timeTracking.stopTracking.mock.calls.length,
				removeReason: removeReason.mock.calls.length,
			};

			await act(async () => {
				emitExit('sess-batch-1');
				await killing;
			});

			expect(onComplete).toHaveBeenCalledTimes(1);
			expect({
				dispatch: dispatch.mock.calls.length,
				broadcast: broadcastAutoRunState.mock.calls.length,
				flush: flushDebouncedUpdate.mock.calls.length,
				stopTracking: mocks.timeTracking.stopTracking.mock.calls.length,
				removeReason: removeReason.mock.calls.length,
			}).toEqual(before);
			expect(mocks.autoRunFlushStateRefs.current.sess).toBeDefined();
			expect(mocks.stopRequestedRefs.current.sess).toBe(false);
		});

		it('waits for every process it killed', async () => {
			getActiveProcesses.mockResolvedValue([
				{ sessionId: 'sess-batch-1' },
				{ sessionId: 'sess-batch-2' },
			]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete } = setupHook();

			const { killing } = await killUntilWaiting(hook);
			await act(async () => {
				emitExit('sess-batch-2');
				// An unrelated process ending is not this run's.
				emitExit('other-batch-9');
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(onComplete).not.toHaveBeenCalled();

			await act(async () => {
				emitExit('sess-batch-1');
				await killing;
			});
			expect(onComplete).toHaveBeenCalledTimes(1);
		});

		it('counts an exit that lands before the kill has answered', async () => {
			getActiveProcesses.mockResolvedValue([{ sessionId: 'sess-batch-1' }]);
			let answerKill: (started: boolean) => void = () => {};
			killProcess.mockImplementation(
				() =>
					new Promise<boolean>((resolve) => {
						answerKill = resolve;
					})
			);
			const { hook, onComplete } = setupHook();

			let killing: Promise<void> = Promise.resolve();
			await act(async () => {
				killing = hook.result.current.killBatchRun('sess');
				await vi.advanceTimersByTimeAsync(0);
				expect(killProcess).toHaveBeenCalledWith('sess-batch-1');
				emitExit('sess-batch-1');
				answerKill(true);
				// No timer is advanced: had the exit been missed, this would not settle.
				await killing;
			});

			expect(onComplete).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('still waits for a process that a second kill ended first', async () => {
			// Force Kill pressed twice: the second kill overtakes this one while it
			// writes history, and main stops listing a process once it is killed.
			getActiveProcesses.mockResolvedValueOnce([{ sessionId: 'sess-batch-1' }]);
			getActiveProcesses.mockResolvedValue([]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete } = setupHook();

			const { killing } = await killUntilWaiting(hook);
			// This kill found nothing left to kill but the legacy id...
			expect(killProcess.mock.calls).toEqual([['sess']]);
			// ...and still holds the report for the process that was alive when it began.
			expect(onComplete).not.toHaveBeenCalled();

			await act(async () => {
				emitExit('sess-batch-1');
				await killing;
			});
			expect(onComplete).toHaveBeenCalledTimes(1);
		});

		it('reports anyway, with a warning, when no exit is announced in time', async () => {
			const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
			getActiveProcesses.mockResolvedValue([{ sessionId: 'sess-batch-1' }]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete } = setupHook();

			const { killing } = await killUntilWaiting(hook);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(KILLED_PROCESS_EXIT_WAIT_MS - 1);
			});
			expect(onComplete).not.toHaveBeenCalled();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
				await killing;
			});
			expect(onComplete).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining('No exit was announced'),
				undefined,
				expect.objectContaining({ sessionId: 'sess', processIds: ['sess-batch-1'] })
			);
			expect(exitListeners.size).toBe(0);
		});

		it('does not wait on the legacy id when main listed no process', async () => {
			// Nothing is running. The kill of the legacy id can still answer `true`
			// (a spawn cancelled before it had a process), and no exit follows that.
			getActiveProcesses.mockResolvedValue([]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete } = setupHook();

			await act(async () => {
				// No timer is advanced: a wait here would leave this pending.
				await hook.result.current.killBatchRun('sess');
			});

			expect(onComplete).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('does not wait at all in a kill that has no run to report', async () => {
			// The loop's own cleanup, or an earlier kill, already owns the run's end.
			getActiveProcesses.mockResolvedValue([{ sessionId: 'sess-batch-1' }]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete } = setupHook({ flushAtStart: null });

			await act(async () => {
				await hook.result.current.killBatchRun('sess');
			});

			expect(killProcess).toHaveBeenCalledWith('sess-batch-1');
			expect(onComplete).not.toHaveBeenCalled();
			expect(onExit).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it('reports without a wait when it cannot listen for exits', async () => {
			vi.spyOn(logger, 'warn').mockImplementation(() => {});
			onExit.mockImplementationOnce(() => {
				throw new Error('bridge down');
			});
			getActiveProcesses.mockResolvedValue([{ sessionId: 'sess-batch-1' }]);
			killProcess.mockImplementation(killWithoutExit);
			const { hook, onComplete, dispatch } = setupHook();

			await act(async () => {
				await hook.result.current.killBatchRun('sess');
			});

			// The kill itself is not held up by it.
			expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'COMPLETE_BATCH' }));
			expect(onComplete).toHaveBeenCalledTimes(1);
		});
	});

	it('dispatches the stopping state before it sends the stopping frame, and both before it clears the run', async () => {
		const running = { ...DEFAULT_BATCH_STATE, isRunning: true };
		useBatchStore.setState({ batchRunStates: { sess: running } });
		const { hook, broadcastAutoRunState, dispatch } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(broadcastAutoRunState.mock.calls).toEqual([
			['sess', { ...running, isStopping: true }],
			['sess', null],
		]);
		// The store is told first. (`dispatch` is a stub here; the store itself
		// keeping the flag is covered through the real reducer in
		// useBatchProcessor.test.ts.)
		expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
			'SET_STOPPING',
			'COMPLETE_BATCH',
		]);
		expect(dispatch.mock.invocationCallOrder[0]).toBeLessThan(
			broadcastAutoRunState.mock.invocationCallOrder[0]
		);
	});

	it('does not mark a run that is already stopping a second time', async () => {
		const stopping = { ...DEFAULT_BATCH_STATE, isRunning: true, isStopping: true };
		useBatchStore.setState({ batchRunStates: { sess: stopping } });
		const { hook, broadcastAutoRunState, dispatch } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(['COMPLETE_BATCH']);
		expect(broadcastAutoRunState.mock.calls).toEqual([['sess', null]]);
	});

	it('kills processes filtered by the session prefix', async () => {
		getActiveProcesses.mockResolvedValue([
			{ sessionId: 'sess' },
			{ sessionId: 'sess-batch-1' },
			{ sessionId: 'unrelated' },
		]);
		const { hook } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(killProcess).toHaveBeenCalledWith('sess');
		expect(killProcess).toHaveBeenCalledWith('sess-batch-1');
		expect(killProcess).not.toHaveBeenCalledWith('unrelated');
	});

	it('falls back to the legacy direct ID when the active-process listing is empty', async () => {
		getActiveProcesses.mockResolvedValue([]);
		const { hook } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(killProcess).toHaveBeenCalledWith('sess');
	});

	it('flushes debounced updates, dispatches COMPLETE_BATCH, broadcasts null, and removes the power reason', async () => {
		const { hook, flushDebouncedUpdate, dispatch, broadcastAutoRunState } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(flushDebouncedUpdate).toHaveBeenCalledWith('sess');
		expect(dispatch).toHaveBeenCalledWith({
			type: 'COMPLETE_BATCH',
			sessionId: 'sess',
			finalSessionIds: [],
		});
		expect(broadcastAutoRunState).toHaveBeenCalledWith('sess', null);
		expect(removeReason).toHaveBeenCalledWith('autorun:sess');
	});

	it('intentionally does NOT delete stopRequestedRefs[sessionId] (loop relies on observing it)', async () => {
		const { hook, stopRequestedRefs } = setupHook();

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(stopRequestedRefs.current.sess).toBe(true);
	});

	it('resolves any pending error-resolution promise with abort', async () => {
		const { hook, errorResolutionRefs } = setupHook();
		const resolve = vi.fn();
		errorResolutionRefs.current.sess = {
			promise: new Promise(() => {}) as never,
			resolve,
		} as never;

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(resolve).toHaveBeenCalledWith('abort');
		expect(errorResolutionRefs.current.sess).toBeUndefined();
	});

	it('skips the flush block entirely when no flush state exists for the session', async () => {
		const { hook, onAddHistoryEntry, onComplete } = setupHook({ flushAtStart: null });

		await act(async () => {
			await hook.result.current.killBatchRun('sess');
		});

		expect(onAddHistoryEntry).not.toHaveBeenCalled();
		expect(onComplete).not.toHaveBeenCalled();
		// Process kill + cleanup still runs.
		expect(killProcess).toHaveBeenCalled();
	});

	it('sets the stop flag synchronously before any await fires', async () => {
		// Make every IPC await hang so we can observe the flag before any of them resolves.
		const neverResolve = new Promise(() => {});
		endAutoRun.mockReturnValue(neverResolve as never);
		getActiveProcesses.mockReturnValue(neverResolve as never);

		const { hook, stopRequestedRefs } = setupHook();
		// Fire-and-forget - don't await. The flag should already be set by the time
		// killBatchRun yields to the first `await`.
		void hook.result.current.killBatchRun('sess');

		expect(stopRequestedRefs.current.sess).toBe(true);
	});

	it('continues with COMPLETE_BATCH + broadcast + stopTracking even if onComplete throws', async () => {
		const onComplete = vi.fn(() => {
			throw new Error('downstream callback boom');
		});
		const broadcastAutoRunState = vi.fn();
		const flushDebouncedUpdate = vi.fn();
		const dispatch = vi.fn();
		const timeTracking = {
			startTracking: vi.fn(),
			stopTracking: vi.fn(),
			getElapsedTime: vi.fn(() => 7777),
		};
		const autoRunFlushStateRefs = {
			current: { sess: mkFlush() } as Record<string, AutoRunFlushState>,
		};
		const errorResolutionRefs = { current: {} as Record<string, ErrorResolutionEntry> };
		const stopRequestedRefs = { current: {} as Record<string, boolean> };
		const isMountedRef = { current: true };
		const onAddHistoryEntry = vi.fn();

		const { result } = renderHook(() =>
			useBatchKillAction({
				broadcastAutoRunState,
				flushDebouncedUpdate,
				dispatch,
				timeTracking: timeTracking as never,
				autoRunFlushStateRefs,
				errorResolutionRefs,
				stopRequestedRefs,
				isMountedRef,
				onAddHistoryEntry,
				onComplete,
			})
		);

		await act(async () => {
			await result.current.killBatchRun('sess');
		});

		expect(onComplete).toHaveBeenCalled();
		// Cleanup must still run despite the throw.
		expect(killProcess).toHaveBeenCalled();
		expect(flushDebouncedUpdate).toHaveBeenCalledWith('sess');
		expect(dispatch).toHaveBeenCalledWith({
			type: 'COMPLETE_BATCH',
			sessionId: 'sess',
			finalSessionIds: [],
		});
		expect(broadcastAutoRunState).toHaveBeenCalledWith('sess', null);
		expect(timeTracking.stopTracking).toHaveBeenCalledWith('sess');
	});
});

/**
 * @file GoalDrivenAutoRun.test.tsx
 * @description End-to-end-ish integration test for Goal-Driven Auto Run.
 *
 * Drives a goal run through the *public* `useBatchProcessor.startBatchRun` entry
 * point - the same surface the UI calls - with a `goalConfig` and a mocked agent
 * whose `<!-- maestro:progress N -->` markers climb to 100%. Unlike the focused
 * `useGoalRunner` unit test, this exercises the full routing + reducer +
 * broadcast + time-tracking wiring and asserts the externally observable
 * contract:
 *   - state transitions to running (`goalMode` + `isRunning`)
 *   - `goalProgress` updates after each iteration
 *   - the run completes with `goalExitReason: 'completed'`
 *   - `onComplete` fires exactly once
 * A second scenario drives a flat run and asserts the `stalled` exit. A third
 * parks a Thought Stream steering note mid-run and asserts the next iteration's
 * prompt carries it.
 *
 * Modeled on src/__tests__/integration/AutoRunBatchProcessing.test.tsx, but
 * driving the hook (per src/__tests__/renderer/hooks/batch/useGoalRunner.test.ts)
 * rather than a rendered component, since the contract under test is the
 * processor's state machine, not the AutoRun view.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { Session, Group, BatchRunConfig } from '../../renderer/types';
import { useBatchProcessor } from '../../renderer/hooks';
import { useSettingsStore } from '../../renderer/stores/settingsStore';
import { useBatchStore } from '../../renderer/stores/batchStore';
import { useSessionStore } from '../../renderer/stores/sessionStore';
import { useAutoRunSteeringStore } from '../../renderer/stores/autoRunSteeringStore';
import { STEERING_BLOCK_START } from '../../shared/autorunSteering';
import { createMockSession as baseCreateMockSession } from '../helpers/mockSession';
import type { GoalExitReason } from '../../shared/goalDriven/types';

// Mock notifyToast so toasts don't blow up during the run.
const { mockNotifyToast } = vi.hoisted(() => ({ mockNotifyToast: vi.fn() }));
vi.mock('../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => mockNotifyToast(...args),
}));

const SESSION_ID = 'goal-integration-session';

type SpawnResult = {
	success: boolean;
	response?: string;
	agentSessionId?: string;
};

/** Build a `<!-- maestro:progress N -->` agent response string. */
function progressResponse(n: number, rationale = 'iteration work'): string {
	return `Synopsis: did work toward ${n}%.\n\n<!-- maestro:progress ${n} | ${rationale} -->`;
}

describe('Goal-Driven Auto Run (integration via useBatchProcessor)', () => {
	const createMockSession = (overrides?: Partial<Session>): Session =>
		baseCreateMockSession({
			id: SESSION_ID,
			name: 'Goal Session',
			cwd: '/test/path',
			fullPath: '/test/path',
			projectRoot: '/test/path',
			isGitRepo: false, // skip the git-branch fetch path
			...overrides,
		});

	const createMockGroup = (): Group => ({
		id: 'test-group-id',
		name: 'Test Group',
		emoji: '🎯',
		collapsed: false,
	});

	const goalConfig = (
		goal: string,
		exitCriteria: string,
		maxIterations: number | null
	): BatchRunConfig => ({
		documents: [],
		prompt: '',
		loopEnabled: false,
		goalConfig: { goal, exitCriteria, maxIterations },
	});

	let mockOnUpdateSession: ReturnType<typeof vi.fn>;
	let mockOnSpawnAgent: ReturnType<typeof vi.fn>;
	let mockOnAddHistoryEntry: ReturnType<typeof vi.fn>;
	let mockOnComplete: ReturnType<typeof vi.fn>;

	// useBatchProcessor reads sessions from the store at event time, not from props.
	const renderProcessor = () => {
		useSessionStore.setState({
			sessions: [createMockSession()],
			activeSessionId: SESSION_ID,
		} as never);
		return renderHook(() =>
			useBatchProcessor({
				groups: [createMockGroup()],
				onUpdateSession: mockOnUpdateSession,
				onSpawnAgent: mockOnSpawnAgent,
				onAddHistoryEntry: mockOnAddHistoryEntry,
				onComplete: mockOnComplete,
			})
		);
	};

	/** The final-summary History entry (its summary starts with an exit-reason label). */
	const finalSummaryEntry = () =>
		mockOnAddHistoryEntry.mock.calls
			.map((call) => call[0])
			.find(
				(entry) =>
					typeof entry?.summary === 'string' &&
					entry.summary.startsWith('Goal ') &&
					!entry.summary.startsWith('Goal progress:')
			);

	/**
	 * Record the (deduped) `goalProgress` series and every `goalExitReason` the
	 * store passes through. `goalExitReason` is set immediately before
	 * COMPLETE_BATCH wipes it, so a live subscription is the reliable way to
	 * observe the transient value.
	 */
	const trackBatchState = () => {
		const progressSeen: number[] = [];
		const exitReasonsSeen: Array<GoalExitReason | undefined> = [];
		const unsubscribe = useBatchStore.subscribe((state) => {
			const s = state.batchRunStates[SESSION_ID];
			if (!s) return;
			if (
				typeof s.goalProgress === 'number' &&
				progressSeen[progressSeen.length - 1] !== s.goalProgress
			) {
				progressSeen.push(s.goalProgress);
			}
			if (s.goalExitReason !== undefined) {
				exitReasonsSeen.push(s.goalExitReason);
			}
		});
		return { progressSeen, exitReasonsSeen, unsubscribe };
	};

	beforeEach(() => {
		useSettingsStore.setState({ autoRunDisabled: false });
		useBatchStore.setState({ batchRunStates: {} });
		useAutoRunSteeringStore.setState({ notes: {}, delivered: {} });

		mockOnUpdateSession = vi.fn();
		mockOnAddHistoryEntry = vi.fn();
		mockOnComplete = vi.fn();
		mockOnSpawnAgent = vi.fn();

		window.maestro = {
			...window.maestro,
			prompts: {
				...window.maestro.prompts,
				get: vi.fn().mockResolvedValue({
					success: true,
					content: 'Goal: {{GOAL}}\nExit: {{GOAL_EXIT_CRITERIA}}\nIteration: {{LOOP_NUMBER}}',
				}),
			},
			agentSessions: {
				...window.maestro.agentSessions,
				registerSessionOrigin: vi.fn().mockResolvedValue(undefined),
			},
			power: {
				addReason: vi.fn(),
				removeReason: vi.fn(),
				setEnabled: vi.fn(),
				isEnabled: vi.fn().mockResolvedValue(true),
				getStatus: vi
					.fn()
					.mockResolvedValue({ enabled: true, blocking: false, reasons: [], platform: 'darwin' }),
			},
		};
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('drives a goal to completion: running -> progress per iteration -> completed, onComplete once', async () => {
		// Deferred agent: each spawn returns a pending promise we resolve by hand,
		// so we can observe the running state and assert progress after each step.
		const resolvers: Array<(value: SpawnResult) => void> = [];
		mockOnSpawnAgent.mockImplementation(
			() => new Promise<SpawnResult>((resolve) => resolvers.push(resolve))
		);

		const { progressSeen, exitReasonsSeen, unsubscribe } = trackBatchState();

		try {
			const { result } = renderProcessor();

			let finished = false;
			act(() => {
				void result.current
					.startBatchRun(
						SESSION_ID,
						goalConfig('Ship the feature', 'All tests pass', null),
						'/test/folder'
					)
					.then(() => {
						finished = true;
					});
			});

			// 1) State transitions to running before the first spawn resolves.
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			const running = result.current.getBatchState(SESSION_ID);
			expect(running.isRunning).toBe(true);
			expect(running.goalMode).toBe(true);

			// 2) goalProgress updates after each iteration: 30 -> 70 -> 100.
			await act(async () => {
				resolvers[0]({ success: true, agentSessionId: 'a1', response: progressResponse(30) });
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2));
			expect(result.current.getBatchState(SESSION_ID).goalProgress).toBe(30);

			await act(async () => {
				resolvers[1]({ success: true, agentSessionId: 'a2', response: progressResponse(70) });
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3));
			expect(result.current.getBatchState(SESSION_ID).goalProgress).toBe(70);

			// 3) Final iteration reports 100% and the run completes.
			await act(async () => {
				resolvers[2]({ success: true, agentSessionId: 'a3', response: progressResponse(100) });
			});
			await waitFor(() => expect(finished).toBe(true));

			// Progress climbed 0 (seed) -> 30 -> 70 -> 100 across iterations.
			expect(progressSeen).toEqual([0, 30, 70, 100]);

			// Completed exit reason was recorded before COMPLETE_BATCH reset the state.
			expect(exitReasonsSeen).toContain('completed');
			const summary = finalSummaryEntry();
			expect(summary?.summary).toContain('Goal completed');
			expect(summary?.success).toBe(true);

			// Run finished and onComplete fired exactly once with the 100/100 result.
			expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
			expect(mockOnComplete).toHaveBeenCalledTimes(1);
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: SESSION_ID,
					completedTasks: 100,
					totalTasks: 100,
					wasStopped: false,
				})
			);
		} finally {
			unsubscribe();
		}
	});

	it('delivers a steering note parked mid-run to the next iteration prompt', async () => {
		const resolvers: Array<(value: SpawnResult) => void> = [];
		mockOnSpawnAgent.mockImplementation(
			() => new Promise<SpawnResult>((resolve) => resolvers.push(resolve))
		);

		const { result } = renderProcessor();

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(
					SESSION_ID,
					goalConfig('Ship the feature', 'All tests pass', null),
					'/test/folder'
				)
				.then(() => {
					finished = true;
				});
		});

		// Iteration 1 is in flight; the operator types a note in the Thought Stream.
		await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
		const noteText = 'Skip the migration, focus on the API tests.';
		let parked: ReturnType<ReturnType<typeof useAutoRunSteeringStore.getState>['addNote']> = null;
		act(() => {
			parked = useAutoRunSteeringStore.getState().addNote(SESSION_ID, noteText);
		});
		expect(parked).not.toBeNull();

		await act(async () => {
			resolvers[0]({ success: true, agentSessionId: 'a1', response: progressResponse(40) });
		});
		await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2));

		// The NEXT iteration's prompt carries the conductor-notes block and the note.
		const nextPrompt = mockOnSpawnAgent.mock.calls[1][1] as string;
		expect(nextPrompt).toContain(STEERING_BLOCK_START);
		expect(nextPrompt).toContain(noteText);
		expect(useAutoRunSteeringStore.getState().notes[SESSION_ID]).toBeUndefined();

		await act(async () => {
			resolvers[1]({ success: true, agentSessionId: 'a2', response: progressResponse(100) });
		});
		await waitFor(() => expect(finished).toBe(true));

		// The iteration that took the note replied to it, so the Thought Stream
		// shows the reply under the note. Iteration 1 took nothing.
		expect(mockOnSpawnAgent.mock.calls[0][1]).not.toContain(STEERING_BLOCK_START);
		const delivered = useAutoRunSteeringStore.getState().delivered[SESSION_ID];
		expect(delivered).toHaveLength(1);
		expect(delivered[0].text).toBe(noteText);
		expect(delivered[0].response).toMatchObject({
			summary: 'Synopsis: did work toward 100%.',
			success: true,
		});
	});

	it('stops a flat run with goalExitReason "stalled" and fires onComplete once', async () => {
		// Agent never moves the needle off 50% - STALL_THRESHOLD (3) flat
		// iterations must trip the stall exit instead of looping forever.
		mockOnSpawnAgent.mockResolvedValue({
			success: true,
			agentSessionId: 'flat-agent',
			response: progressResponse(50, 'no movement'),
		});

		const { exitReasonsSeen, unsubscribe } = trackBatchState();

		try {
			const { result } = renderProcessor();

			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Stuck goal', 'Done when X', null),
					'/test/folder'
				);
			});

			// Stall trips on the third flat iteration.
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);
			expect(exitReasonsSeen).toContain('stalled');

			const summary = finalSummaryEntry();
			expect(summary?.summary).toContain('stalled');
			expect(summary?.success).toBe(false);

			expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
			expect(mockOnComplete).toHaveBeenCalledTimes(1);
			expect(mockOnComplete).toHaveBeenCalledWith(expect.objectContaining({ wasStopped: false }));
		} finally {
			unsubscribe();
		}
	});

	describe('live Plan Doc', () => {
		/** The Auto Run folder as an in-memory map, served through the autorun IPC mocks. */
		let planFiles: Map<string, string>;

		/** The one Plan Doc the run created. */
		const planPath = () => {
			const paths = [...planFiles.keys()].filter((p) => p.endsWith('.plan.md'));
			expect(paths).toHaveLength(1);
			return paths[0];
		};
		const planText = () => planFiles.get(planPath())!;
		/** A human edit in the Auto Run editor: rewrite the file on "disk". */
		const editPlan = (edit: (text: string) => string) => {
			const before = planText();
			const after = edit(before);
			expect(after).not.toBe(before);
			planFiles.set(planPath(), after);
		};

		/** Start a deferred goal run; each spawn waits for a resolver. */
		const startDeferredRun = () => {
			const resolvers: Array<(value: SpawnResult) => void> = [];
			mockOnSpawnAgent.mockImplementation(
				() => new Promise<SpawnResult>((resolve) => resolvers.push(resolve))
			);
			const { result } = renderProcessor();
			const state = { finished: false };
			act(() => {
				void result.current
					.startBatchRun(
						SESSION_ID,
						goalConfig('Ship the feature', 'All tests pass', 5),
						'/test/folder'
					)
					.then(() => {
						state.finished = true;
					});
			});
			return { resolvers, state };
		};

		beforeEach(() => {
			planFiles = new Map();
			window.maestro = {
				...window.maestro,
				prompts: {
					...window.maestro.prompts,
					get: vi.fn().mockResolvedValue({
						success: true,
						content: 'Goal: {{GOAL}}\nPlan at {{GOAL_PLAN_PATH}}\n{{GOAL_PLAN}}',
					}),
				},
				autorun: {
					...window.maestro.autorun,
					listDocs: vi.fn(async () => ({ success: true, files: [...planFiles.keys()] })),
					readDoc: vi.fn(async (_folder: string, relPath: string) =>
						planFiles.has(relPath)
							? { success: true, content: planFiles.get(relPath) }
							: { success: true, content: '', notFound: true }
					),
					writeDoc: vi.fn(async (_folder: string, relPath: string, content: string) => {
						planFiles.set(relPath, content);
						return { success: true };
					}),
				},
			};
		});

		it('carries a human edit to the plan file into the next iteration prompt', async () => {
			const { resolvers, state } = startDeferredRun();

			// Iteration 1 is in flight; the human edits the Plan Doc in the editor.
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			const firstPrompt = mockOnSpawnAgent.mock.calls[0][1] as string;
			expect(firstPrompt).toContain('Goal: Ship the feature');
			expect(firstPrompt).toContain(`Plan at /test/folder/${planPath()}`);
			editPlan((t) =>
				t
					.replace('## Goal\nShip the feature', '## Goal\nShip the feature behind a flag')
					.replace('## Plan', '## Plan\n- [ ] Add the feature flag')
			);

			await act(async () => {
				resolvers[0]({ success: true, agentSessionId: 'a1', response: progressResponse(30) });
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2));

			// The edit applies at the iteration boundary: iteration 2 sees both changes.
			const secondPrompt = mockOnSpawnAgent.mock.calls[1][1] as string;
			expect(secondPrompt).toContain('Goal: Ship the feature behind a flag');
			expect(secondPrompt).toContain('- [ ] Add the feature flag');
			expect(firstPrompt).not.toContain('Add the feature flag');

			await act(async () => {
				resolvers[1]({ success: true, agentSessionId: 'a2', response: progressResponse(100) });
			});
			await waitFor(() => expect(state.finished).toBe(true));

			// The engine kept the human's edits when it wrote the file back.
			const text = planText();
			expect(text).toContain('Ship the feature behind a flag');
			expect(text).toContain('- [ ] Add the feature flag');
			expect(text).toContain('status: done');
			expect(finalSummaryEntry()?.summary).toContain('Goal completed');
		});

		it('records a conflict when the agent plan block deletes a human item, and keeps the item', async () => {
			const { resolvers, state } = startDeferredRun();

			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			editPlan((t) => t.replace('## Plan', '## Plan\n- [ ] Keep the human step'));

			await act(async () => {
				resolvers[0]({ success: true, agentSessionId: 'a1', response: progressResponse(30) });
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2));
			expect(mockOnSpawnAgent.mock.calls[1][1]).toContain('- [ ] Keep the human step');

			// The agent proposes a plan without the human's step.
			await act(async () => {
				resolvers[1]({
					success: true,
					agentSessionId: 'a2',
					response: `${progressResponse(100)}\n<!-- maestro:plan -->\n- [x] Agent step\n<!-- /maestro:plan -->`,
				});
			});
			await waitFor(() => expect(state.finished).toBe(true));

			const iterationEntries = mockOnAddHistoryEntry.mock.calls
				.map((call) => call[0])
				.filter((entry) => entry?.summary?.startsWith('Goal progress:'));
			expect(iterationEntries).toHaveLength(2);
			expect(iterationEntries[1].fullResponse).toContain('**Plan Doc**');
			expect(iterationEntries[1].fullResponse).toMatch(/Conflict \(h\d+\)/);

			// The human step survives; the agent's own step merged in beside it.
			const text = planText();
			expect(text).toContain('- [ ] Keep the human step');
			expect(text).toContain('Agent step');
		});
	});
});

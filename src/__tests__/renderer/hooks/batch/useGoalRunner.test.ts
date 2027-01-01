/**
 * Tests for the Goal-Driven Auto Run engine (useGoalRunner), exercised through
 * the public useBatchProcessor hook so the real routing, reducer, broadcast, and
 * time-tracking wiring is in play (mirrors the approach in
 * useBatchProcessor.test.ts). The agent is mocked via onSpawnAgent returning a
 * scripted sequence of responses whose `<!-- maestro:... -->` markers drive the
 * loop. See src/shared/goalDriven/* for the pure parser/evaluator under test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { AgentError, Session, Group, BatchRunConfig } from '../../../../renderer/types';
import { useBatchProcessor } from '../../../../renderer/hooks/batch/useBatchProcessor';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession as baseCreateMockSession } from '../../../helpers/mockSession';
import { createMockGroup as baseCreateMockGroup } from '../../../helpers/mockTab';
import { GOAL_RUN_HARD_ITERATION_CAP } from '../../../../shared/goalDriven/types';
import type { GoalVerifyResult } from '../../../../shared/goalDriven/types';
import { GOAL_SYNOPSIS_REQUEST_PROMPT } from '../../../../shared/goalDriven/goalHandoff';
import {
	setCapabilitiesCache,
	clearCapabilitiesCache,
	DEFAULT_CAPABILITIES,
} from '../../../../renderer/hooks/agent/useAgentCapabilities';
import { scheduleAutoResume } from '../../../../renderer/stores/autoRunResumeStore';
import { registerBatchResumer } from '../../../../renderer/services/batchResumer';
import { useAutoRunSteeringStore } from '../../../../renderer/stores/autoRunSteeringStore';
import {
	runRemoteSteeringCommand,
	submitSteeringNote,
} from '../../../../renderer/services/autoRunSteering';
import { STEERING_BLOCK_START } from '../../../../shared/autorunSteering';

// Mock notifyToast so toasts don't blow up and can be inspected if needed.
const { mockNotifyToast } = vi.hoisted(() => ({ mockNotifyToast: vi.fn() }));
vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => mockNotifyToast(...args),
}));

const SESSION_ID = 'test-session-id';

/** Build a `<!-- maestro:progress N | rationale -->` response string. */
function progressResponse(n: number, rationale?: string): string {
	const marker = rationale
		? `<!-- maestro:progress ${n} | ${rationale} -->`
		: `<!-- maestro:progress ${n} -->`;
	return `Synopsis: did work toward iteration ${n}.\n\n${marker}`;
}

describe('useGoalRunner (Goal-Driven Auto Run engine)', () => {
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

	const createMockGroup = (overrides?: Partial<Group>): Group =>
		baseCreateMockGroup({ id: 'test-group-id', ...overrides });

	let mockOnUpdateSession: ReturnType<typeof vi.fn>;
	let mockOnSpawnAgent: ReturnType<typeof vi.fn>;
	let mockSpawnBackgroundSynopsis: ReturnType<typeof vi.fn>;
	let mockOnAddHistoryEntry: ReturnType<typeof vi.fn>;
	let mockOnComplete: ReturnType<typeof vi.fn>;
	let mockPowerAddReason: ReturnType<typeof vi.fn>;
	let mockPowerRemoveReason: ReturnType<typeof vi.fn>;

	/** Build a goal-mode BatchRunConfig. */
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

	const renderProcessor = (sessions: Session[], groups: Group[]) => {
		useSessionStore.setState({
			sessions,
			activeSessionId: sessions[0]?.id ?? '',
		} as never);
		return renderHook(() =>
			useBatchProcessor({
				groups,
				onUpdateSession: mockOnUpdateSession,
				onSpawnAgent: mockOnSpawnAgent,
				spawnBackgroundSynopsis: mockSpawnBackgroundSynopsis,
				onAddHistoryEntry: mockOnAddHistoryEntry,
				onComplete: mockOnComplete,
			})
		);
	};

	/**
	 * Find the final-summary history entry. Per-iteration entries now lead with
	 * "Goal progress: N% - …", so the final summary is the "Goal …" entry that is
	 * NOT a per-iteration progress line (its prefix comes from `exitReasonLabel`,
	 * e.g. "Goal completed", "Goal run stalled").
	 */
	const finalSummaryEntry = () =>
		mockOnAddHistoryEntry.mock.calls
			.map((call) => call[0])
			.find(
				(entry) =>
					typeof entry?.summary === 'string' &&
					entry.summary.startsWith('Goal ') &&
					!entry.summary.startsWith('Goal progress:')
			);

	beforeEach(() => {
		useSettingsStore.setState({ autoRunDisabled: false });

		// Warm the capability cache so the between-iteration handoff path (gated on
		// supportsResume) is exercised, matching production where agent detection
		// populates this at startup.
		setCapabilitiesCache('claude-code', { ...DEFAULT_CAPABILITIES, supportsResume: true });

		mockOnUpdateSession = vi.fn();
		mockOnAddHistoryEntry = vi.fn();
		mockOnComplete = vi.fn();
		mockOnSpawnAgent = vi.fn().mockResolvedValue({
			success: true,
			agentSessionId: 'goal-agent-session',
			response: progressResponse(100, 'done'),
		});
		mockSpawnBackgroundSynopsis = vi.fn().mockResolvedValue({
			success: true,
			agentSessionId: 'goal-agent-session',
			response: 'Handoff: data layer migrated; wire up the UI next.',
		});
		mockPowerAddReason = vi.mocked(window.maestro.power.addReason);
		mockPowerRemoveReason = vi.mocked(window.maestro.power.removeReason);
		mockPowerAddReason.mockReset();
		mockPowerRemoveReason.mockReset();
		vi.mocked(window.maestro.power.setEnabled).mockReset();
		vi.mocked(window.maestro.power.isEnabled)
			.mockReset()
			.mockResolvedValue(true as never);
		vi.mocked(window.maestro.power.getStatus)
			.mockReset()
			.mockResolvedValue({
				enabled: true,
				blocking: false,
				reasons: [],
				platform: 'darwin',
			} as never);
		vi.mocked(window.maestro.prompts.get)
			.mockReset()
			.mockResolvedValue({
				success: true,
				content:
					'Goal: {{GOAL}}\nExit: {{GOAL_EXIT_CRITERIA}}\nIteration: {{LOOP_NUMBER}}\n{{PREDECESSOR_HANDOFF}}',
			} as never);
		vi.mocked(window.maestro.web.broadcastAutoRunState).mockReset();
		vi.mocked(window.maestro.agentSessions.registerSessionOrigin)
			.mockReset()
			.mockResolvedValue(undefined as never);
	});

	afterEach(() => {
		vi.clearAllMocks();
		clearCapabilitiesCache();
	});

	it('writes an immediate start marker recording the goal and exit criteria', async () => {
		mockOnSpawnAgent.mockResolvedValue({
			success: true,
			agentSessionId: 'goal-agent',
			response: progressResponse(100, 'done'),
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship the feature', 'All tests pass', 10),
				'/test/folder'
			);
		});

		// The very first history entry is the start marker (before any iteration).
		const firstEntry = mockOnAddHistoryEntry.mock.calls[0][0];
		expect(firstEntry.type).toBe('AUTO');
		expect(firstEntry.summary).toBe('Goal-Driven Auto Run started');
		expect(firstEntry.sessionId).toBe(SESSION_ID);
		// Documents both driving prompts.
		expect(firstEntry.fullResponse).toContain('**Goal:** Ship the feature');
		expect(firstEntry.fullResponse).toContain('**Exit Criteria:** All tests pass');
		expect(firstEntry.fullResponse).toContain('**Iteration Limit:** 10');
		// Start marker carries no pass/fail flag.
		expect(firstEntry.success).toBeUndefined();
		// Its timestamp matches the run start (also seeded into the batch state).
		expect(typeof firstEntry.timestamp).toBe('number');
	});

	it('marks an empty exit criteria as "(none specified)" and an infinite limit', async () => {
		mockOnSpawnAgent.mockResolvedValue({
			success: true,
			agentSessionId: 'goal-agent',
			response: progressResponse(100, 'done'),
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Just ship it', '   ', null),
				'/test/folder'
			);
		});

		const firstEntry = mockOnAddHistoryEntry.mock.calls[0][0];
		expect(firstEntry.fullResponse).toContain('**Exit Criteria:** _(none specified)_');
		expect(firstEntry.fullResponse).toContain('**Iteration Limit:** Infinite');
	});

	it('climbs to 100% across iterations and exits "completed"', async () => {
		const responses = [
			progressResponse(30, 'scaffolded'),
			progressResponse(70, 'data layer migrated'),
			progressResponse(100, 'feature complete'),
		];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: `goal-agent-${call}`,
			response: responses[call++],
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship the feature', 'All tests pass and the feature works', null),
				'/test/folder'
			);
		});

		// Three iterations: 30 -> 70 -> 100, then stop.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);

		// Per-iteration entries lead with the goal percent + rationale, and keep the
		// agent's full output (which begins with its synopsis) as the body.
		const iterationEntries = mockOnAddHistoryEntry.mock.calls
			.map((call) => call[0])
			.filter((entry) => entry?.summary?.startsWith('Goal progress:'));
		expect(iterationEntries[0].summary).toBe('Goal progress: 30% - scaffolded');
		expect(iterationEntries[1].summary).toBe('Goal progress: 70% - data layer migrated');

		// The internal `<!-- maestro:... -->` control markers are stripped from the
		// stored body so they can never leak into any history render surface.
		for (const entry of iterationEntries) {
			expect(entry.fullResponse).not.toContain('<!-- maestro:');
		}

		// Final summary entry reflects completion.
		const summary = finalSummaryEntry();
		expect(summary).toBeDefined();
		expect(summary.summary).toContain('Goal completed');
		expect(summary.summary).toContain('100%');
		expect(summary.success).toBe(true);

		// The summary carries the run's programme: one act per pass, titled by the
		// goal, each keeping its synopsis for the notes, and names itself to
		// onComplete so the notice can link to it.
		expect(summary.autoRunProgramme).toMatchObject({
			kind: 'goal-driven',
			title: 'Ship the feature',
			acts: [
				{
					name: 'Pass 1',
					tasksCompleted: 30,
					tasksTotal: 100,
					highlights: ['Synopsis: did work toward iteration 30.'],
				},
				{ name: 'Pass 2', tasksCompleted: 70, tasksTotal: 100 },
				{ name: 'Pass 3', tasksCompleted: 100, tasksTotal: 100 },
			],
		});
		expect(typeof summary.id).toBe('string');
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ programmeEntryId: summary.id })
		);

		// onComplete fired with the goal's 100/100 progress and not stopped.
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: SESSION_ID,
				completedTasks: 100,
				totalTasks: 100,
				wasStopped: false,
				kind: 'goal-driven',
			})
		);

		// COMPLETE_BATCH reset the state.
		expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
	});

	it('reports the time a resumed run carried across a quit, so the leaderboard skips it', async () => {
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				{ ...goalConfig('Ship it', 'Done', 5), carryOver: { elapsedMs: 3_600_000 } },
				'/test/folder'
			);
		});

		// The clock continues from the carried time (one continuous run), and the
		// completion names how much of it came from before the quit.
		const info = mockOnComplete.mock.calls[0][0];
		expect(info.carriedElapsedMs).toBe(3_600_000);
		expect(info.elapsedTimeMs).toBeGreaterThanOrEqual(3_600_000);
	});

	it('reports no carried time for a run that never crossed a quit', async () => {
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship it', 'Done', 5),
				'/test/folder'
			);
		});

		expect(mockOnComplete.mock.calls[0][0].carriedElapsedMs).toBe(0);
	});

	it('captures a predecessor handoff and threads it into the next iteration prompt', async () => {
		const responses = [progressResponse(40, 'phase 1'), progressResponse(100, 'done')];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: `goal-agent-${call}`,
			response: responses[call++],
		}));
		mockSpawnBackgroundSynopsis.mockResolvedValue({
			success: true,
			agentSessionId: 'goal-agent-0',
			// Include a marker to prove it gets stripped from the injected blurb.
			response: 'Migrated the data layer; UI still pending.\n\n<!-- maestro:progress 40 -->',
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship the feature', 'All tests pass', null),
				'/test/folder'
			);
		});

		// Two iterations; the handoff resume fires once (after the first, continuing).
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		expect(mockSpawnBackgroundSynopsis).toHaveBeenCalledTimes(1);

		// The handoff request resumes the first iteration's session with the synopsis prompt.
		const [sid, , resumeAgentSessionId, handoffPrompt] = mockSpawnBackgroundSynopsis.mock.calls[0];
		expect(sid).toBe(SESSION_ID);
		expect(resumeAgentSessionId).toBe('goal-agent-0');
		expect(handoffPrompt).toBe(GOAL_SYNOPSIS_REQUEST_PROMPT);

		// First iteration prompt has no predecessor block; the second carries the note
		// (with the maestro marker stripped).
		const firstPrompt = mockOnSpawnAgent.mock.calls[0][1] as string;
		const secondPrompt = mockOnSpawnAgent.mock.calls[1][1] as string;
		expect(firstPrompt).not.toContain('Handoff From Your Predecessor');
		expect(secondPrompt).toContain('Handoff From Your Predecessor');
		expect(secondPrompt).toContain('Migrated the data layer; UI still pending.');
		expect(secondPrompt).not.toContain('<!-- maestro:');
	});

	it('does not request a handoff when the agent cannot resume', async () => {
		setCapabilitiesCache('claude-code', { ...DEFAULT_CAPABILITIES, supportsResume: false });
		const responses = [progressResponse(40, 'phase 1'), progressResponse(100, 'done')];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: `goal-agent-${call}`,
			response: responses[call++],
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship the feature', 'All tests pass', null),
				'/test/folder'
			);
		});

		expect(mockSpawnBackgroundSynopsis).not.toHaveBeenCalled();
	});

	it('never lets the displayed percent regress when the agent self-report dips', async () => {
		// The agent's self-assessment is noisy: it claims 55% then walks it back to
		// 35%. The displayed percent (history headline + batch state) must be a
		// monotonic high-water mark - 30 -> 55 -> 55 -> 100 - never sliding backward.
		const responses = [
			progressResponse(30, 'scaffolded'),
			progressResponse(55, 'overconfident estimate'),
			progressResponse(35, 'walked it back'),
			progressResponse(100, 'actually done'),
		];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: `goal-agent-${call}`,
			response: responses[call++],
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship the feature', 'All tests pass', null),
				'/test/folder'
			);
		});

		// All four iterations ran (the 35% dip is not a completion/stall signal:
		// the raw series 30->55->35 still has an upward tick, so no stall fires).
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(4);

		const iterationPercents = mockOnAddHistoryEntry.mock.calls
			.map((c) => c[0])
			.filter((entry) => entry?.summary?.startsWith('Goal progress:'))
			.map((entry) => Number(entry.summary.match(/Goal progress: (\d+)%/)?.[1]));

		// Displayed percents climb monotonically - the 35% raw dip surfaces as 55%.
		expect(iterationPercents).toEqual([30, 55, 55, 100]);
		for (let i = 1; i < iterationPercents.length; i++) {
			expect(iterationPercents[i]).toBeGreaterThanOrEqual(iterationPercents[i - 1]);
		}

		// onComplete reports the high-water 100%, not the agent's last dip.
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: SESSION_ID, completedTasks: 100, wasStopped: false })
		);
	});

	it('commits each iteration when the session is a git repo', async () => {
		const responses = [progressResponse(40, 'staged the schema'), progressResponse(100, 'done')];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: `goal-agent-${call}`,
			response: responses[call++],
		}));

		const { result } = renderProcessor(
			[createMockSession({ isGitRepo: true })],
			[createMockGroup()]
		);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship it', 'All tests pass', null),
				'/test/path'
			);
		});

		const commitAll = window.maestro.git.commitAll as ReturnType<typeof vi.fn>;
		// One commit per iteration (2 iterations: 40% then 100%).
		expect(commitAll).toHaveBeenCalledTimes(2);
		// Commits run in the session cwd with an iteration-stamped message.
		expect(commitAll).toHaveBeenNthCalledWith(
			1,
			'/test/path',
			'Maestro Auto Run (goal) iteration 1 - staged the schema',
			undefined
		);
		expect(commitAll).toHaveBeenNthCalledWith(
			2,
			'/test/path',
			'Maestro Auto Run (goal) iteration 2 - done',
			undefined
		);
	});

	it('does not commit when the session is not a git repo', async () => {
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: progressResponse(100, 'done'),
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship it', 'All tests pass', null),
				'/test/path'
			);
		});

		expect(window.maestro.git.commitAll).not.toHaveBeenCalled();
	});

	it('continues the run when an iteration commit fails', async () => {
		(window.maestro.git.commitAll as ReturnType<typeof vi.fn>).mockResolvedValue({
			success: false,
			committed: false,
			error: 'no git identity configured',
		});
		const responses = [progressResponse(50, 'half'), progressResponse(100, 'done')];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: `goal-agent-${call}`,
			response: responses[call++],
		}));

		const { result } = renderProcessor(
			[createMockSession({ isGitRepo: true })],
			[createMockGroup()]
		);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Ship it', 'All tests pass', null),
				'/test/path'
			);
		});

		// A failed commit must not abort the run: it still reaches 100% completion.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: SESSION_ID, completedTasks: 100, wasStopped: false })
		);
	});

	it('exits "stalled" after STALL_THRESHOLD flat iterations', async () => {
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: progressResponse(50, 'no movement'),
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Stuck goal', 'Done when X', null),
				'/test/folder'
			);
		});

		// Stall trips on the 3rd flat iteration.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);
		const summary = finalSummaryEntry();
		expect(summary.summary).toContain('stalled');
		expect(summary.success).toBe(false);
	});

	it('treats marker-less responses as no progress and stalls instead of looping forever', async () => {
		// Agent forgets to emit a progress marker every iteration. Each is treated
		// as "no progress reported" (carried forward, never silently complete), so
		// after STALL_THRESHOLD flat iterations the run must stop with "stalled".
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: 'Synopsis: I did some work but forgot to report a progress marker.',
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				// Infinite run: only the stall detector can stop this, proving it does.
				goalConfig('Forgetful agent goal', 'Done when X', null),
				'/test/folder'
			);
		});

		// Three marker-less iterations trip the stall - it does NOT spin forever.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);
		const summary = finalSummaryEntry();
		expect(summary.summary).toContain('stalled');
		expect(summary.success).toBe(false);
		// Carried-forward progress stays at 0 (no marker ever reported).
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ completedTasks: 0, wasStopped: false })
		);
	});

	it('exits "deadlock" when the agent declares one', async () => {
		const responses = [
			progressResponse(40, 'working'),
			`Synopsis: blocked.\n\n<!-- maestro:progress 40 | cannot proceed: missing API key -->\n<!-- maestro:deadlock -->`,
		];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: responses[call++],
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Blocked goal', 'Done when X', null),
				'/test/folder'
			);
		});

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		const summary = finalSummaryEntry();
		expect(summary.summary).toContain('deadlock');
		expect(summary.fullResponse).toContain('missing API key');
	});

	it('exits "max-iterations" after exactly maxIterations spawns', async () => {
		const responses = [progressResponse(10, 'step 1'), progressResponse(20, 'step 2')];
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: responses[Math.min(call++, responses.length - 1)],
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Capped goal', 'Done when X', 2),
				'/test/folder'
			);
		});

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		const summary = finalSummaryEntry();
		expect(summary.summary).toContain('iteration limit');
	});

	it('enforces the hard safety cap on an infinite run a buggy agent never finishes', async () => {
		// Agent oscillates 50 -> 51 -> 50 -> 51..., which defeats stall detection
		// (an upward tick keeps resetting the window) and never reaches 100 or
		// deadlocks. Only the absolute safety bound can stop this.
		let call = 0;
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: progressResponse(call++ % 2 === 0 ? 50 : 51, 'oscillating'),
		}));

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Never-ending goal', 'Done when X', null),
				'/test/folder'
			);
		});

		// Stops at exactly the hard cap - not one iteration more.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(GOAL_RUN_HARD_ITERATION_CAP);
		const summary = finalSummaryEntry();
		expect(summary.summary).toContain('iteration limit');
		expect(summary.fullResponse).toContain('Safety limit reached');
	}, 30000);

	it('persists past completions and flat loops until the window closes, with no cap', async () => {
		const DAY = 86_400_000;
		const start = Date.now();
		let now = start;
		const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
		// Every iteration claims the goal is met, then a day passes.
		mockOnSpawnAgent.mockImplementation(async () => {
			now += DAY;
			return {
				success: true,
				agentSessionId: 'goal-agent',
				response: `${progressResponse(100, 'done')}\n<!-- maestro:goal-complete -->`,
			};
		});
		vi.mocked(window.maestro.prompts.get).mockResolvedValue({
			success: true,
			content: 'Goal: {{GOAL}}\n{{GOAL_PERSISTENCE}}',
		} as never);

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		const config = goalConfig('Keep hardening', 'Done when X', 1);
		config.goalConfig = { ...config.goalConfig!, persistHours: 72 };

		try {
			await act(async () => {
				await result.current.startBatchRun(SESSION_ID, config, '/test/folder');
			});
		} finally {
			nowSpy.mockRestore();
		}

		// The cap of 1 does not apply: the run went the full three days.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);
		expect(mockOnSpawnAgent.mock.calls[0][1]).toContain('### Persistence window');
		// The deadline is fixed at start and recorded with the run, so a restart keeps it.
		const claimed = vi.mocked(window.maestro.web.claimAutoRunStart).mock.calls.at(-1)?.[1] as {
			config: BatchRunConfig;
		};
		expect(claimed.config.goalConfig).toMatchObject({
			persistHours: 72,
			persistUntil: start + 3 * DAY,
			maxIterations: null,
		});
		const startEntry = mockOnAddHistoryEntry.mock.calls[0][0];
		expect(startEntry.fullResponse).toContain('**Persistence:** 3 days, until');
		expect(finalSummaryEntry().summary).toContain('Goal completed');
	});

	it('fires the run lifecycle: START_BATCH, power, stats, then COMPLETE_BATCH', async () => {
		// Hold the first spawn so we can observe the running state mid-iteration.
		let resolveAgent: (value: {
			success: boolean;
			response: string;
			agentSessionId: string;
		}) => void;
		const agentPromise = new Promise<{
			success: boolean;
			response: string;
			agentSessionId: string;
		}>((resolve) => {
			resolveAgent = resolve;
		});
		mockOnSpawnAgent.mockReturnValue(agentPromise);

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(SESSION_ID, goalConfig('Lifecycle goal', 'Done', null), '/test/folder')
				.then(() => {
					finished = true;
				});
		});

		// START_BATCH + SET_RUNNING + stats + power happen before the first spawn resolves.
		await waitFor(() => {
			expect(mockOnSpawnAgent).toHaveBeenCalled();
		});
		await waitFor(() => {
			expect(window.maestro.stats.startAutoRun).toHaveBeenCalled();
		});
		expect(window.maestro.stats.startAutoRun).toHaveBeenCalledWith(
			expect.objectContaining({ kind: 'goal-driven' })
		);
		expect(mockPowerAddReason).toHaveBeenCalledWith(`autorun:${SESSION_ID}`);

		const running = result.current.getBatchState(SESSION_ID);
		expect(running.isRunning).toBe(true);
		expect(running.goalMode).toBe(true);
		// The Playbook view and every mirror read the goal from the run state.
		expect(running.goalText).toBe('Lifecycle goal');
		expect(running.goalExitCriteria).toBe('Done');

		// Complete the run.
		await act(async () => {
			resolveAgent!({
				success: true,
				response: progressResponse(100, 'done'),
				agentSessionId: 'a',
			});
		});
		await waitFor(() => {
			expect(finished).toBe(true);
		});

		// COMPLETE_BATCH + endAutoRun + power release.
		expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
		expect(window.maestro.stats.endAutoRun).toHaveBeenCalledTimes(1);
		const endCall = (window.maestro.stats.endAutoRun as ReturnType<typeof vi.fn>).mock.calls[0];
		expect(endCall[2]).toBe(100); // finalProgress recorded as "completed tasks"
		expect(mockPowerRemoveReason).toHaveBeenCalledWith(`autorun:${SESSION_ID}`);
	});

	it('ends the run when an error is thrown between iterations', async () => {
		mockOnSpawnAgent.mockResolvedValue({
			success: true,
			response: progressResponse(10, 'going'),
			agentSessionId: 'a',
		});
		// The first entry says the run started; the second is the first iteration's own.
		mockOnAddHistoryEntry
			.mockImplementationOnce(() => undefined)
			.mockImplementationOnce(() => {
				throw new Error('disk went away');
			});
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await expect(
				result.current.startBatchRun(SESSION_ID, goalConfig('Goal', 'Done', null), '/test/folder')
			).rejects.toThrow('disk went away');
		});

		expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
		expect(mockPowerRemoveReason).toHaveBeenCalledWith(`autorun:${SESSION_ID}`);
		expect(mockOnComplete).toHaveBeenCalledTimes(1);
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ failed: true, result: expect.stringContaining('disk went away') })
		);
	});

	it('breaks the loop with "stopped-by-user" when a stop is requested mid-run', async () => {
		// First (and only) spawn is held until we request a stop.
		let resolveAgent: (value: {
			success: boolean;
			response: string;
			agentSessionId: string;
		}) => void;
		const agentPromise = new Promise<{
			success: boolean;
			response: string;
			agentSessionId: string;
		}>((resolve) => {
			resolveAgent = resolve;
		});
		mockOnSpawnAgent.mockReturnValueOnce(agentPromise);

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(SESSION_ID, goalConfig('Stoppable goal', 'Done', null), '/test/folder')
				.then(() => {
					finished = true;
				});
		});

		await waitFor(() => {
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});

		// User requests stop; this sets the stop ref the goal loop checks at the top.
		act(() => {
			result.current.stopBatchRun(SESSION_ID);
		});

		// Resolve the in-flight iteration with sub-100 progress (would otherwise continue).
		await act(async () => {
			resolveAgent!({
				success: true,
				response: progressResponse(30, 'partial'),
				agentSessionId: 'a',
			});
		});
		await waitFor(() => {
			expect(finished).toBe(true);
		});

		// No second spawn - the loop broke at the stop check.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		const summary = finalSummaryEntry();
		expect(summary.summary).toContain('stopped by user');
		expect(mockOnComplete).toHaveBeenCalledWith(expect.objectContaining({ wasStopped: true }));
	});

	it('skips the handoff synopsis once a stop is requested, so the stop waits on no extra turn', async () => {
		let resolveAgent: (value: {
			success: boolean;
			response: string;
			agentSessionId: string;
		}) => void;
		mockOnSpawnAgent.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveAgent = resolve;
			})
		);
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(SESSION_ID, goalConfig('Goal', 'Done', null), '/test/folder')
				.then(() => {
					finished = true;
				});
		});
		await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
		act(() => result.current.stopBatchRun(SESSION_ID));
		await act(async () => {
			resolveAgent!({
				success: true,
				response: progressResponse(30, 'partial'),
				agentSessionId: 'a',
			});
		});
		await waitFor(() => expect(finished).toBe(true));

		expect(mockSpawnBackgroundSynopsis).not.toHaveBeenCalled();
	});

	describe('a stopping run whose turn never settles', () => {
		const neverSettles = () => new Promise(() => {});

		beforeEach(() => {
			window.maestro = {
				...window.maestro,
				process: {
					...window.maestro.process,
					getActiveProcesses: vi.fn().mockResolvedValue([]),
					kill: vi.fn().mockResolvedValue(true),
				},
			};
		});

		const startStuckRun = async () => {
			mockOnSpawnAgent.mockImplementationOnce(neverSettles);
			const rendered = renderProcessor([createMockSession()], [createMockGroup()]);
			const run = { finished: false };
			act(() => {
				void rendered.result.current
					.startBatchRun(SESSION_ID, goalConfig('Goal', 'Done', null), '/test/folder')
					.then(() => {
						run.finished = true;
					});
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			// The first stop waits for the turn to finish, which it never does.
			act(() => rendered.result.current.stopBatchRun(SESSION_ID));
			await waitFor(() =>
				expect(rendered.result.current.getBatchState(SESSION_ID).isStopping).toBe(true)
			);
			expect(run.finished).toBe(false);
			return { ...rendered, run };
		};

		it('ends on a second stop-auto-run, the same as the Force Kill button', async () => {
			const { result, run } = await startStuckRun();

			await act(async () => {
				result.current.stopBatchRun(SESSION_ID);
			});

			await waitFor(() => expect(run.finished).toBe(true));
			expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
			// The spawn was told to let go of the turn it was waiting on.
			const turnSettings = mockOnSpawnAgent.mock.calls[0][3];
			expect(turnSettings.abortSignal.aborted).toBe(true);
			expect(window.maestro.process.kill).toHaveBeenCalled();
			// No second iteration, and no handoff for a run that is ending.
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(mockSpawnBackgroundSynopsis).not.toHaveBeenCalled();
		});

		it("kills the run's process before it releases the turn, so cleanup never races a live process", async () => {
			const { result, run } = await startStuckRun();
			const signal: AbortSignal = mockOnSpawnAgent.mock.calls[0][3].abortSignal;
			const abortedAtKill: boolean[] = [];
			window.maestro.process.kill = vi.fn(async () => {
				abortedAtKill.push(signal.aborted);
				return true;
			});

			await act(async () => {
				result.current.stopBatchRun(SESSION_ID);
			});

			await waitFor(() => expect(run.finished).toBe(true));
			expect(abortedAtKill.length).toBeGreaterThan(0);
			expect(abortedAtKill.every((aborted) => aborted === false)).toBe(true);
			expect(signal.aborted).toBe(true);
		});

		it('ends on abort-auto-run, paused on an error or not', async () => {
			const { result, run } = await startStuckRun();

			await act(async () => {
				result.current.abortBatchOnError(SESSION_ID);
			});

			await waitFor(() => expect(run.finished).toBe(true));
			expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(false);
		});

		it('frees the agent for a new goal run once it has ended', async () => {
			const { result, run } = await startStuckRun();
			await act(async () => {
				result.current.stopBatchRun(SESSION_ID);
			});
			await waitFor(() => expect(run.finished).toBe(true));

			mockOnSpawnAgent.mockResolvedValueOnce({
				success: true,
				agentSessionId: 'next',
				response: progressResponse(100, 'done'),
			});
			let second = false;
			act(() => {
				void result.current
					.startBatchRun(SESSION_ID, goalConfig('Next goal', 'Done', null), '/test/folder')
					.then(() => {
						second = true;
					});
			});
			await waitFor(() => expect(second).toBe(true));
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		});
	});

	it('substitutes goal template variables into the per-iteration prompt', async () => {
		mockOnSpawnAgent.mockResolvedValue({
			success: true,
			agentSessionId: 'a',
			response: progressResponse(100, 'done'),
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Refactor the parser', 'All parser tests green', null),
				'/test/folder'
			);
		});

		const prompt = mockOnSpawnAgent.mock.calls[0][1] as string;
		expect(prompt).toContain('Goal: Refactor the parser');
		expect(prompt).toContain('Exit: All parser tests green');
		expect(prompt).toContain('Iteration: 00001');
	});

	it('prefixes the agent New Session Message onto the per-iteration prompt', async () => {
		mockOnSpawnAgent.mockResolvedValue({
			success: true,
			agentSessionId: 'a',
			response: progressResponse(100, 'done'),
		});

		const { result } = renderProcessor(
			[createMockSession({ newSessionMessage: 'Always check linting first.' })],
			[createMockGroup()]
		);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Refactor the parser', 'All parser tests green', null),
				'/test/folder'
			);
		});

		const prompt = mockOnSpawnAgent.mock.calls[0][1] as string;
		expect(prompt.startsWith('Always check linting first.\n\n---\n\n')).toBe(true);
	});

	it('pauses on a limit error without consuming an iteration, then resumes the same iteration', async () => {
		// Start each run from a clean session store so the limit re-read is deterministic.
		useSessionStore.setState({ sessions: [] } as any);

		let spawnCalls = 0;
		mockOnSpawnAgent.mockImplementation(async () => {
			spawnCalls++;
			if (spawnCalls === 1) {
				// Mimic the agent-error listener stamping the session into the
				// limit-paused state that the goal runner re-reads from the store.
				useSessionStore.setState({
					sessions: [
						{
							...createMockSession(),
							agentError: {
								type: 'rate_limited',
								message: 'Usage limit reached',
								recoverable: true,
								agentId: 'claude-code',
								timestamp: Date.now(),
							},
						},
					],
				} as any);
				return { success: false, error: 'Usage limit reached' };
			}
			// The retried (same) iteration succeeds and completes the goal.
			return {
				success: true,
				agentSessionId: 'goal-agent',
				response: progressResponse(100, 'done'),
			};
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(SESSION_ID, goalConfig('Ship it', 'Done when X', null), '/test/folder')
				.then(() => {
					finished = true;
				});
		});

		// First spawn hit the limit; the loop parks awaiting an unblock signal.
		await waitFor(() => {
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});
		expect(finished).toBe(false);
		expect(result.current.getBatchState(SESSION_ID).isRunning).toBe(true);

		// The coordinator (or the user's Resume button) unblocks the run.
		act(() => {
			result.current.resumeAfterError(SESSION_ID);
		});

		await waitFor(() => {
			expect(finished).toBe(true);
		});

		// Two spawns total: the limited attempt + the retried successful attempt.
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);

		// Exactly ONE per-iteration progress entry: the limited attempt did not
		// consume an iteration (no failed-iteration entry was recorded for it).
		const progressEntries = mockOnAddHistoryEntry.mock.calls
			.map((c) => c[0])
			.filter((e) => typeof e?.summary === 'string' && e.summary.startsWith('Goal progress:'));
		expect(progressEntries).toHaveLength(1);
		expect(progressEntries[0].summary).toContain('Goal progress: 100%');
		expect(progressEntries[0].summary).toContain('done');

		// Run completed normally after resume.
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: SESSION_ID, completedTasks: 100, wasStopped: false })
		);

		useSessionStore.setState({ sessions: [] } as any);
	});

	it('reports failed when the run runs out with an agent error that is not a limit still standing', async () => {
		// Only a limit error, or one auto-resume will retry, parks the goal loop.
		// Any other agent error pauses the batch state while the loop goes on to
		// its exit, so the run ends with the error unresolved: that is not a
		// completed run.
		let pause: ((err: AgentError) => void) | undefined;
		mockOnSpawnAgent.mockImplementation(async () => {
			pause?.({
				type: 'agent_crashed',
				message: 'boom',
				recoverable: false,
				agentId: 'claude-code',
				timestamp: Date.now(),
			});
			return { success: false, error: 'boom' };
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		pause = (err) => result.current.pauseBatchOnError(SESSION_ID, err, 0);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Capped goal', 'Done when X', 1),
				'/test/folder'
			);
		});

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ wasStopped: false, failed: true })
		);
	});

	it.each([
		['codex', { inputCacheWriteTokens: 300 }, 1000],
		['claude-code', {}, 700],
	])('adds the input a %s turn reported, handoff included', async (_provider, writes, perTurn) => {
		const usageStats = {
			inputTokens: 700,
			outputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 300,
			...writes,
			totalCostUsd: 0,
			contextWindow: 0,
		};
		mockOnSpawnAgent.mockImplementation(async () => ({
			success: true,
			agentSessionId: 'goal-agent',
			response: progressResponse(mockOnSpawnAgent.mock.calls.length > 1 ? 100 : 40),
			usageStats,
		}));
		mockSpawnBackgroundSynopsis.mockResolvedValue({ success: true, response: 'note', usageStats });
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Count the input', 'Done when X', 3),
				'/test/folder'
			);
		});

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		expect(mockSpawnBackgroundSynopsis).toHaveBeenCalledOnce();
		expect(mockOnComplete.mock.calls[0][0]).toMatchObject({ inputTokens: perTurn * 3 });
	});

	it.each([
		['before its auto-resume fires', 0],
		['after its auto-resume has fired', 300],
	])('retries the same iteration when the failed turn settles %s', async (_when, settleAfterMs) => {
		const usage = (inputTokens: number) => ({
			inputTokens,
			outputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0,
			contextWindow: 0,
		});
		let pause: ((err: AgentError) => void) | undefined;
		let spawnCalls = 0;
		mockOnSpawnAgent.mockImplementation(async () => {
			spawnCalls++;
			if (spawnCalls === 1) {
				pause?.({
					type: 'agent_crashed',
					message: 'boom',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				});
				await new Promise((resolve) => setTimeout(resolve, settleAfterMs));
				return { success: false, error: 'boom', usageStats: usage(5) };
			}
			return {
				success: true,
				agentSessionId: 'goal-agent',
				response: progressResponse(100, 'done'),
				usageStats: usage(7),
			};
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		registerBatchResumer((id) => result.current.resumeAfterError(id));
		// The agent-error listener pauses the run, then schedules the resume.
		pause = (err) => {
			result.current.pauseBatchOnError(SESSION_ID, err, 0);
			scheduleAutoResume(SESSION_ID, { delayMs: 200, maxAttempts: 2 }, err);
		};

		try {
			// One iteration allowed: a crash that consumed it would end the run.
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Capped goal', 'Done when X', 1),
					'/test/folder'
				);
			});
		} finally {
			registerBatchResumer(null);
		}

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		expect(mockOnComplete).toHaveBeenCalledWith(
			expect.objectContaining({ completedTasks: 100, wasStopped: false, failed: false })
		);
		// The attempt that failed was paid for too.
		expect(mockOnComplete.mock.calls[0][0]).toMatchObject({ inputTokens: 12 });
	});

	it('retries the same iteration when the user resumes a limit pause before the turn settles', async () => {
		const usage = (inputTokens: number) => ({
			inputTokens,
			outputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0,
			contextWindow: 0,
		});
		let pauseThenResume: (() => void) | undefined;
		let spawnCalls = 0;
		mockOnSpawnAgent.mockImplementation(async () => {
			spawnCalls++;
			if (spawnCalls === 1) {
				pauseThenResume?.();
				await new Promise((resolve) => setTimeout(resolve, 20));
				return { success: false, error: 'Usage limit reached', usageStats: usage(5) };
			}
			return {
				success: true,
				agentSessionId: 'goal-agent',
				response: progressResponse(100, 'done'),
				usageStats: usage(7),
			};
		});
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		pauseThenResume = () => {
			result.current.pauseBatchOnError(
				SESSION_ID,
				{
					type: 'rate_limited',
					message: 'Usage limit reached',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				},
				0
			);
			result.current.resumeAfterError(SESSION_ID);
		};

		// One iteration allowed: an attempt that consumed it would end the run.
		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Capped goal', 'Done when X', 1),
				'/test/folder'
			);
		});

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		// The limit-paused attempt stays out of the totals.
		expect(mockOnComplete.mock.calls[0][0]).toMatchObject({
			completedTasks: 100,
			failed: false,
			inputTokens: 7,
		});
	});

	it('counts what a failed attempt used when the user aborts while its resume is pending', async () => {
		let pause: (() => void) | undefined;
		mockOnSpawnAgent.mockImplementation(async () => {
			pause?.();
			return {
				success: false,
				error: 'boom',
				usageStats: {
					inputTokens: 5,
					outputTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0,
					contextWindow: 0,
				},
			};
		});
		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		registerBatchResumer((id) => result.current.resumeAfterError(id));
		pause = () => {
			const err: AgentError = {
				type: 'agent_crashed',
				message: 'boom',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: Date.now(),
			};
			result.current.pauseBatchOnError(SESSION_ID, err, 0);
			scheduleAutoResume(SESSION_ID, { delayMs: 60_000, maxAttempts: 2 }, err);
			setTimeout(() => result.current.abortBatchOnError(SESSION_ID), 100);
		};

		try {
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Capped goal', 'Done when X', 1),
					'/test/folder'
				);
			});
		} finally {
			registerBatchResumer(null);
		}

		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		expect(mockOnComplete).toHaveBeenCalledTimes(1);
		expect(mockOnComplete.mock.calls[0][0]).toMatchObject({ wasStopped: true, inputTokens: 5 });
	});

	it('does not report failed for a run whose error pause was resumed', async () => {
		let pause: ((err: AgentError) => void) | undefined;
		let spawnCalls = 0;
		mockOnSpawnAgent.mockImplementation(async () => {
			spawnCalls++;
			if (spawnCalls === 1) {
				pause?.({
					type: 'rate_limited',
					message: 'Usage limit reached',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				});
				return { success: false, error: 'Usage limit reached' };
			}
			return {
				success: true,
				agentSessionId: 'goal-agent',
				response: progressResponse(100, 'done'),
			};
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		pause = (err) => result.current.pauseBatchOnError(SESSION_ID, err, 0);

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(SESSION_ID, goalConfig('Ship it', 'Done when X', null), '/test/folder')
				.then(() => {
					finished = true;
				});
		});
		await waitFor(() => {
			expect(result.current.getBatchState(SESSION_ID).errorPaused).toBe(true);
		});
		act(() => {
			result.current.resumeAfterError(SESSION_ID);
		});
		await waitFor(() => {
			expect(finished).toBe(true);
		});

		expect(mockOnComplete).toHaveBeenCalledWith(expect.objectContaining({ failed: false }));
	});

	it('pauses on a limit error parked only on the batch state (#1804)', async () => {
		// A `-batch-` failure never reaches the session's own agentError: the
		// listener parks the batch with pauseBatchOnError and leaves the chat alone.
		useSessionStore.setState({ sessions: [] } as any);

		let pause: ((err: AgentError) => void) | undefined;
		let spawnCalls = 0;
		mockOnSpawnAgent.mockImplementation(async () => {
			spawnCalls++;
			if (spawnCalls === 1) {
				pause?.({
					type: 'rate_limited',
					message: 'Usage limit reached',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: Date.now(),
				});
				return { success: false, error: 'Usage limit reached' };
			}
			return {
				success: true,
				agentSessionId: 'goal-agent',
				response: progressResponse(100, 'done'),
			};
		});

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
		pause = (err) => result.current.pauseBatchOnError(SESSION_ID, err, 0);

		let finished = false;
		act(() => {
			void result.current
				.startBatchRun(SESSION_ID, goalConfig('Ship it', 'Done when X', null), '/test/folder')
				.then(() => {
					finished = true;
				});
		});

		await waitFor(() => {
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});
		expect(finished).toBe(false);
		expect(result.current.getBatchState(SESSION_ID).errorPaused).toBe(true);

		act(() => {
			result.current.resumeAfterError(SESSION_ID);
		});

		await waitFor(() => {
			expect(finished).toBe(true);
		});
		expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		const progressEntries = mockOnAddHistoryEntry.mock.calls
			.map((c) => c[0])
			.filter((e) => typeof e?.summary === 'string' && e.summary.startsWith('Goal progress:'));
		expect(progressEntries).toHaveLength(1);
	});

	it('does not start when Auto Run is globally disabled', async () => {
		useSettingsStore.setState({ autoRunDisabled: true });

		const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

		await act(async () => {
			await result.current.startBatchRun(
				SESSION_ID,
				goalConfig('Disabled goal', 'Done', null),
				'/test/folder'
			);
		});

		expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		expect(mockPowerAddReason).not.toHaveBeenCalled();

		useSettingsStore.setState({ autoRunDisabled: false });
	});

	describe('Grok goal runs', () => {
		const GROK_SSH = { enabled: true, remoteId: 'grok-remote-1' };
		const GROK_ACCOUNT = { GROK_HOME: '/accounts/grok-b' };

		const grokSession = (overrides?: Partial<Session>): Session =>
			createMockSession({
				toolType: 'grok' as Session['toolType'],
				customModel: 'grok-session-model',
				customEffort: 'low',
				customEnvVars: GROK_ACCOUNT,
				sessionSshRemoteConfig: GROK_SSH,
				...overrides,
			});

		const usage = (inputTokens: number, outputTokens: number) => ({
			inputTokens,
			outputTokens,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0,
			contextWindow: 0,
		});

		const progressEntries = () =>
			mockOnAddHistoryEntry.mock.calls
				.map((c) => c[0])
				.filter((e) => typeof e?.summary === 'string' && e.summary.startsWith('Goal progress:'));

		const startHeld = (
			result: { current: ReturnType<typeof useBatchProcessor> },
			config: BatchRunConfig
		) => {
			const state = { finished: false };
			act(() => {
				void result.current.startBatchRun(SESSION_ID, config, '/test/folder').then(() => {
					state.finished = true;
				});
			});
			return state;
		};

		beforeEach(() => {
			setCapabilitiesCache('grok', { ...DEFAULT_CAPABILITIES, supportsResume: true });
		});

		it('completes in one iteration with the run model, account and SSH target', async () => {
			const seenBySpawn: Array<Partial<Session> | undefined> = [];
			mockOnSpawnAgent.mockImplementation(async (sid: string) => {
				// What the real spawn callback resolves by id: the agent's own account
				// and SSH target, never rewritten by the goal runner.
				seenBySpawn.push(useSessionStore.getState().sessions.find((s) => s.id === sid));
				return {
					success: true,
					agentSessionId: 'grok-native-1',
					response: progressResponse(100, 'shipped'),
					usageStats: usage(120, 30),
				};
			});

			const { result } = renderProcessor([grokSession({ isGitRepo: true })], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					{ ...goalConfig('Ship it', 'Tests pass', 5), model: 'grok-4', effort: 'high' },
					'/test/folder'
				);
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			const [sid, prompt, cwdOverride, options] = mockOnSpawnAgent.mock.calls[0];
			expect(sid).toBe(SESSION_ID);
			expect(prompt).toContain('Goal: Ship it');
			expect(cwdOverride).toBeUndefined();
			expect(options).toMatchObject({ modelOverride: 'grok-4', effortOverride: 'high' });
			expect(seenBySpawn[0]).toMatchObject({
				toolType: 'grok',
				customModel: 'grok-session-model',
				customEnvVars: GROK_ACCOUNT,
				sessionSshRemoteConfig: GROK_SSH,
			});

			expect(window.maestro.agentSessions.registerSessionOrigin).toHaveBeenCalledWith(
				'/test/path',
				'grok-native-1',
				'auto'
			);
			// The iteration checkpoint commits on the agent's SSH remote.
			expect(window.maestro.git.commitAll).toHaveBeenCalledWith(
				'/test/path',
				'Maestro Auto Run (goal) iteration 1 - shipped',
				'grok-remote-1'
			);
			// A completed run needs no handoff.
			expect(mockSpawnBackgroundSynopsis).not.toHaveBeenCalled();
			expect(finalSummaryEntry().summary).toContain('Goal completed');
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					completedTasks: 100,
					wasStopped: false,
					inputTokens: 120,
					outputTokens: 30,
					kind: 'goal-driven',
				})
			);
		});

		it('continues through a resumed handoff that keeps the run model, account and SSH target', async () => {
			const responses = [progressResponse(40, 'schema done'), progressResponse(100, 'done')];
			let call = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				const index = call++;
				return {
					success: true,
					agentSessionId: `grok-native-${index + 1}`,
					response: responses[index],
					usageStats: usage(10, 5),
				};
			});
			mockSpawnBackgroundSynopsis.mockResolvedValue({
				success: true,
				agentSessionId: 'grok-native-1',
				response: 'Schema migrated; wire the API next.',
				usageStats: usage(3, 2),
			});

			const { result } = renderProcessor([grokSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					{ ...goalConfig('Ship it', 'Tests pass', 5), model: 'grok-4', effort: 'high' },
					'/test/folder'
				);
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			expect(mockSpawnBackgroundSynopsis).toHaveBeenCalledTimes(1);
			const [sid, cwd, resumeId, handoffPrompt, toolType, config] =
				mockSpawnBackgroundSynopsis.mock.calls[0];
			expect(sid).toBe(SESSION_ID);
			expect(cwd).toBe('/test/path');
			expect(resumeId).toBe('grok-native-1');
			expect(handoffPrompt).toBe(GOAL_SYNOPSIS_REQUEST_PROMPT);
			expect(toolType).toBe('grok');
			expect(config).toMatchObject({
				customModel: 'grok-4',
				customEffort: 'high',
				customEnvVars: GROK_ACCOUNT,
				sessionSshRemoteConfig: GROK_SSH,
			});

			expect(mockOnSpawnAgent.mock.calls[1][1]).toContain('Schema migrated; wire the API next.');
			expect(mockOnSpawnAgent.mock.calls[1][3]).toMatchObject({
				modelOverride: 'grok-4',
				effortOverride: 'high',
			});
			// Two iterations plus the handoff resume, each counted once.
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ completedTasks: 100, inputTokens: 23, outputTokens: 12 })
			);
		});

		it('takes a session id that arrives only when the turn ends', async () => {
			let resolveTurn: (value: unknown) => void = () => {};
			mockOnSpawnAgent.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveTurn = resolve;
					})
			);
			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'grok-native-2',
				response: progressResponse(100, 'done'),
			});

			const { result } = renderProcessor([grokSession()], [createMockGroup()]);
			const run = startHeld(result, goalConfig('Ship it', 'Tests pass', 5));

			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			// Nothing is known of the native session while the turn is in flight.
			expect(window.maestro.agentSessions.registerSessionOrigin).not.toHaveBeenCalled();

			await act(async () => {
				resolveTurn({
					success: true,
					agentSessionId: 'grok-end-only',
					response: progressResponse(50, 'half'),
				});
			});
			await waitFor(() => expect(run.finished).toBe(true));

			expect(window.maestro.agentSessions.registerSessionOrigin).toHaveBeenCalledWith(
				'/test/path',
				'grok-end-only',
				'auto'
			);
			expect(mockSpawnBackgroundSynopsis.mock.calls[0][2]).toBe('grok-end-only');
			expect(progressEntries()[0].agentSessionId).toBe('grok-end-only');
		});

		it('skips the handoff when a turn reports no session id and still completes', async () => {
			const responses = [progressResponse(40, 'part one'), progressResponse(100, 'done')];
			let call = 0;
			mockOnSpawnAgent.mockImplementation(async () => ({
				success: true,
				response: responses[call++],
			}));

			const { result } = renderProcessor([grokSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Ship it', 'Tests pass', 5),
					'/test/folder'
				);
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			// No id means nothing to resume: no handoff and no origin registration.
			expect(mockSpawnBackgroundSynopsis).not.toHaveBeenCalled();
			expect(window.maestro.agentSessions.registerSessionOrigin).not.toHaveBeenCalled();
			expect(mockOnSpawnAgent.mock.calls[1][1]).not.toContain('Handoff From Your Predecessor');
			expect(progressEntries().map((e) => e.agentSessionId)).toEqual([undefined, undefined]);
			expect(finalSummaryEntry().summary).toContain('Goal completed');
		});

		it('ends a cancelled turn as stopped without advancing progress from its preamble', async () => {
			let resolveTurn: (value: unknown) => void = () => {};
			mockOnSpawnAgent.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveTurn = resolve;
					})
			);

			const { result } = renderProcessor([grokSession()], [createMockGroup()]);
			const run = startHeld(result, goalConfig('Ship it', 'Tests pass', null));
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));

			act(() => {
				result.current.stopBatchRun(SESSION_ID);
			});
			// A cancelled Grok turn carries no error string, only what it streamed.
			await act(async () => {
				resolveTurn({
					success: false,
					agentSessionId: 'grok-cancelled',
					response:
						'Starting the migration...\n<!-- maestro:progress 90 | nearly -->\n<!-- maestro:goal-complete -->',
				});
			});
			await waitFor(() => expect(run.finished).toBe(true));

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(mockSpawnBackgroundSynopsis).not.toHaveBeenCalled();
			const [entry] = progressEntries();
			expect(entry.summary).toBe('Goal progress: 0% - Iteration 1 failed');
			expect(entry.fullResponse).toBe('Iteration 1 failed');
			expect(entry.success).toBe(false);
			expect(finalSummaryEntry().summary).toContain('stopped by user');
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ completedTasks: 0, wasStopped: true })
			);
		});

		it('retries a limit-paused iteration as its next attempt without counting it or its tokens', async () => {
			useSessionStore.setState({ sessions: [] } as never);
			let pause: ((err: AgentError) => void) | undefined;
			let call = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				call++;
				if (call === 1) {
					pause?.({
						type: 'rate_limited',
						message: 'Grok rate limit reached',
						recoverable: true,
						agentId: 'grok' as AgentError['agentId'],
						timestamp: Date.now(),
					});
					return {
						success: false,
						error: 'Grok rate limit reached',
						agentSessionId: 'grok-limited',
						response: '<!-- maestro:progress 100 | premature -->\n<!-- maestro:goal-complete -->',
						usageStats: usage(999, 999),
					};
				}
				return {
					success: true,
					agentSessionId: 'grok-native-retry',
					response: progressResponse(100, 'done'),
					usageStats: usage(10, 5),
				};
			});

			const { result } = renderProcessor([grokSession()], [createMockGroup()]);
			pause = (err) => result.current.pauseBatchOnError(SESSION_ID, err, 0);
			const run = startHeld(result, {
				...goalConfig('Ship it', 'Tests pass', null),
				model: 'grok-4',
				effort: 'high',
			});

			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			expect(run.finished).toBe(false);
			expect(result.current.getBatchState(SESSION_ID).errorPaused).toBe(true);
			// The paused attempt wrote nothing: no iteration entry and no progress.
			expect(progressEntries()).toHaveLength(0);
			expect(result.current.getBatchState(SESSION_ID).goalProgress ?? 0).toBe(0);

			act(() => {
				result.current.resumeAfterError(SESSION_ID);
			});
			await waitFor(() => expect(run.finished).toBe(true));

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			// The resume retries the SAME iteration with the same prompt.
			expect(mockOnSpawnAgent.mock.calls[1][1]).toBe(mockOnSpawnAgent.mock.calls[0][1]);
			expect(mockOnSpawnAgent.mock.calls[1][3]).toMatchObject({
				modelOverride: 'grok-4',
				effortOverride: 'high',
			});

			expect(progressEntries()).toHaveLength(1);
			expect(progressEntries()[0].agentSessionId).toBe('grok-native-retry');
			expect(window.maestro.agentSessions.registerSessionOrigin).toHaveBeenCalledTimes(1);
			expect(finalSummaryEntry().fullResponse).toContain('- **Iterations:** 1');
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ completedTasks: 100, inputTokens: 10, outputTokens: 5 })
			);
			useSessionStore.setState({ sessions: [] } as never);
		});

		it('keeps the preamble rule Grok-only: a failed Claude turn still reads its markers', async () => {
			mockOnSpawnAgent.mockResolvedValue({
				success: false,
				agentSessionId: 'claude-1',
				error: 'boom',
				response: '<!-- maestro:progress 100 | done -->\n<!-- maestro:goal-complete -->',
			});

			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Ship it', 'Tests pass', 5),
					'/test/folder'
				);
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(finalSummaryEntry().summary).toContain('Goal completed');
		});
	});

	describe('steering notes', () => {
		beforeEach(() => {
			useAutoRunSteeringStore.setState({ notes: {}, delivered: {} });
		});

		it('opens iteration N + 1 with a note sent during iteration N and lists it as delivered', async () => {
			const responses = [
				progressResponse(20, 'first pass'),
				progressResponse(40, '[steered] switched to the new plan'),
				progressResponse(100, 'done'),
			];
			let call = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				const index = call++;
				// The operator steers while iteration 1 runs, the way the panel's
				// Steer button and `steer-auto-run send` both do.
				if (index === 0) {
					const sent = runRemoteSteeringCommand({
						action: 'send',
						sessionId: SESSION_ID,
						text: 'Use the new plan',
						background: true,
					});
					expect(sent.success).toBe(true);
				}
				return { success: true, agentSessionId: `goal-agent-${index}`, response: responses[index] };
			});

			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Ship the feature', 'All tests pass', null),
					'/test/folder'
				);
			});

			const prompts = mockOnSpawnAgent.mock.calls.map((c) => c[1] as string);
			expect(prompts).toHaveLength(3);
			expect(prompts[0]).not.toContain(STEERING_BLOCK_START);
			expect(prompts[1].startsWith(STEERING_BLOCK_START)).toBe(true);
			expect(prompts[1]).toContain('Use the new plan');
			// Goal wording: the iteration, and the deadlock marker the goal prompt describes.
			expect(prompts[1]).toContain('the iteration you are about to do');
			expect(prompts[1]).toContain('deadlock marker');
			expect(prompts[1]).not.toContain('halt marker');
			// Taken once: the note does not ride again.
			expect(prompts[2]).not.toContain(STEERING_BLOCK_START);

			const listed = runRemoteSteeringCommand({ action: 'list', sessionId: SESSION_ID });
			expect(listed.success).toBe(true);
			if (!listed.success || !('deliveries' in listed)) throw new Error('list failed');
			expect(listed.pending).toEqual([]);
			expect(listed.deliveries).toHaveLength(1);
			expect(listed.deliveries?.[0].notes.map((n) => n.text)).toEqual(['Use the new plan']);
			expect(listed.deliveries?.[0].reply).toMatchObject({
				success: true,
				summary: 'Goal progress: 40% - [steered] switched to the new plan',
			});
		});

		it('drops a note left over from an earlier run and one still waiting at the end', async () => {
			submitSteeringNote({ sessionId: SESSION_ID, text: 'stale note', announce: false });
			mockOnSpawnAgent.mockImplementation(async () => {
				// Sent during the last iteration: no iteration is left to take it.
				submitSteeringNote({ sessionId: SESSION_ID, text: 'too late', announce: false });
				return {
					success: true,
					agentSessionId: 'goal-agent',
					response: progressResponse(100, 'done'),
				};
			});

			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Ship it', '', null),
					'/test/folder'
				);
			});

			expect(mockOnSpawnAgent.mock.calls[0][1]).not.toContain('stale note');
			expect(useAutoRunSteeringStore.getState().notes[SESSION_ID] ?? []).toEqual([]);
		});

		it('answers a note whose iteration failed', async () => {
			let call = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				const index = call++;
				if (index === 0) {
					submitSteeringNote({ sessionId: SESSION_ID, text: 'try again', announce: false });
					return {
						success: true,
						agentSessionId: 'a0',
						response: progressResponse(10, 'start'),
					};
				}
				if (index === 1) return { success: false, error: 'agent crashed' };
				return { success: true, agentSessionId: 'a2', response: progressResponse(100, 'done') };
			});

			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(
					SESSION_ID,
					goalConfig('Ship it', '', null),
					'/test/folder'
				);
			});

			const delivered = useAutoRunSteeringStore.getState().delivered[SESSION_ID] ?? [];
			expect(delivered).toHaveLength(1);
			expect(delivered[0].response).toMatchObject({ success: false });
		});

		it('safely ignores malformed non-string config.prompt without throwing or leaking power holds while preserving valid Crew preambles', async () => {
			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'goal-agent-malformed',
				response: progressResponse(100, 'done'),
			});

			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			const malformedConfig = {
				...goalConfig('Ship safely', 'All tests pass', 2),
				prompt: 123 as unknown as string,
			};

			await act(async () => {
				await result.current.startBatchRun(SESSION_ID, malformedConfig, '/test/folder');
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(mockOnSpawnAgent.mock.calls[0][1]).not.toContain('[CREW-DRAFT');
			expect(window.maestro.power.removeReason).toHaveBeenCalledWith(`autorun:${SESSION_ID}`);

			// Valid Crew preamble is preserved
			mockOnSpawnAgent.mockClear();
			const validCrewPrompt =
				'[CREW-DRAFT preset=core-build personas=propellerhead,neckbeard]\nUse Crew skills lazily.';
			const validCrewConfig = {
				...goalConfig('Ship with crew', 'All tests pass', 2),
				prompt: validCrewPrompt,
			};
			await act(async () => {
				await result.current.startBatchRun(SESSION_ID, validCrewConfig, '/test/folder');
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(mockOnSpawnAgent.mock.calls[0][1]).toContain(validCrewPrompt);
		});

		it('stores autoResumePolicy on batch state during a Goal-Driven run', async () => {
			let capturedPolicy: unknown;
			mockOnSpawnAgent.mockImplementation(async () => {
				const { useBatchStore } = await import('../../../../renderer/stores/batchStore');
				capturedPolicy = useBatchStore.getState().batchRunStates[SESSION_ID]?.autoResumePolicy;
				return {
					success: true,
					agentSessionId: 'goal-agent-autoresume',
					response: progressResponse(100, 'done'),
				};
			});

			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			const configWithAutoResume: BatchRunConfig = {
				...goalConfig('Recover automatically', 'All checks green', 2),
				autoResumeOnError: true,
				autoResumeAfterMin: 10,
				maxAutoResumes: 4,
			};

			await act(async () => {
				await result.current.startBatchRun(SESSION_ID, configWithAutoResume, '/test/folder');
			});

			expect(capturedPolicy).toEqual({
				delayMs: 10 * 60_000,
				maxAttempts: 4,
			});
		});
	});

	describe('verify command', () => {
		const COMMAND = 'npm test';
		const failure = (fingerprint: string, exitCode = 1): GoalVerifyResult => ({
			command: COMMAND,
			status: 'failed',
			exitCode,
			durationMs: 1200,
			output: `FAIL ${fingerprint}.test`,
			fingerprint,
		});
		const pass: GoalVerifyResult = {
			command: COMMAND,
			status: 'passed',
			exitCode: 0,
			durationMs: 1200,
			output: 'all good',
			fingerprint: '',
		};
		let runVerify: ReturnType<typeof vi.fn>;
		let cancelVerify: ReturnType<typeof vi.fn>;

		const verified = (maxIterations: number | null = null): BatchRunConfig => ({
			...goalConfig('Ship it', '', maxIterations),
			goalConfig: { goal: 'Ship it', exitCriteria: '', maxIterations, verifyCommand: COMMAND },
		});
		const run = async (config: BatchRunConfig) => {
			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			await act(async () => {
				await result.current.startBatchRun(SESSION_ID, config, '/test/folder');
			});
			return result;
		};
		const checkEntries = () =>
			mockOnAddHistoryEntry.mock.calls
				.map((call) => call[0])
				.filter((entry) => entry.summary.startsWith('Verify command'));

		beforeEach(() => {
			runVerify = vi.fn().mockResolvedValue(pass);
			cancelVerify = vi.fn().mockResolvedValue(true);
			window.maestro = {
				...window.maestro,
				autorun: {
					...window.maestro.autorun,
					runVerifyCommand: runVerify,
					cancelVerifyCommand: cancelVerify,
				},
			};
		});

		it('makes a new run wait for a Kill that is still cleaning up', async () => {
			let endCheck: (result: null) => void = () => {};
			runVerify.mockImplementationOnce(() => new Promise((resolve) => (endCheck = resolve)));
			cancelVerify.mockImplementation(async () => {
				endCheck(null);
				return true;
			});
			// The first Kill hangs here; a second one goes straight through.
			let listProcesses: (list: never[]) => void = () => {};
			const getActiveProcesses = vi
				.fn()
				.mockResolvedValue([])
				.mockImplementationOnce(() => new Promise<never[]>((resolve) => (listProcesses = resolve)));
			const realProcess = window.maestro.process;
			window.maestro = {
				...window.maestro,
				process: { ...realProcess, getActiveProcesses, kill: vi.fn() },
			};
			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);

			let first!: Promise<void>;
			let kill!: Promise<void>;
			let second!: Promise<void>;
			await act(async () => {
				first = result.current.startBatchRun(SESSION_ID, verified(), '/test/folder');
				await vi.waitFor(() => expect(runVerify).toHaveBeenCalledTimes(1));
				kill = result.current.killBatchRun(SESSION_ID);
				await first;
				// The first run is over and has freed the agent; Kill is not done yet.
				await vi.waitFor(() => expect(getActiveProcesses).toHaveBeenCalled());
				await result.current.killBatchRun(SESSION_ID);
				second = result.current.startBatchRun(SESSION_ID, verified(), '/test/folder');
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);

			await act(async () => {
				listProcesses([]);
				await kill;
				await second;
			});
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			window.maestro = { ...window.maestro, process: realProcess };
		});

		it('does not start later once it gave up waiting for a Kill', async () => {
			const realProcess = window.maestro.process;
			let listProcesses: (list: never[]) => void = () => {};
			window.maestro = {
				...window.maestro,
				process: {
					...realProcess,
					kill: vi.fn(),
					getActiveProcesses: vi.fn(
						() => new Promise<never[]>((resolve) => (listProcesses = resolve))
					),
				},
			};
			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			vi.useFakeTimers();
			try {
				await act(async () => {
					const kill = result.current.killBatchRun(SESSION_ID);
					const start = result.current.startBatchRun(SESSION_ID, verified(), '/test/folder');
					await vi.advanceTimersByTimeAsync(10_000);
					await start;
					listProcesses([]);
					await kill;
					await vi.advanceTimersByTimeAsync(1000);
				});
				expect(mockOnSpawnAgent).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
				window.maestro = { ...window.maestro, process: realProcess };
			}
		});

		it('never runs a command for a run that has none', async () => {
			await run(goalConfig('Ship it', '', null));
			expect(runVerify).not.toHaveBeenCalled();
			expect(finalSummaryEntry().fullResponse).toContain('Agent self-reported');
			expect(finalSummaryEntry().fullResponse).not.toContain('Verify Command');
		});

		it('rejects a false claim, tells the next iteration why, then accepts a real one', async () => {
			runVerify.mockResolvedValueOnce(failure('a', 3)).mockResolvedValueOnce(pass);
			await run(verified());

			expect(runVerify).toHaveBeenCalledTimes(2);
			expect(runVerify.mock.calls[0][0]).toMatchObject({ command: COMMAND, cwd: '/test/path' });

			const [first, second] = mockOnSpawnAgent.mock.calls.map((call) => call[1] as string);
			expect(first).toContain(COMMAND);
			expect(first).not.toContain('was rejected');
			expect(second).toContain('was rejected');
			expect(second).toContain('exit 3');
			expect(second).toContain('FAIL a.test');

			expect(checkEntries().map((entry) => entry.success)).toEqual([false, true]);
			expect(finalSummaryEntry().summary).toBe('Goal completed (100%)');
			expect(finalSummaryEntry().fullResponse).toContain('not self-reported');
		});

		it("checks with the agent's settings of the turn it follows, not of the run start", async () => {
			const complete = await mockOnSpawnAgent();
			mockOnSpawnAgent.mockReset().mockImplementation(async () => {
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({ ...s, cwd: '/moved', customEnvVars: { A: '2' } })),
				}));
				return complete;
			});
			runVerify.mockResolvedValueOnce(failure('a', 3)).mockResolvedValueOnce(pass);
			await run(verified());

			expect(runVerify.mock.calls[1][0]).toMatchObject({
				cwd: '/moved',
				customEnvVars: { A: '2' },
			});
		});

		it('checks a complete marker that comes without 100%', async () => {
			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				response: 'Done.\n<!-- maestro:progress 60 -->\n<!-- maestro:goal-complete -->',
			});
			await run(verified());
			expect(runVerify).toHaveBeenCalledTimes(1);
			expect(finalSummaryEntry().summary).toBe('Goal completed (60%)');
		});

		it('stops as failed verification when the same failure comes twice in a row', async () => {
			runVerify.mockResolvedValue(failure('a'));
			await run(verified());
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			expect(finalSummaryEntry().summary).toBe('Goal run failed verification (99%)');
			expect(finalSummaryEntry().success).toBe(false);
			expect(mockOnComplete.mock.calls[0][0]).toMatchObject({ completedTasks: 99 });
		});

		it('ends as not completed when the last allowed iteration fails its check', async () => {
			runVerify.mockResolvedValue(failure('a'));
			await run(verified(1));
			expect(finalSummaryEntry().summary).toBe('Goal run reached its iteration limit (99%)');
			expect(finalSummaryEntry().success).toBe(false);
		});

		it('does not let a silent iteration inherit a rejected claim', async () => {
			runVerify.mockResolvedValueOnce(failure('a')).mockResolvedValueOnce(pass);
			mockOnSpawnAgent
				.mockResolvedValueOnce({ success: true, response: progressResponse(100) })
				.mockResolvedValueOnce({ success: true, response: 'No marker this time.' })
				.mockResolvedValueOnce({ success: true, response: progressResponse(100) });
			await run(verified());
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);
			expect(runVerify).toHaveBeenCalledTimes(2);
		});

		it.each(['stopBatchRun', 'killBatchRun'] as const)(
			'%s ends a running check and the run',
			async (stop) => {
				runVerify.mockReturnValue(new Promise(() => {}));
				const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
				let finished: Promise<void> | undefined;
				act(() => {
					finished = result.current.startBatchRun(SESSION_ID, verified(), '/test/folder');
				});
				await waitFor(() => expect(runVerify).toHaveBeenCalledTimes(1));
				await act(async () => {
					await result.current[stop](SESSION_ID);
					await finished;
				});
				expect(cancelVerify).toHaveBeenCalledWith(runVerify.mock.calls[0][0].id);
				expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
				expect(checkEntries()).toEqual([]);
			}
		);

		it('does not start the command when Stop came during the iteration', async () => {
			let finishAgent: (value: unknown) => void = () => {};
			mockOnSpawnAgent.mockReturnValue(new Promise((resolve) => (finishAgent = resolve)));
			const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
			let finished: Promise<void> | undefined;
			act(() => {
				finished = result.current.startBatchRun(SESSION_ID, verified(), '/test/folder');
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			await act(async () => {
				result.current.stopBatchRun(SESSION_ID);
				finishAgent({ success: true, response: progressResponse(100) });
				await finished;
			});
			expect(runVerify).not.toHaveBeenCalled();
			expect(finalSummaryEntry().summary).toContain('stopped by user');
		});

		describe('with a persistence window', () => {
			const HOUR = 3_600_000;
			let now: number;
			let nowSpy: ReturnType<typeof vi.spyOn>;
			const persisting = (): BatchRunConfig => {
				const config = verified();
				return { ...config, goalConfig: { ...config.goalConfig!, persistHours: 6 } };
			};
			const iterationPrompts = () => mockOnSpawnAgent.mock.calls.map((call) => call[1] as string);

			beforeEach(() => {
				now = Date.now();
				nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
				// Every iteration takes two hours and claims completion.
				mockOnSpawnAgent.mockImplementation(async () => {
					now += 2 * HOUR;
					return { success: true, response: progressResponse(100) };
				});
			});
			afterEach(() => nowSpy.mockRestore());

			it('checks every claim, tells the next iteration the result, and goes on after a pass', async () => {
				runVerify.mockResolvedValueOnce(failure('a')).mockResolvedValue(pass);
				await run(persisting());

				expect(checkEntries().map((entry) => entry.success)).toEqual([false, true, true]);
				const prompts = iterationPrompts();
				expect(prompts).toHaveLength(3);
				expect(prompts[1]).toContain('was rejected');
				expect(prompts[1]).toContain('FAIL a.test');
				expect(prompts[2]).toContain('Your last completion claim passed');
				expect(finalSummaryEntry().summary).toBe('Goal completed (100%)');
			});

			it('goes on after the same failure twice, then ends as persisted', async () => {
				runVerify.mockResolvedValue(failure('a', 2));
				await run(persisting());
				expect(checkEntries().map((entry) => entry.success)).toEqual([false, false, false]);
				expect(finalSummaryEntry().summary).toContain('99%');
				expect(finalSummaryEntry().fullResponse).toContain('Persisted for the full window');
				expect(finalSummaryEntry().fullResponse).toContain('exit 2');
			});

			it('lets a check that outlives the window finish and decide', async () => {
				runVerify.mockImplementation(async () => {
					now += 5 * HOUR;
					return pass;
				});
				await run(persisting());
				expect(iterationPrompts()).toHaveLength(1);
				expect(finalSummaryEntry().summary).toBe('Goal completed (100%)');
			});

			it('still stops at once when Stop ends the check inside the window', async () => {
				runVerify.mockReturnValue(new Promise(() => {}));
				const { result } = renderProcessor([createMockSession()], [createMockGroup()]);
				let finished: Promise<void> | undefined;
				act(() => {
					finished = result.current.startBatchRun(SESSION_ID, persisting(), '/test/folder');
				});
				await vi.waitFor(() => expect(runVerify).toHaveBeenCalledTimes(1));
				await act(async () => {
					result.current.stopBatchRun(SESSION_ID);
					await finished;
				});
				expect(cancelVerify).toHaveBeenCalledTimes(1);
				expect(iterationPrompts()).toHaveLength(1);
				expect(finalSummaryEntry().summary).toContain('stopped by user');
			});
		});
	});
});

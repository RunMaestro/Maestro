/**
 * @file goal-runner.test.ts
 * @description Tests for the CLI Goal-Driven Auto Run engine (runGoal).
 *
 * runGoal is the CLI counterpart to the desktop useGoalRunner hook. It drives the
 * shared pure goal engine (src/shared/goalDriven/*): each iteration spawns a fresh
 * agent with the goal prompt, parses self-reported progress markers, records the
 * iteration, and asks the pure exit evaluator whether to continue. These tests
 * mock the CLI spawn/IO primitives and assert the loop + emitted JSONL events.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SessionInfo } from '../../../shared/types';
import type { JsonlEvent } from '../../../cli/output/jsonl';
import type { GoalRunConfig } from '../../../shared/goalDriven/types';

vi.mock('../../../cli/services/agent-spawner', () => ({
	spawnAgent: vi.fn(),
}));

vi.mock('../../../cli/services/system-prompt', () => ({
	prepareMaestroSystemPromptCli: vi.fn(),
}));

vi.mock('../../../cli/services/prompt-loader', () => ({
	getCliPrompt: vi
		.fn()
		.mockResolvedValue(
			'Goal: {{GOAL}}\nExit: {{GOAL_EXIT_CRITERIA}}\nN: {{LOOP_NUMBER}}\n{{PREDECESSOR_HANDOFF}}\n{{GOAL_PERSISTENCE}}'
		),
}));

vi.mock('../../../cli/services/storage', () => ({
	addHistoryEntry: vi.fn(),
	readGroups: vi.fn(),
}));

vi.mock('../../../cli/services/git-utils', () => ({
	getGitBranch: vi.fn().mockReturnValue('main'),
	isGitRepo: vi.fn().mockReturnValue(false),
}));

vi.mock('../../../shared/cli-activity', () => ({
	registerCliActivity: vi.fn(),
	unregisterCliActivity: vi.fn(),
}));

import { runGoal } from '../../../cli/services/goal-runner';
import { GOAL_SYNOPSIS_REQUEST_PROMPT } from '../../../shared/goalDriven/goalHandoff';
import { spawnAgent } from '../../../cli/services/agent-spawner';
import { prepareMaestroSystemPromptCli } from '../../../cli/services/system-prompt';
import { addHistoryEntry, readGroups } from '../../../cli/services/storage';
import { registerCliActivity, unregisterCliActivity } from '../../../shared/cli-activity';

describe('goal-runner (runGoal)', () => {
	const mockSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
		id: 'session-123',
		name: 'Test Session',
		toolType: 'claude-code',
		cwd: '/path/to/project',
		projectRoot: '/path/to/project',
		...overrides,
	});

	const goalConfig = (overrides: Partial<GoalRunConfig> = {}): GoalRunConfig => ({
		goal: 'Ship the feature',
		exitCriteria: 'All tests pass',
		maxIterations: null,
		...overrides,
	});

	/** Build an agent response carrying a progress marker. */
	const progressResponse = (n: number, rationale?: string): string =>
		rationale
			? `Did work toward ${n}.\n\n<!-- maestro:progress ${n} | ${rationale} -->`
			: `Did work toward ${n}.\n\n<!-- maestro:progress ${n} -->`;

	async function collectEvents(generator: AsyncGenerator<JsonlEvent>): Promise<JsonlEvent[]> {
		const events: JsonlEvent[] = [];
		for await (const event of generator) events.push(event);
		return events;
	}

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(readGroups).mockReturnValue([]);
		vi.mocked(prepareMaestroSystemPromptCli).mockResolvedValue(undefined);
		vi.mocked(spawnAgent).mockResolvedValue({
			success: true,
			response: progressResponse(100, 'done'),
			agentSessionId: 'agent-1',
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('emits a goal_start event with the goal config and registers CLI activity', async () => {
		const events = await collectEvents(runGoal(mockSession(), goalConfig()));

		const start = events.find((e) => e.type === 'goal_start');
		expect(start).toBeDefined();
		expect(start?.goal).toBe('Ship the feature');
		expect(start?.exitCriteria).toBe('All tests pass');
		expect(registerCliActivity).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: 'session-123', playbookId: 'goal-run' })
		);
		// Always unregisters activity, even on the happy path.
		expect(unregisterCliActivity).toHaveBeenCalledWith('session-123');
	});

	it('writes an immediate start marker recording goal + exit criteria', async () => {
		await collectEvents(runGoal(mockSession(), goalConfig({ maxIterations: 10 })));

		const startEntry = vi.mocked(addHistoryEntry).mock.calls[0][0];
		expect(startEntry.summary).toBe('Goal-Driven Auto Run started');
		expect(startEntry.fullResponse).toContain('**Goal:** Ship the feature');
		expect(startEntry.fullResponse).toContain('**Exit Criteria:** All tests pass');
		expect(startEntry.fullResponse).toContain('**Iteration Limit:** 10');
		expect(startEntry.success).toBeUndefined();
	});

	it('completes in one iteration when the agent reports 100%', async () => {
		const events = await collectEvents(runGoal(mockSession(), goalConfig()));

		expect(spawnAgent).toHaveBeenCalledTimes(1);
		// Fresh agent each iteration: no agentSessionId passed in.
		expect(vi.mocked(spawnAgent).mock.calls[0][3]).toBeUndefined();

		const complete = events.find((e) => e.type === 'goal_complete');
		expect(complete?.success).toBe(true);
		expect(complete?.exitReason).toBe('completed');
		expect(complete?.finalProgress).toBe(100);
		expect(complete?.iterations).toBe(1);
	});

	it('prefixes the agent New Session Message onto every iteration prompt', async () => {
		const responses = [progressResponse(40, 'phase 1'), progressResponse(100, 'done')];
		let iterCall = 0;
		vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
			// Handoff resume requests must not receive the prefix; they reuse the session.
			if (agentSessionId) {
				return { success: true, response: 'handoff note', agentSessionId };
			}
			return {
				success: true,
				response: responses[iterCall++],
				agentSessionId: `agent-${iterCall}`,
			};
		});

		await collectEvents(
			runGoal(mockSession({ newSessionMessage: 'Always check linting first.' }), goalConfig())
		);

		// Both fresh iteration spawns carry the message; the handoff resume (call 1) does not.
		const firstPrompt = vi.mocked(spawnAgent).mock.calls[0][2];
		const secondPrompt = vi.mocked(spawnAgent).mock.calls[2][2];
		expect(firstPrompt.startsWith('Always check linting first.\n\n---\n\n')).toBe(true);
		expect(secondPrompt.startsWith('Always check linting first.\n\n---\n\n')).toBe(true);
		expect(vi.mocked(spawnAgent).mock.calls[1][2]).not.toContain('Always check linting first.');
	});

	it('loops across iterations and keeps displayed progress monotonic', async () => {
		const responses = [
			progressResponse(30, 'scaffolded'),
			progressResponse(55, 'overconfident'),
			progressResponse(35, 'walked back'),
			progressResponse(100, 'done'),
		];
		let call = 0;
		vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
			// Handoff requests resume an existing session (agentSessionId set) - they
			// are not iterations and must not consume an iteration response.
			if (agentSessionId) {
				return { success: true, response: 'handoff note', agentSessionId };
			}
			return { success: true, response: responses[call++], agentSessionId: `agent-${call}` };
		});

		const events = await collectEvents(runGoal(mockSession(), goalConfig()));

		// 4 iterations + a handoff resume after each of the 3 continuing iterations.
		expect(spawnAgent).toHaveBeenCalledTimes(7);
		const progresses = events
			.filter((e) => e.type === 'goal_iteration_complete')
			.map((e) => e.progress as number);
		// Displayed percent never regresses despite the 55 -> 35 dip.
		expect(progresses).toEqual([30, 55, 55, 100]);
		expect(events.find((e) => e.type === 'goal_complete')?.exitReason).toBe('completed');

		// Internal `<!-- maestro:... -->` control markers are stripped from the stored
		// per-iteration body so they never leak into any history render surface.
		const iterationEntries = vi
			.mocked(addHistoryEntry)
			.mock.calls.map((c) => c[0])
			.filter((e) => e.summary?.startsWith('Goal progress:'));
		expect(iterationEntries.length).toBeGreaterThan(0);
		for (const entry of iterationEntries) {
			expect(entry.fullResponse).not.toContain('<!-- maestro:');
		}
	});

	it('captures a predecessor handoff and threads it into the next iteration prompt', async () => {
		const responses = [progressResponse(40, 'phase 1'), progressResponse(100, 'done')];
		let iterCall = 0;
		vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
			// A resume call (agentSessionId set) is the handoff request.
			if (agentSessionId) {
				return {
					success: true,
					response: 'Migrated the data layer; UI still pending.',
					agentSessionId,
				};
			}
			return {
				success: true,
				response: responses[iterCall++],
				agentSessionId: `agent-${iterCall}`,
			};
		});

		await collectEvents(runGoal(mockSession(), goalConfig()));

		// 2 iterations + 1 handoff resume after the first (continuing) iteration.
		expect(spawnAgent).toHaveBeenCalledTimes(3);

		// First iteration spawns fresh with no predecessor note in its prompt.
		const firstPrompt = vi.mocked(spawnAgent).mock.calls[0][2];
		expect(vi.mocked(spawnAgent).mock.calls[0][3]).toBeUndefined();
		expect(firstPrompt).not.toContain('Handoff From Your Predecessor');

		// The handoff request resumes the first iteration's session with the synopsis prompt.
		const handoffCall = vi.mocked(spawnAgent).mock.calls[1];
		expect(handoffCall[3]).toBe('agent-1');
		expect(handoffCall[2]).toBe(GOAL_SYNOPSIS_REQUEST_PROMPT);

		// The second iteration's prompt carries the predecessor's note.
		const secondPrompt = vi.mocked(spawnAgent).mock.calls[2][2];
		expect(vi.mocked(spawnAgent).mock.calls[2][3]).toBeUndefined();
		expect(secondPrompt).toContain('Handoff From Your Predecessor');
		expect(secondPrompt).toContain('Migrated the data layer; UI still pending.');
	});

	it('stops with "deadlock" when the agent declares one', async () => {
		vi.mocked(spawnAgent).mockResolvedValue({
			success: true,
			response:
				'Blocked.\n\n<!-- maestro:progress 40 -->\n<!-- maestro:deadlock: upstream API down -->',
			agentSessionId: 'agent-1',
		});

		const events = await collectEvents(runGoal(mockSession(), goalConfig()));

		expect(spawnAgent).toHaveBeenCalledTimes(1);
		expect(events.find((e) => e.type === 'goal_complete')?.exitReason).toBe('deadlock');
	});

	it('stops at max-iterations when the goal is never reached', async () => {
		vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) =>
			agentSessionId
				? { success: true, response: 'handoff note', agentSessionId }
				: { success: true, response: progressResponse(50, 'inching'), agentSessionId: 'agent-1' }
		);

		const events = await collectEvents(runGoal(mockSession(), goalConfig({ maxIterations: 3 })));

		// 3 iterations + a handoff resume after the 2 continuing ones (none after the
		// final iteration, which trips the max-iterations stop).
		expect(spawnAgent).toHaveBeenCalledTimes(5);
		const iterationCompletes = events.filter((e) => e.type === 'goal_iteration_complete');
		expect(iterationCompletes).toHaveLength(3);
		expect(events.find((e) => e.type === 'goal_complete')?.exitReason).toBe('max-iterations');
	});

	describe('persistence window', () => {
		it('keeps iterating past a reported completion until the window closes, then ends as persisted', async () => {
			const start = 1_800_000_000_000;
			let now = start;
			vi.spyOn(Date, 'now').mockImplementation(() => now);
			let iterations = 0;
			vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
				if (agentSessionId) return { success: true, response: 'handoff note', agentSessionId };
				iterations++;
				// Each iteration takes a day: the third one ends after a 2-day window.
				now += 86_400_000;
				return {
					success: true,
					response: `${progressResponse(100, 'done')}\n<!-- maestro:goal-complete -->`,
					agentSessionId: 'agent-1',
				};
			});

			const events = await collectEvents(
				runGoal(mockSession(), goalConfig({ maxIterations: 1, persistHours: 48 }))
			);

			expect(iterations).toBe(2);
			const startEvent = events.find((e) => e.type === 'goal_start');
			expect(startEvent?.persistUntil).toBe(start + 2 * 86_400_000);
			// The window drops the cap, and a completion reported inside it does not end the run.
			expect(startEvent?.maxIterations).toBeNull();
			const done = events.find((e) => e.type === 'goal_complete');
			expect(done?.exitReason).toBe('completed');
			expect(done?.success).toBe(true);
			const firstPrompt = vi.mocked(spawnAgent).mock.calls[0][2];
			expect(firstPrompt).toContain('### Persistence window');
		});

		it('ends as persisted when the window closes on unfinished work', async () => {
			let now = 1_800_000_000_000;
			vi.spyOn(Date, 'now').mockImplementation(() => now);
			vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
				if (agentSessionId) return { success: true, response: 'handoff note', agentSessionId };
				now += 86_400_000;
				// Flat progress: a stall would stop a normal run after three of these.
				return {
					success: true,
					response: progressResponse(40, 'stuck'),
					agentSessionId: 'agent-1',
				};
			});

			const events = await collectEvents(runGoal(mockSession(), goalConfig({ persistHours: 120 })));

			expect(events.filter((e) => e.type === 'goal_iteration_complete')).toHaveLength(5);
			const done = events.find((e) => e.type === 'goal_complete');
			expect(done?.exitReason).toBe('persisted');
			expect(done?.success).toBe(true);
		});
	});

	describe('operator stop', () => {
		it('ends as stopped-by-user, without recording a failed iteration, when a turn is interrupted', async () => {
			vi.mocked(spawnAgent).mockResolvedValue({
				success: false,
				outcome: 'interrupted',
				error: 'Interrupted',
			});

			const events = await collectEvents(runGoal(mockSession(), goalConfig()));

			// No self-report to parse, no iteration record, and no handoff turn.
			expect(spawnAgent).toHaveBeenCalledTimes(1);
			expect(events.filter((e) => e.type === 'goal_iteration_complete')).toHaveLength(0);
			const complete = events.find((e) => e.type === 'goal_complete');
			expect(complete?.exitReason).toBe('stopped-by-user');
			expect(complete?.success).toBe(false);
			const summaries = vi.mocked(addHistoryEntry).mock.calls.map((c) => c[0].summary as string);
			expect(summaries.some((s) => /failed/i.test(s))).toBe(false);
			expect(unregisterCliActivity).toHaveBeenCalledWith('session-123');
		});

		it('stops before the next iteration when aborted between iterations', async () => {
			const controller = new AbortController();
			vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
				if (agentSessionId) return { success: true, response: 'handoff', agentSessionId };
				controller.abort();
				return { success: true, response: progressResponse(40), agentSessionId: 'agent-1' };
			});

			const events = await collectEvents(
				runGoal(mockSession(), goalConfig(), { signal: controller.signal })
			);

			// The finished iteration is recorded normally; the next one never starts.
			expect(events.filter((e) => e.type === 'goal_iteration_complete')).toHaveLength(1);
			expect(events.filter((e) => e.type === 'goal_iteration_start')).toHaveLength(1);
			const complete = events.find((e) => e.type === 'goal_complete');
			expect(complete?.exitReason).toBe('stopped-by-user');
			expect(String(complete?.exitDetail ?? complete?.detail ?? '')).toMatch(/after iteration 1/);
		});

		it('does not start when the signal is already aborted', async () => {
			const controller = new AbortController();
			controller.abort();

			const events = await collectEvents(
				runGoal(mockSession(), goalConfig(), { signal: controller.signal })
			);

			expect(spawnAgent).not.toHaveBeenCalled();
			expect(events.find((e) => e.type === 'goal_complete')?.exitReason).toBe('stopped-by-user');
		});

		it('hands the signal to the iteration and to the handoff turn', async () => {
			const controller = new AbortController();
			vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) =>
				agentSessionId
					? { success: true, response: 'handoff', agentSessionId }
					: { success: true, response: progressResponse(50), agentSessionId: 'agent-1' }
			);

			await collectEvents(
				runGoal(mockSession(), goalConfig({ maxIterations: 2 }), { signal: controller.signal })
			);

			const optionsOf = (i: number) => vi.mocked(spawnAgent).mock.calls[i][4];
			expect(optionsOf(0)).toMatchObject({ signal: controller.signal });
			expect(optionsOf(1)).toMatchObject({ signal: controller.signal });
		});
	});

	it('skips history writes when writeHistory is false', async () => {
		await collectEvents(runGoal(mockSession(), goalConfig(), { writeHistory: false }));
		expect(addHistoryEntry).not.toHaveBeenCalled();
	});

	it('threads SSH + per-session overrides into every spawn', async () => {
		const session = mockSession({
			customModel: 'opus',
			customEffort: 'high',
			customArgs: '--foo',
			customEnvVars: { BAR: '1' },
			requiredSecrets: ['DEPLOY_TOKEN'],
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' } as never,
		});

		await collectEvents(runGoal(session, goalConfig()));

		const opts = vi.mocked(spawnAgent).mock.calls[0][4];
		expect(opts).toMatchObject({
			customModel: 'opus',
			customEffort: 'high',
			customArgs: '--foo',
			customEnvVars: { BAR: '1' },
			requiredSecrets: ['DEPLOY_TOKEN'],
			sshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});
	});

	it("runs every spawn on the agent's model source", async () => {
		const runOn = { type: 'source', endpointId: 'ep-ollama', model: 'qwen3:latest' };

		await collectEvents(runGoal(mockSession({ runOn } as never), goalConfig()));

		const calls = vi.mocked(spawnAgent).mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) expect(call[4]).toMatchObject({ runOn });
	});

	describe('per-run model/effort override', () => {
		it('lets the run model/effort win over the session values', async () => {
			const session = mockSession({ customModel: 'opus', customEffort: 'high' });

			await collectEvents(runGoal(session, goalConfig(), { model: 'sonnet', effort: 'low' }));

			const opts = vi.mocked(spawnAgent).mock.calls[0][4];
			expect(opts).toMatchObject({ customModel: 'sonnet', customEffort: 'low' });
			// The override is run-scoped: the session object itself is untouched.
			expect(session.customModel).toBe('opus');
			expect(session.customEffort).toBe('high');
		});

		it('falls back to the session values when no run override is given', async () => {
			await collectEvents(
				runGoal(mockSession({ customModel: 'opus', customEffort: 'high' }), goalConfig())
			);

			const opts = vi.mocked(spawnAgent).mock.calls[0][4];
			expect(opts).toMatchObject({ customModel: 'opus', customEffort: 'high' });
		});

		it('falls back per field when only the model is overridden', async () => {
			await collectEvents(
				runGoal(mockSession({ customModel: 'opus', customEffort: 'high' }), goalConfig(), {
					model: 'sonnet',
				})
			);

			const opts = vi.mocked(spawnAgent).mock.calls[0][4];
			expect(opts).toMatchObject({ customModel: 'sonnet', customEffort: 'high' });
		});

		it('applies the run override to the handoff synopsis spawn too', async () => {
			const responses = [progressResponse(40, 'phase 1'), progressResponse(100, 'done')];
			let iterCall = 0;
			vi.mocked(spawnAgent).mockImplementation(async (_tool, _cwd, _prompt, agentSessionId) => {
				if (agentSessionId) {
					return { success: true, response: 'handoff note', agentSessionId };
				}
				return {
					success: true,
					response: responses[iterCall++],
					agentSessionId: `agent-${iterCall}`,
				};
			});

			await collectEvents(
				runGoal(mockSession({ customModel: 'opus' }), goalConfig(), { model: 'sonnet' })
			);

			// Call 1 is the handoff resume - it must summarize on the same model the
			// iteration it summarizes actually ran on.
			const handoffOpts = vi.mocked(spawnAgent).mock.calls[1][4];
			expect(handoffOpts).toMatchObject({ customModel: 'sonnet' });
		});
	});
});

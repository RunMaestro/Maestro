/**
 * @file goalRunExitCode.test.ts
 * @description The process exit code of a headless `maestro-cli goal-run`.
 *
 * With `--verify`, a script reads the exit code as the check's answer, so only a
 * completed run may exit 0, and a run that persisted for its whole window does not
 * count, although its `success` is true. Without the flag every ending exits 0, which existing
 * scripts rely on. The real runner and exit rules decide each ending here; only
 * the agent and the check are stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/agent-spawner', () => ({
	detectAgent: vi.fn(),
	spawnAgent: vi.fn(),
}));

vi.mock('../../../cli/services/goal-verify', () => ({
	runSessionVerifyCommand: vi.fn(),
}));

vi.mock('../../../cli/services/system-prompt', () => ({
	prepareMaestroSystemPromptCli: vi.fn(),
}));

vi.mock('../../../cli/services/prompt-loader', () => ({
	getCliPrompt: vi.fn(async () => 'Goal: {{GOAL}}'),
}));

vi.mock('../../../cli/services/storage', () => ({
	getSessionById: vi.fn(),
	addHistoryEntry: vi.fn(),
	readGroups: vi.fn(() => []),
}));

vi.mock('../../../cli/services/git-utils', () => ({
	getGitBranch: vi.fn(() => 'main'),
	isGitRepo: vi.fn(() => false),
}));

vi.mock('../../../cli/services/agent-busy', () => ({
	checkAgentBusy: vi.fn(() => ({ busy: false })),
	waitForAgentAvailable: vi.fn(),
}));

vi.mock('../../../shared/cli-activity', () => ({
	registerCliActivity: vi.fn(),
	unregisterCliActivity: vi.fn(),
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		toast: vi.fn(),
		autorun: vi.fn(),
	},
}));

import { goalRun } from '../../../cli/commands/goal-run';
import { detectAgent, spawnAgent } from '../../../cli/services/agent-spawner';
import { runSessionVerifyCommand } from '../../../cli/services/goal-verify';
import { getSessionById } from '../../../cli/services/storage';
import { GOAL_RUN_HARD_ITERATION_CAP } from '../../../shared/goalDriven/types';
import type { GoalVerifyResult } from '../../../shared/goalDriven/types';

const VERIFY = 'npm test';
const FAILED: GoalVerifyResult = {
	command: VERIFY,
	status: 'failed',
	exitCode: 2,
	durationMs: 5,
	output: 'FAIL a.test',
	fingerprint: 'a',
};
const PASSED: GoalVerifyResult = {
	...FAILED,
	status: 'passed',
	exitCode: 0,
	output: 'ok',
	fingerprint: '',
};

const HOUR_MS = 60 * 60 * 1000;
const WORKING = '<!-- maestro:progress 40 -->';
const CLAIM = '<!-- maestro:progress 100 -->\n<!-- maestro:goal-complete -->';
const DEADLOCK = '<!-- maestro:progress 20 -->\n<!-- maestro:deadlock: no access -->';

/** Answer turn `n` (1-based) with `reply(n)`. No session id, so no handoff turns. */
function agentSays(reply: (turn: number) => string) {
	let turn = 0;
	vi.mocked(spawnAgent).mockImplementation(async () => ({
		success: true,
		response: reply(++turn),
	}));
}

/** As `agentSays`, with turns of four hours, so the second one ends past a 6 hour window. */
function agentPersists(reply: string) {
	vi.useFakeTimers({ toFake: ['Date'] });
	agentSays(() => {
		vi.setSystemTime(Date.now() + 4 * HOUR_MS);
		return reply;
	});
}

interface Ending {
	name: string;
	reply: (turn: number) => string;
	maxIterations?: string;
	exitReason: string;
	detail?: string;
}

/** Endings that need no check, so they happen with and without `--verify`. */
const UNFINISHED: Ending[] = [
	{ name: 'a deadlock', reply: () => DEADLOCK, exitReason: 'deadlock' },
	{ name: 'a stall', reply: () => WORKING, exitReason: 'stalled' },
	{
		name: 'the iteration limit',
		reply: (turn) => `<!-- maestro:progress ${turn * 10} -->`,
		maxIterations: '2',
		exitReason: 'max-iterations',
		detail: 'maximum of 2',
	},
	{
		name: 'the safety limit',
		reply: (turn) => `<!-- maestro:progress ${turn / 10} -->`,
		exitReason: 'max-iterations',
		detail: `stopped after ${GOAL_RUN_HARD_ITERATION_CAP} iterations`,
	},
];

describe('goal-run exit code', () => {
	let logSpy: MockInstance;
	let exitSpy: MockInstance;
	let originalExitCode: typeof process.exitCode;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(getSessionById).mockReturnValue({
			id: 'agent-123',
			name: 'Worker',
			toolType: 'claude-code',
			cwd: '/repo',
			projectRoot: '/repo',
		});
		vi.mocked(detectAgent).mockResolvedValue({ available: true });
		vi.mocked(runSessionVerifyCommand).mockReset();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		// Exiting outright could cut off output still queued for a pipe.
		exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
			throw new Error(`unexpected process.exit(${code})`);
		});
		originalExitCode = process.exitCode;
		process.exitCode = undefined;
	});

	afterEach(() => {
		process.exitCode = originalExitCode;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Run to the end; returns the last event printed and the exit code. */
	async function run(options: { verify?: string; maxIterations?: string; persist?: string } = {}) {
		await goalRun('agent-123', 'ship it', { json: true, ...options });
		expect(exitSpy).not.toHaveBeenCalled();
		return {
			last: JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])),
			exitCode: process.exitCode ?? 0,
		};
	}

	describe('with --verify', () => {
		it('is 0 when the run completed and the check passed', async () => {
			agentSays(() => CLAIM);
			vi.mocked(runSessionVerifyCommand)
				.mockResolvedValueOnce(FAILED)
				.mockResolvedValueOnce(PASSED);
			const { last, exitCode } = await run({ verify: VERIFY });
			expect(last).toMatchObject({ type: 'goal_complete', exitReason: 'completed', success: true });
			expect(exitCode).toBe(0);
		});

		it('is 1 when verification failed', async () => {
			agentSays(() => CLAIM);
			vi.mocked(runSessionVerifyCommand).mockResolvedValue(FAILED);
			const { last, exitCode } = await run({ verify: VERIFY });
			expect(last).toMatchObject({ type: 'goal_complete', exitReason: 'verification-failed' });
			expect(exitCode).toBe(1);
		});

		it.each(UNFINISHED)('is 1 after $name', async (ending) => {
			agentSays(ending.reply);
			const { last, exitCode } = await run({
				verify: VERIFY,
				maxIterations: ending.maxIterations,
			});
			expect(last).toMatchObject({ type: 'goal_complete', exitReason: ending.exitReason });
			expect(last.exitDetail).toContain(ending.detail ?? '');
			expect(exitCode).toBe(1);
		});

		it('is 1 when a persisting run ends on a failed check', async () => {
			agentPersists(CLAIM);
			vi.mocked(runSessionVerifyCommand).mockResolvedValue(FAILED);
			const { last, exitCode } = await run({ verify: VERIFY, persist: '6h' });
			expect(last).toMatchObject({ exitReason: 'persisted', success: true });
			expect(runSessionVerifyCommand).toHaveBeenCalledTimes(2);
			expect(exitCode).toBe(1);
		});

		it('is 1 when a persisting run never claimed completion', async () => {
			agentPersists(WORKING);
			const { last, exitCode } = await run({ verify: VERIFY, persist: '6h' });
			expect(last).toMatchObject({ exitReason: 'persisted', success: true });
			expect(runSessionVerifyCommand).not.toHaveBeenCalled();
			expect(exitCode).toBe(1);
		});

		it('is 0 when the last check of a persisting run passed', async () => {
			agentPersists(CLAIM);
			vi.mocked(runSessionVerifyCommand)
				.mockResolvedValueOnce(FAILED)
				.mockResolvedValueOnce(PASSED);
			const { last, exitCode } = await run({ verify: VERIFY, persist: '6h' });
			expect(last).toMatchObject({ exitReason: 'completed', success: true });
			expect(exitCode).toBe(0);
		});

		it('keeps the code of the signal that stopped the check', async () => {
			agentSays(() => CLAIM);
			vi.mocked(runSessionVerifyCommand).mockImplementation(async () => {
				process.exitCode = 130;
				return null;
			});
			const { last, exitCode } = await run({ verify: VERIFY });
			expect(last).toMatchObject({ type: 'goal_complete', exitReason: 'stopped-by-user' });
			expect(exitCode).toBe(130);
		});
	});

	describe('without --verify', () => {
		const completed: Ending = {
			name: 'a completed run',
			reply: () => CLAIM,
			exitReason: 'completed',
		};

		it.each([completed, ...UNFINISHED])('is 0 after $name', async (ending) => {
			agentSays(ending.reply);
			const { last, exitCode } = await run({ maxIterations: ending.maxIterations });
			expect(last).toMatchObject({ type: 'goal_complete', exitReason: ending.exitReason });
			expect(last.exitDetail).toContain(ending.detail ?? '');
			expect(exitCode).toBe(0);
			expect(runSessionVerifyCommand).not.toHaveBeenCalled();
		});

		it('is 0 when a persisting run reached the end of its window', async () => {
			agentPersists(WORKING);
			const { last, exitCode } = await run({ persist: '6h' });
			expect(last).toMatchObject({ exitReason: 'persisted', success: true });
			expect(exitCode).toBe(0);
		});
	});
});

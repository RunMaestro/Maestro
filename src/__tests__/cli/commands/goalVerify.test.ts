/**
 * Tests for `maestro-cli goal-verify`, the CLI form of the dialog's Test button.
 *
 * @file src/cli/commands/goal-verify.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/storage', () => ({ getSessionById: vi.fn() }));
vi.mock('../../../cli/services/goal-verify', () => ({ runSessionVerifyCommand: vi.fn() }));

import { goalVerify } from '../../../cli/commands/goal-verify';
import { runSessionVerifyCommand } from '../../../cli/services/goal-verify';
import { getSessionById } from '../../../cli/services/storage';

const AGENT = { id: 'agent-1', name: 'Worker', toolType: 'claude-code', cwd: '/repo' };
const FAILED = {
	command: 'npm test',
	status: 'failed' as const,
	exitCode: 1,
	durationMs: 10,
	output: '1 failed',
	fingerprint: 'abc',
};

describe('goal-verify', () => {
	let log: MockInstance;

	beforeEach(() => {
		vi.mocked(getSessionById).mockReturnValue(AGENT as never);
		vi.mocked(runSessionVerifyCommand).mockReset().mockResolvedValue(FAILED);
		log = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(process, 'exit').mockImplementation((code) => {
			throw new Error(`exit ${code}`);
		});
	});
	afterEach(() => vi.restoreAllMocks());

	const json = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

	it('reports a failing check without failing itself', async () => {
		await goalVerify('agent-1', ' npm test ', { json: true });
		expect(runSessionVerifyCommand).toHaveBeenCalledWith(AGENT, 'npm test');
		expect(json()).toMatchObject({
			type: 'goal_verify_test',
			agentId: 'agent-1',
			passed: false,
			exitCode: 1,
			output: '1 failed',
			message: 'Fails now (exit 1), as expected.',
		});
		expect(json()).not.toHaveProperty('fingerprint');
	});

	it('warns when the check already passes', async () => {
		vi.mocked(runSessionVerifyCommand).mockResolvedValue({
			...FAILED,
			status: 'passed',
			exitCode: 0,
		});
		await goalVerify('agent-1', 'npm test', { json: true });
		expect(json()).toMatchObject({
			passed: true,
			message: expect.stringContaining('proves nothing'),
		});
	});

	it('exits 1 when the check could not be made', async () => {
		await expect(goalVerify('agent-1', '  ', {})).rejects.toThrow('exit 1');
		await expect(goalVerify('agent-1', 'a\nb', {})).rejects.toThrow('exit 1');
		expect(runSessionVerifyCommand).not.toHaveBeenCalled();
		vi.mocked(runSessionVerifyCommand).mockResolvedValue(null);
		await expect(goalVerify('agent-1', 'npm test', {})).rejects.toThrow('exit 1');
		vi.mocked(getSessionById).mockReturnValue(undefined);
		await expect(goalVerify('nope', 'npm test', {})).rejects.toThrow('exit 1');
	});

	it('keeps the exit code a signal set', async () => {
		vi.mocked(runSessionVerifyCommand).mockImplementation(async () => {
			process.exitCode = 130;
			return null;
		});
		try {
			await expect(goalVerify('agent-1', 'npm test', {})).rejects.toThrow('exit 130');
		} finally {
			process.exitCode = undefined;
		}
	});
});

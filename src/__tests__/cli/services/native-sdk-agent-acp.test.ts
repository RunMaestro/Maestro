import type { StopReason } from '@agentclientprotocol/sdk';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnNativeSdkAgent } from '../../../cli/services/native-sdk-agent';
import { initializeOutputParsers } from '../../../main/parsers';
import type { TurnExit } from '../../../shared/maestro-lib/run/start-turn';
import { FakeAcpAgent } from '../../fixtures/fake-acp-agent';

const startTurnMock = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/maestro-lib/run/start-turn', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/run/start-turn')>()),
	startTurn: startTurnMock,
}));
const stopProcessMock = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/maestro-lib/control/termination', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/control/termination')>()),
	stopProcess: stopProcessMock,
}));

function run(agent: FakeAcpAgent, command = 'gemini', presetId = 'gemini-cli') {
	const { promise: done, resolve } = Promise.withResolvers<TurnExit>();
	agent.on('close', (exitCode) => resolve({ exitCode, signal: null } as TurnExit));
	agent.on('error', (spawnError) => resolve({ exitCode: null, signal: null, spawnError } as never));
	startTurnMock.mockReturnValue({ child: agent, done });
	return spawnNativeSdkAgent(
		'acp',
		process.cwd(),
		'hello',
		undefined,
		{ harnessControlMode: 'native', acpPresetId: presetId },
		command
	);
}

// The CLI and the desktop describe a failure with the same function, so these cases only
// check that the CLI reports it, stops the process, and returns.
describe('a failed acp turn in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());

	it('starts nothing for an agent with no command', async () => {
		const result = await run(new FakeAcpAgent(false), ' ');
		expect(result).toMatchObject({
			success: false,
			error: expect.stringContaining('has no command'),
		});
		expect(startTurnMock).not.toHaveBeenCalled();
	});

	it('names a command that is not there', async () => {
		const agent = new FakeAcpAgent(false);
		const running = run(agent);
		await vi.waitFor(() => expect(startTurnMock).toHaveBeenCalled());
		agent.failToStart('gemini');

		await expect(running).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('could not find "gemini"'),
		});
	});

	it('gives the login hint and stops the process when the agent is signed out', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionError = { code: -32000, message: 'Authentication required' };

		await expect(run(agent)).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining('Run `gemini` in a terminal and sign in.'),
		});
		expect(stopProcessMock).toHaveBeenCalledWith(
			expect.objectContaining({ child: agent }),
			expect.anything()
		);
	});
});

describe('an acp turn that ends in the CLI', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => vi.clearAllMocks());

	it('succeeds with the tokens and the cost of the turn', async () => {
		const agent = new FakeAcpAgent(false);
		agent.promptUpdates = [
			{
				sessionUpdate: 'usage_update',
				used: 90,
				size: 1000,
				cost: { amount: 0.1, currency: 'USD' },
			},
			{
				sessionUpdate: 'usage_update',
				used: 120,
				size: 1000,
				cost: { amount: 0.3, currency: 'USD' },
			},
		];
		agent.promptUsage = { totalTokens: 120, inputTokens: 100, outputTokens: 20 };

		const result = await run(agent);
		expect(result).toMatchObject({
			success: true,
			response: 'NATIVE_OK',
			usageStats: { inputTokens: 100, outputTokens: 20 },
		});
		expect(result.usageStats?.totalCostUsd).toBeCloseTo(0.3);
	});

	// A script reads the result, so an answer that is not finished must not look finished.
	it.each<[StopReason, string]>([
		['max_tokens', 'the answer is incomplete'],
		['max_turn_requests', 'its work is incomplete'],
		['refusal', 'refused to continue'],
		['cancelled', 'cancelled this turn'],
	])('does not call a turn that ended with %s a success', async (stopReason, words) => {
		const agent = new FakeAcpAgent(false);
		agent.stopReason = stopReason;

		await expect(run(agent)).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining(words),
		});
	});
});

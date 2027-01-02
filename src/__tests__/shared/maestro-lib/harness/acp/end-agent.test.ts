import type { ChildProcess } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ACP_EXIT_GRACE_MS,
	endAcpAgent,
} from '../../../../../shared/maestro-lib/harness/acp/end-agent';
import type { TurnExit } from '../../../../../shared/maestro-lib/run/start-turn';
import { FakeAcpAgent } from '../../../../fixtures/fake-acp-agent';

function begin(agent: FakeAcpAgent) {
	const { promise: done, resolve } = Promise.withResolvers<TurnExit>();
	agent.once('close', () => resolve({} as TurnExit));
	const stop = vi.fn();
	endAcpAgent({ child: agent as unknown as ChildProcess, done }, stop);
	return stop;
}

describe('endAcpAgent', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('ends the input, and leaves no timer when that ends the agent', async () => {
		const stop = begin(new FakeAcpAgent());
		await vi.advanceTimersByTimeAsync(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(stop).not.toHaveBeenCalled();
	});

	it('stops an agent that stays, and leaves the pipes of a running process alone', async () => {
		const agent = new FakeAcpAgent();
		agent.staysAfterInput = true;
		const stop = begin(agent);
		await vi.advanceTimersByTimeAsync(ACP_EXIT_GRACE_MS);
		expect(stop).toHaveBeenCalledOnce();
		expect(agent.stdout.destroyed).toBe(false);
	});

	it('lets go of the pipes that a program of an ended agent still holds', async () => {
		const agent = new FakeAcpAgent();
		agent.staysAfterInput = true;
		begin(agent);
		// It ended, and `close` does not come while another process has its output open.
		agent.exitCode = 0;
		await vi.advanceTimersByTimeAsync(ACP_EXIT_GRACE_MS);
		expect([agent.stdout.destroyed, agent.stderr.destroyed]).toEqual([true, true]);
	});
});

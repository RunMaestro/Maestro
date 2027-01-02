import type { ChildProcess } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { acpStdioStream } from '../../../../../shared/maestro-lib/harness/acp/stdio';
import { FakeAcpAgent } from '../../../../fixtures/fake-acp-agent';

const MIB = 1024 * 1024;

describe('acpStdioStream', () => {
	it('stops reading an agent that prints faster than its output is used', async () => {
		const agent = new FakeAcpAgent();
		const { readable } = acpStdioStream(agent as unknown as ChildProcess);
		for (let sent = 0; sent < 16; sent += 1) agent.stdout.write(Buffer.alloc(MIB));
		await vi.waitFor(() => expect(agent.stdout.isPaused()).toBe(true), { interval: 5 });

		// It goes on as soon as there is room, and nothing is lost.
		const reader = readable.getReader();
		let received = 0;
		while (received < 16 * MIB) received += (await reader.read()).value!.byteLength;
		expect(received).toBe(16 * MIB);
		expect(agent.stdout.isPaused()).toBe(false);
	});

	it('takes in what an ended agent left, so that its process can close', async () => {
		const agent = new FakeAcpAgent();
		acpStdioStream(agent as unknown as ChildProcess);
		const ended = vi.fn();
		agent.stdout.once('end', ended);
		for (let sent = 0; sent < 16; sent += 1) agent.stdout.write(Buffer.alloc(MIB));
		await vi.waitFor(() => expect(agent.stdout.isPaused()).toBe(true), { interval: 5 });

		agent.emit('exit', 0, null);
		agent.stdout.end();
		await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { interval: 5 });
	});

	it('ends at once for a process whose output had ended before', async () => {
		const agent = new FakeAcpAgent();
		const ended = vi.fn();
		agent.stdout.once('end', ended).resume();
		agent.stdout.end();
		await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { interval: 5 });

		const { readable } = acpStdioStream(agent as unknown as ChildProcess);
		await expect(readable.getReader().read()).resolves.toMatchObject({ done: true });
	});
});

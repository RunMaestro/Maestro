import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileNoThrow } = vi.hoisted(() => ({ execFileNoThrow: vi.fn() }));
vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow }));
// The real lookup does file I/O, which fake timers cannot flush.
vi.mock('../../../main/utils/cliDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/cliDetection')>()),
	resolveSshPath: async () => 'ssh',
}));

import { readFileRemote } from '../../../main/utils/remote-fs';
import { execSshCommand, execSshProbe } from '../../../main/utils/ssh-command-builder';
import {
	MAX_CONCURRENT_SSH_PER_HOST,
	SSH_SLOT_LEASE_MS,
	__resetSshHostLimitersForTest,
} from '../../../main/utils/ssh-host-limiter';
import type { SshRemoteConfig } from '../../../shared/types';

const remote: SshRemoteConfig = {
	id: 'remote-1',
	name: 'Test',
	host: 'example.com',
	port: 22,
	username: 'dev',
	privateKeyPath: '',
	enabled: true,
};
const command = { command: 'ssh', args: ['example.com', 'true'] };
const ok = { stdout: '', stderr: '', exitCode: 0 };

describe('per-host SSH slots', () => {
	/** Resolvers of the ssh processes that are running right now. */
	let running: Array<() => void>;

	beforeEach(() => {
		__resetSshHostLimitersForTest();
		vi.useFakeTimers();
		running = [];
		execFileNoThrow
			.mockReset()
			.mockImplementation(() => new Promise((resolve) => running.push(() => resolve(ok))));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const flush = () => vi.advanceTimersByTimeAsync(0);

	it('caps file reads and one-shot commands together', async () => {
		const jobs = Array.from({ length: 6 }, (_, i) => [
			execSshCommand(remote, command),
			readFileRemote(`/file-${i}`, remote),
		]).flat();
		let started = 0;
		await flush();
		while (running.length > 0) {
			expect(running.length).toBeLessThanOrEqual(MAX_CONCURRENT_SSH_PER_HOST);
			running.shift()!();
			started++;
			await flush();
		}
		await Promise.all(jobs);
		expect(started).toBe(12);
	});

	it('does not let a new caller overtake a waiter into an extra slot', async () => {
		const jobs = Array.from({ length: MAX_CONCURRENT_SSH_PER_HOST + 1 }, () =>
			execSshCommand(remote, command)
		);
		await flush();
		running.shift()!();
		jobs.push(execSshCommand(remote, command));
		await flush();
		expect(running).toHaveLength(MAX_CONCURRENT_SSH_PER_HOST);

		while (running.length > 0) {
			running.shift()!();
			await flush();
		}
		await Promise.all(jobs);
	});

	it('gives the slot of a long command back when its lease ends, once', async () => {
		const long = Array.from({ length: MAX_CONCURRENT_SSH_PER_HOST }, () =>
			execSshCommand(remote, command)
		);
		await flush();
		const finishLong = running.splice(0);
		const queued = Array.from({ length: 6 }, () => execSshCommand(remote, command));
		await flush();
		expect(running).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(SSH_SLOT_LEASE_MS);
		expect(running).toHaveLength(MAX_CONCURRENT_SSH_PER_HOST);

		// Finishing after the lease must not free a second slot.
		finishLong.forEach((finish) => finish());
		await Promise.all(long);
		await flush();
		expect(running).toHaveLength(MAX_CONCURRENT_SSH_PER_HOST);

		while (running.length > 0) {
			running.shift()!();
			await flush();
		}
		await Promise.all(queued);
	});

	it('throws the timeout message when a probe is killed at its deadline', async () => {
		execFileNoThrow.mockReset().mockResolvedValue({ ...ok, exitCode: 255, timedOut: true });
		await expect(execSshProbe(remote, command, 5000, 'too slow')).rejects.toThrow('too slow');
		expect(execFileNoThrow).toHaveBeenCalledWith('ssh', command.args, undefined, {
			timeout: 5000,
		});
	});
});

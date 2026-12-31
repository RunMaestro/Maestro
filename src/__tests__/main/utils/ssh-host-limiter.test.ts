import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileNoThrow, spawn } = vi.hoisted(() => ({ execFileNoThrow: vi.fn(), spawn: vi.fn() }));
vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return { ...actual, default: { ...actual, spawn }, spawn };
});
vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow }));
// The real lookup does file I/O, which fake timers cannot flush.
vi.mock('../../../main/utils/cliDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/cliDetection')>()),
	resolveSshPath: async () => 'ssh',
}));
// Nor can they flush the ControlMaster probe.
vi.mock('../../../shared/sshControlPool', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/sshControlPool')>()),
	resolveSshControlPath: async () => undefined,
	withSshControlPool: (_config: unknown, run: (controlPath: undefined) => unknown) =>
		run(undefined),
}));

import { readFileRemote, readFileRemoteAbortable } from '../../../main/utils/remote-fs';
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

	it('gives the slots of stalled previews back when their lease ends', async () => {
		// Processes that never print and never exit until they are killed.
		spawn.mockReset().mockImplementation(() => {
			// Stop refuses a child with no pid; this one is above every real pid.
			const child = Object.assign(new EventEmitter(), {
				pid: 2 ** 30,
				exitCode: null as number | null,
				signalCode: null,
				kill: () => {
					child.exitCode = 255;
					return child.emit('close', 255);
				},
			});
			return child;
		});
		const controller = new AbortController();
		const stalled = Array.from({ length: MAX_CONCURRENT_SSH_PER_HOST }, (_, i) =>
			readFileRemoteAbortable(`/file-${i}`, remote, controller.signal)
		);
		await flush();
		expect(spawn).toHaveBeenCalledTimes(MAX_CONCURRENT_SSH_PER_HOST);

		const git = execSshCommand(remote, command);
		await vi.advanceTimersByTimeAsync(SSH_SLOT_LEASE_MS - 1);
		expect(running).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(running).toHaveLength(1);
		running.shift()!();
		await expect(git).resolves.toMatchObject({ exitCode: 0 });

		// The reads themselves are still running and can still be cancelled.
		controller.abort();
		await expect(Promise.all(stalled)).resolves.toEqual(
			stalled.map(() => ({ success: false, error: 'Aborted' }))
		);
	});

	it('does not start a preview that was cancelled while it waited for a slot', async () => {
		spawn.mockReset();
		const busy = Array.from({ length: MAX_CONCURRENT_SSH_PER_HOST }, () =>
			execSshCommand(remote, command)
		);
		await flush();
		const controller = new AbortController();
		const read = readFileRemoteAbortable('/file', remote, controller.signal);
		await flush();
		controller.abort();
		running.splice(0).forEach((finish) => finish());

		await expect(read).resolves.toEqual({ success: false, error: 'Aborted' });
		expect(spawn).not.toHaveBeenCalled();
		await Promise.all(busy);
	});

	it('holds no slot while a failed file operation waits to retry', async () => {
		execFileNoThrow.mockImplementation(async () => ({
			stdout: '',
			stderr: 'Connection reset by peer',
			exitCode: 255,
		}));
		const reads = Array.from({ length: MAX_CONCURRENT_SSH_PER_HOST }, (_, i) =>
			readFileRemote(`/file-${i}`, remote)
		);
		await flush();
		expect(execFileNoThrow).toHaveBeenCalledTimes(MAX_CONCURRENT_SSH_PER_HOST);

		execFileNoThrow.mockImplementation(async () => ok);
		await expect(execSshCommand(remote, command)).resolves.toMatchObject({ exitCode: 0 });
		expect(execFileNoThrow).toHaveBeenCalledTimes(MAX_CONCURRENT_SSH_PER_HOST + 1);

		await vi.runAllTimersAsync();
		await Promise.all(reads);
	});
});

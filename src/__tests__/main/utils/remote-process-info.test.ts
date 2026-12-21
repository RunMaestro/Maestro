import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SshRemoteConfig } from '../../../shared/types';

vi.mock('../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

vi.mock('../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	// The real execSshCommand runs the mocked execFileNoThrow.
	...(await importOriginal<typeof import('../../../main/utils/ssh-command-builder')>()),
	buildSshCommand: vi.fn(),
}));

vi.mock('../../../shared/sshControlPool', () => ({
	withSshControlPool: vi.fn((_config: unknown, run: (controlPath: string) => unknown) =>
		run('/tmp/maestro-ssh-pool.sock')
	),
}));

import { execFileNoThrow } from '../../../main/utils/execFile';
import { buildSshCommand } from '../../../main/utils/ssh-command-builder';
import {
	REMOTE_CHILD_PROCESS_TIMEOUT_MS,
	getRemoteChildProcesses,
	parseRemoteChildProcesses,
} from '../../../main/utils/remote-process-info';

const remote: SshRemoteConfig = {
	id: 'remote-1',
	name: 'Dev Server',
	host: 'dev.example.com',
	port: 22,
	username: 'devuser',
	privateKeyPath: '',
	enabled: true,
};

describe('parseRemoteChildProcesses', () => {
	it('reads each pgrep line as a child', () => {
		expect(parseRemoteChildProcesses({ exitCode: 0, stdout: '5100 make\n5101 node\n' })).toEqual([
			{ pid: 5100, command: 'make' },
			{ pid: 5101, command: 'node' },
		]);
	});

	it('skips lines a login script printed around pgrep output', () => {
		expect(
			parseRemoteChildProcesses({ exitCode: 0, stdout: 'Welcome back!\n  5100 make\n' })
		).toEqual([{ pid: 5100, command: 'make' }]);
	});

	it('reads exit 1 with no output as no children', () => {
		expect(parseRemoteChildProcesses({ exitCode: 1, stdout: '' })).toEqual([]);
	});

	it.each([
		['ssh could not connect', { exitCode: 255, stdout: '' }],
		['pgrep is missing', { exitCode: 127, stdout: '' }],
		['the check timed out', { exitCode: 'ETIMEDOUT' as unknown as number, stdout: '' }],
		['exit 0 with no pid line', { exitCode: 0, stdout: 'motd only\n' }],
		['exit 1 with output', { exitCode: 1, stdout: 'pgrep: bad option\n' }],
		// No exit code, so the exec helper reports 1: the signal is what says pgrep never answered.
		['an ssh client killed by a signal', { exitCode: 1, stdout: '', signal: 'SIGKILL' }],
	])('reads %s as unknown', (_label, result) => {
		expect(parseRemoteChildProcesses(result)).toBeNull();
	});
});

describe('getRemoteChildProcesses', () => {
	beforeEach(() => {
		vi.mocked(buildSshCommand)
			.mockReset()
			.mockResolvedValue({ command: 'ssh', args: ['host'] });
		vi.mocked(execFileNoThrow).mockReset().mockResolvedValue({
			stdout: '5100 make\n',
			stderr: '',
			exitCode: 0,
		});
	});

	it('asks pgrep on the remote over the pooled connection, with a timeout', async () => {
		const children = await getRemoteChildProcesses(remote, 4242);

		expect(buildSshCommand).toHaveBeenCalledWith(remote, {
			command: 'pgrep',
			args: ['-l', '-P', '4242'],
			includeNodeVersionManagers: false,
			controlPath: '/tmp/maestro-ssh-pool.sock',
		});
		expect(execFileNoThrow).toHaveBeenCalledWith('ssh', ['host'], undefined, {
			timeout: REMOTE_CHILD_PROCESS_TIMEOUT_MS,
		});
		expect(children).toEqual([{ pid: 5100, command: 'make' }]);
	});

	it('reads an ssh client killed by a signal as unknown, not as no children', async () => {
		vi.mocked(execFileNoThrow).mockResolvedValue({
			stdout: '',
			stderr: '',
			exitCode: 1,
			signal: 'SIGKILL',
		});

		expect(await getRemoteChildProcesses(remote, 4242)).toBeNull();
	});

	it.each([0, -1, 1.5, Number.NaN])('reads pid %s as unknown without asking', async (pid) => {
		expect(await getRemoteChildProcesses(remote, pid)).toBeNull();
		expect(buildSshCommand).not.toHaveBeenCalled();
	});
});

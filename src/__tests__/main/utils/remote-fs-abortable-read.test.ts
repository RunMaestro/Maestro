/**
 * Cancelling a remote file read (`readFileRemoteAbortable`) has to end the ssh
 * process even when it does not exit on SIGTERM. The read only settles when
 * the process closes, and it holds one of the host's SSH slots until then.
 *
 * These tests run a real process in place of ssh, so they are POSIX only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readFileRemoteAbortable } from '../../../main/utils/remote-fs';
import { __resetSshHostLimitersForTest } from '../../../main/utils/ssh-host-limiter';
import { resolveSshPath } from '../../../main/utils/cliDetection';
import type { SshRemoteConfig } from '../../../shared/types';

vi.mock('../../../main/utils/cliDetection', () => ({
	resolveSshPath: vi.fn(),
}));

// The stand-in ssh takes no options, so no ControlMaster probe either.
vi.mock('../../../shared/sshControlPool', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/sshControlPool')>()),
	resolveSshControlPath: vi.fn().mockResolvedValue(undefined),
}));

const remote: SshRemoteConfig = {
	id: 'abortable-read-remote',
	name: 'Test Remote',
	host: 'dev.example.com',
	port: 22,
	username: 'testuser',
	privateKeyPath: '~/.ssh/id_ed25519',
	enabled: true,
};

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for the stand-in ssh');
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe.skipIf(process.platform === 'win32')('readFileRemoteAbortable', () => {
	let dir: string;
	let pid: number | undefined;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-abortable-read-'));
		pid = undefined;
		__resetSshHostLimitersForTest();
	});

	afterEach(() => {
		if (pid !== undefined && isRunning(pid)) process.kill(pid, 'SIGKILL');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('ends an ssh that ignores SIGTERM when the read is cancelled', async () => {
		const pidFile = path.join(dir, 'ssh.pid');
		const ssh = path.join(dir, 'ssh');
		// Ignores SIGTERM, records its pid, and never exits on its own.
		fs.writeFileSync(ssh, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nexec sleep 30\n`, {
			mode: 0o755,
		});
		vi.mocked(resolveSshPath).mockResolvedValue(ssh);

		const controller = new AbortController();
		const read = readFileRemoteAbortable('/home/testuser/notes.md', remote, controller.signal);
		await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
		pid = Number(fs.readFileSync(pidFile, 'utf8').trim());

		controller.abort();
		const settled = await Promise.race([
			read,
			new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 5000)),
		]);

		expect(settled).toEqual({ success: false, error: 'Aborted' });
		expect(isRunning(pid)).toBe(false);
	});

	it('still sends SIGTERM first, so an ssh that handles it can close its connection', async () => {
		const pidFile = path.join(dir, 'ssh.pid');
		const termFile = path.join(dir, 'ssh.term');
		const ssh = path.join(dir, 'ssh');
		// Records SIGTERM and exits on it, as ssh does.
		fs.writeFileSync(
			ssh,
			`#!/bin/sh\ntrap 'echo term > "${termFile}"; exit 0' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 0.1; done\n`,
			{ mode: 0o755 }
		);
		vi.mocked(resolveSshPath).mockResolvedValue(ssh);

		const controller = new AbortController();
		const read = readFileRemoteAbortable('/home/testuser/notes.md', remote, controller.signal);
		await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
		pid = Number(fs.readFileSync(pidFile, 'utf8').trim());

		controller.abort();

		expect(await read).toEqual({ success: false, error: 'Aborted' });
		expect(fs.readFileSync(termFile, 'utf8').trim()).toBe('term');
		expect(isRunning(pid)).toBe(false);
	});
});

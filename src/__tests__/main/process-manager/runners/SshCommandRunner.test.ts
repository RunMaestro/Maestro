/**
 * A terminal command on an SSH remote, run through real shells: `ssh` is a script that hands
 * its last argument to a shell, which is what sshd does with it.
 */

import { EventEmitter } from 'events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fakeSsh, logged } = vi.hoisted(() => ({
	fakeSsh: { path: '' },
	logged: [] as unknown[][],
}));

vi.mock('../../../../main/utils/logger', () => {
	const log = (...args: unknown[]) => void logged.push(args);
	return { logger: { debug: log, info: log, warn: log, error: log } };
});
vi.mock('../../../../main/utils/cliDetection', () => ({
	resolveSshPath: async () => fakeSsh.path,
	getExpandedEnv: () => ({ PATH: process.env.PATH, SHELL: '/bin/bash' }),
}));
vi.mock('../../../../main/ssh-reachability', () => ({ noteSshExit: vi.fn() }));

import { SshCommandRunner } from '../../../../main/process-manager/runners/SshCommandRunner';

describe.skipIf(process.platform === 'win32')('SshCommandRunner', () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-runner-')));
		fakeSsh.path = path.join(dir, 'ssh');
		fs.writeFileSync(fakeSsh.path, '#!/bin/bash\nexec /bin/bash -c "${@: -1}"\n', { mode: 0o755 });
		logged.length = 0;
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	/** Run `command` and read back the bytes it wrote to `out`. */
	async function run(command: string, remoteEnv: Record<string, string> = {}) {
		const { exitCode } = await new SshCommandRunner(new EventEmitter()).run('s', command, dir, {
			id: 'r',
			name: 'r',
			host: 'h',
			port: 22,
			username: 'u',
			privateKeyPath: '',
			enabled: true,
			remoteEnv,
		});
		expect(exitCode).toBe(0);
		return fs.readFileSync(path.join(dir, 'out'), 'utf8');
	}

	it('runs the command and its environment as written', async () => {
		expect(await run('printf %s "hi!x" > out')).toBe('hi!x');
		expect(await run(`printf %s 'a!b $c \`d\` "e" \\f' > out`)).toBe('a!b $c `d` "e" \\f');
		expect(await run('printf %s "$TOKEN" > out', { TOKEN: `p!w'$x` })).toBe(`p!w'$x`);
	});

	it('logs the names of the environment variables, never their values', async () => {
		await run('printf ok > out', { TOKEN: 'secret-value' });
		expect(JSON.stringify(logged)).not.toContain('secret-value');
		expect(JSON.stringify(logged)).toContain('TOKEN');
	});
});

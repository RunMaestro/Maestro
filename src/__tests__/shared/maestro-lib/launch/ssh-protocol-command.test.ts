import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../../shared/maestro-lib/host';
import { buildSshProtocolCommand } from '../../../../shared/maestro-lib/launch/ssh-command-builder';
import {
	createRemoteStartFilter,
	SSH_PROTOCOL_NO_CWD,
	SSH_PROTOCOL_NO_TEMP_DIR,
	SSH_PROTOCOL_START_MARKER,
} from '../../../../shared/maestro-lib/launch/ssh-protocol-start';
import type { SshRemoteConfig } from '../../../../shared/types';

vi.mock('../../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: async () => 'ssh',
}));

const REMOTE: SshRemoteConfig = {
	id: 'r1',
	name: 'Big Box',
	host: 'box.example',
	port: 2222,
	username: 'me',
	privateKeyPath: '',
	enabled: true,
	remoteEnv: { ACCOUNT: 'remote', REGION: 'east' },
};
/** Quotes, a variable, a pattern of `String.replace`, and line ends. */
const SECRET = `it's $HOME $' $& "x"\nsecond\n`;

const build = (more: Partial<Parameters<typeof buildSshProtocolCommand>[1]> = {}) =>
	buildSshProtocolCommand(REMOTE, {
		command: 'my-agent',
		args: ['--acp', 'a b'],
		cwd: '~/project',
		env: { ACCOUNT: 'agent', API_KEY: SECRET },
		...more,
	});

describe('buildSshProtocolCommand', () => {
	afterEach(() => vi.restoreAllMocks());

	it('asks for no terminal and gives the remote command as an argument', async () => {
		const { command, args, connectionArgs, remoteCommandLine } = await build();
		expect(command).toBe('ssh');
		expect(args.slice(0, -1)).toEqual(connectionArgs);
		expect(connectionArgs).toEqual(expect.arrayContaining(['RequestTTY=no', '-p', '2222']));
		expect(connectionArgs.at(-1)).toBe('me@box.example');
		expect(connectionArgs).not.toContain('-t');
		expect(args.at(-1)).toMatch(/^\/bin\/bash --norc --noprofile -c '/);
		expect(args.at(-1)).toContain('cd "$HOME/project"');
		expect(remoteCommandLine).toBe("'my-agent' '--acp' 'a b'");
	});

	it('shows no variable in the process list or the log', async () => {
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
		const { args, stdinPrelude } = await build();
		for (const word of ['API_KEY', 'second', 'REGION', 'east']) {
			expect(args.join(' ')).not.toContain(word);
			expect(JSON.stringify(info.mock.calls)).not.toContain(word);
			expect(stdinPrelude).toContain(word);
		}
		expect(stdinPrelude.indexOf('\n')).toBe(stdinPrelude.length - 1);
	});

	it('names a new pid file for each launch', async () => {
		const [a, b] = [await build(), await build()];
		expect(a.pidFile).not.toBe(b.pidFile);
		expect(a.args.at(-1)).toContain(path.posix.basename(a.pidFile));
	});

	describe.skipIf(process.platform === 'win32')('as the remote runs it', () => {
		let home: string;
		beforeEach(() => {
			home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-protocol-')));
			fs.mkdirSync(path.join(home, 'real'));
			fs.symlinkSync('real', path.join(home, 'project'));
		});
		afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

		async function run(body: string, more: Parameters<typeof build>[0] = {}) {
			const agent = path.join(home, 'agent');
			fs.writeFileSync(agent, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
			const { args, stdinPrelude } = await build({ command: agent, ...more });
			return spawnSync('/bin/sh', ['-c', args.at(-1)!], {
				input: `${stdinPrelude}{"first":"message"}\n`,
				encoding: 'utf8',
				cwd: home,
				env: { PATH: process.env.PATH, HOME: home },
			});
		}

		it('gives the agent its variables, its directory and an untouched stdin', async () => {
			const { stdout, status } = await run(
				'printf "%s|%s|%s|%s|" "$API_KEY" "$ACCOUNT" "$REGION" "$2"; pwd -P; cat'
			);
			const starts: unknown[] = [];
			const said = createRemoteStartFilter((start) => starts.push(start))(stdout);
			const cwd = path.join(home, 'real');
			expect(starts).toEqual([{ home, cwd }]);
			expect(said).toBe(`${SECRET}|agent|east|a b|${cwd}\n{"first":"message"}\n`);
			expect(status).toBe(0);
		});

		it('starts nothing when the directory is not there', async () => {
			const marker = path.join(home, 'marker');
			const { stderr, stdout, status } = await run(`touch ${marker}`, { cwd: '~/gone' });
			expect(stderr).toContain(SSH_PROTOCOL_NO_CWD);
			expect(stdout).not.toContain(SSH_PROTOCOL_START_MARKER);
			expect(status).toBe(1);
			expect(fs.existsSync(marker)).toBe(false);
		});

		it('makes an empty directory when asked, and removes it once the agent ended', async () => {
			const { stdout } = await run('ls -A | wc -l; pwd -P; touch left-behind', {
				inTemporaryDirectory: true,
			});
			const starts: Array<{ cwd: string }> = [];
			const said = createRemoteStartFilter((start) => starts.push(start))(stdout);
			const [{ cwd }] = starts;
			expect(said.trim().split(/\s+/)).toEqual(['0', cwd]);
			expect(path.basename(cwd)).toMatch(/^maestro-agent-/);
			await vi.waitFor(() => expect(fs.existsSync(cwd)).toBe(false), {
				timeout: 4_000,
				interval: 20,
			});
		});

		it('starts nothing when it cannot make that directory', async () => {
			// `mktemp` of the remote fails when its temporary directory is not there.
			const { args, stdinPrelude } = await build({ command: 'touch', inTemporaryDirectory: true });
			const { stderr, stdout, status } = spawnSync('/bin/sh', ['-c', args.at(-1)!], {
				input: stdinPrelude,
				encoding: 'utf8',
				cwd: home,
				env: { PATH: process.env.PATH, HOME: home, TMPDIR: path.join(home, 'gone') },
			});
			expect(stderr).toContain(SSH_PROTOCOL_NO_TEMP_DIR);
			expect(stdout).not.toContain(SSH_PROTOCOL_START_MARKER);
			expect(status).toBe(1);
		});

		it('starts in the home directory when none is set', async () => {
			expect((await run('pwd -P', { cwd: '' })).stdout.trim().split('\n').at(-1)).toBe(home);
		});
	});
});

describe('createRemoteStartFilter', () => {
	const START = `\n${SSH_PROTOCOL_START_MARKER}\n/home/me\n/home/me/p\n`;

	it('drops a login greeting, in whatever pieces it all arrives', () => {
		const onStart = vi.fn();
		const filter = createRemoteStartFilter(onStart);
		const said = [...`Welcome\n{"not":"acp"}${START}{"id":1}\n`].map(filter).join('');
		expect(said).toBe('{"id":1}\n');
		expect(onStart).toHaveBeenCalledExactlyOnceWith({ home: '/home/me', cwd: '/home/me/p' });
	});

	it('leaves what the agent prints alone, even a second marker', () => {
		const filter = createRemoteStartFilter();
		filter(START);
		expect(filter(START)).toBe(START);
	});

	it('finds the start after a very long greeting', () => {
		const filter = createRemoteStartFilter();
		expect(filter('x'.repeat(200_000))).toBe('');
		expect(filter(`${START}ok`)).toBe('ok');
	});
});

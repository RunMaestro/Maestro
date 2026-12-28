import { describe, expect, it, vi } from 'vitest';

let resolveSshPathGate: (() => Promise<string>) | null = null;
vi.mock('../../../main/utils/cliDetection', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../main/utils/cliDetection')>();
	return {
		...actual,
		resolveSshPath: () => (resolveSshPathGate ? resolveSshPathGate() : actual.resolveSshPath()),
	};
});

import { ProcessManager } from '../../../main/process-manager/ProcessManager';
import { isWindows } from '../../../shared/platformDetection';

describe('ProcessManager restart commitment gate', () => {
	it('refuses spawn and spawnTerminalTab while restart is committed', () => {
		const pm = new ProcessManager();
		let committed = true;
		pm.setRestartCommittedCheck(() => committed);

		const aiResult = pm.spawn({
			sessionId: 'sess-1',
			toolType: 'claude-code',
			cwd: process.cwd(),
			command: 'claude',
			args: [],
		});
		expect(aiResult).toEqual({
			pid: 0,
			success: false,
			error: 'Maestro is restarting; new turns cannot start right now.',
		});

		const termResult = pm.spawnTerminalTab({
			sessionId: 'sess-1-term',
			cwd: process.cwd(),
			shell: '/bin/sh',
		});
		expect(termResult).toEqual({
			pid: 0,
			success: false,
			error: 'Maestro is restarting; new turns cannot start right now.',
		});
		expect(pm.getAll()).toHaveLength(0);

		committed = false;
		pm.setRestartCommittedCheck(null);
	});

	it('refuses runCommand (local and SSH) while restart is committed', async () => {
		const pm = new ProcessManager();
		pm.setRestartCommittedCheck(() => true);

		await expect(pm.runCommand('sess-1-shell-1', 'echo hi', process.cwd())).rejects.toThrow(
			'Maestro is restarting; new turns cannot start right now.'
		);
		await expect(
			pm.runCommand('sess-1-shell-2', 'echo hi', '/tmp', undefined, undefined, {
				id: 'remote-1',
				name: 'dev',
				host: 'example.com',
				username: 'user',
				port: 22,
				privateKeyPath: '/tmp/key',
				enabled: true,
			})
		).rejects.toThrow('Maestro is restarting; new turns cannot start right now.');

		pm.setRestartCommittedCheck(null);
	});

	it('reports hasActiveCommands() false when idle and true while a runCommand is in flight', async () => {
		const pm = new ProcessManager();
		expect(pm.hasActiveCommands()).toBe(false);

		const cmdPromise = pm.runCommand('sess-active-1', 'sleep 0.2', process.cwd());
		expect(pm.hasActiveCommands()).toBe(true);

		pm.cancelCommand('sess-active-1');
		await cmdPromise.catch(() => {});
		expect(pm.hasActiveCommands()).toBe(false);
	});

	it('tracks overlapping commands on the same sessionId independently', async () => {
		const pm = new ProcessManager();
		// First command exits quickly; second runs until it is cancelled, on the same sessionId.
		// On Windows through cmd: the default PowerShell takes seconds to start on a CI runner.
		const windows = isWindows();
		const shell = windows ? 'cmd' : undefined;
		const first = pm.runCommand('same-sess', windows ? 'exit 0' : 'true', process.cwd(), shell);
		const second = pm.runCommand(
			'same-sess',
			windows ? 'ping -n 60 127.0.0.1' : 'sleep 60',
			process.cwd(),
			shell
		);
		expect(pm.hasActiveCommands()).toBe(true);

		await first;
		// First exiting must NOT erase the second command's active entry.
		expect(pm.hasActiveCommands()).toBe(true);

		pm.cancelCommand('same-sess');
		await second.catch(() => {});
		expect(pm.hasActiveCommands()).toBe(false);
	});

	it('counts an SSH runCommand as active while resolveSshPath() is still pending', async () => {
		const pm = new ProcessManager();
		let releaseSsh!: (path: string) => void;
		resolveSshPathGate = () =>
			new Promise<string>((resolve) => {
				releaseSsh = resolve;
			});

		try {
			const exits: Array<[string, number]> = [];
			pm.on('command-exit', (sid: string, code: number) => exits.push([sid, code]));

			const sshPromise = pm.runCommand('sess-ssh-1', 'echo hi', '/tmp', undefined, undefined, {
				id: 'remote-1',
				name: 'dev',
				host: 'example.com',
				username: 'user',
				port: 22,
				privateKeyPath: '/tmp/key',
				enabled: true,
			});

			// Visible immediately before resolveSshPath() resolves.
			expect(pm.hasActiveCommands()).toBe(true);

			// Cancelling before spawn settles immediately with 137 without waiting for resolveSshPath().
			expect(pm.cancelCommand('sess-ssh-1')).toBe(true);
			expect(pm.hasActiveCommands()).toBe(false);
			expect(await sshPromise).toEqual({ exitCode: 137 });
			expect(exits).toEqual([['sess-ssh-1', 137]]);

			// A late resolveSshPath() resolution must not spawn or emit a second exit.
			releaseSsh('/usr/bin/ssh');
			await Promise.resolve();
			expect(pm.hasActiveCommands()).toBe(false);
			expect(exits).toEqual([['sess-ssh-1', 137]]);
		} finally {
			resolveSshPathGate = null;
		}
	});

	it('cleans up active SSH command registration when spawn throws synchronously (e.g. NUL byte)', async () => {
		const pm = new ProcessManager();
		resolveSshPathGate = async () => '/usr/bin/ssh\0bad';

		try {
			await expect(
				pm.runCommand('sess-ssh-nul', 'echo hi', '/tmp', undefined, undefined, {
					id: 'remote-1',
					name: 'dev',
					host: 'example.com',
					username: 'user',
					port: 22,
					privateKeyPath: '/tmp/key',
					enabled: true,
				})
			).rejects.toThrow();
			expect(pm.hasActiveCommands()).toBe(false);
		} finally {
			resolveSshPathGate = null;
		}
	});
});

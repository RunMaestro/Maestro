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
		// First command exits quickly; second stays running on the same sessionId.
		const first = pm.runCommand('same-sess', 'true', process.cwd());
		const second = pm.runCommand('same-sess', 'sleep 2', process.cwd());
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

			// Cancelling before spawn cleans up cleanly.
			expect(pm.cancelCommand('sess-ssh-1')).toBe(true);
			expect(pm.hasActiveCommands()).toBe(false);

			releaseSsh('/usr/bin/ssh');
			await sshPromise;
		} finally {
			resolveSshPathGate = null;
		}
	});
});

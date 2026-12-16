import { describe, expect, it } from 'vitest';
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
});

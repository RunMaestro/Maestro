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
});

/**
 * ProcessManager is the last stop before a child process, so an ACP agent that
 * must not run is refused here whichever caller asked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPtySpawn, mockChildSpawn } = vi.hoisted(() => ({
	mockPtySpawn: vi.fn(),
	mockChildSpawn: vi.fn(),
}));

vi.mock('node-pty', () => ({ spawn: mockPtySpawn }));

vi.mock('child_process', async (importOriginal) =>
	(await import('../../helpers/mockChildProcess')).createPartialChildProcessMock(importOriginal, {
		spawn: mockChildSpawn,
		execFile: vi.fn(),
		execFileSync: vi.fn(),
	})
);

vi.mock('../../../main/process-manager/utils/spawnCwd', () => ({
	unusableCwdReason: () => null,
}));

import { ProcessManager } from '../../../main/process-manager';

const config = {
	sessionId: 'acp-1-ai-tab1',
	toolType: 'acp',
	cwd: '/home/user',
	command: 'my-agent',
	args: [],
	prompt: 'hello',
};

describe('ProcessManager refuses an ACP agent it must not start', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('names the feature while it is off, native request or not', () => {
		const pm = new ProcessManager();
		for (const request of [
			config,
			{ ...config, harnessControlMode: 'native' as const, nativeAcpArgs: [] },
		]) {
			expect(pm.spawn(request)).toEqual({
				pid: 0,
				success: false,
				error: expect.stringContaining('ACP Agents is turned off'),
			});
		}
		expect(mockChildSpawn).not.toHaveBeenCalled();
		expect(mockPtySpawn).not.toHaveBeenCalled();
	});

	it('never runs the command as a CLI, even with the feature on', () => {
		const pm = new ProcessManager(undefined, {
			getEncoreFeatures: () => ({ acpAgents: true }),
		});
		for (const request of [config, { ...config, harnessControlMode: 'current' as const }]) {
			expect(pm.spawn(request)).toEqual({
				pid: 0,
				success: false,
				error: expect.stringContaining('native protocol'),
			});
		}
		expect(mockChildSpawn).not.toHaveBeenCalled();
		expect(mockPtySpawn).not.toHaveBeenCalled();
	});
});

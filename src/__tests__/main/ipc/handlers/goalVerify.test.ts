/**
 * @file src/main/ipc/handlers/goalVerify.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, mockRun, mockCancel, runOnHost } = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	mockRun: vi.fn(),
	mockCancel: vi.fn(),
	runOnHost: vi.fn(),
}));
vi.mock('electron', () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			handlers.set(channel, handler),
	},
}));
vi.mock('../../../../main/utils/goal-verify-runner', () => ({
	runGoalVerify: (...args: unknown[]) => mockRun(...args),
	cancelGoalVerify: (...args: unknown[]) => mockCancel(...args),
}));

vi.mock('../../../../main/utils/hosted-launch-guard', () => ({
	hostedTurnRunner: (agentId: string) => (agentId === 'hosted' ? runOnHost : undefined),
}));

import { registerGoalVerifyHandlers } from '../../../../main/ipc/handlers/goalVerify';

describe('goal verify IPC', () => {
	const values: Record<string, unknown> = {
		shellEnvVars: { GLOBAL: '1' },
		sshRemotes: [{ id: 'r1' }],
	};

	beforeEach(() => {
		mockRun.mockReset().mockResolvedValue(null);
		mockCancel.mockReset().mockReturnValue(true);
		registerGoalVerifyHandlers({
			getCustomEnvVarsForAgent: (id) => ({ PROVIDER: id }),
			settingsStore: { get: (key: string, fallback: unknown) => values[key] ?? fallback } as never,
		});
	});

	it('adds the global and provider environments and the SSH remotes, which the renderer does not hold', async () => {
		const request = { id: 'c1', command: 'npm test', toolType: 'codex', cwd: '/repo' };
		await handlers.get('autorun:runVerifyCommand')?.({}, request);
		const passed = mockRun.mock.calls[0][0];
		expect(passed).toMatchObject({
			...request,
			globalShellEnvVars: { GLOBAL: '1' },
			providerEnvVars: { PROVIDER: 'codex' },
		});
		expect(passed.sshStore.getSshRemotes()).toEqual([{ id: 'r1' }]);
	});

	it("sends a hosted agent's command to its host, and no other agent's", async () => {
		const request = { id: 'c1', command: 'npm test', toolType: 'codex', cwd: '/repo' };
		const run = handlers.get('autorun:runVerifyCommand');
		await run?.({}, { ...request, ownerAgentId: 'hosted' });
		await run?.({}, { ...request, ownerAgentId: 'local' });
		expect(mockRun.mock.calls.map(([passed]) => passed.runOnHost)).toEqual([runOnHost, undefined]);
	});

	it('cancels by id', () => {
		expect(handlers.get('autorun:cancelVerifyCommand')?.({}, 'c1')).toBe(true);
		expect(mockCancel).toHaveBeenCalledWith('c1');
	});
});

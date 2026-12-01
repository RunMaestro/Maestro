/**
 * @file files-root.test.ts
 * @description Tests for `maestro-cli files-root`: read which directory an
 * agent's Files panel shows, point it at an Additional Directory, or send it
 * back to the working directory.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	resolveTargetSessionId: vi.fn((id?: string) => id ?? 'active-agent'),
}));
vi.mock('../../../cli/services/storage', () => ({
	getSessionById: vi.fn(),
	resolveAgentId: vi.fn((id: string) => id),
	readActiveAgentId: vi.fn(),
}));
vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import { filesRoot } from '../../../cli/commands/files-root';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { getSessionById } from '../../../cli/services/storage';

const agent = {
	id: 'agent-1',
	name: 'Agent',
	toolType: 'claude-code',
	cwd: '/work/app',
	projectRoot: '/work/app',
	additionalDirectories: [
		{ path: '/work/shared', read: true, write: false },
		{ path: '/work/parked', read: false, write: false },
	],
};

function mockClient(result: Record<string, unknown>) {
	let captured: Record<string, unknown> | undefined;
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
				captured = payload;
				return Promise.resolve(result);
			}),
		} as never)
	);
	return () => captured;
}

describe('files-root command', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(getSessionById).mockReturnValue(agent as never);
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	it('reads the current root and every option as JSON without contacting the desktop', async () => {
		vi.mocked(getSessionById).mockReturnValue({ ...agent, fileTreeRoot: '/work/shared' } as never);
		await filesRoot(undefined, { agent: 'agent-1', json: true });

		expect(withMaestroClient).not.toHaveBeenCalled();
		const out = JSON.parse(logSpy.mock.calls[0][0] as string);
		expect(out).toMatchObject({
			success: true,
			agentId: 'agent-1',
			root: '/work/shared',
			workingDirectory: '/work/app',
		});
		expect(out.options).toEqual([
			{ path: '/work/app', isWorkingDirectory: true, read: true, write: true, current: false },
			{ path: '/work/shared', isWorkingDirectory: false, read: true, write: false, current: true },
		]);
	});

	it('says there is nothing to switch to when the agent has no additional directories', async () => {
		vi.mocked(getSessionById).mockReturnValue({ ...agent, additionalDirectories: [] } as never);
		await filesRoot(undefined, { agent: 'agent-1' });
		expect(logSpy.mock.calls.map((c) => c[0]).join('\n')).toContain('nothing to switch to');
	});

	it('sends the stored additional directory path for a matching directory', async () => {
		const getPayload = mockClient({ success: true });
		await filesRoot('/work/shared/', { agent: 'agent-1', json: true });

		expect(getPayload()).toMatchObject({
			type: 'update_session_config',
			sessionId: 'agent-1',
			configPatch: { fileTreeRoot: '/work/shared' },
		});
		expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual({
			success: true,
			agentId: 'agent-1',
			root: '/work/shared',
		});
	});

	it('sends null for --main, and for the working directory itself', async () => {
		const getPayload = mockClient({ success: true });
		await filesRoot(undefined, { agent: 'agent-1', main: true });
		expect(getPayload()?.configPatch).toEqual({ fileTreeRoot: null });

		await filesRoot('/work/app', { agent: 'agent-1' });
		expect(getPayload()?.configPatch).toEqual({ fileTreeRoot: null });
	});

	it('refuses a directory that is not a reachable additional directory', async () => {
		mockClient({ success: true });
		await expect(filesRoot('/work/parked', { agent: 'agent-1' })).rejects.toThrow('__exit__');

		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(errorSpy.mock.calls[0][0]).toContain("not one of this agent's Additional Directories");
	});

	it('refuses a directory together with --main', async () => {
		await expect(filesRoot('/work/shared', { agent: 'agent-1', main: true })).rejects.toThrow(
			'__exit__'
		);
		expect(errorSpy.mock.calls[0][0]).toContain('not both');
	});

	it('reports a desktop rejection as a failure', async () => {
		mockClient({ success: false, error: 'Agent not found' });
		await expect(filesRoot('/work/shared', { agent: 'agent-1' })).rejects.toThrow('__exit__');
		expect(errorSpy.mock.calls[0][0]).toContain('Agent not found');
	});
});

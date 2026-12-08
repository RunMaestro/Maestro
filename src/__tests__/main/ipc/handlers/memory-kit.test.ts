/**
 * Tests for the Memory Agent IPC handlers.
 *
 * The handlers run through the real withIpcErrorLogging, which strips the IPC event,
 * and are invoked the way Electron invokes them: (event, request). Each operation must
 * receive exactly the request and its result must come back unchanged.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
	ipcMain: {
		handle: (channel: string, listener: (...args: unknown[]) => unknown) =>
			handlers.set(channel, listener),
	},
}));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const prepareMemoryKit = vi.fn();
const finishMemoryKit = vi.fn();
const releaseMemoryKit = vi.fn();
vi.mock('../../../../main/memory-kit', () => ({
	prepareMemoryKit: (...args: unknown[]) => prepareMemoryKit(...args),
	finishMemoryKit: (...args: unknown[]) => finishMemoryKit(...args),
	releaseMemoryKit: (...args: unknown[]) => releaseMemoryKit(...args),
}));

import { registerMemoryKitHandlers } from '../../../../main/ipc/handlers/memory-kit';

const fakeEvent = { sender: {} };

beforeEach(() => {
	handlers.clear();
	registerMemoryKitHandlers();
});

describe('memory kit IPC handlers', () => {
	it.each([
		[
			'memoryKit:prepare',
			prepareMemoryKit,
			{ cwd: '/repo', agentName: 'Dev', toolType: 'claude-code' },
		],
		['memoryKit:finish', finishMemoryKit, { cwd: '/repo', memoryName: 'Dev', agentId: 'id-1' }],
		['memoryKit:release', releaseMemoryKit, { cwd: '/repo', memoryName: 'Dev' }],
	])('%s hands the request through unchanged', async (channel, operation, request) => {
		const result = { success: true, memoryName: 'Dev', output: '' };
		operation.mockReset().mockResolvedValue(result);
		const listener = handlers.get(channel);
		expect(listener).toBeDefined();
		await expect(listener!(fakeEvent, request)).resolves.toBe(result);
		expect(operation).toHaveBeenCalledTimes(1);
		expect(operation).toHaveBeenCalledWith(request);
	});
});

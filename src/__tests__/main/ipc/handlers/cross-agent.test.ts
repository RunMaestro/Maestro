/**
 * Tests for resolveCrossAgentWritable in src/main/ipc/handlers/cross-agent.ts
 *
 * A consult and a hand-off have separate write switches with opposite defaults:
 * a consult answers a question (read-only unless opted in), a hand-off passes
 * work on (may write unless opted out).
 */

import { describe, it, expect, vi } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);
const mockStartCrossAgentRequest = vi.fn(() => Promise.resolve());
vi.mock('../../../../main/cross-agent/cross-agent-router', () => ({
	startCrossAgentRequest: (...args: unknown[]) => mockStartCrossAgentRequest(...args),
	cancelCrossAgentRequestsForSource: vi.fn(),
}));
const mockRecordActivityCounter = vi.fn();
vi.mock('../../../../main/stats/record-activity', () => ({
	recordActivityCounter: (...args: unknown[]) => mockRecordActivityCounter(...args),
}));
const mockStartReleasedQueueConsult = vi.fn(() => Promise.resolve({ requestId: 'queued-1' }));
vi.mock('../../../../main/pianola/pianola-queue-routing', () => ({
	startReleasedQueueConsult: (...args: unknown[]) => mockStartReleasedQueueConsult(...args),
}));

import {
	registerCrossAgentHandlers,
	resolveCrossAgentWritable,
} from '../../../../main/ipc/handlers/cross-agent';

/** A settings store holding only `values`; anything else gets the caller's default. */
function store(values: Record<string, unknown>) {
	return {
		get: <T>(key: string, defaultValue?: T): T => (key in values ? values[key] : defaultValue) as T,
	};
}

describe('resolveCrossAgentWritable', () => {
	it('keeps a consult read-only and lets a hand-off write when nothing is set', () => {
		expect(resolveCrossAgentWritable({}, store({}))).toBe(false);
		expect(resolveCrossAgentWritable({ handoffAnswer: 'findings' }, store({}))).toBe(true);
	});

	it('reads each kind from its own switch only', () => {
		const settings = store({ crossAgentMentionsWritable: true, crossAgentHandoffsWritable: false });

		expect(resolveCrossAgentWritable({}, settings)).toBe(true);
		expect(resolveCrossAgentWritable({ handoffAnswer: 'findings' }, settings)).toBe(false);
	});

	it('treats an empty answer as a hand-off, not a consult', () => {
		// The field's presence is the marker; an agent can legitimately answer with "".
		expect(resolveCrossAgentWritable({ handoffAnswer: '' }, store({}))).toBe(true);
	});
});

describe('cross-agent:send', () => {
	function registerSend(overrides: Record<string, unknown> = {}) {
		const handlers = new Map<string, Function>();
		vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: Function) => {
			handlers.set(channel, handler);
			return undefined as never;
		});
		registerCrossAgentHandlers({
			getProcessManager: () => ({}) as never,
			getAgentDetector: () => ({}) as never,
			sessionsStore: store({ sessions: [] }) as never,
			agentConfigsStore: store({ configs: {} }) as never,
			settingsStore: store({}) as never,
			sshStore: null,
			safeSend: vi.fn(),
			...overrides,
		});
		return handlers.get('cross-agent:send')!;
	}

	it('counts every consult it starts in the lifetime consults counter', async () => {
		mockRecordActivityCounter.mockClear();
		const result = await registerSend()(
			{},
			{
				sourceSessionId: 'source',
				sourceAgentName: 'Source',
				targetSessionId: 'target',
				userPrompt: 'what changed?',
				transcript: [],
				strategy: 'recent',
			}
		);

		expect(result).toEqual({ requestId: expect.any(String) });
		expect(mockStartCrossAgentRequest).toHaveBeenCalledTimes(1);
		expect(mockRecordActivityCounter).toHaveBeenCalledWith('consults');
	});

	it('counts a consult released from the queue once it starts, and not one refused', async () => {
		mockRecordActivityCounter.mockClear();
		const sender = { isDestroyed: () => false };
		const send = registerSend({ getWindowForSession: () => ({ webContents: sender }) });
		const payload = {
			sourceSessionId: 'source',
			sourceAgentName: 'Source',
			sourceTabId: 'tab-1',
			targetSessionId: 'target',
			userPrompt: 'what changed?',
			transcript: [],
			strategy: 'recent',
			managedQueue: { dispatchId: 'd-1', generation: 'g-1' },
		};

		mockStartReleasedQueueConsult.mockRejectedValueOnce(
			new Error('DispatchRoutingReleaseUnavailable')
		);
		await expect(send({ sender }, payload)).rejects.toThrow('DispatchRoutingReleaseUnavailable');
		expect(mockRecordActivityCounter).not.toHaveBeenCalled();

		await expect(send({ sender }, payload)).resolves.toEqual({ requestId: 'queued-1' });
		expect(mockRecordActivityCounter).toHaveBeenCalledTimes(1);
		expect(mockRecordActivityCounter).toHaveBeenCalledWith('consults');
	});
});

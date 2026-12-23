import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const requestFromRenderer = vi.hoisted(() => vi.fn());
vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({ requestFromRenderer }));
vi.mock('../../../../main/utils/safe-send', () => ({ isWebContentsAvailable: () => true }));

import { registerSessionCallbacks } from '../../../../main/web-server/callbacks/sessionCallbacks';

type HistoryCallback = (
	tabId: string,
	options?: { sinceMs?: number; tail?: number }
) => Promise<{ tabId: string; agentId: string; messages: { content: string }[] } | null>;

function setup(sessions: unknown[], live: unknown = null) {
	requestFromRenderer.mockResolvedValue(live);
	let historyCallback: HistoryCallback | undefined;
	const server = new Proxy(
		{},
		{
			get: (_target, prop: string) =>
				prop === 'setGetSessionHistoryCallback'
					? (callback: HistoryCallback) => {
							historyCallback = callback;
						}
					: () => {},
		}
	);
	const store = (value: unknown) => ({ get: vi.fn(() => value) });

	registerSessionCallbacks(
		server as never,
		{
			sessionsStore: store(sessions),
			groupsStore: store([]),
			getProcessManager: () => null,
			getMainWindow: () => ({}),
		} as never
	);

	return historyCallback!;
}

const log = (text: string) => ({ id: text, source: 'user', text, timestamp: 1_000 });

describe('session history callback', () => {
	it('returns the history of an open tab', async () => {
		const getHistory = setup([{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [log('hello')] }] }]);

		expect((await getHistory('tab-1'))?.messages.map((m) => m.content)).toEqual(['hello']);
	});

	it('finds a snoozed tab instead of reporting it missing', async () => {
		const getHistory = setup([
			{
				id: 'agent-1',
				aiTabs: [],
				snoozedTabs: [{ type: 'ai', tab: { id: 'tab-parked', logs: [log('parked')] } }],
			},
		]);

		const result = await getHistory('tab-parked');
		expect(result?.agentId).toBe('agent-1');
		expect(result?.messages.map((m) => m.content)).toEqual(['parked']);
	});

	it('finds an AI tab inside a snoozed group', async () => {
		const getHistory = setup([
			{
				id: 'agent-1',
				aiTabs: [],
				snoozedTabs: [
					{
						type: 'group',
						members: [{ type: 'ai', tab: { id: 'tab-grouped', logs: [log('grouped')] } }],
					},
				],
			},
		]);

		expect((await getHistory('tab-grouped'))?.messages.map((m) => m.content)).toEqual(['grouped']);
	});

	it('returns null for a tab that exists nowhere', async () => {
		const getHistory = setup([{ id: 'agent-1', aiTabs: [] }]);

		expect(await getHistory('tab-gone')).toBeNull();
	});

	const liveReply = (text: string, lastTimestamp: number) => ({
		agentId: 'agent-1',
		agentSessionId: null,
		messages: [{ id: text, role: 'user', source: 'user', content: text, timestamp: '' }],
		lastTimestamp,
	});

	it('prefers the live transcript over a store the save has not reached yet', async () => {
		const getHistory = setup(
			[{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [log('stale')] }] }],
			liveReply('live', 2_000)
		);

		expect((await getHistory('tab-1', { tail: 1 }))?.messages.map((m) => m.content)).toEqual([
			'live',
		]);
		expect(requestFromRenderer).toHaveBeenLastCalledWith(
			expect.anything(),
			'remote:readTabHistory',
			expect.objectContaining({ args: ['tab-1', { tail: 1 }] })
		);
	});

	it('finds a new tab that is not in the store yet', async () => {
		const getHistory = setup([{ id: 'agent-1', aiTabs: [] }], liveReply('live', 2_000));

		expect((await getHistory('tab-new'))?.agentId).toBe('agent-1');
	});

	it('keeps the stored copy when another client wrote the newer message', async () => {
		const getHistory = setup(
			[{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [log('from browser')] }] }],
			liveReply('older', 500)
		);

		expect((await getHistory('tab-1'))?.messages.map((m) => m.content)).toEqual(['from browser']);
	});
});

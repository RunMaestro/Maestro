import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	service: null as Record<string, ReturnType<typeof vi.fn>> | null,
	encoreFeatures: { computerHistory: true } as Record<string, boolean>,
}));

vi.mock('electron', () => ({
	ipcMain: {
		_invokeHandlers: h.handlers,
		handle: (channel: string, fn: (...args: unknown[]) => unknown) => h.handlers.set(channel, fn),
	},
}));
vi.mock('../../../main/computer-history', () => ({
	getComputerHistoryService: () => h.service,
}));
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string) => (key === 'encoreFeatures' ? h.encoreFeatures : undefined),
	}),
}));

import {
	registerComputerHistoryHandlers,
	setComputerHistoryServiceFactory,
} from '../../../main/ipc/handlers/computerHistory';
import { createComputerHistorySupervisorHooks } from '../../../main/computer-history/first-party';
import { handleBridgeInvoke } from '../../../main/web-server/handlers/bridgeHandlers';

beforeEach(() => {
	h.handlers.clear();
	setComputerHistoryServiceFactory(null);
	h.encoreFeatures = { computerHistory: true };
	h.service = {
		status: vi.fn(() => ({ state: 'recording' })),
		pause: vi.fn(async () => ({ state: 'paused' })),
		query: vi.fn(async () => ({
			events: [],
			limited: false,
			segmentsScanned: 0,
			draftsCollapsed: 0,
		})),
		addRule: vi.fn(async () => ({ id: 'r' })),
		removeRule: vi.fn(async () => null),
		activity: vi.fn(async () => ({ buckets: [], apps: [], totalEvents: 0 })),
		digestsWithBodies: vi.fn(async () => []),
	};
	registerComputerHistoryHandlers();
});

describe('computerHistory IPC', () => {
	it('refuses Computer History reads and controls over the web bridge before dispatch', async () => {
		for (const [channel, registered] of h.handlers) {
			const invoked = vi.fn(registered);
			h.handlers.set(channel, invoked);
			const responses: object[] = [];
			await handleBridgeInvoke(
				{ id: 'browser-client' } as never,
				{ type: 'bridge.invoke', requestId: channel, channel, args: [] },
				(_client, response) => responses.push(response)
			);
			expect(responses).toEqual([
				expect.objectContaining({ type: 'bridge.response', requestId: channel, ok: false }),
			]);
			expect(invoked).not.toHaveBeenCalled();
		}
	});

	it('passes arguments through after the event and compiles grep for query', async () => {
		await h.handlers.get('computerHistory:pause')!({}, 3_600_000);
		expect(h.service!.pause).toHaveBeenCalledWith(3_600_000);
		await h.handlers.get('computerHistory:addRule')!({}, 'app', 'com.x');
		expect(h.service!.addRule).toHaveBeenCalledWith('app', 'com.x', 'ignore');
		await h.handlers.get('computerHistory:addRule')!({}, 'app', 'com.y', 'record');
		expect(h.service!.addRule).toHaveBeenLastCalledWith('app', 'com.y', 'record');
		await h.handlers.get('computerHistory:removeRule')!({}, 'com.y', 'record');
		expect(h.service!.removeRule).toHaveBeenCalledWith('com.y', 'record');
		await h.handlers.get('computerHistory:query')!({}, { grep: 'inv(', limit: 5 });
		const opts = h.service!.query.mock.calls[0][0] as { grep: RegExp; limit: number };
		expect(opts.grep).toBeInstanceOf(RegExp);
		expect(opts.grep.test('an inv( here')).toBe(true);
		expect(opts.limit).toBe(5);
	});

	it('refuses recorder writes while the feature is off, but keeps status and clear', async () => {
		h.encoreFeatures = { computerHistory: false };
		h.service!.clear = vi.fn(async () => ({ deletedSegments: 0, freedBytes: 0 }));
		const refused: Array<[string, unknown[]]> = [
			['computerHistory:pause', [null]],
			['computerHistory:resume', []],
			['computerHistory:setConfig', [{ snapshots: true }]],
			['computerHistory:addRule', ['app', 'com.x']],
			['computerHistory:removeRule', ['com.x']],
			['computerHistory:requestAccessibility', []],
		];
		for (const [channel, args] of refused) {
			await expect(h.handlers.get(channel)!({}, ...args)).rejects.toThrow(
				'ComputerHistoryDisabled'
			);
		}
		expect(h.service!.pause).not.toHaveBeenCalled();
		expect(h.service!.addRule).not.toHaveBeenCalled();
		await expect(h.handlers.get('computerHistory:status')!({})).resolves.toEqual({
			state: 'recording',
		});
		await h.handlers.get('computerHistory:clear')!({}, { all: true });
		expect(h.service!.clear).toHaveBeenCalledWith({ all: true });
	});

	it('passes ranges to activity and sanitizes the digest kind', async () => {
		await h.handlers.get('computerHistory:activity')!({}, { sinceMs: 1, untilMs: 2 });
		expect(h.service!.activity).toHaveBeenCalledWith({ sinceMs: 1, untilMs: 2 });
		await h.handlers.get('computerHistory:digests')!({}, { kind: 'bogus', limit: 3 });
		expect(h.service!.digestsWithBodies).toHaveBeenCalledWith({
			sinceMs: undefined,
			untilMs: undefined,
			kind: undefined,
			limit: 3,
			grep: undefined,
		});
		await h.handlers.get('computerHistory:digests')!({}, { grep: 'gmail', limit: 5 });
		expect(h.service!.digestsWithBodies).toHaveBeenLastCalledWith(
			expect.objectContaining({ grep: 'gmail', limit: 5 })
		);
		await h.handlers.get('computerHistory:digests')!({}, { grep: 42 });
		expect(h.service!.digestsWithBodies).toHaveBeenLastCalledWith(
			expect.objectContaining({ grep: undefined })
		);
	});

	it('rejects with a clear message before the service exists', async () => {
		h.service = null;
		await expect(h.handlers.get('computerHistory:status')!({})).rejects.toThrow(/not available/);
	});

	it('lazily creates the service via factory for status, reads, and clear even when recording is off', async () => {
		h.encoreFeatures = { computerHistory: false };
		const lazySvc = {
			status: vi.fn(() => ({ state: 'off' })),
			query: vi.fn(async () => ({
				events: [],
				limited: false,
				segmentsScanned: 0,
				draftsCollapsed: 0,
			})),
			clear: vi.fn(async () => ({ deletedSegments: 2, freedBytes: 128 })),
			pause: vi.fn(async () => ({ state: 'paused' })),
		};
		h.service = null;
		const factory = vi.fn(() => lazySvc as never);
		setComputerHistoryServiceFactory(factory);

		// Recorder mutations still refuse while disabled without invoking the factory.
		await expect(h.handlers.get('computerHistory:pause')!({}, null)).rejects.toThrow(
			'ComputerHistoryDisabled'
		);
		expect(factory).not.toHaveBeenCalled();

		// Status, reads, and clear lazily construct the service even while disabled.
		await expect(h.handlers.get('computerHistory:status')!({})).resolves.toEqual({ state: 'off' });
		await expect(h.handlers.get('computerHistory:query')!({}, {})).resolves.toMatchObject({
			events: [],
		});
		await expect(h.handlers.get('computerHistory:clear')!({}, { all: true })).resolves.toEqual({
			deletedSegments: 2,
			freedBytes: 128,
		});
		expect(factory).toHaveBeenCalled();
	});
});

describe('first-party supervisor hooks', () => {
	it('reconcile starts and stopAll stops the service; a null service is a no-op', async () => {
		const svc = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
		const hooks = createComputerHistorySupervisorHooks(() => svc);
		hooks.reconcile();
		hooks.stopAll();
		expect(svc.start).toHaveBeenCalledTimes(1);
		expect(svc.stop).toHaveBeenCalledTimes(1);
		const none = createComputerHistorySupervisorHooks(() => null);
		expect(() => {
			none.reconcile();
			none.stopAll();
		}).not.toThrow();
	});
});

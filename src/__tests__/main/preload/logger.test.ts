import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSend = vi.fn();
const mockInvoke = vi.fn();
const mockOn = vi.fn();
const mockRemoveListener = vi.fn();

vi.mock('electron', () => ({
	ipcRenderer: {
		send: (...args: unknown[]) => mockSend(...args),
		invoke: (...args: unknown[]) => mockInvoke(...args),
		on: (...args: unknown[]) => mockOn(...args),
		removeListener: (...args: unknown[]) => mockRemoveListener(...args),
	},
}));

import { createLoggerApi } from '../../../main/preload/logger';

describe('preload logger API', () => {
	let api: ReturnType<typeof createLoggerApi>;

	beforeEach(() => {
		vi.clearAllMocks();
		api = createLoggerApi();
	});

	it('uses fire-and-forget ipcRenderer.send for log, toast, and autorun', async () => {
		await api.log('info', 'hello', 'Ctx', { a: 1 });
		await api.toast('Saved', { id: 1 });
		await api.autorun('Step 1', 'AutoRun', { ok: true });

		expect(mockInvoke).not.toHaveBeenCalled();
		expect(mockSend).toHaveBeenNthCalledWith(1, 'logger:log', 'info', 'hello', 'Ctx', { a: 1 });
		expect(mockSend).toHaveBeenNthCalledWith(2, 'logger:log', 'toast', 'Saved', 'Toast', { id: 1 });
		expect(mockSend).toHaveBeenNthCalledWith(3, 'logger:log', 'autorun', 'Step 1', 'AutoRun', {
			ok: true,
		});
	});

	it('ref-counts logger:subscribe and logger:unsubscribe across onNewLog listeners', () => {
		const cb1 = vi.fn();
		const cb2 = vi.fn();

		const off1 = api.onNewLog(cb1);
		expect(mockSend).toHaveBeenCalledTimes(1);
		expect(mockSend).toHaveBeenCalledWith('logger:subscribe');

		// Second subscriber reuses the existing main subscription
		const off2 = api.onNewLog(cb2);
		expect(mockSend).toHaveBeenCalledTimes(1);

		// Unsubscribing first keeps subscription alive (idempotent second call does not over-decrement)
		off1();
		off1();
		expect(mockSend).toHaveBeenCalledTimes(1);

		// Unsubscribing the last listener sends logger:unsubscribe
		off2();
		expect(mockSend).toHaveBeenCalledTimes(2);
		expect(mockSend).toHaveBeenLastCalledWith('logger:unsubscribe');
	});

	it('subscribes to logger:levelChanged via onLogLevelChanged', () => {
		const cb = vi.fn();
		const off = api.onLogLevelChanged(cb);
		const reg = mockOn.mock.calls.find(([ch]) => ch === 'logger:levelChanged');
		expect(reg).toBeDefined();
		reg![1]({}, 'debug');
		expect(cb).toHaveBeenCalledWith('debug');
		off();
		expect(mockRemoveListener).toHaveBeenCalledWith('logger:levelChanged', reg![1]);
	});
});

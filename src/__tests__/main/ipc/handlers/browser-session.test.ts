/**
 * Tests for the browser-session IPC handler (browser:clearSessionData).
 *
 * Contracts defended:
 * - Only the two FULL minted partition shapes may be cleared; a bare prefix or
 *   any foreign partition is rejected so a misbehaving caller cannot wipe
 *   unrelated storage (including Maestro's own default session).
 * - Only a top-level window webContents may invoke the handler; webview guests
 *   are rejected outright.
 * - A valid request clears BOTH storage data and the HTTP cache.
 * - Electron failures surface as { ok:false, error } instead of throwing.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain, session } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { registerBrowserSessionHandlers } from '../../../../main/ipc/handlers/browser-session';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

const tunnels = vi.hoisted(() => ({
	configureBrowserTunnels: vi.fn(),
	prepareBrowserPartition: vi.fn(async () => ({ route: 'local' as const })),
	retryBrowserTunnel: vi.fn(async () => ({ route: 'local' as const })),
	fetchBrowserPartitionIcon: vi.fn(async () => null),
}));
vi.mock('../../../../main/browser-tunnel', () => tunnels);

interface FakeIpcEvent {
	sender: { getType: () => string };
}

type ClearSessionDataHandler = (
	event: FakeIpcEvent,
	partition: unknown
) => Promise<{ ok: boolean; error?: string }>;

const windowEvent: FakeIpcEvent = { sender: { getType: () => 'window' } };

describe('browser-session IPC handlers', () => {
	let handler: ClearSessionDataHandler;
	let mockTabSession: {
		clearStorageData: ReturnType<typeof vi.fn>;
		clearCache: ReturnType<typeof vi.fn>;
	};

	const ipc = createIpcMainHarness(ipcMain);
	const safeSend = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();

		mockTabSession = {
			clearStorageData: vi.fn(async () => undefined),
			clearCache: vi.fn(async () => undefined),
		};
		vi.mocked(session.fromPartition).mockReturnValue(
			// Minimal structural stand-in for Electron's Session; the handler only
			// touches these two methods.
			mockTabSession as unknown as Electron.Session
		);

		registerBrowserSessionHandlers({ safeSend });

		expect(ipc.has('browser:clearSessionData')).toBe(true);
		handler = ipc.get('browser:clearSessionData') as unknown as ClearSessionDataHandler;
	});

	it('routes a tab for the app window and for a web client, never for a page or a foreign partition', async () => {
		const prepare = ipc.get('browser:tunnelPrepare') as unknown as (
			event: object,
			partition: unknown
		) => Promise<unknown>;
		const partition = 'persist:maestro-browser-session-sess-1';
		await expect(prepare(windowEvent, partition)).resolves.toEqual({ route: 'local' });
		await expect(prepare({ type: 'bridge' }, partition)).resolves.toEqual({ route: 'local' });
		expect(tunnels.prepareBrowserPartition).toHaveBeenCalledTimes(2);

		const guest = { sender: { getType: () => 'webview' } };
		expect(() => prepare(guest, partition)).toThrow(/Not allowed/);
		expect(() => prepare(windowEvent, 'persist:evil')).toThrow(/Invalid/);
		expect(tunnels.prepareBrowserPartition).toHaveBeenCalledTimes(2);
	});

	it('clears storage data AND cache for a valid persistent browser-tab partition', async () => {
		const res = await handler(windowEvent, 'persist:maestro-browser-session-sess-1');
		expect(res).toEqual({ ok: true });
		expect(session.fromPartition).toHaveBeenCalledWith('persist:maestro-browser-session-sess-1');
		expect(mockTabSession.clearStorageData).toHaveBeenCalled();
		expect(mockTabSession.clearCache).toHaveBeenCalled();
	});

	it('accepts a fully-minted ephemeral partition', async () => {
		const res = await handler(windowEvent, 'maestro-ephemeral-sess-1-a1b2c3d4');
		expect(res).toEqual({ ok: true });
		expect(session.fromPartition).toHaveBeenCalledWith('maestro-ephemeral-sess-1-a1b2c3d4');
	});

	it('rejects partitions that do not match the FULL minted shapes', async () => {
		const rejected: Array<{ name: string; partition: unknown }> = [
			{ name: 'bare ephemeral prefix', partition: 'maestro-ephemeral-x' },
			{ name: 'ephemeral without random suffix', partition: 'maestro-ephemeral-sess-1-' },
			{ name: 'ephemeral with uppercase suffix', partition: 'maestro-ephemeral-sess-1-A1B2C3D4' },
			{ name: 'foreign persist partition', partition: 'persist:evil' },
			{ name: 'bare persistent prefix', partition: 'persist:maestro-browser-session-' },
			{
				name: 'persistent with illegal characters',
				partition: 'persist:maestro-browser-session-a/b',
			},
			{ name: 'empty string (default session)', partition: '' },
			{ name: 'non-string payload', partition: 42 },
		];
		for (const c of rejected) {
			const res = await handler(windowEvent, c.partition);
			expect(res, c.name).toEqual({ ok: false, error: 'Invalid browser tab partition' });
		}
		expect(session.fromPartition).not.toHaveBeenCalled();
		expect(mockTabSession.clearStorageData).not.toHaveBeenCalled();
	});

	it('rejects senders that are not a top-level window', async () => {
		const guestEvent: FakeIpcEvent = { sender: { getType: () => 'webview' } };
		const res = await handler(guestEvent, 'persist:maestro-browser-session-sess-1');
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/not allowed/i);
		expect(session.fromPartition).not.toHaveBeenCalled();
	});

	it('surfaces Electron failures as ok:false with the error message', async () => {
		mockTabSession.clearStorageData.mockRejectedValueOnce(new Error('disk on fire'));
		const res = await handler(windowEvent, 'persist:maestro-browser-session-sess-1');
		expect(res).toEqual({ ok: false, error: 'disk on fire' });
		// The cache clear never ran: storage clearing failed first.
		expect(mockTabSession.clearCache).not.toHaveBeenCalled();
	});
});

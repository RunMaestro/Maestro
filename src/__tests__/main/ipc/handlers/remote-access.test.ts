/** Who may use the Remote Desktop Access controls: a desktop window, and nothing else. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = await vi.hoisted(async () =>
	(await import('../../../helpers/mockElectron')).createIpcMainHarness()
);
const electron = vi.hoisted(() => ({
	contents: new Map<number, object>(),
	owners: new Map<object, object>(),
}));

vi.mock('electron', () => ({
	ipcMain: ipc.ipcMain,
	webContents: { fromId: (id: number) => electron.contents.get(id) },
	BrowserWindow: { fromWebContents: (sender: object) => electron.owners.get(sender) ?? null },
}));

import { isDesktopOnlyChannel } from '../../../../main/ipc/desktop-only-channels';
import { registerRemoteAccessHandlers } from '../../../../main/ipc/handlers/remote-access';
import {
	REMOTE_ACCESS_ACTION_CHANNEL,
	REMOTE_ACCESS_CLOSE_CHANNEL,
	REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS,
	REMOTE_ACCESS_OPEN_CHANNEL,
	REMOTE_ACCESS_VISIBILITY_CHANNEL,
} from '../../../../shared/remoteDesktopAccess';

const server = {
	isActive: vi.fn(() => true),
	openRemoteAccess: vi.fn(async () => 'opened'),
	remoteAccessAction: vi.fn(async () => 'acted'),
	closeRemoteAccess: vi.fn(),
};

function sender(type = 'window') {
	const contents = { id: electron.contents.size + 1, getType: () => type, mainFrame: {} };
	const window = {};
	electron.contents.set(contents.id, contents);
	electron.owners.set(contents, window);
	return { event: { sender: contents, senderFrame: contents.mainFrame }, contents, window };
}
const call = (channel: string, event: unknown, ...args: unknown[]) =>
	ipc.handlers.get(channel)!(event, ...args);

describe('Remote Desktop Access handlers', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		server.isActive.mockReturnValue(true);
		electron.contents.clear();
		electron.owners.clear();
		registerRemoteAccessHandlers(() => server as never);
	});

	it('keeps every channel off the web bridge', () => {
		for (const channel of REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS) {
			expect(isDesktopOnlyChannel(channel), channel).toBe(true);
		}
	});
	it('registers a handler for every invoke channel (the visibility channel is a push)', () => {
		for (const channel of REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS) {
			if (channel === REMOTE_ACCESS_VISIBILITY_CHANNEL) continue;
			expect(ipc.handlers.has(channel), channel).toBe(true);
		}
	});

	it('acts for the window the call came from', async () => {
		const { event, window } = sender();
		await expect(call(REMOTE_ACCESS_OPEN_CHANNEL, event)).resolves.toBe('opened');
		await expect(
			call(REMOTE_ACCESS_ACTION_CHANNEL, event, 'approve', { id: 'request' })
		).resolves.toBe('acted');
		await call(REMOTE_ACCESS_CLOSE_CHANNEL, event);
		expect(server.openRemoteAccess).toHaveBeenCalledWith(window);
		expect(server.remoteAccessAction).toHaveBeenCalledWith(window, 'approve', { id: 'request' });
		expect(server.closeRemoteAccess).toHaveBeenCalledWith(window);
	});

	it.each([
		['the bridge, which has no sender', () => ({})],
		['an embedded page', () => sender('webview').event],
		['a frame inside the window', () => ({ ...sender().event, senderFrame: {} })],
		[
			'an object that only looks like a window',
			() => {
				const { event, contents } = sender();
				return { ...event, sender: { ...contents } };
			},
		],
	])('refuses %s', async (_name, makeEvent) => {
		const event = makeEvent();
		for (const channel of REMOTE_ACCESS_DESKTOP_ONLY_CHANNELS) {
			if (channel === REMOTE_ACCESS_VISIBILITY_CHANNEL) continue;
			await expect(call(channel, event, 'state')).rejects.toThrow('only in the desktop app');
		}
		expect(server.openRemoteAccess).not.toHaveBeenCalled();
		expect(server.remoteAccessAction).not.toHaveBeenCalled();
		expect(server.closeRemoteAccess).not.toHaveBeenCalled();
	});

	it('says so when the server is not running', async () => {
		server.isActive.mockReturnValue(false);
		await expect(call(REMOTE_ACCESS_OPEN_CHANNEL, sender().event)).rejects.toThrow('not running');
	});
});

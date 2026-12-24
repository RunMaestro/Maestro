/**
 * @file hostPathMessages.test.ts
 * @description WS messages that name a host path follow the bridge's path guard, so a browser
 * cannot open through one of them a file the `fs:` channels refuse.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';

vi.mock('electron', () => ({
	app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0' },
	ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import {
	WebSocketMessageHandler,
	type MessageHandlerCallbacks,
	type WebClient,
	type WebClientMessage,
} from '../../../../main/web-server/handlers/messageHandlers';
import { setBridgeGuardContextProvider } from '../../../../main/web-server/handlers/bridgePathGuard';

const userData = path.join(os.tmpdir(), 'maestro-host-path-messages');
const openFileTab = vi.fn(async () => true);
let handler: WebSocketMessageHandler;

function clientOf(fields: Partial<WebClient> = {}) {
	const send = vi.fn();
	const client = {
		id: 'c1',
		connectedAt: 0,
		socket: { readyState: 1, bufferedAmount: 0, send },
		...fields,
	} as unknown as WebClient;
	const frames = () => send.mock.calls.map(([frame]) => JSON.parse(String(frame)));
	return { client, frames };
}

beforeEach(() => {
	openFileTab.mockClear();
	setBridgeGuardContextProvider(() => ({
		userDataDir: userData,
		encoreFeatures: {},
		platform: process.platform,
	}));
	handler = new WebSocketMessageHandler();
	handler.setCallbacks({
		openFileTab,
		getSessions: () => [{ id: 'a', cwd: path.join(userData, 'project') }],
	} as unknown as Partial<MessageHandlerCallbacks>);
});
afterEach(() => setBridgeGuardContextProvider(null));

const store = path.join(userData, 'web-users.json');

describe('messages that name a host path', () => {
	it.each([
		{ type: 'sqlite_read_summary', path: path.join(userData, 'Cookies') },
		{ type: 'stats_export', range: 'all', format: 'json', path: store },
		{ type: 'support_package_create', outputDir: path.join(userData, 'computer-history') },
		{ type: 'profiling_stop', outputPath: store },
	])('refuses $type on a protected store for a browser', async (message) => {
		const { client, frames } = clientOf();
		handler.handleMessage(client, { ...message, requestId: 'r1' } as WebClientMessage);
		expect(frames()).toEqual([
			expect.objectContaining({
				type: 'error',
				requestId: 'r1',
				message: expect.stringMatching(/may not touch/),
			}),
		]);
	});

	it.each([store, '../web-users.json'])('refuses a browser a file tab on %s', (filePath) => {
		const { client, frames } = clientOf();
		handler.handleMessage(client, {
			type: 'open_file_tab',
			sessionId: 'a',
			filePath,
			requestId: 'r1',
		} as WebClientMessage);
		expect(frames()).toEqual([
			expect.objectContaining({
				type: 'open_file_tab_result',
				success: false,
				error: expect.stringMatching(/may not touch/),
			}),
		]);
		expect(openFileTab).not.toHaveBeenCalled();
	});

	it('still opens an ordinary file for a browser, and any file for the CLI', async () => {
		const message = { type: 'open_file_tab', sessionId: 'a' };
		const ordinary = path.join(userData, 'notes.md');
		handler.handleMessage(clientOf().client, {
			...message,
			filePath: ordinary,
		} as WebClientMessage);
		handler.handleMessage(clientOf({ cli: true }).client, {
			...message,
			filePath: store,
		} as WebClientMessage);
		await vi.waitFor(() => expect(openFileTab).toHaveBeenCalledTimes(2), { interval: 5 });
	});
});

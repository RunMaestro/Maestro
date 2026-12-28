/**
 * #2462: with Live Mode off, a typed socket is pushed the tabs and the queue of its agent. Runs the
 * two broadcasters over a REAL WebSocket against a REAL loopback `WebServer`.
 *
 * Run with: npm run test:integration
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';

const isolated = vi.hoisted(() => ({ directory: '' }));
vi.mock('electron', () => ({
	ipcMain: { once: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
	app: { getVersion: () => '0.0.0-test', getPath: () => isolated.directory },
	BrowserWindow: class {},
}));
vi.mock('../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { WebServer } from '../../main/web-server/WebServer';
import { WebUserStore, setWebUserStoreForTests } from '../../main/web-server/auth/web-user-store';
import { broadcastDesktopQueueChanges } from '../../main/web-server/queue-change-broadcast';
import { broadcastStoredTabChanges } from '../../main/web-server/stored-tab-broadcast';

const agent = (tabName: string, queue: string[] = []) => ({
	id: 'agent-1',
	activeTabId: 'tab-1',
	aiTabs: [{ id: 'tab-1', name: tabName }],
	executionQueue: queue.map((id) => ({
		id,
		timestamp: 1,
		tabId: 'tab-1',
		type: 'message' as const,
		text: id,
		images: ['maestro-image://not-for-a-phone'],
	})),
});

let server: WebServer;
let socket: WebSocket;
let frames: Array<Record<string, unknown>>;
let stored = agent('Old');

const nextFrame = (type: string) =>
	vi.waitFor(() => {
		const frame = frames.find((candidate) => candidate.type === type);
		expect(frame).toBeDefined();
		return frame!;
	});

beforeEach(async () => {
	isolated.directory = mkdtempSync(path.join(os.tmpdir(), 'maestro-typed-pushes-'));
	vi.stubEnv('MAESTRO_USER_DATA', isolated.directory);
	setWebUserStoreForTests(new WebUserStore(path.join(isolated.directory, 'web-users.json')));
	stored = agent('Old');
	server = new WebServer(0);
	server.registerCallbacks({ getSessions: () => [stored] as never });
	const { port, token } = await server.start();
	frames = [];
	socket = new WebSocket(`ws://localhost:${port}/${token}/ws?sessionId=agent-1`);
	socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
	await nextFrame('connected');
});

afterEach(async () => {
	socket.terminate();
	await server.stop();
	setWebUserStoreForTests(null);
	vi.unstubAllEnvs();
	rmSync(isolated.directory, { recursive: true, force: true });
});

it('pushes a tab rename and a queued message with Live Mode off', async () => {
	expect(server.isLanAccessible()).toBe(false);
	const before = stored;
	stored = agent('New', ['q1']);
	broadcastStoredTabChanges(server, [before], [stored]);
	broadcastDesktopQueueChanges(server, [before], [stored]);

	expect(await nextFrame('tabs_changed')).toMatchObject({
		sessionId: 'agent-1',
		activeTabId: 'tab-1',
		aiTabs: [{ id: 'tab-1', name: 'New' }],
	});
	const queue = await nextFrame('queue_changed');
	expect(queue).toMatchObject({ sessionId: 'agent-1', items: [{ id: 'q1', text: 'q1' }] });
	expect(JSON.stringify(queue)).not.toContain('maestro-image');
});

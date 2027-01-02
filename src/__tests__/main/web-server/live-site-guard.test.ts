/**
 * The live-site proxy gives each request the origin its target expects, so the web
 * server must refuse a proxied request itself, whichever port it came in by.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { LIVE_SITE_HEADER } from '../../../main/live-site/rewrite';
import { WebServer } from '../../../main/web-server/WebServer';

vi.mock('electron', () => ({
	app: { getPath: () => '/nonexistent', getVersion: () => '0.0.0-test' },
}));
vi.mock('../../../main/web-server/handlers/bridgeHandlers', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/web-server/handlers/bridgeHandlers')>()),
	installWebContentsBridgeHook: vi.fn(),
}));

let server: WebServer;
let url: string;
beforeEach(async () => {
	server = new WebServer(0);
	url = (await server.start()).url;
});
afterEach(() => server.stop());

it('answers no request that came through a live site, token or not', async () => {
	const ask = (headers: Record<string, string>) =>
		fetch(`${url}/api/sessions`, { headers, redirect: 'manual' });
	expect((await ask({})).status).toBe(200);
	expect((await ask({ [LIVE_SITE_HEADER]: '1' })).status).toBe(302);
});

it('opens no WebSocket for one', async () => {
	const socket = new WebSocket(`${url.replace('http', 'ws')}/ws`, {
		headers: { [LIVE_SITE_HEADER]: '1' },
		origin: new URL(url).origin,
	});
	const outcome = await new Promise((resolve) => {
		socket.once('open', () => resolve('open'));
		socket.once('error', () => resolve('refused'));
	});
	expect(outcome).toBe('refused');
});

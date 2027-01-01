/**
 * The live-site proxy against a real dev server on loopback. These are the rules
 * that keep a dev page away from Maestro, and strangers away from the dev page.
 */

import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGunzip, gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveSites, PUBLIC_IDLE_MS, type LiveSiteOpenOptions } from '../../../main/live-site';
import { PublicAddressError } from '../../../main/live-site/public-address';
import type { LiveSiteOpenResult } from '../../../shared/liveSite';

type Opened = Extract<LiveSiteOpenResult, { ok: true }>;

const PAGE_ORIGIN = 'http://127.0.0.1:59999';
let devServer: Server;
let devPort: number;
let seen: IncomingMessage[];
let sites: LiveSites;
let ownPorts: number[];
let isRunning: boolean;
const openPublicAddress = vi.fn();

beforeEach(async () => {
	seen = [];
	ownPorts = [];
	isRunning = true;
	openPublicAddress.mockReset();
	devServer = createServer((request, response) => {
		seen.push(request);
		if (request.url === '/away')
			return response.writeHead(302, { location: 'https://login.example.com/' }).end();
		response.writeHead(200, { 'content-type': 'text/html' });
		response.end(`<html><head></head><a href="http://localhost:${devPort}/b">b</a></html>`);
	});
	devServer.on('upgrade', (request, socket) => {
		seen.push(request);
		socket.write(
			'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n'
		);
		socket.pipe(socket);
		socket.on('error', () => socket.destroy());
	});
	await new Promise<void>((resolve) => devServer.listen(0, '127.0.0.1', resolve));
	devPort = (devServer.address() as AddressInfo).port;
	sites = new LiveSites({
		bindAddress: () => '127.0.0.1',
		https: () => null,
		ownPorts: () => ownPorts,
		isRunning: () => isRunning,
		openPublicAddress,
	});
});

afterEach(async () => {
	await sites.stop();
	devServer.closeAllConnections();
	await new Promise((resolve) => devServer.close(resolve));
});

const open = (options: Partial<LiveSiteOpenOptions> = {}) =>
	sites.open({
		clientId: 'client-1',
		tabId: 'tab-1',
		isAuthorized: () => true,
		url: `http://localhost:${devPort}/start`,
		pageOrigin: PAGE_ORIGIN,
		...options,
	});

const get = (url: string, headers: Record<string, string> = {}) =>
	fetch(url, { headers, redirect: 'manual' });

/** Open a view and go in, as the iframe does. */
async function enter(options: Partial<LiveSiteOpenOptions> = {}) {
	const site = (await open(options)) as Opened;
	const response = await get(site.frameUrl);
	return {
		site,
		location: response.headers.get('location'),
		cookie: response.headers.get('set-cookie')!.split(';')[0],
		setCookie: response.headers.get('set-cookie')!,
	};
}

function upgrade(origin: string, headers: Record<string, string>, frameOrigin: string) {
	return new Promise<{ status: number; closed?: Promise<void> }>((resolve, reject) => {
		const request = httpRequest(`${frameOrigin}/hmr`, {
			headers: { ...headers, origin, connection: 'Upgrade', upgrade: 'websocket' },
		});
		request.once('upgrade', (_response, socket) =>
			resolve({
				status: 101,
				closed: new Promise((done) => socket.once('close', () => done())),
			})
		);
		request.once('response', (response) => {
			response.resume();
			resolve({ status: response.statusCode! });
		});
		request.once('error', reject);
		request.end();
	});
}

describe('which sites open', () => {
	it('refuses an address that is not on this computer', async () => {
		expect(await open({ url: 'http://192.0.2.1:5173/' })).toEqual({
			ok: false,
			reason: 'not-local',
		});
	});

	it("refuses Maestro's own port", async () => {
		ownPorts = [devPort];
		expect(await open()).toEqual({ ok: false, reason: 'maestro' });
	});

	it('refuses the port of another live view', async () => {
		const { site } = await enter();
		expect(await open({ url: `${site.frameOrigin}/` })).toEqual({ ok: false, reason: 'maestro' });
	});

	it('refuses an HTTPS page it has no certificate for, such as one behind a tunnel', async () => {
		expect(await open({ pageOrigin: 'https://tunnel.example.com' })).toEqual({
			ok: false,
			reason: 'separate-address',
		});
	});

	it('says when nothing listens', async () => {
		ownPorts = [];
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
		const { port } = closed.address() as AddressInfo;
		await new Promise((resolve) => closed.close(resolve));
		expect(await open({ url: `http://127.0.0.1:${port}/` })).toEqual({
			ok: false,
			reason: 'not-running',
		});
	});
});

describe('who gets in', () => {
	it('serves the page, rewritten, to the browser that opened it', async () => {
		const { site, cookie, setCookie, location } = await enter();
		expect(location).toBe(`${site.frameOrigin}/start`);
		expect(setCookie).toMatch(/HttpOnly; SameSite=Strict/);
		const response = await get(`${site.frameOrigin}/start`, { cookie, accept: 'text/html' });
		expect((await response.text()).replace(/ nonce="\w{32}"/, '')).toBe(
			`<html><head><script src="/__maestro_live__/page.js"></script></head><a href="${site.frameOrigin}/b">b</a></html>`
		);
		expect(response.headers.get('content-security-policy')).toBe(`frame-ancestors ${PAGE_ORIGIN}`);
		expect(seen[0].headers.host).toBe(`localhost:${devPort}`);
		expect(seen[0].headers.cookie).toBeUndefined();
	});

	it('refuses everybody else, and never asks the dev server', async () => {
		const { site } = await enter();
		expect((await get(`${site.frameOrigin}/start`)).status).toBe(403);
		expect((await get(`${site.frameOrigin}/start`, { cookie: 'maestro_live_1=x' })).status).toBe(
			403
		);
		expect((await get(`${site.frameOrigin}/__maestro_live__/page.js`)).status).toBe(403);
		expect(seen).toHaveLength(0);
	});

	it("knows Maestro's own HTTPS address on the default port, which a URL leaves out", async () => {
		const onDefaultPort = new LiveSites({
			bindAddress: () => '127.0.0.1',
			https: () => ({ port: 443, tls: {} as never }),
			ownPorts: () => [],
			isRunning: () => true,
			openPublicAddress,
		});
		// Past the address check, it finds that nothing runs on port 1. A tunnel has port 443 too.
		for (const [overHttps, reason] of [
			[true, 'not-running'],
			[false, 'separate-address'],
		] as const)
			expect(
				await onDefaultPort.open({
					clientId: 'client-1',
					tabId: 'tab-1',
					isAuthorized: () => true,
					url: 'http://127.0.0.1:1/',
					pageOrigin: 'https://host.example',
					overHttps,
				})
			).toEqual({ ok: false, reason });
	});

	it('takes a ticket once', async () => {
		const { site } = await enter();
		expect((await get(site.frameUrl)).status).toBe(403);
	});

	it('answers the reachability check to the Maestro page alone', async () => {
		const site = (await open()) as Opened;
		const response = await get(site.probeUrl);
		expect(response.status).toBe(204);
		expect(response.headers.get('access-control-allow-origin')).toBe(PAGE_ORIGIN);
	});

	it('does not open another site through the path', async () => {
		const locationOf = async (options: Partial<LiveSiteOpenOptions>) => {
			const { site, location } = await enter(options);
			return location!.replace(site.frameOrigin, '');
		};
		expect(await locationOf({ path: '//evil.example/x' })).toBe('/start');
		expect(await locationOf({ path: 'https://evil.example/x' })).toBe('/start');
		expect(await locationOf({ path: '/b?c#d' })).toBe('/b?c#d');
		// Two slashes in the tab's own address stay a path on the live site.
		expect(await locationOf({ url: `http://localhost:${devPort}//evil.example/x` })).toBe(
			'//evil.example/x'
		);
	});

	it('refuses a request another page makes, although the cookie comes along', async () => {
		const { site, cookie } = await enter();
		const other = await get(`${site.frameOrigin}/start`, { cookie, origin: PAGE_ORIGIN });
		expect(other.status).toBe(403);
		for (const headers of [
			{ 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'script' },
			{ referer: `${PAGE_ORIGIN}/other` },
			{ referer: `${PAGE_ORIGIN}/other`, accept: 'text/html' },
		])
			expect((await get(`${site.frameOrigin}/app.js`, { cookie, ...headers })).status).toBe(403);
		expect((await upgrade(PAGE_ORIGIN, { cookie }, site.frameOrigin)).status).toBe(403);
		expect(seen).toHaveLength(0);
	});
});

describe('when access ends', () => {
	it('stops at once when the login is revoked', async () => {
		let authorized = true;
		const { site, cookie } = await enter({ isAuthorized: () => authorized });
		expect((await get(`${site.frameOrigin}/`, { cookie })).status).toBe(200);
		authorized = false;
		expect((await get(`${site.frameOrigin}/`, { cookie })).status).toBe(403);
	});

	it('ends open sockets and stops listening when the client disconnects', async () => {
		const { site, cookie } = await enter();
		const socket = await upgrade(site.frameOrigin, { cookie }, site.frameOrigin);
		expect(socket.status).toBe(101);
		await sites.closeClient('client-1');
		await socket.closed;
		await expect(get(`${site.frameOrigin}/`, { cookie })).rejects.toThrow();
	});

	it('keeps the view of another client', async () => {
		const first = await enter();
		const second = await enter({ clientId: 'client-2' });
		await sites.closeClient('client-1');
		expect((await get(`${first.site.frameOrigin}/`, { cookie: first.cookie })).status).toBe(403);
		expect((await get(`${second.site.frameOrigin}/`, { cookie: second.cookie })).status).toBe(200);
	});

	it('keeps one window open when another that started with it closes', async () => {
		// Neither had a cookie yet, so the browser ends up with both.
		const first = await enter();
		const second = await enter({ clientId: 'client-2' });
		const cookie = `${first.cookie}; ${second.cookie}`;
		const { frameOrigin } = second.site;
		const socket = await upgrade(frameOrigin, { cookie }, frameOrigin);
		let isClosed = false;
		void socket.closed!.then(() => (isClosed = true));
		await sites.closeClient('client-1');
		expect((await get(`${frameOrigin}/`, { cookie })).status).toBe(200);
		expect(isClosed).toBe(false);
		await sites.closeClient('client-2');
		await socket.closed;
	});

	it("does not let a revoked client in through another client's view", async () => {
		const first = await enter();
		const second = await enter({ clientId: 'client-2' });
		// One browser can hold both, for example when a page planted one of them.
		const both = `${first.cookie}; ${second.cookie}`;
		expect((await get(`${first.site.frameOrigin}/`, { cookie: both })).status).toBe(200);
		await sites.closeClient('client-1');
		expect((await get(`${first.site.frameOrigin}/`, { cookie: first.cookie })).status).toBe(403);
	});

	it('adds no view for a client that left while its site was opening', async () => {
		const opening = open();
		await sites.closeClient('client-1');
		await expect(opening).rejects.toThrow('disconnected');
	});

	it('does not close a view for a client that does not own it', async () => {
		const { site, cookie } = await enter();
		await sites.close('client-2', site.id);
		expect((await get(`${site.frameOrigin}/`, { cookie })).status).toBe(200);
	});

	it('gives a site its old port back, which its storage belongs to', async () => {
		const { site } = await enter();
		await sites.closeClient('client-1');
		expect(((await open()) as Opened).frameOrigin).toBe(site.frameOrigin);
	});
});

it('answers 502 for a status no browser may be sent, and keeps running', async () => {
	const { createServer: createTcpServer } = await import('node:net');
	const broken = createTcpServer((socket) => {
		socket.on('error', () => socket.destroy());
		socket.once('data', () => socket.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n'));
	});
	await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', resolve));
	const { port } = broken.address() as AddressInfo;
	const { site, cookie } = await enter({ url: `http://127.0.0.1:${port}/` });
	expect((await get(`${site.frameOrigin}/`, { cookie })).status).toBe(502);
	await new Promise((resolve) => broken.close(resolve));
});

it('hands a redirect to another site to the stream', async () => {
	const { site, cookie } = await enter();
	const response = await get(`${site.frameOrigin}/away`, { cookie, accept: 'text/html' });
	expect(response.status).toBe(200);
	expect(await response.text()).toContain('"url":"https://login.example.com/"');
});

describe('a public address', () => {
	const PUBLIC_PAGE = 'https://maestro.example.com';
	const HOST = 'site.example.net';
	/** What the tunnel does: pass the request on with the public name as its host. */
	const through = (url: string, headers: Record<string, string> = {}) =>
		new Promise<IncomingMessage & { text: string; body: Buffer }>((resolve, reject) => {
			const { pathname, search } = new URL(url);
			const port = openPublicAddress.mock.calls.at(-1)![0];
			httpRequest({
				port,
				host: '127.0.0.1',
				path: pathname + search,
				headers: { host: HOST, ...headers },
			})
				.once('response', async (response) => {
					const body = Buffer.concat(await response.toArray());
					resolve(Object.assign(response, { body, text: body.toString() }));
				})
				.once('error', reject)
				.end();
		});
	const choose = (options: Partial<LiveSiteOpenOptions> = {}) =>
		open({
			pageOrigin: PUBLIC_PAGE,
			publicAddressFor: `http://localhost:${devPort}`,
			...options,
		});
	const stopAddress = vi.fn();
	const publish = (ready: Promise<string> = Promise.resolve(`https://${HOST}`)) =>
		openPublicAddress.mockReturnValue({ ready, stop: stopAddress });
	/** The browser asks again until the address is ready. */
	async function opened(options?: Partial<LiveSiteOpenOptions>) {
		let result = await choose(options);
		while (!result.ok && result.reason === 'starting') result = await choose(options);
		return result as Opened;
	}
	beforeEach(() => {
		stopAddress.mockReset();
		publish();
	});

	it('opens for the site the user chose, and for no other', async () => {
		for (const publicAddressFor of [undefined, 'http://localhost:1'])
			expect(await choose({ publicAddressFor })).toEqual({ ok: false, reason: 'separate-address' });
		await expect(choose({ isAuthorized: () => false })).rejects.toThrow('disconnected');
		expect(openPublicAddress).not.toHaveBeenCalled();
		expect(await opened()).toMatchObject({ isPublic: true, frameOrigin: `https://${HOST}` });
		expect(openPublicAddress).toHaveBeenCalledTimes(1);
	});

	it('gives a stranger nothing of the dev site', async () => {
		const site = await opened();
		for (const path of [
			'/',
			'/src/main.js',
			'/__maestro_live__/page.js',
			'/__maestro_live__/start',
		])
			expect(await through(site.frameOrigin + path)).toMatchObject({ statusCode: 403 });
		const blocked = await through(`${site.frameOrigin}/__maestro_live__/ready?view=${site.id}`);
		expect(blocked.statusCode).toBe(403);
		expect(blocked.text).toContain('"type":"blocked"');
		expect(blocked.text).not.toContain(String(devPort));
		expect(seen).toHaveLength(0);
	});

	it('lets the browser in with a partitioned cookie, once it has shown that it kept it', async () => {
		const site = await opened();
		const start = await through(site.frameUrl);
		const [setCookie] = start.headers['set-cookie']!;
		expect(setCookie).toMatch(/; HttpOnly; SameSite=None; Secure; Partitioned$/);
		const cookie = setCookie.split(';')[0];
		const ready = await through(start.headers.location!, { cookie });
		expect(ready.headers.location).toBe(`https://${HOST}/start`);
		const page = await through(ready.headers.location!, {
			cookie,
			'cf-connecting-ip': '192.0.2.1',
			'x-forwarded-proto': 'https',
		});
		expect(page.statusCode).toBe(200);
		expect(page.headers['cache-control']).toBe('private, no-cache');
		expect(page.headers['cdn-cache-control']).toBe('no-store');
		expect(seen[0].headers).not.toHaveProperty('cf-connecting-ip');
		expect(seen[0].headers).not.toHaveProperty('x-forwarded-proto');
		expect((await through(site.frameUrl)).statusCode).toBe(403);
	});

	it('sends text compressed, because the way to Cloudflare is an upload', async () => {
		const site = await opened();
		const [setCookie] = (await through(site.frameUrl)).headers['set-cookie']!;
		const page = await through(`${site.frameOrigin}/`, {
			cookie: setCookie.split(';')[0],
			'accept-encoding': 'gzip',
		});
		expect(page.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'Accept-Encoding' });
		expect(page.headers).not.toHaveProperty('content-length');
		expect(gunzipSync(page.body).toString()).toContain(`<a href="https://${HOST}/b">`);
	});

	it('passes on each part of a JSON stream when it comes', async () => {
		devServer.removeAllListeners('request').on('request', (_request, response) => {
			response.writeHead(200, { 'content-type': 'application/json-seq' });
			response.write('{"ready":true}');
		});
		const site = await opened();
		const [setCookie] = (await through(site.frameUrl)).headers['set-cookie']!;
		const headers = { host: HOST, cookie: setCookie.split(';')[0], 'accept-encoding': 'gzip' };
		const port = openPublicAddress.mock.calls.at(-1)![0];
		const part = await new Promise((resolve, reject) => {
			const request = httpRequest({ port, host: '127.0.0.1', headers }, (response) =>
				response.pipe(createGunzip()).once('data', (data) => {
					resolve(String(data));
					request.destroy();
				})
			);
			request.once('error', reject).end();
		});
		expect(part).toBe('{"ready":true}');
	});

	it('outlives a view that may come back, and answers nobody meanwhile', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const site = await opened();
			const cookie = (await through(site.frameUrl)).headers['set-cookie']![0].split(';')[0];
			await sites.closeClient('client-1');
			expect((await through(`${site.frameOrigin}/`, { cookie })).statusCode).toBe(403);
			expect(await choose()).toMatchObject({ ok: true, frameOrigin: site.frameOrigin });
			vi.advanceTimersByTime(PUBLIC_IDLE_MS);
			expect(stopAddress).not.toHaveBeenCalled();
			await sites.closeClient('client-1');
			vi.advanceTimersByTime(PUBLIC_IDLE_MS);
			expect(stopAddress).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('ends at once when the user is done, with the last view', async () => {
		const first = await opened();
		const second = (await choose()) as Opened;
		await sites.close('client-1', first.id, { endAddress: true });
		expect(stopAddress).not.toHaveBeenCalled();
		await sites.close('client-1', second.id, { endAddress: true });
		expect(stopAddress).toHaveBeenCalledTimes(1);
	});

	it('ends when nobody waits for it any more', async () => {
		publish(new Promise(() => {}));
		const first = (await choose()) as { id: string };
		const second = (await choose({ clientId: 'client-2' })) as { id: string };
		const otherTab = (await choose({ tabId: 'tab-2' })) as { id: string };
		expect(otherTab.id).not.toBe(first.id);
		expect(await choose()).toEqual(first);
		await sites.close('client-2', first.id, { endAddress: true });
		await sites.close('client-1', first.id, { endAddress: true });
		await sites.close('client-1', otherTab.id, { endAddress: true });
		expect(stopAddress).not.toHaveBeenCalled();
		await sites.close('client-2', second.id, { endAddress: true });
		expect(stopAddress).toHaveBeenCalledTimes(1);
	});

	it('ends with the web server, also while it starts', async () => {
		publish(new Promise(() => {}));
		expect(await choose()).toMatchObject({ ok: false, reason: 'starting' });
		await sites.stop();
		expect(stopAddress).toHaveBeenCalledTimes(1);
	});

	it('does not open while the web server stops', async () => {
		isRunning = false;
		await expect(choose()).rejects.toThrow('stopping');
		expect(openPublicAddress).not.toHaveBeenCalled();
	});

	it('says why there is none, and tries again the next time', async () => {
		openPublicAddress.mockImplementationOnce(() => ({
			ready: Promise.reject(new PublicAddressError('address-timeout', 'late')),
			stop: stopAddress,
		}));
		expect(await opened()).toEqual({ ok: false, reason: 'address-timeout' });
		publish();
		expect(await opened()).toMatchObject({ ok: true });
	});

	it('opens a new one after the old one is lost', async () => {
		await opened();
		openPublicAddress.mock.calls[0][1]();
		expect(await opened()).toMatchObject({ ok: true });
		expect(openPublicAddress).toHaveBeenCalledTimes(2);
	});
});

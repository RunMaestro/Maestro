/**
 * Every request without a token gets the same redirect to the website.
 *
 * Runs against a listening WebServer, not `inject()`: headers such as Date and
 * Connection, malformed HTTP, and WebSocket upgrades only exist on a real socket,
 * and the whole answer is compared, so nothing from the request can slip into it.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { tmpdir } from 'os';
import { WebServer } from '../../../main/web-server/WebServer';
import { DISCOVERY_PATH } from '../../../main/lite/discovery/types';
import { PairingHost } from '../../../main/lite/pairing/host';
import { HostPairingWindow } from '../../../main/lite/pairing/host-window';
import { PairedDevices } from '../../../main/lite/pairing/paired-devices';
import { CONNECT_PATH, PAIR_PATH } from '../../../main/lite/pairing/protocol';
import { TUNNEL_PROBE_PATH } from '../../../main/tunnel-health';
import { isUnderPathPrefix, pathOfUrl } from '../../../main/web-server/tokenless';

vi.mock('electron', () => ({
	app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test' },
}));
vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

describe('requests without a token', () => {
	let server: WebServer;
	let port: number;

	beforeAll(async () => {
		server = new WebServer(0);
		await (server as any).setupMiddleware();
		(server as any).setupRoutes();
		await server.getServer().listen({ port: 0, host: '127.0.0.1' });
		port = (server.getServer().server.address() as net.AddressInfo).port;
	});

	afterAll(async () => {
		await server.getServer().close();
	});

	/** Send raw HTTP and return the whole answer, with the clock taken out. */
	function exchange(request: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
			let answer = '';
			socket.setTimeout(5000, () => socket.destroy(new Error(`no answer to ${request}`)));
			socket.on('data', (chunk) => (answer += chunk.toString()));
			socket.on('error', reject);
			socket.on('close', () => resolve(answer.replace(/^Date: .*$/im, 'Date: -')));
		});
	}

	function send(method: string, path: string, headers: string[] = [], body = ''): Promise<string> {
		const lines = [`${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: close'];
		if (body) lines.push(`Content-Length: ${body.length}`);
		return exchange([...lines, ...headers, '', body].join('\r\n'));
	}

	const REDIRECT = [
		'HTTP/1.1 302 Found',
		'referrer-policy: no-referrer',
		'cache-control: no-store',
		'location: https://runmaestro.ai',
		'content-length: 0',
		'Date: -',
		'Connection: close',
		'',
		'',
	].join('\r\n');

	it.each([
		'/',
		'/health',
		'/og.png',
		'/00000000-0000-4000-8000-000000000000',
		'/00000000-0000-4000-8000-000000000000/api/sessions',
		'/some/deeper/path?with=query',
		'/%zz',
		`/${'a'.repeat(9000)}`,
	])('answers GET %s with the redirect', async (path) => {
		expect(await send('GET', path)).toBe(REDIRECT);
	});

	it('answers HEAD the same way for every path', async () => {
		// Node leaves Content-Length off a HEAD answer; nothing else may differ.
		const head = REDIRECT.replace('content-length: 0\r\n', '');
		expect(await send('HEAD', '/')).toBe(head);
		expect(await send('HEAD', '/health')).toBe(head);
		expect(await send('HEAD', '/og.png')).toBe(head);
	});

	it.each(['POST', 'PUT', 'DELETE', 'OPTIONS', 'PROPFIND'])(
		'answers %s with the redirect',
		async (method) => {
			expect(await send(method, '/health')).toBe(REDIRECT);
		}
	);

	it('answers a foreign Origin with the redirect and not the origin refusal', async () => {
		expect(await send('GET', '/', ['Origin: https://evil.example'])).toBe(REDIRECT);
	});

	it('answers a body it would not parse with the redirect', async () => {
		const json = await send('POST', '/x', ['Content-Type: application/json'], '{broken');
		const unknown = await send('POST', '/x', ['Content-Type: application/x-odd'], 'odd');
		expect(json).toBe(REDIRECT);
		expect(unknown).toBe(REDIRECT);
	});

	it('never limits the rate, so no 429 can appear', async () => {
		// In batches: macOS queues at most 128 pending connections (somaxconn) and
		// resets the rest, so 150 at once fails before the server sees them all.
		const answers: string[] = [];
		for (let batch = 0; batch < 3; batch++) {
			answers.push(...(await Promise.all(Array.from({ length: 50 }, () => send('GET', '/')))));
		}
		expect(answers).toHaveLength(150);
		expect(new Set(answers)).toEqual(new Set([REDIRECT]));
	});

	it('refuses a WebSocket upgrade with the redirect', async () => {
		const headers = [
			'Upgrade: websocket',
			'Sec-WebSocket-Version: 13',
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
		];
		const answer = await new Promise<string>((resolve, reject) => {
			const request = ['GET /ws HTTP/1.1', 'Host: h', 'Connection: Upgrade', ...headers, '', ''];
			const socket = net.connect(port, '127.0.0.1', () => socket.write(request.join('\r\n')));
			// The server leaves this socket open, so the first chunk is the answer.
			socket.once('data', (chunk) => {
				resolve(chunk.toString());
				socket.destroy();
			});
			socket.on('error', reject);
		});
		expect(answer).toMatch(/^HTTP\/1\.1 302 /);
		expect(answer).toContain('location: https://runmaestro.ai\r\n');
	});

	it('answers malformed HTTP like a plain Node server', async () => {
		expect(await exchange('NOT HTTP\r\n\r\n')).toBe(
			'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'
		);
	});

	it('still refuses a foreign Origin that does hold the token', async () => {
		const answer = await send('GET', `/${server.getSecurityToken()}/api/theme`, [
			'Origin: https://evil.example',
		]);
		expect(answer).toMatch(/^HTTP\/1\.1 403 /);
	});

	it('answers the tunnel monitor on its own path only', async () => {
		expect(await send('GET', TUNNEL_PROBE_PATH)).toMatch(/^HTTP\/1\.1 204 /);
		expect(await send('GET', `${TUNNEL_PROBE_PATH}x`)).toBe(REDIRECT);
	});
});

describe('remote desktop paths', () => {
	const PUBLISHED = 'host.example.test';
	let server: WebServer;
	let port: number;
	let host: PairingHost;
	let directory: string;

	beforeAll(async () => {
		directory = mkdtempSync(path.join(tmpdir(), 'maestro-remote-desktop-paths-'));
		host = await PairingHost.create(
			'Synthetic host',
			'synthetic-host',
			[`https://${PUBLISHED}`],
			Date.now,
			false,
			new PairedDevices(directory)
		);
		server = new WebServer(0);
		await (server as any).setupMiddleware();
		(server as any).setupRoutes();
		await server.getServer().listen({ port: 0, host: '127.0.0.1' });
		port = (server.getServer().server.address() as net.AddressInfo).port;
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await server.getServer().close();
		rmSync(directory, { recursive: true, force: true });
	});

	const access = (value: PairingHost | undefined) =>
		vi.spyOn(HostPairingWindow.prototype, 'host', 'get').mockReturnValue(value);

	function get(
		requestPath: string,
		headers: Record<string, string> = {},
		method = 'GET'
	): Promise<{ status?: number; location?: string; body: string }> {
		return new Promise((resolve, reject) => {
			const req = http.request(
				{
					port,
					host: '127.0.0.1',
					agent: false,
					path: requestPath,
					method,
					headers: { host: PUBLISHED, ...headers },
				},
				(res) => {
					let body = '';
					res.on('data', (chunk) => (body += chunk));
					res.on('end', () =>
						resolve({ status: res.statusCode, location: res.headers.location, body })
					);
				}
			);
			req.on('error', reject);
			req.end();
		});
	}
	const redirect = { status: 302, location: 'https://runmaestro.ai', body: '' };
	const PATHS = [DISCOVERY_PATH, `${PAIR_PATH}/describe`, CONNECT_PATH, `${CONNECT_PATH}/ws`];

	it.each(PATHS)('redirects %s while access is off', async (requestPath) => {
		access(undefined);
		expect(await get(requestPath)).toEqual(redirect);
	});

	it('redirects a WebSocket upgrade to the paired-device socket while access is off', async () => {
		access(undefined);
		const upgrade = { connection: 'Upgrade', upgrade: 'websocket' };
		expect(await get(`${CONNECT_PATH}/ws`, upgrade)).toEqual(redirect);
	});

	it('answers on the published connection while access is on', async () => {
		access(host);
		const pairing = await get(`${PAIR_PATH}/describe`, {}, 'POST');
		expect(pairing.location).toBeUndefined();
		expect(JSON.parse(pairing.body)).toHaveProperty('error');
		expect((await get(DISCOVERY_PATH)).location).toBeUndefined();
		// Reachable is not admitted: a device still needs its paired credential.
		const connect = await get(CONNECT_PATH);
		expect(connect.status).toBe(403);
		expect(JSON.parse(connect.body).error).toBe('device-pairing-required');
	});

	it.each(PATHS)('redirects %s on any other connection while access is on', async (requestPath) => {
		access(host);
		expect(await get(requestPath, { host: `127.0.0.1:${port}` })).toEqual(redirect);
	});

	it('opens the listed paths only', async () => {
		access(host);
		expect(await get('/.well-known/maestro')).toEqual(redirect);
		expect(await get('/.well-known/maestro/other')).toEqual(redirect);
		expect(await get(`${DISCOVERY_PATH}x`)).toEqual(redirect);
	});

	it('refuses an unpaired WebSocket and closes its socket while access is on', async () => {
		access(host);
		const answer = await new Promise<string>((resolve, reject) => {
			let received = '';
			const socket = net.connect(port, '127.0.0.1', () =>
				socket.write(
					[
						`GET ${CONNECT_PATH}/ws HTTP/1.1`,
						`Host: ${PUBLISHED}`,
						'Connection: Upgrade',
						'Upgrade: websocket',
						'Sec-WebSocket-Version: 13',
						'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
						'',
						'',
					].join('\r\n')
				)
			);
			socket.setTimeout(5000, () => socket.destroy(new Error('the server kept the socket open')));
			socket.on('data', (chunk) => (received += chunk.toString()));
			socket.on('error', reject);
			socket.on('close', () => resolve(received));
		});
		expect(answer).toMatch(/^HTTP\/1\.1 403 /);
	});

	it('closes again as soon as access is turned off', async () => {
		access(host);
		expect((await get(CONNECT_PATH)).status).toBe(403);
		access(undefined);
		expect(await get(CONNECT_PATH)).toEqual(redirect);
	});

	it('tells a paired device to retry, not to go away, during a transport outage', async () => {
		access(undefined);
		vi.spyOn(HostPairingWindow.prototype, 'isTemporarilyUnavailable').mockReturnValue(true);
		const answer = await get(CONNECT_PATH);
		expect(answer.status).toBe(503);
		expect(JSON.parse(answer.body).error).toBe('host-transport-unavailable');
	});
});

describe('path helpers', () => {
	it('drops the query string and the fragment', () => {
		expect(pathOfUrl('/a/b?c=/d#e')).toBe('/a/b');
		expect(pathOfUrl('/a#b?c')).toBe('/a');
		expect(pathOfUrl('')).toBe('');
	});

	it('matches whole segments only', () => {
		expect(isUnderPathPrefix('/tok', '/tok')).toBe(true);
		expect(isUnderPathPrefix('/tok/api', '/tok')).toBe(true);
		expect(isUnderPathPrefix('/token', '/tok')).toBe(false);
	});
});

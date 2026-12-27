/**
 * A visitor without a token must not be able to tell that the server is Maestro.
 *
 * Runs against a listening WebServer, not `inject()`: headers such as Date and
 * Connection, malformed HTTP, and WebSocket upgrades only exist on a real socket,
 * and any difference between two answers is a fingerprint.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import net from 'net';
import { tmpdir } from 'os';
import { WebServer } from '../../../main/web-server/WebServer';
import { TUNNEL_PROBE_PATH } from '../../../main/tunnel-health';
import { isUnderPathPrefix, pathOfUrl } from '../../../main/web-server/undisclosed';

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

	const BARE_404 = [
		'HTTP/1.1 404 Not Found',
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
	])('answers GET %s with the bare 404', async (path) => {
		expect(await send('GET', path)).toBe(BARE_404);
	});

	it('answers HEAD the same way for every path', async () => {
		// Node leaves Content-Length off a HEAD answer; nothing else may differ.
		const bare = BARE_404.replace('content-length: 0\r\n', '');
		expect(await send('HEAD', '/')).toBe(bare);
		expect(await send('HEAD', '/health')).toBe(bare);
		expect(await send('HEAD', '/og.png')).toBe(bare);
	});

	it.each(['POST', 'PUT', 'DELETE', 'OPTIONS', 'PROPFIND'])(
		'answers %s with the bare 404',
		async (method) => {
			expect(await send(method, '/health')).toBe(BARE_404);
		}
	);

	it('answers a foreign Origin with the bare 404 and not the origin refusal', async () => {
		expect(await send('GET', '/', ['Origin: https://evil.example'])).toBe(BARE_404);
	});

	it('answers a body it would not parse with the bare 404', async () => {
		const json = await send('POST', '/x', ['Content-Type: application/json'], '{broken');
		const unknown = await send('POST', '/x', ['Content-Type: application/x-odd'], 'odd');
		expect(json).toBe(BARE_404);
		expect(unknown).toBe(BARE_404);
	});

	it('never limits the rate, so no 429 can appear', async () => {
		// In batches: macOS queues at most 128 pending connections (somaxconn) and
		// resets the rest, so 150 at once fails before the server sees them all.
		const answers: string[] = [];
		for (let batch = 0; batch < 3; batch++) {
			answers.push(...(await Promise.all(Array.from({ length: 50 }, () => send('GET', '/')))));
		}
		expect(answers).toHaveLength(150);
		expect(new Set(answers)).toEqual(new Set([BARE_404]));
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
		expect(await send('GET', `${TUNNEL_PROBE_PATH}x`)).toBe(BARE_404);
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

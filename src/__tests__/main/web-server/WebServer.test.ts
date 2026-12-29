import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import { PassThrough } from 'stream';
import path from 'path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { TUNNEL_PROBE_PATH } from '../../../main/tunnel-health';
import { WebServer } from '../../../main/web-server/WebServer';
import {
	clearSharedCompressedCache,
	getSharedCompressedCacheStats,
} from '../../../main/web-server/asset-compression';
import { registerSessionCallbacks } from '../../../main/web-server/callbacks/sessionCallbacks';
import {
	clearStaticRouteCaches,
	getStaticRouteCacheStats,
} from '../../../main/web-server/routes/staticRoutes';
import { deferStoreWrites } from '../../../main/stores/deferred-writes';
import * as cliActivity from '../../../shared/cli-activity';
import { MEDIA_PATH_PARAM_MAX_LENGTH } from '../../../main/web-server/routes/mediaRoutes';
import {
	WebUserStore,
	setWebUserStoreForTests,
} from '../../../main/web-server/auth/web-user-store';
import { WEB_LOGIN_COOKIE, WEB_LOGIN_WS_CLOSE_CODE } from '../../../shared/webLogin';
import { PairingHost } from '../../../main/lite/pairing/host';
import { PairedDevices } from '../../../main/lite/pairing/paired-devices';
import { HostPairingWindow } from '../../../main/lite/pairing/host-window';
import { ADMISSION_HEADER, CONNECT_PATH } from '../../../main/lite/pairing/protocol';

const isolated = vi.hoisted(() => ({ directory: '' }));
vi.mock('electron', () => ({
	app: { getPath: () => isolated.directory, getVersion: () => '0.0.0-test' },
}));
beforeEach(() => {
	isolated.directory = mkdtempSync(path.join(os.tmpdir(), 'maestro-web-server-'));
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(isolated.directory, { recursive: true, force: true });
});

// Keep Sentry inert; constructing a WebServer should never reach it.

// The LAN address probe touches the real network; pin it. The address watcher
// still needs the module's other exports.
vi.mock('../../../main/utils/networkUtils', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/networkUtils')>()),
	getLocalIpAddress: vi.fn().mockResolvedValue('192.168.1.50'),
}));

// start() installs the IPC-bridge fanout, which needs Electron.
vi.mock('../../../main/web-server/handlers/bridgeHandlers', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/web-server/handlers/bridgeHandlers')>()),
	installWebContentsBridgeHook: vi.fn(),
}));

describe('WebServer PWA asset resolution', () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(os.tmpdir(), 'maestro-web-assets-'));
		vi.spyOn(process, 'cwd').mockReturnValue(tempRoot);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it('resolves PWA assets from the built web-desktop bundle', () => {
		// The web-desktop vite publicDir copies src/web/public/* (manifest.json,
		// service worker, icons/) into dist/web-desktop, so that directory is the
		// PWA asset root. manifest.json is the marker file we probe for.
		const bundleDir = path.join(tempRoot, 'dist', 'web-desktop');
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(path.join(bundleDir, 'manifest.json'), '{"name":"Maestro"}');

		const server = new WebServer(0);

		expect((server as any).webAssetsPath).toBe(bundleDir);
	});

	it('returns null when no built bundle provides PWA assets', () => {
		// Empty cwd, and the source web-desktop dir ships no manifest.json, so no
		// candidate path resolves.
		const server = new WebServer(0);

		expect((server as any).webAssetsPath).toBeNull();
	});
});

describe('WebServer desktop asset caching', () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(os.tmpdir(), 'maestro-web-cache-'));
		vi.spyOn(process, 'cwd').mockReturnValue(tempRoot);
		const assets = path.join(tempRoot, 'dist', 'web-desktop', 'assets');
		mkdirSync(path.join(assets, 'fonts'), { recursive: true });
		writeFileSync(path.join(tempRoot, 'dist', 'web-desktop', 'index.html'), '<html></html>');
		writeFileSync(path.join(assets, 'main-BOEbwE3b.js'), 'export {};');
		writeFileSync(path.join(assets, 'fonts', 'inter-latin-400_700-1.woff2'), 'font');
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	// Revalidating every module on every load is what overflowed a Cloudflare
	// quick tunnel's in-flight request cap when several phone tabs reloaded at
	// once, so the header has to actually reach the wire, on 304s included.
	it('serves hashed bundle files as immutable and leaves the fonts folder revalidating', async () => {
		const server = new WebServer(0);
		await (server as any).setupMiddleware();
		const fastify = server.getServer();
		const token = server.getSecurityToken();

		const hashed = await fastify.inject({
			method: 'GET',
			url: `/${token}/desktop/assets/main-BOEbwE3b.js`,
		});
		expect(hashed.statusCode).toBe(200);
		expect(hashed.headers['cache-control']).toBe('public, max-age=31536000, immutable');

		const revalidated = await fastify.inject({
			method: 'GET',
			url: `/${token}/desktop/assets/main-BOEbwE3b.js`,
			headers: { 'if-none-match': String(hashed.headers.etag) },
		});
		expect(revalidated.statusCode).toBe(304);
		expect(revalidated.headers['cache-control']).toBe('public, max-age=31536000, immutable');

		const font = await fastify.inject({
			method: 'GET',
			url: `/${token}/desktop/assets/fonts/inter-latin-400_700-1.woff2`,
		});
		expect(font.statusCode).toBe(200);
		expect(font.headers['cache-control']).not.toContain('immutable');

		await fastify.close();
	});

	// The headers go on after stat and before the file opens. When the open
	// fails, Chromium caches the error under the one-year immutable header and
	// keeps serving it after the file is back (#2158).
	it.each([
		['EACCES', 500],
		['ENOENT', 500],
	])(
		'never marks an error response immutable when the open fails with %s',
		async (code, status) => {
			const server = new WebServer(0);
			await (server as any).setupMiddleware();
			const fastify = server.getServer();
			const token = server.getSecurityToken();

			vi.spyOn(fs, 'createReadStream').mockImplementation(() => {
				const stream = new PassThrough();
				process.nextTick(() =>
					stream.destroy(Object.assign(new Error(`${code}: open failed`), { code }))
				);
				return stream as unknown as fs.ReadStream;
			});

			const failed = await fastify.inject({
				method: 'GET',
				url: `/${token}/desktop/assets/main-BOEbwE3b.js`,
			});
			expect(failed.statusCode).toBe(status);
			expect(String(failed.headers['cache-control'] ?? '')).not.toContain('immutable');
			expect(String(failed.headers['cache-control'] ?? '')).not.toContain('max-age=31536000');

			await fastify.close();
		}
	);
});

describe('WebServer Fastify configuration', () => {
	it('raises maxParamLength so the media route can match a hex-encoded absolute path', () => {
		// mediaRoutes.test.ts proves the constant is large enough on a Fastify
		// instance of its own; this proves WebServer actually passes it. Without
		// it the router's default cap of 100 404s every real media file before
		// the handler ever runs, and no other test would notice.
		const server = new WebServer(0);

		expect(server.getServer().initialConfig.routerOptions.maxParamLength).toBe(
			MEDIA_PATH_PARAM_MAX_LENGTH
		);
		expect(MEDIA_PATH_PARAM_MAX_LENGTH).toBeGreaterThan(100);
	});
});
describe('independent browser-account and paired-device revocation', () => {
	it('proactively closes idle real sockets through the account watcher and remembered-device verifier', async () => {
		const users = new WebUserStore(path.join(isolated.directory, 'web-users.json'));
		const password = 'synthetic-revocation-test-password';
		await users.createUser({ username: 'operator', password });
		const login = await users.login('operator', password);
		if (!login.ok) throw new Error('Synthetic account did not authenticate');
		setWebUserStoreForTests(users);
		const credential = 'A'.repeat(43) + '.' + 'B'.repeat(43);
		const origin = 'https://host.example.test';
		const devices = new PairedDevices(isolated.directory);
		await devices.add(credential, 'Synthetic laptop', 'synthetic-host', origin);
		// Restore the remembered grant from disk, as a host restart would.
		const host = await PairingHost.create(
			'Synthetic host',
			'synthetic-host',
			[origin],
			Date.now,
			true,
			new PairedDevices(isolated.directory)
		);
		vi.spyOn(HostPairingWindow.prototype, 'host', 'get').mockReturnValue(host);
		const server = new WebServer(0);
		const sockets: WebSocket[] = [];
		try {
			const started = await server.start();
			const address = new URL(started.url).origin;
			const account = new WebSocket(`${address.replace('http:', 'ws:')}/${started.token}/ws`, {
				headers: { cookie: `${WEB_LOGIN_COOKIE}=${login.sessionId}`, origin: address },
			});
			sockets.push(account);
			expect(JSON.parse(String((await once(account, 'message'))[0])).type).toBe('connected');
			const paired = new WebSocket(`${address.replace('http:', 'ws:')}${CONNECT_PATH}/ws`, {
				headers: { host: new URL(origin).host, origin, [ADMISSION_HEADER]: credential },
			});
			sockets.push(paired);
			expect(JSON.parse(String((await once(paired, 'message'))[0])).type).toBe('connected');
			expect(server.getWebClientCount()).toBe(2);
			const accountSend = vi.spyOn(account, 'send');
			const pairedSend = vi.spyOn(paired, 'send');
			const accountClosed = once(account, 'close', { signal: AbortSignal.timeout(5000) });
			await users.logout(login.sessionId);
			expect((await accountClosed)[0]).toBe(WEB_LOGIN_WS_CLOSE_CODE);
			expect(paired.readyState).toBe(WebSocket.OPEN);
			await vi.waitFor(() => expect(server.getWebClientCount()).toBe(1));
			const pairedClosed = once(paired, 'close', { signal: AbortSignal.timeout(5000) });
			await host.devices.revoke(credential.split('.')[0]);
			expect((await pairedClosed)[0]).toBe(4403);
			await vi.waitFor(() => expect(server.getWebClientCount()).toBe(0));
			expect(accountSend).not.toHaveBeenCalled();
			expect(pairedSend).not.toHaveBeenCalled();
		} finally {
			for (const socket of sockets) socket.terminate();
			await server.stop();
			host.dispose();
			await users.flush();
			setWebUserStoreForTests(null);
		}
	});
	it('closes sockets whose session no longer resolves and leaves the rest alone', async () => {
		const listeners: Array<() => void> = [];
		const live = new Set(['sid-live']);
		const fakeStore = {
			onChange: (l: () => void) => {
				listeners.push(l);
				return () => {};
			},
			resolveSession: (sid?: string) =>
				sid && live.has(sid) ? { id: 'u1', username: 'ada', displayName: 'Ada' } : undefined,
		};
		// WebServer is already imported at the top of this file, so the mock has
		// to reach a FRESH module graph.
		vi.resetModules();
		vi.doMock('../../../main/web-server/auth/web-user-store', () => ({
			getWebUserStore: () => fakeStore,
		}));
		const { WebServer: IsolatedWebServer } = await import('../../../main/web-server/WebServer');
		const { WEB_LOGIN_WS_CLOSE_CODE } = await import('../../../shared/webLogin');
		const server = new IsolatedWebServer(0);

		const make = (id: string, sessionId?: string) => ({
			id,
			socket: { close: vi.fn(), readyState: 1, send: vi.fn() },
			connectedAt: Date.now(),
			...(sessionId ? { user: { id: 'u1', username: 'ada', displayName: 'Ada' }, sessionId } : {}),
		});
		const revoked = make('c-revoked', 'sid-reset');
		const kept = make('c-kept', 'sid-live');
		const cli = make('c-cli');
		const device = {
			...make('c-device'),
			user: { id: 'paired-device:abc', username: 'paired-device', displayName: 'Laptop' },
		};
		const clients = (server as any).webClients as Map<string, unknown>;
		clients.set(revoked.id, revoked);
		clients.set(kept.id, kept);
		clients.set(cli.id, cli);
		clients.set(device.id, device);

		(server as any).watchWebUserStore();
		expect(listeners).toHaveLength(1);
		listeners[0]();

		expect(revoked.socket.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		expect(kept.socket.close).not.toHaveBeenCalled();
		expect(cli.socket.close).not.toHaveBeenCalled();
		expect(device.socket.close).not.toHaveBeenCalled();

		vi.doUnmock('../../../main/web-server/auth/web-user-store');
		vi.resetModules();
	});
});

describe('WebServer network exposure', () => {
	// start() with the route and store wiring stubbed out, so only the bind
	// decision is under test.
	async function startStubbed(server: WebServer) {
		const internals = server as any;
		internals.setupMiddleware = vi.fn();
		internals.setupRoutes = vi.fn();
		internals.setupMessageHandlerCallbacks = vi.fn();
		internals.watchWebUserStore = vi.fn();
		internals.startAddressWatcher = vi.fn();
		const listen = vi.spyOn(server.getServer(), 'listen').mockResolvedValue('' as never);
		const result = await server.start();
		return { listen, result, internals };
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('listens on loopback only and advertises 127.0.0.1 by default', async () => {
		const server = new WebServer(0);
		const { listen, result, internals } = await startStubbed(server);

		expect(server.isLanAccessible()).toBe(false);
		expect(listen).toHaveBeenCalledWith({ port: 0, host: '127.0.0.1' });
		expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
		expect(internals.startAddressWatcher).not.toHaveBeenCalled();
	});

	it('listens on every interface and advertises the LAN address when asked for LAN access', async () => {
		const server = new WebServer(0, undefined, { lanAccess: true });
		const { listen, result, internals } = await startStubbed(server);

		expect(server.isLanAccessible()).toBe(true);
		expect(listen).toHaveBeenCalledWith({ port: 0, host: '0.0.0.0' });
		expect(result.url).toMatch(/^http:\/\/192\.168\.1\.50:/);
		expect(internals.startAddressWatcher).toHaveBeenCalled();
	});
	it('keeps the live core HTTP server available when optional pairing initialization fails', async () => {
		const server = new WebServer(0);
		server.setRemoteHostStatusProvider(async () => {
			throw new Error('Pairing status unavailable');
		});
		try {
			const started = await server.start();
			const probe = await fetch(new URL(TUNNEL_PROBE_PATH, started.url));
			expect(probe.status).toBe(204);
			expect((await server.start()).port).toBe(started.port);
		} finally {
			await server.stop();
		}
	});
});

describe('WebServer listening socket errors', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('marks a tab unread through the session config callback', async () => {
		const server = new WebServer(0);
		const updateSessionConfig = vi.fn().mockResolvedValue({ success: true });
		server.registerCallbacks({ updateSessionConfig });

		expect(await server.requestMarkTabUnread('session-1', 'tab-1', false)).toEqual({
			success: true,
		});
		expect(updateSessionConfig).toHaveBeenCalledWith('session-1', {
			tabId: 'tab-1',
			hasUnread: false,
		});
	});

	// A failed accept() (MAESTRO-19C: `accept UNKNOWN` on Windows) is emitted as
	// 'error' on the http server. Fastify removes its own listener once listen()
	// resolves, so without one of ours the emit throws into uncaughtException.
	it('handles an error on the listening socket instead of throwing it', async () => {
		const server = new WebServer(0);
		const internals = server as any;
		internals.setupMiddleware = vi.fn();
		internals.setupRoutes = vi.fn();
		internals.setupMessageHandlerCallbacks = vi.fn();
		internals.watchWebUserStore = vi.fn();
		await server.start();
		const httpServer = server.getServer().server;

		try {
			const acceptError = Object.assign(new Error('accept UNKNOWN'), {
				code: 'UNKNOWN',
				syscall: 'accept',
			});
			expect(() => httpServer.emit('error', acceptError)).not.toThrow();
			expect(httpServer.listening).toBe(true);
		} finally {
			await server.getServer().close();
		}
	});
});

describe('WebServer origin policy', () => {
	let server: WebServer;
	let probe: string;

	beforeEach(async () => {
		server = new WebServer(0);
		// Under the token: anything outside it is redirected before the policy runs.
		probe = `/${server.getSecurityToken()}/probe`;
		await (server as any).setupMiddleware();
		server.getServer().get(probe, async () => 'ok');
		server.getServer().post(probe, async () => 'ok');
	});

	afterEach(async () => {
		await server.getServer().close();
	});

	function request(method: 'GET' | 'POST', headers: Record<string, string>) {
		return server.getServer().inject({
			method,
			url: probe,
			headers,
			...(method === 'POST' ? { payload: '{"command":"echo pwned"}' } : {}),
		});
	}

	it('serves requests with no Origin header (maestro-cli, same-origin GETs)', async () => {
		const res = await request('GET', { host: '127.0.0.1:1234' });
		expect(res.statusCode).toBe(200);
	});

	it('serves requests whose Origin is the host they were sent to', async () => {
		const res = await request('GET', { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234' });
		expect(res.statusCode).toBe(200);
	});

	it('refuses a foreign Origin and sends no CORS grant', async () => {
		const res = await request('GET', { host: '127.0.0.1:1234', origin: 'https://evil.example' });
		expect(res.statusCode).toBe(403);
		expect(res.headers['access-control-allow-origin']).toBeUndefined();
	});

	it('refuses the opaque "null" Origin a sandboxed iframe sends', async () => {
		const res = await request('GET', { host: '127.0.0.1:1234', origin: 'null' });
		expect(res.statusCode).toBe(403);
	});

	it('refuses a cross-origin POST outright instead of only hiding the response', async () => {
		const res = await request('POST', {
			host: '127.0.0.1:1234',
			origin: 'https://evil.example',
			'content-type': 'text/plain',
		});
		expect(res.statusCode).toBe(403);
	});

	it('serves the trusted tunnel origin even when the Host header differs', async () => {
		server.setTrustedOriginsProvider(() => ['https://abc-def.trycloudflare.com']);
		const res = await request('GET', {
			host: '127.0.0.1:1234',
			origin: 'https://abc-def.trycloudflare.com',
		});
		expect(res.statusCode).toBe(200);
	});
});

describe('WebServer.newAITabWithPromptFromMain', () => {
	it('hands hidden and quietCompletion to the callback in their own slots', async () => {
		const newAITabWithPrompt = vi.fn().mockResolvedValue({ success: true });
		const server = new WebServer(0);
		server.registerCallbacks({ newAITabWithPrompt });
		await server.newAITabWithPromptFromMain('agent-1', 'result', {
			hidden: true,
			quietCompletion: true,
		});
		// sessionId, prompt, background, hidden, consultChain, mentionRouting, control, quietCompletion
		expect(newAITabWithPrompt).toHaveBeenCalledWith(
			'agent-1',
			'result',
			true,
			true,
			undefined,
			undefined,
			undefined,
			true
		);
	});
});

describe('WebServer Perf Round 4: compression, fast ETag 304, and cache cleanup (UF-6/UF-7/UF-8)', () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(os.tmpdir(), 'maestro-ws-perf4-'));
		vi.spyOn(process, 'cwd').mockReturnValue(tempRoot);
		const bundleDir = path.join(tempRoot, 'dist', 'web-desktop');
		const assetsDir = path.join(bundleDir, 'assets');
		mkdirSync(assetsDir, { recursive: true });
		writeFileSync(
			path.join(bundleDir, 'index.html'),
			`<!doctype html><html><head><title>Maestro</title></head><body>${'<div>Maestro</div>'.repeat(120)}</body></html>`
		);
		writeFileSync(path.join(bundleDir, 'manifest.json'), JSON.stringify({ name: 'Maestro' }));
		writeFileSync(
			path.join(assetsDir, 'main-AbCd1234.js'),
			`export const data = ${JSON.stringify('perf-cache-'.repeat(400))};`
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it('compresses /api/sessions and /desktop/ with br/gzip, short-circuits 304 on unchanged state, invalidates on mutation, and clears caches on stop()', async () => {
		let storedSessions: Array<Record<string, unknown>> = Array.from({ length: 12 }, (_, i) => ({
			id: `s-${i}`,
			name: `Agent Session ${i}`,
			toolType: 'claude-code',
			state: 'idle',
			inputMode: 'ai',
			cwd: `/workspace/project-${i}`,
			aiTabs: [{ id: `t-${i}`, state: 'idle', logs: [] }],
			activeTabId: `t-${i}`,
		}));
		const sessionListeners: Array<() => void> = [];
		const groupListeners: Array<() => void> = [];
		let sessionsReadCount = 0;
		const sessionsStore = {
			get: vi.fn((_key: string, fallback: unknown) => {
				sessionsReadCount++;
				return storedSessions ?? fallback;
			}),
			onDidChange: vi.fn((_key: string, cb: () => void) => {
				sessionListeners.push(cb);
				return () => {};
			}),
		};
		const groupsStore = {
			get: vi.fn(() => []),
			onDidChange: vi.fn((_key: string, cb: () => void) => {
				groupListeners.push(cb);
				return () => {};
			}),
		};

		const users = new WebUserStore(path.join(isolated.directory, 'web-users.json'));
		setWebUserStoreForTests(users);
		const server = new WebServer(0);
		registerSessionCallbacks(server, {
			sessionsStore: sessionsStore as never,
			groupsStore: groupsStore as never,
			getProcessManager: () => null,
		});

		try {
			const started = await server.start();
			const fastify = server.getServer();
			const token = started.token;

			// 1. /desktop/ HTML compresses with brotli + Vary and carries BREACH comment mask.
			const desktopRes = await fastify.inject({
				method: 'GET',
				url: `/${token}/desktop/`,
				headers: { 'accept-encoding': 'br, gzip' },
			});
			expect(desktopRes.statusCode).toBe(200);
			expect(desktopRes.headers['content-encoding']).toBe('br');
			expect(desktopRes.headers.vary).toContain('Accept-Encoding');
			const decodedDesktop = brotliDecompressSync(desktopRes.rawPayload).toString('utf8');
			expect(decodedDesktop).toContain(token);
			expect(decodedDesktop).toMatch(/<!--[0-9a-f]{16,32}--><\/head>/);

			// 2. /api/sessions compresses with gzip + Vary and emits versioned weak ETag.
			const apiRes1 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'accept-encoding': 'gzip' },
			});
			expect(apiRes1.statusCode).toBe(200);
			expect(apiRes1.headers['content-encoding']).toBe('gzip');
			expect(apiRes1.headers.vary).toContain('Accept-Encoding');
			const etag1 = String(apiRes1.headers.etag);
			expect(etag1).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
			const parsed1 = JSON.parse(gunzipSync(apiRes1.rawPayload).toString('utf8'));
			expect(parsed1.count).toBe(12);
			const readsAfterFirst = sessionsReadCount;

			// 3. Conditional poll with matching If-None-Match returns 304 WITHOUT calling sessionsStore.get!
			const api304 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'accept-encoding': 'br, gzip', 'if-none-match': etag1 },
			});
			expect(api304.statusCode).toBe(304);
			expect(api304.headers.etag).toBe(etag1);
			expect(api304.headers.vary).toContain('Accept-Encoding');
			expect(sessionsReadCount).toBe(readsAfterFirst);

			// 4. Live-state change invalidates ETag immediately.
			server.setSessionLive('s-0', 'agent-0');
			const apiAfterLive = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'accept-encoding': 'br', 'if-none-match': etag1 },
			});
			expect(apiAfterLive.statusCode).toBe(200);
			expect(apiAfterLive.headers['content-encoding']).toBe('br');
			const etag2 = String(apiAfterLive.headers.etag);
			expect(etag2).not.toBe(etag1);

			// 5. Store mutation invalidates ETag immediately.
			storedSessions = [...storedSessions, { ...storedSessions[0], id: 's-new', name: 'New' }];
			for (const cb of sessionListeners) cb();
			const apiAfterStore = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'accept-encoding': 'br', 'if-none-match': etag2 },
			});
			expect(apiAfterStore.statusCode).toBe(200);
			const parsedAfterStore = JSON.parse(
				brotliDecompressSync(apiAfterStore.rawPayload).toString('utf8')
			);
			expect(parsedAfterStore.count).toBe(13);
			expect(String(apiAfterStore.headers.etag)).not.toBe(etag2);

			// 6. Populate sharedCompressedCache via hashed static asset, then verify stop() clears all caches.
			const assetRes = await fastify.inject({
				method: 'GET',
				url: `/${token}/desktop/assets/main-AbCd1234.js`,
				headers: { 'accept-encoding': 'br' },
			});
			expect(assetRes.statusCode).toBe(200);
			expect(assetRes.headers['content-encoding']).toBe('br');
			expect(getSharedCompressedCacheStats().entries).toBeGreaterThan(0);
		} finally {
			await server.stop();
			await users.flush();
			setWebUserStoreForTests(null);
		}

		expect(getSharedCompressedCacheStats()).toMatchObject({ entries: 0, bytes: 0 });
		expect(getStaticRouteCacheStats()).toMatchObject({
			fileEntries: 0,
			indexTemplateEntries: 0,
		});
	});

	it('advances /api/sessions ETag on deferred store set() writes without onDidChange', async () => {
		const initialSessions = [
			{
				id: 'deferred-1',
				name: 'Deferred Session 1',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/workspace/deferred-1',
				aiTabs: [{ id: 'tab-1', state: 'idle', logs: [] }],
				activeTabId: 'tab-1',
			},
		];
		const storeFile = path.join(tempRoot, 'maestro-sessions.json');
		writeFileSync(storeFile, JSON.stringify({ sessions: initialSessions }), 'utf8');
		const backingStore = {
			path: storeFile,
			store: { sessions: initialSessions },
			get: vi.fn((key: string, fallback?: unknown) =>
				key === 'sessions' ? initialSessions : fallback
			),
			set: vi.fn(),
			delete: vi.fn(),
			clear: vi.fn(),
			has: vi.fn(() => true),
			// Intentionally never called when deferStoreWrites patches set/delete/clear.
			onDidChange: vi.fn(() => () => {}),
		};
		const deferred = deferStoreWrites(backingStore as never, 'sessions', {
			sessions: initialSessions,
		});
		const groupsStore = {
			get: vi.fn(() => []),
			onDidChange: vi.fn(() => () => {}),
		};

		const users = new WebUserStore(path.join(isolated.directory, 'web-users.json'));
		setWebUserStoreForTests(users);
		const server = new WebServer(0);
		registerSessionCallbacks(server, {
			sessionsStore: deferred.store as never,
			groupsStore: groupsStore as never,
			getProcessManager: () => null,
		});

		try {
			const started = await server.start();
			const fastify = server.getServer();
			const token = started.token;

			const res1 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
			});
			expect(res1.statusCode).toBe(200);
			const etag1 = String(res1.headers.etag);
			expect(JSON.parse(res1.body).count).toBe(1);

			// Unchanged poll returns 304.
			const res304 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'if-none-match': etag1 },
			});
			expect(res304.statusCode).toBe(304);

			// Mutate through the deferred store's patched set(): conf onDidChange does NOT fire,
			// yet the revision / ETag must advance immediately so clients receive 200 (never stale 304).
			deferred.store.set('sessions', [
				...initialSessions,
				{
					...initialSessions[0],
					id: 'deferred-2',
					name: 'Deferred Session 2',
					aiTabs: [{ id: 'tab-2', state: 'idle', logs: [] }],
					activeTabId: 'tab-2',
				},
			] as never);

			const res2 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'if-none-match': etag1 },
			});
			expect(res2.statusCode).toBe(200);
			const etag2 = String(res2.headers.etag);
			expect(etag2).not.toBe(etag1);
			expect(JSON.parse(res2.body).count).toBe(2);

			const res3 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'if-none-match': etag2 },
			});
			expect(res3.statusCode).toBe(304);
		} finally {
			deferred.flushSync();
			await server.stop();
			await users.flush();
			setWebUserStoreForTests(null);
		}
	});

	it('captures CLI busy state and ETag atomically so a mid-request CLI change never tags idle body with busy ETag', async () => {
		const storedSessions = [
			{
				id: 's-cli',
				name: 'CLI Agent',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/workspace/cli',
				aiTabs: [{ id: 't-cli', state: 'idle', logs: [] }],
				activeTabId: 't-cli',
			},
		];
		const sessionsStore = {
			get: vi.fn(() => storedSessions),
			onDidChange: vi.fn(() => () => {}),
		};
		const groupsStore = {
			get: vi.fn(() => []),
			onDidChange: vi.fn(() => () => {}),
		};

		let cliBusy = false;
		vi.spyOn(cliActivity, 'getCliBusyFingerprint').mockImplementation(() =>
			cliBusy ? 's-cli' : '0'
		);
		vi.spyOn(cliActivity, 'getSessionIdsBusyWithCli').mockImplementation(() => {
			// Return idle for this snapshot, then flip CLI busy immediately after reading
			// (simulating an external CLI process writing cli-activity.json right after body capture).
			const observed = cliBusy ? new Set(['s-cli']) : new Set<string>();
			cliBusy = true;
			return observed;
		});

		const users = new WebUserStore(path.join(isolated.directory, 'web-users.json'));
		setWebUserStoreForTests(users);
		const server = new WebServer(0);
		registerSessionCallbacks(server, {
			sessionsStore: sessionsStore as never,
			groupsStore: groupsStore as never,
			getProcessManager: () => null,
		});

		try {
			const started = await server.start();
			const fastify = server.getServer();
			const token = started.token;

			const res1 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
			});
			expect(res1.statusCode).toBe(200);
			const body1 = JSON.parse(res1.body);
			expect(body1.sessions[0].state).toBe('idle');
			const etag1 = String(res1.headers.etag);

			// Because etag1 came from the same idle observation as body1 (not the post-read busy state),
			// the very next poll sees cliBusy=true and returns 200 with state='busy', never a stuck 304.
			const res2 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'if-none-match': etag1 },
			});
			expect(res2.statusCode).toBe(200);
			const body2 = JSON.parse(res2.body);
			expect(body2.sessions[0].state).toBe('busy');
			expect(String(res2.headers.etag)).not.toBe(etag1);
		} finally {
			await server.stop();
			await users.flush();
			setWebUserStoreForTests(null);
		}
	});

	it('clears shared compression and static route caches when stop() is called on a server that was never started', async () => {
		clearSharedCompressedCache();
		clearStaticRouteCaches();
		const startedServer = new WebServer(0);
		const neverStartedServer = new WebServer(0);
		const users = new WebUserStore(path.join(isolated.directory, 'web-users.json'));
		setWebUserStoreForTests(users);

		try {
			const started = await startedServer.start();
			const fastify = startedServer.getServer();
			const token = started.token;

			await fastify.inject({
				method: 'GET',
				url: `/${token}/desktop/`,
			});
			await fastify.inject({
				method: 'GET',
				url: `/${token}/desktop/assets/main-AbCd1234.js`,
				headers: { 'accept-encoding': 'br' },
			});
			expect(getStaticRouteCacheStats().indexTemplateEntries).toBeGreaterThan(0);
			expect(getSharedCompressedCacheStats().entries).toBeGreaterThan(0);

			// Stopping a server that was never started must still clear both shared caches.
			await neverStartedServer.stop();
			expect(getStaticRouteCacheStats()).toMatchObject({
				fileEntries: 0,
				indexTemplateEntries: 0,
			});
			expect(getSharedCompressedCacheStats()).toMatchObject({ entries: 0, bytes: 0 });
		} finally {
			await startedServer.stop();
			await users.flush();
			setWebUserStoreForTests(null);
		}
	});

	it('hashes the returned /api/sessions body when only a revision provider (no snapshot provider) is registered', async () => {
		let sessionState: 'idle' | 'busy' = 'idle';
		const server = new WebServer(0);
		server.registerCallbacks({
			getSessions: () => [
				{
					id: 's-rev-only',
					name: 'Revision Only',
					toolType: 'claude-code',
					state: sessionState,
					inputMode: 'ai',
					cwd: '/workspace/rev-only',
					aiTabs: [],
				},
			],
		});
		// Register a revision provider WITHOUT a paired snapshot provider.
		server.setSessionsRevisionProvider(() => 'rev-1');

		const users = new WebUserStore(path.join(isolated.directory, 'web-users.json'));
		setWebUserStoreForTests(users);
		try {
			const started = await server.start();
			const fastify = server.getServer();
			const token = started.token;

			const res1 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
			});
			expect(res1.statusCode).toBe(200);
			const etag1 = String(res1.headers.etag);
			// Must hash the actual body rather than emitting the unpaired pre-read revision.
			expect(etag1).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
			expect(etag1).not.toBe('W/"rev-1-l0"');

			// Mutate returned session state while the unpaired revision provider stays at 'rev-1'.
			sessionState = 'busy';
			const res2 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'if-none-match': etag1 },
			});
			expect(res2.statusCode).toBe(200);
			const body2 = JSON.parse(res2.body);
			expect(body2.sessions[0].state).toBe('busy');
			const etag2 = String(res2.headers.etag);
			expect(etag2).not.toBe(etag1);
			expect(etag2).not.toBe('W/"rev-1-l0"');

			// Unchanged body matches its content-hash ETag with 304.
			const res304 = await fastify.inject({
				method: 'GET',
				url: `/${token}/api/sessions`,
				headers: { 'if-none-match': etag2 },
			});
			expect(res304.statusCode).toBe(304);
		} finally {
			await server.stop();
			await users.flush();
			setWebUserStoreForTests(null);
		}
	});

	it('bypasses the CLI busy cache in listDesktopSessions while keeping HTTP polling cached', async () => {
		const storedSessions = [
			{
				id: 's-admission',
				name: 'Admission Agent',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/workspace/admission',
				aiTabs: [{ id: 't-1', state: 'idle', logs: [] }],
				activeTabId: 't-1',
			},
		];
		const sessionsStore = {
			get: vi.fn(() => storedSessions),
			onDidChange: vi.fn(() => () => {}),
		};
		const groupsStore = {
			get: vi.fn(() => []),
			onDidChange: vi.fn(() => () => {}),
		};
		const busySpy = vi
			.spyOn(cliActivity, 'getSessionIdsBusyWithCli')
			.mockReturnValue(new Set<string>());

		const server = new WebServer(0);
		registerSessionCallbacks(server, {
			sessionsStore: sessionsStore as never,
			groupsStore: groupsStore as never,
			getProcessManager: () => null,
		});

		const callbacks = (server as any).callbackRegistry;
		callbacks.call('getSessions');
		expect(busySpy).toHaveBeenLastCalledWith();

		callbacks.call('listDesktopSessions');
		expect(busySpy).toHaveBeenLastCalledWith({ bypassCache: true });
	});
});

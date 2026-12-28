import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import { PassThrough } from 'stream';
import path from 'path';
import { WebServer } from '../../../main/web-server/WebServer';
import { MEDIA_PATH_PARAM_MAX_LENGTH } from '../../../main/web-server/routes/mediaRoutes';

// Keep Sentry inert; constructing a WebServer should never reach it.
vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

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

describe('WebServer Web Login revocation', () => {
	// The gate checks the cookie at the upgrade and never again, so a store
	// mutation is the only moment a live socket can learn its session is gone.
	// Keyed on the SESSION, not the account: a password reset and a logout keep
	// the account and remove the session, and both must close the socket.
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
		const clients = (server as any).webClients as Map<string, unknown>;
		clients.set(revoked.id, revoked);
		clients.set(kept.id, kept);
		clients.set(cli.id, cli);

		(server as any).watchWebUserStore();
		expect(listeners).toHaveLength(1);
		listeners[0]();

		expect(revoked.socket.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		expect(kept.socket.close).not.toHaveBeenCalled();
		expect(cli.socket.close).not.toHaveBeenCalled();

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
});

describe('WebServer listening socket errors', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('marks a tab unread through the session config callback', async () => {
		const server = new WebServer(0);
		const updateSessionConfig = vi.fn().mockResolvedValue({ success: true });
		server.setUpdateSessionConfigCallback(updateSessionConfig);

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

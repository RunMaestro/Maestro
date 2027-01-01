import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PairingHost } from '../../../../main/lite/pairing/host';
import { PairedDevices } from '../../../../main/lite/pairing/paired-devices';
import { PairingClient } from '../../../../main/lite/pairing/client';
import {
	ADMISSION_HEADER,
	CONNECT_PATH,
	GRANT_TTL,
	CONNECT_TCP_PATH,
	PAIR_PATH,
	type PairedDevicePurpose,
	type PairingTransport,
} from '../../../../main/lite/pairing/protocol';
import { registerPairingRoutes } from '../../../../main/lite/pairing/routes';
import { registerLiteConnectionRoutes } from '../../../../main/web-server/routes/liteConnectionRoutes';
import { webLoginPreHandler } from '../../../../main/web-server/auth/web-login-hook';
import { ApiRoutes } from '../../../../main/web-server/routes/apiRoutes';
import { WsRoute } from '../../../../main/web-server/routes/wsRoute';
import { WEB_LOGIN_COOKIE } from '../../../../shared/webLogin';
import {
	TCP_NETWORK_OFF_CLOSE_CODE,
	TCP_OPEN_FRAME,
	TCP_REFUSED_CLOSE_CODE,
	TCP_TARGET_HEADER,
} from '../../../../shared/pairedTcp';
import { isAllowedRequestOrigin } from '../../../../main/web-server/originPolicy';
const appVersion: string = require('../../../../../package.json').version;
const state = vi.hoisted(() => ({ enabled: false, authenticated: false }));
vi.mock('electron', async () => {
	const { EventEmitter } = await import('node:events');
	return {
		ipcMain: Object.assign(new EventEmitter(), { _invokeHandlers: new Map() }),
		app: { getVersion: () => 'test', getPath: () => '/isolated-host' },
	};
});
vi.mock('../../../../main/stores/getters', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback: unknown) =>
			key === 'encoreFeatures' ? { webLogin: state.enabled } : fallback,
	}),
}));
vi.mock('../../../../main/web-server/auth/web-user-store', () => ({
	getWebUserStore: () => ({
		resolveSession: (id?: string) =>
			state.authenticated && id === 'isolated-session'
				? { id: 'user', username: 'test', displayName: 'Test' }
				: undefined,
	}),
}));
const cleanup: (() => Promise<void>)[] = [];
const opened: string[] = [];
beforeEach(() => {
	state.enabled = false;
	state.authenticated = false;
});
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
});
async function fixture(purpose?: PairedDevicePurpose) {
	let now = Date.now();
	const origin = 'https://aster.example.test';
	const directory = mkdtempSync(path.join(tmpdir(), 'lite-device-routes-'));
	let requestPolicyResult: true | false | 'unavailable' = true;
	let host = await PairingHost.create(
		'Aster',
		'aster-id',
		[origin],
		() => now,
		true,
		new PairedDevices(directory),
		(authority, remote) =>
			requestPolicyResult === 'unavailable'
				? 'unavailable'
				: requestPolicyResult &&
					authority === new URL(origin).host &&
					['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '')
	);
	const server = Fastify();
	await server.register(websocket);
	server.addHook('preHandler', webLoginPreHandler('legacy-secret'));
	server.get('/', async () => 'unrelated-root');
	registerPairingRoutes(
		server,
		() => host,
		() => true,
		appVersion
	);
	mkdirSync(path.join(directory, 'assets'));
	mkdirSync(path.join(directory, 'icons'));
	writeFileSync(
		path.join(directory, 'index.html'),
		'<html><head></head><body><script src="./assets/desktop.js"></script></body></html>'
	);
	writeFileSync(path.join(directory, 'assets/desktop.js'), 'window.desktopAssetLoaded = true;');
	writeFileSync(
		path.join(directory, 'assets/index-AbCd1234.js'),
		'window.hashedDesktopAssetLoaded = true;'
	);
	writeFileSync(path.join(directory, 'icons/app.png'), 'png-bytes');
	const api = new ApiRoutes('unexposed-secret', {
		max: 100,
		maxPost: 100,
		enabled: false,
		timeWindow: 60000,
	});
	api.setCallbacks({
		getSessions: () => [],
		getSessionDetail: () => null,
		getTheme: () => null,
		writeToSession: () => false,
		interruptSession: async () => false,
		getHistory: () => [],
		getLiveSessionInfo: () => undefined,
		isSessionLive: () => false,
	});
	api.registerRoutes(server, 'legacy-secret');
	const ws = new WsRoute('unexposed-secret');
	const messages: unknown[] = [];
	ws.setCallbacks({
		isOriginAllowed: (origin, host) => isAllowedRequestOrigin({ origin, host }),
		getBionifyReadingMode: () => false,
		getSessions: () => [],
		getTheme: () => null,
		getCustomCommands: () => [],
		getAutoRunStates: () => new Map(),
		getLiveSessionInfo: () => undefined,
		isSessionLive: () => false,
		onClientConnect: () => {},
		onClientDisconnect: () => {},
		onClientError: () => {},
		handleMessage: (_client, message) => messages.push(message),
	});
	let temporarilyUnavailable = false;
	let hostAvailable = true;
	registerLiteConnectionRoutes(server, {
		getHost: () => (hostAvailable ? host : undefined),
		isHostTemporarilyUnavailable: () => temporarilyUnavailable,
		webDesktopPath: directory,
		webAssetsPath: directory,
		apiRoutes: api,
		wsRoute: ws,
		getHostStatus: async () => ({
			instanceId: 'aster-id',
			hostName: 'Aster',
			appVersion: 'test',
			platform: process.platform,
			ready: true,
			capabilities: { sessions: true, terminal: true, files: true, browserRelay: true },
		}),
	});
	await server.ready();
	cleanup.push(async () => {
		host.dispose();
		await server.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const route = { endpoint: origin, source: 'tailscale' as const };
	const transport: PairingTransport = {
		async call<T>(operation: string, payload: unknown) {
			const response = await server.inject({
				method: 'POST',
				url: PAIR_PATH + '/' + operation,
				headers: { host: 'aster.example.test' },
				payload: { route, payload },
			});
			if (response.statusCode !== 200) throw new Error(response.json().error);
			return response.json() as T;
		},
	};
	const client = new PairingClient(transport, route, 'Laptop', () => now, purpose);
	await client.begin('aster-id');
	const id = host.localRequests()[0].requestId;
	host.approvePin(id);
	await client.poll();
	await client.submit(host.localRequests()[0].pin!);
	expect(host.devices.list('aster-id')).toEqual([]);
	host.confirm(id);
	await client.poll();
	await client.read();
	const credential = client.connectionAdmission();
	const headers = { host: 'aster.example.test', [ADMISSION_HEADER]: credential };
	return {
		server,
		get host() {
			return host;
		},
		setTemporarilyUnavailable: (value: boolean) => {
			temporarilyUnavailable = value;
			hostAvailable = !value;
		},
		setHostPolicy: (policy: true | false | 'unavailable') => {
			requestPolicyResult = policy;
		},
		client,
		id,
		credential,
		headers,
		directory,
		messages,
		advance: () => {
			now += GRANT_TTL + 1;
		},
		restart: async () => {
			host.dispose();
			host = await PairingHost.create(
				'Aster',
				'aster-id',
				[origin],
				() => now,
				true,
				new PairedDevices(directory)
			);
		},
	};
}
describe('code-only paired-device authorization on production application routes', () => {
	it.each([false, true])(
		'pairs without an account and leaves optional Web Login=%s unchanged',
		async (loginEnabled) => {
			state.enabled = loginEnabled;
			const f = await fixture();
			expect(
				(
					await f.server.inject({
						url: CONNECT_PATH + '/api/sessions',
						headers: { host: 'aster.example.test' },
					})
				).statusCode
			).toBe(403);
			expect(
				(
					await f.server.inject({
						url: CONNECT_PATH + '/api/sessions',
						headers: f.headers,
						remoteAddress: '192.0.2.10',
					})
				).statusCode
			).toBe(403);
			expect(
				(
					await f.server.inject({
						url: CONNECT_PATH + '/api/sessions',
						headers: { ...f.headers, host: 'substitute.example.test' },
					})
				).statusCode
			).toBe(403);
			const handshake = await f.server.inject({
				url: CONNECT_PATH + '/api/lite/handshake',
				headers: f.headers,
			});
			expect(handshake.statusCode).toBe(200);
			expect(handshake.json().authentication).toEqual({
				loginEnabled: false,
				authenticated: true,
				method: 'device-pairing',
			});
			const desktop = await f.server.inject({ url: CONNECT_PATH + '/desktop', headers: f.headers });
			expect(desktop.statusCode).toBe(200);
			expect(desktop.body).toContain(CONNECT_PATH + '/desktop/assets/desktop.js');
			expect(desktop.body).not.toContain('unexposed-secret');
			expect(desktop.headers['set-cookie']).toBeUndefined();
			expect(
				(
					await f.server.inject({
						url: CONNECT_PATH + '/desktop/assets/desktop.js',
						headers: f.headers,
					})
				).body
			).toBe('window.desktopAssetLoaded = true;');
			expect(
				(await f.server.inject({ url: '/legacy-secret/api/sessions', headers: f.headers }))
					.statusCode
			).toBe(loginEnabled ? 401 : 200);
			expect(state.authenticated).toBe(false);
			if (loginEnabled) {
				state.authenticated = true;
				expect(
					(
						await f.server.inject({
							url: '/legacy-secret/api/sessions',
							headers: { cookie: WEB_LOGIN_COOKIE + '=isolated-session' },
						})
					).statusCode
				).toBe(200);
			}
			expect((await f.server.inject('/')).body).toBe('unrelated-root');
		}
	);
	it('remembers only a verifier across host restart; PIN expiry does not expire a paired device; persisted revoke closes HTTP and WS', async () => {
		const f = await fixture();
		const saved = readFileSync(path.join(f.directory, 'lite-paired-devices.json'), 'utf8');
		expect(saved).not.toContain(f.credential);
		expect(saved).not.toContain(f.credential.split('.')[1]);
		f.advance();
		await f.restart();
		expect(
			(await f.server.inject({ url: CONNECT_PATH + '/api/sessions', headers: f.headers }))
				.statusCode
		).toBe(200);
		const socket = await f.server.injectWS(CONNECT_PATH + '/ws', {
			headers: f.headers,
			socket: { remoteAddress: '127.0.0.1' },
		});
		const closed = once(socket, 'close');
		await f.host.devices.revoke(f.host.devices.list('aster-id')[0].id);
		socket.send(JSON.stringify({ type: 'ping' }));
		expect((await closed)[0]).toBe(4403);
		expect(f.messages).toEqual([]);
		await f.restart();
		expect(
			(await f.server.inject({ url: CONNECT_PATH + '/api/sessions', headers: f.headers }))
				.statusCode
		).toBe(403);
	});
	it('opens TCP for a device paired for Federation, and never for one paired to control Maestro', async () => {
		const upgrade = { socket: { remoteAddress: '127.0.0.1' } };
		const peer = await fixture('federation');
		const socket = await peer.server.injectWS(
			CONNECT_TCP_PATH,
			{ headers: peer.headers, ...upgrade },
			{ onInit: (ws) => ws.once('message', (data) => opened.push(String(data))) }
		);
		await vi.waitFor(() => expect(opened).toEqual([TCP_OPEN_FRAME]), { interval: 5 });
		const revoked = once(socket, 'close');
		await peer.host.devices.revoke(peer.host.devices.list('aster-id')[0].id);
		expect((await revoked)[0]).toBe(TCP_REFUSED_CLOSE_CODE);

		const off = await fixture('federation');
		const offId = off.host.devices.list('aster-id')[0].id;
		const open = await off.server.injectWS(CONNECT_TCP_PATH, { headers: off.headers, ...upgrade });
		const cut = once(open, 'close');
		await off.host.devices.setNetworkAccess(offId, false);
		expect((await cut)[0]).toBe(TCP_NETWORK_OFF_CLOSE_CODE);

		const lite = await fixture();
		const refused = await new Promise((resolve) => {
			void lite.server.injectWS(
				CONNECT_TCP_PATH,
				{ headers: { ...lite.headers, [TCP_TARGET_HEADER]: 'localhost:22' }, ...upgrade },
				{ onInit: (ws) => ws.once('close', resolve) }
			);
		});
		expect(refused).toBe(TCP_REFUSED_CLOSE_CODE);

		// And no upgrade at all without a pairing.
		await expect(
			lite.server.injectWS(CONNECT_TCP_PATH, {
				headers: { host: 'aster.example.test' },
				...upgrade,
			})
		).rejects.toThrow(/403/);
	});
	it('canceling the completed proof before client persistence revokes that newly issued device', async () => {
		const f = await fixture();
		await f.client.cancel();
		expect(f.host.devices.list('aster-id')).toEqual([]);
		expect(
			(await f.server.inject({ url: CONNECT_PATH + '/api/sessions', headers: f.headers }))
				.statusCode
		).toBe(403);
	});
	it('caches content-hashed desktop assets immutably while keeping HTML and API responses no-store', async () => {
		const f = await fixture();
		const hashed = await f.server.inject({
			url: CONNECT_PATH + '/desktop/assets/index-AbCd1234.js',
			headers: f.headers,
		});
		expect(hashed.statusCode).toBe(200);
		expect(hashed.headers['cache-control']).toBe('private, max-age=31536000, immutable');

		const html = await f.server.inject({
			url: CONNECT_PATH + '/desktop',
			headers: f.headers,
		});
		expect(html.statusCode).toBe(200);
		expect(html.headers['cache-control']).toBe('no-store');

		const icon = await f.server.inject({
			url: CONNECT_PATH + '/icons/app.png',
			headers: f.headers,
		});
		expect(icon.statusCode).toBe(200);
		expect(icon.headers['cache-control']).toBe('no-store');
	});
	it('returns retryable 503 / WS 1012 instead of 403 / 4403 when direct host transport is temporarily refreshing', async () => {
		const f = await fixture();
		const socket = await f.server.injectWS(CONNECT_PATH + '/ws', {
			headers: f.headers,
			socket: { remoteAddress: '127.0.0.1' },
		});
		f.setTemporarilyUnavailable(true);
		const httpRes = await f.server.inject({
			url: CONNECT_PATH + '/api/lite/handshake',
			headers: f.headers,
		});
		expect(httpRes.statusCode).toBe(503);
		expect(httpRes.json().error).toBe('host-transport-unavailable');
		const closed = once(socket, 'close');
		socket.send(JSON.stringify({ type: 'ping' }));
		expect((await closed)[0]).toBe(1012);
		f.setTemporarilyUnavailable(false);
		expect(
			(await f.server.inject({ url: CONNECT_PATH + '/api/sessions', headers: f.headers }))
				.statusCode
		).toBe(200);

		// Also exercise a present PairingHost returning 'unavailable' and a fresh WS upgrade getting 1012.
		f.setHostPolicy('unavailable');
		const hostUnavailableHttp = await f.server.inject({
			url: CONNECT_PATH + '/api/lite/handshake',
			headers: f.headers,
		});
		expect(hostUnavailableHttp.statusCode).toBe(503);
		const reconnectSocket = await f.server.injectWS(CONNECT_PATH + '/ws', {
			headers: { ...f.headers, origin: 'https://aster.example.test' },
			socket: { remoteAddress: '127.0.0.1' },
		});
		const reconnectClosed = once(reconnectSocket, 'close');
		expect((await reconnectClosed)[0]).toBe(1012);
		f.setHostPolicy(true);
		expect(
			(await f.server.inject({ url: CONNECT_PATH + '/api/sessions', headers: f.headers }))
				.statusCode
		).toBe(200);
	});
});

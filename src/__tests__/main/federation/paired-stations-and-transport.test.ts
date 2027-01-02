import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
	isDialableEndpoint,
	isPairedHostEndpoint,
	PAIRED_CONNECT_WS_PATH,
	type PairedHostEndpoint,
} from '../../../shared/maestro-lib/client/discovery';
import {
	BridgeConnection,
	PAIRED_DEVICE_CREDENTIAL_HEADER,
	PAIRING_REVOKED_CLOSE_CODE,
	PairingRevokedError,
	TransientUpgradeError,
} from '../../../shared/maestro-lib/client/bridge-connection';
import { createWsMaestroClient } from '../../../shared/maestro-lib/client/ws-client';
import {
	PeerConnectError,
	type PeerTransportLease,
	type PeerTransportLeaseState,
} from '../../../shared/maestro-lib/client/peer-connection';
import type { MirrorPush } from '../../../shared/maestro-lib/client/peer-mirror';
import type {
	ClientResult,
	ConnectionState,
	MaestroClient,
	MaestroEvent,
} from '../../../shared/maestro-lib/client/types';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import type { SshRemoteConfig } from '../../../shared/types';
import {
	createPairedStationId,
	createPairedStationsStore,
	isPairedStationId,
	type PairedStationConfig,
} from '../../../main/federation/paired-stations-store';
import {
	acquirePairedTransportLease,
	CLOUDFLARE_TUNNEL_CHANGED_MESSAGE,
} from '../../../main/federation/paired-transport';
import { PeerMirrorService } from '../../../main/federation/peer-mirror-service';
import type {
	SshForwardLease,
	SshForwardState,
} from '../../../shared/maestro-lib/client/ssh-forward';

const SAMPLE_CREDENTIAL = `${'a'.repeat(43)}.${'b'.repeat(43)}`;

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-paired-fed-'));
	tempDirs.push(dir);
	return dir;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const fn of cleanups.splice(0).reverse()) {
		await fn();
	}
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

async function settle(): Promise<void> {
	for (let i = 0; i < 25; i++) await Promise.resolve();
}

describe('PairedHostEndpoint validation', () => {
	it('accepts loopback ws:// and remote wss:// endpoints with the connect ws pathname', () => {
		const loopback: PairedHostEndpoint = {
			kind: 'paired',
			wsUrl: `ws://127.0.0.1:56036${PAIRED_CONNECT_WS_PATH}`,
			credential: SAMPLE_CREDENTIAL,
			hostHeader: '100.64.0.10:56036',
		};
		const cloudflare: PairedHostEndpoint = {
			kind: 'paired',
			wsUrl: `wss://quick-tunnel.trycloudflare.com${PAIRED_CONNECT_WS_PATH}`,
			credential: SAMPLE_CREDENTIAL,
		};
		expect(isPairedHostEndpoint(loopback)).toBe(true);
		expect(isDialableEndpoint(loopback)).toBe(true);
		expect(isDialableEndpoint(cloudflare)).toBe(true);
	});

	it('rejects non-loopback ws://, wrong pathnames, empty/CRLF credentials, and bad hostHeader', () => {
		const cases: PairedHostEndpoint[] = [
			{
				kind: 'paired',
				wsUrl: `ws://192.168.1.50:56036${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
			{
				kind: 'paired',
				wsUrl: 'ws://127.0.0.1:56036/other/ws',
				credential: SAMPLE_CREDENTIAL,
			},
			{
				kind: 'paired',
				wsUrl: `wss://quick.trycloudflare.com${PAIRED_CONNECT_WS_PATH}`,
				credential: '',
			},
			{
				kind: 'paired',
				wsUrl: `wss://quick.trycloudflare.com${PAIRED_CONNECT_WS_PATH}`,
				credential: `${SAMPLE_CREDENTIAL}\r\nX-Injected: 1`,
			},
			{
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:56036${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
				hostHeader: 'bad host/path',
			},
			{
				kind: 'paired',
				wsUrl: `wss://user:pass@quick.trycloudflare.com${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
		];
		for (const bad of cases) {
			expect(isDialableEndpoint(bad)).toBe(false);
		}
	});
});

describe('BridgeConnection with PairedHostEndpoint', () => {
	async function startHttpUpgradeServer(
		handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
	): Promise<{ port: number; requests: http.IncomingMessage[] }> {
		const requests: http.IncomingMessage[] = [];
		const server = http.createServer((req, res) => {
			requests.push(req);
			handler(req, res);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		return { port: (server.address() as AddressInfo).port, requests };
	}

	it('maps HTTP 403 upgrade rejection to PairingRevokedError and sends credential + Host headers', async () => {
		const { port, requests } = await startHttpUpgradeServer((_req, res) => {
			res.writeHead(403, { 'Content-Type': 'text/plain' });
			res.end('Forbidden');
		});

		const conn = new BridgeConnection({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:${port}${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
				hostHeader: '100.64.1.2:56036',
			},
			query: { queueChanges: 1 },
		});

		await expect(conn.connect()).rejects.toSatisfy(
			(err: unknown) => err instanceof PairingRevokedError && err.statusCode === 403
		);
		expect(requests).toHaveLength(1);
		expect(requests[0].headers[PAIRED_DEVICE_CREDENTIAL_HEADER]).toBe(SAMPLE_CREDENTIAL);
		expect(requests[0].headers.host).toBe('100.64.1.2:56036');
		expect(requests[0].url).toContain('federationPeer=1');
		expect(requests[0].url).toContain('queueChanges=1');
	});

	it('maps HTTP 503 upgrade rejection to TransientUpgradeError', async () => {
		const { port } = await startHttpUpgradeServer((_req, res) => {
			res.writeHead(503);
			res.end('Refreshing');
		});

		const conn = new BridgeConnection({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:${port}${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
		});

		await expect(conn.connect()).rejects.toSatisfy(
			(err: unknown) => err instanceof TransientUpgradeError && err.statusCode === 503
		);
	});

	it('surfaces PairingRevokedError on pending requests and passes 4403 to onClose', async () => {
		const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise<void>((resolve) => wss.once('listening', resolve));
		cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
		const port = (wss.address() as AddressInfo).port;

		wss.on('connection', (socket) => {
			socket.on('message', () => {
				socket.close(PAIRING_REVOKED_CLOSE_CODE, 'Device revoked');
			});
		});

		const onClose = vi.fn();
		const conn = new BridgeConnection({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:${port}${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
			onClose,
		});
		await conn.connect();

		await expect(conn.sendCommand({ type: 'ping_test' }, 'pong_test', 2000)).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof PairingRevokedError && err.closeCode === PAIRING_REVOKED_CLOSE_CODE
		);
		expect(onClose).toHaveBeenCalledWith(PAIRING_REVOKED_CLOSE_CODE, 'Device revoked');
	});

	it('redacts the paired device credential from thrown socket errors', async () => {
		class FailingWs extends EventEmitter {
			close = vi.fn();
			send = vi.fn();
			readyState = 0;
			constructor() {
				super();
				queueMicrotask(() => {
					this.emit('error', new Error(`failed with ${SAMPLE_CREDENTIAL}`));
				});
			}
		}

		const conn = new BridgeConnection({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:56036${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
			WebSocketImpl: FailingWs as unknown as typeof import('ws').default,
		});

		let caught: unknown;
		try {
			await conn.connect();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).not.toContain(SAMPLE_CREDENTIAL);
		expect((caught as Error).message).toContain('***');
	});
});

describe('WsMaestroClient paired revocation, transient reconnect, and 60s create timeout', () => {
	it('stops reconnecting on close 4403 and emits host.lost with pairing-revoked', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
		const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise<void>((resolve) => wss.once('listening', resolve));
		cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
		const port = (wss.address() as AddressInfo).port;

		const sockets: import('ws').WebSocket[] = [];
		wss.on('connection', (socket) => {
			sockets.push(socket);
			socket.send(
				JSON.stringify({
					type: 'connected',
					bridgeEpoch: 'e1',
					bridgeSeq: 1,
					resumed: false,
				})
			);
			socket.on('message', (raw) => {
				const msg = JSON.parse(raw.toString()) as { type: string; requestId?: string };
				if (msg.type === 'bridge.invoke') {
					socket.send(
						JSON.stringify({
							type: 'bridge.response',
							requestId: msg.requestId,
							ok: true,
							result: [],
						})
					);
				}
			});
		});

		const events: MaestroEvent[] = [];
		let resolveRevoked!: () => void;
		const revokedPromise = new Promise<void>((resolve) => {
			resolveRevoked = resolve;
		});
		const client = createWsMaestroClient({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:${port}${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
			requestTimeoutMs: 1000,
			reconcileIntervalMs: 0,
			heartbeatIntervalMs: 60_000,
			reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
		});
		cleanups.push(() => client.connection.close());
		client.events.subscribe((e) => {
			events.push(e);
			if (e.type === 'host.lost' && e.code === 'pairing-revoked') {
				resolveRevoked();
			}
		});

		const connected = await client.connection.connect();
		expect(connected.ok).toBe(true);
		expect(sockets).toHaveLength(1);

		sockets[0].close(PAIRING_REVOKED_CLOSE_CODE, 'Revoked by host');
		await revokedPromise;
		expect(client.connection.state()).toBe('idle');
		// Advance fake timers well past reconnect backoff and verify no reconnect attempt was scheduled.
		await vi.advanceTimersByTimeAsync(200);
		expect(sockets).toHaveLength(1);
		expect(events.some((e) => e.type === 'host.reconnecting')).toBe(false);
	});

	it('treats close code 1012 and HTTP 503 as transient and reconnects', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
		let rejectWith503 = false;
		let resolveSaw503!: () => void;
		const saw503 = new Promise<void>((resolve) => {
			resolveSaw503 = resolve;
		});
		const server = http.createServer((_req, res) => {
			res.writeHead(404);
			res.end();
		});
		const wss = new WebSocketServer({ noServer: true });
		let connections = 0;
		const sockets: import('ws').WebSocket[] = [];
		server.on('upgrade', (req, socket, head) => {
			if (rejectWith503) {
				rejectWith503 = false;
				socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
				resolveSaw503();
				return;
			}
			wss.handleUpgrade(req, socket, head, (ws) => {
				connections++;
				sockets.push(ws);
				ws.send(
					JSON.stringify({
						type: 'connected',
						bridgeEpoch: 'e1',
						bridgeSeq: 1,
						resumed: false,
					})
				);
				ws.on('message', (raw) => {
					const msg = JSON.parse(raw.toString()) as { type: string; requestId?: string };
					if (msg.type === 'bridge.invoke') {
						ws.send(
							JSON.stringify({
								type: 'bridge.response',
								requestId: msg.requestId,
								ok: true,
								result: [],
							})
						);
					}
				});
			});
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			for (const s of sockets) s.terminate();
			wss.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});
		const port = (server.address() as AddressInfo).port;

		let resolveReconnecting1!: () => void;
		const reconnecting1 = new Promise<void>((resolve) => {
			resolveReconnecting1 = resolve;
		});
		let resolveReconnecting2!: () => void;
		const reconnecting2 = new Promise<void>((resolve) => {
			resolveReconnecting2 = resolve;
		});
		let resolveReconnected!: () => void;
		const reconnected = new Promise<void>((resolve) => {
			resolveReconnected = resolve;
		});
		let reconnectingCount = 0;
		let connectedCount = 0;

		const client = createWsMaestroClient({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:${port}${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
			requestTimeoutMs: 1000,
			reconcileIntervalMs: 0,
			heartbeatIntervalMs: 60_000,
			reconnect: { initialDelayMs: 15, maxDelayMs: 30 },
		});
		cleanups.push(() => client.connection.close());
		client.events.subscribe((e) => {
			if (e.type === 'host.reconnecting') {
				reconnectingCount++;
				if (reconnectingCount === 1) resolveReconnecting1();
				if (reconnectingCount === 2) resolveReconnecting2();
			} else if (e.type === 'host.connected') {
				connectedCount++;
				if (connectedCount === 2) resolveReconnected();
			}
		});

		expect((await client.connection.connect()).ok).toBe(true);
		expect(connections).toBe(1);

		// Next reconnect sees 503 once, then succeeds on subsequent retry.
		rejectWith503 = true;
		sockets[0].close(1012, 'Service restarting');

		await reconnecting1;
		await vi.advanceTimersByTimeAsync(50);
		await saw503;
		await reconnecting2;
		await vi.advanceTimersByTimeAsync(50);
		await reconnected;

		expect(connections).toBe(2);
		expect(client.connection.state()).toBe('connected');
	});

	it('allows agents.create to succeed beyond a short requestTimeoutMs using the 60s create timeout', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
		const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise<void>((resolve) => wss.once('listening', resolve));
		cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
		const port = (wss.address() as AddressInfo).port;

		let resolveCreateReceived!: () => void;
		const createReceived = new Promise<void>((resolve) => {
			resolveCreateReceived = resolve;
		});

		wss.on('connection', (socket) => {
			socket.send(
				JSON.stringify({ type: 'connected', bridgeEpoch: 'e1', bridgeSeq: 1, resumed: false })
			);
			socket.on('message', (raw) => {
				const msg = JSON.parse(raw.toString()) as { type: string; requestId?: string };
				if (msg.type === 'bridge.invoke') {
					socket.send(
						JSON.stringify({
							type: 'bridge.response',
							requestId: msg.requestId,
							ok: true,
							result: [],
						})
					);
				} else if (msg.type === 'create_session') {
					// Delay longer than requestTimeoutMs (50ms) to prove create_session uses the 60s timeout.
					setTimeout(() => {
						socket.send(
							JSON.stringify({
								type: 'create_session_result',
								requestId: msg.requestId,
								success: true,
								sessionId: 'created-agent-1',
							})
						);
					}, 120);
					resolveCreateReceived();
				}
			});
		});

		const client = createWsMaestroClient({
			endpoint: {
				kind: 'paired',
				wsUrl: `ws://127.0.0.1:${port}${PAIRED_CONNECT_WS_PATH}`,
				credential: SAMPLE_CREDENTIAL,
			},
			requestTimeoutMs: 50,
			reconcileIntervalMs: 0,
			heartbeatIntervalMs: 60_000,
		});
		cleanups.push(() => client.connection.close());
		expect((await client.connection.connect()).ok).toBe(true);

		const createPromise = client.agents.create({
			name: 'Slow Create Agent',
			provider: 'claude-code',
			cwd: '/workspace/app',
		});
		await createReceived;
		// Advance past requestTimeoutMs (50ms) first, then past the 120ms server delay.
		await vi.advanceTimersByTimeAsync(60);
		await vi.advanceTimersByTimeAsync(100);

		const created = await createPromise;
		expect(created).toEqual({ ok: true, value: { agentId: 'created-agent-1' } });
	});
});

describe('PairedStationsStore and acquirePairedTransportLease', () => {
	it('persists paired stations atomically without ever writing credentials', async () => {
		const dir = makeTempDir();
		const store1 = createPairedStationsStore({ userDataDir: dir });
		const id = createPairedStationId();
		expect(isPairedStationId(id)).toBe(true);
		expect(isPairedStationId('ssh-remote-1')).toBe(false);

		const watched = vi.fn();
		const off = store1.watch(watched);
		const station: PairedStationConfig = {
			stationId: id,
			displayName: 'Mac Studio',
			instanceId: 'inst-studio-1',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.10:56036',
				tailscaleNodeId: 'node-123',
			},
			enabled: true,
			createdAt: 1700000000000,
		};
		await store1.upsert({
			...station,
			...({ credential: SAMPLE_CREDENTIAL } as unknown as Record<string, unknown>),
		});
		expect(watched).toHaveBeenCalledTimes(1);
		expect(store1.get(id)).toEqual(station);
		expect(store1.findByInstanceId('inst-studio-1')).toEqual(station);

		const rawOnDisk = fs.readFileSync(path.join(dir, 'paired-federation-stations.json'), 'utf8');
		expect(rawOnDisk).not.toContain(SAMPLE_CREDENTIAL);

		await store1.setEnabled(id, false);
		expect(store1.get(id)?.enabled).toBe(false);
		expect(watched).toHaveBeenCalledTimes(2);

		const store2 = createPairedStationsStore({ userDataDir: dir });
		expect(store2.list()).toEqual([{ ...station, enabled: false }]);

		expect(await store2.remove(id)).toBe(true);
		expect(store2.list()).toEqual([]);
		off();
	});

	it('rejects self-pairing before credential lookup or opening any relay', async () => {
		const getCred = vi.fn(async () => SAMPLE_CREDENTIAL);
		const openTailnet = vi.fn();
		const station: PairedStationConfig = {
			stationId: 'paired:self',
			displayName: 'Myself',
			instanceId: 'inst-self',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.10:56036',
				tailscaleNodeId: 'node-self',
			},
			enabled: true,
			createdAt: 1,
		};

		const lease = acquirePairedTransportLease(station, {
			credentials: { get: getCred },
			selfInstanceId: () => 'inst-self',
			openTailnetRelay: openTailnet,
		});
		cleanups.push(() => lease.release());

		await expect(lease.ready()).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof PeerConnectError &&
				err.code === 'connect-failed' &&
				err.message === 'Cannot pair this Maestro instance with itself.'
		);
		expect(getCred).not.toHaveBeenCalled();
		expect(openTailnet).not.toHaveBeenCalled();
	});

	it('fails with pairing-revoked when saved credentials are missing and never deletes credentials', async () => {
		const forget = vi.fn();
		const station: PairedStationConfig = {
			stationId: 'paired:missing',
			displayName: 'Linux Box',
			instanceId: 'inst-linux',
			transport: {
				kind: 'lan',
				origin: 'http://192.168.1.40:56036',
			},
			enabled: true,
			createdAt: 1,
		};

		const lease = acquirePairedTransportLease(station, {
			credentials: {
				get: vi.fn(async () => undefined),
				forget,
			} as unknown as {
				get: (id: string, origin: string, peerId?: string) => Promise<string | undefined>;
			},
		});
		cleanups.push(() => lease.release());

		await expect(lease.ready()).rejects.toSatisfy(
			(err: unknown) => err instanceof PeerConnectError && err.code === 'pairing-revoked'
		);
		expect(forget).not.toHaveBeenCalled();
	});

	it('opens tailnet and LAN relays and releases them cleanly', async () => {
		const stopTailnet = vi.fn(async () => undefined);
		const openTailnet = vi.fn(async () => ({
			url: new URL('http://127.0.0.1:49101/.well-known/maestro/connect'),
			tunnel: { stop: stopTailnet },
		}));
		const tailnetStation: PairedStationConfig = {
			stationId: 'paired:ts-1',
			displayName: 'TS Host',
			instanceId: 'inst-ts',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.2.5:56036',
				tailscaleNodeId: 'node-ts',
			},
			enabled: true,
			createdAt: 1,
		};

		const tsLease = acquirePairedTransportLease(tailnetStation, {
			credentials: { get: vi.fn(async () => SAMPLE_CREDENTIAL) },
			selfInstanceId: () => 'inst-local',
			openTailnetRelay: openTailnet,
		});
		const tsEndpoint = await tsLease.ready();
		expect(tsEndpoint).toEqual({
			kind: 'paired',
			wsUrl: 'ws://127.0.0.1:49101/.well-known/maestro/connect/ws',
			credential: SAMPLE_CREDENTIAL,
		});
		await tsLease.release();
		expect(stopTailnet).toHaveBeenCalledTimes(1);

		const stopLan = vi.fn(async () => undefined);
		const openLan = vi.fn(async () => ({
			url: new URL('http://127.0.0.1:49102/.well-known/maestro/connect'),
			tunnel: { stop: stopLan },
		}));
		const lanStation: PairedStationConfig = {
			stationId: 'paired:lan-1',
			displayName: 'LAN Host',
			instanceId: 'inst-lan',
			transport: {
				kind: 'lan',
				origin: 'http://192.168.1.90:56036',
			},
			enabled: true,
			createdAt: 1,
		};
		const lanLease = acquirePairedTransportLease(lanStation, {
			credentials: { get: vi.fn(async () => SAMPLE_CREDENTIAL) },
			selfInstanceId: () => 'inst-local',
			openLanRelay: openLan,
		});
		expect(await lanLease.ready()).toEqual({
			kind: 'paired',
			wsUrl: 'ws://127.0.0.1:49102/.well-known/maestro/connect/ws',
			credential: SAMPLE_CREDENTIAL,
		});
		await lanLease.release();
		expect(stopLan).toHaveBeenCalledTimes(1);
	});

	it('returns direct wss:// endpoint for cloudflare stations', async () => {
		const cfStation: PairedStationConfig = {
			stationId: 'paired:cf-1',
			displayName: 'CF Host',
			instanceId: 'inst-cf',
			transport: {
				kind: 'cloudflare',
				origin: 'https://demo-abc.trycloudflare.com',
			},
			enabled: true,
			createdAt: 1,
		};
		const cfLease = acquirePairedTransportLease(cfStation, {
			credentials: { get: vi.fn(async () => SAMPLE_CREDENTIAL) },
			selfInstanceId: () => 'inst-local',
		});
		cleanups.push(() => cfLease.release());

		expect(await cfLease.ready()).toEqual({
			kind: 'paired',
			wsUrl: 'wss://demo-abc.trycloudflare.com/.well-known/maestro/connect/ws',
			credential: SAMPLE_CREDENTIAL,
		});
	});

	it('links agents only on a yes: off for a stored station, off at once, and off after a new pairing', async () => {
		const dir = makeTempDir();
		const store = createPairedStationsStore({ userDataDir: dir });
		const station: PairedStationConfig = {
			stationId: createPairedStationId(),
			displayName: 'Desk',
			instanceId: 'inst-desk',
			transport: { kind: 'lan', origin: 'http://192.168.1.2:4123' },
			enabled: true,
			createdAt: 1,
		};
		await store.upsert(station);
		const linked = (from = store) => from.get(station.stationId)?.agentLink === true;
		expect(linked()).toBe(false);

		await store.setAgentLink(station.stationId, true);
		expect(linked(createPairedStationsStore({ userDataDir: dir }))).toBe(true);
		const turningOff = store.setAgentLink(station.stationId, false);
		expect(linked()).toBe(false);
		await turningOff;
		expect(linked(createPairedStationsStore({ userDataDir: dir }))).toBe(false);

		// Pairing again is a new consent to control, never one to link agents.
		await store.setAgentLink(station.stationId, true);
		await store.upsert(station);
		expect(linked()).toBe(false);
		expect(await store.setAgentLink('paired:gone', true)).toBeUndefined();
	});
});

describe('PeerMirrorService mixed SSH + paired stations, watermarks, anti-loop, and createAgent', () => {
	function makeFakeClient(
		options: {
			agents?: AgentRecord[];
			connectResult?: ClientResult<unknown>;
			createResult?: ClientResult<{ agentId: string }>;
			providers?: Array<{ id: string; name: string; available: boolean }>;
			models?: string[];
		} = {}
	) {
		const listeners = new Set<(event: MaestroEvent) => void>();
		let state: ConnectionState = 'idle';
		const agents: AgentRecord[] = options.agents ?? [
			{ id: 'a1', name: 'Agent 1', toolType: 'claude-code', aiTabs: [{ id: 't1' }] },
		];
		const emit = (event: MaestroEvent) => listeners.forEach((l) => l(event));
		const create = vi.fn(
			async () => options.createResult ?? { ok: true as const, value: { agentId: 'new-agent-1' } }
		);
		const get = vi.fn(async (id: string) => ({
			ok: true as const,
			value: {
				id,
				name: 'Created Agent',
				toolType: 'claude-code',
				cwd: '/repo',
				aiTabs: [{ id: 't1' }],
			},
		}));
		const providersList = vi.fn(async () => ({
			ok: true as const,
			value: options.providers ?? [{ id: 'claude-code', name: 'Claude Code', available: true }],
		}));
		const providersModels = vi.fn(async () => ({
			ok: true as const,
			value: options.models ?? ['claude-sonnet-4-6'],
		}));
		const client = {
			connection: {
				connect: vi.fn(async () => {
					if (options.connectResult && !options.connectResult.ok) return options.connectResult;
					state = 'connected';
					emit({
						type: 'host.connected',
						host: { kind: 'desktop', label: 'desktop' },
						resumed: false,
					});
					emit({ type: 'snapshot', agents, groups: [] });
					return { ok: true, value: {} };
				}),
				reconnect: vi.fn(async () => ({ ok: true, value: {} })),
				close: vi.fn(async () => undefined),
				state: () => state,
			},
			agents: {
				list: vi.fn(async () => ({ ok: true, value: agents })),
				get,
				create,
			},
			groups: { list: vi.fn(async () => ({ ok: true, value: [] })) },
			tabs: { transcript: vi.fn(async () => ({ ok: true, value: [] })) },
			turns: {
				send: vi.fn(async () => ({ ok: true, value: { status: 'started' } })),
				queue: { list: vi.fn(async () => ({ ok: true, value: [] })) },
			},
			providers: { list: providersList, models: providersModels },
			events: {
				subscribe: (listener: (event: MaestroEvent) => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
		} as unknown as MaestroClient;
		return { client, emit, create, get, providersList, providersModels };
	}

	function makePairedLease(
		stationId: string,
		endpoint: PairedHostEndpoint | Error
	): PeerTransportLease {
		const listeners = new Set<(state: PeerTransportLeaseState) => void>();
		const isErr = endpoint instanceof Error;
		const state: PeerTransportLeaseState = isErr
			? { status: 'down', error: endpoint }
			: { status: 'up', endpoint };
		return {
			remoteId: stationId,
			state: () => state,
			ready: () => (isErr ? Promise.reject(endpoint) : Promise.resolve(endpoint)),
			onChange: (l) => {
				listeners.add(l);
				return () => listeners.delete(l);
			},
			restart: vi.fn(),
			release: vi.fn(async () => undefined),
		};
	}

	it('mirrors SSH and paired stations side-by-side without paired blocking SSH, with collision-safe peerIds and watermarks', async () => {
		const sshRemote: SshRemoteConfig = {
			id: 'ssh-1',
			name: 'Workstation',
			host: 'ws.example.com',
			port: 22,
			username: 'dev',
			privateKeyPath: '',
			enabled: true,
			federation: true,
		};
		// Paired station shares displayName 'Workstation' with the SSH remote -> must fall back to stationId.
		const pairedStation: PairedStationConfig = {
			stationId: 'paired:ws-2',
			displayName: 'Workstation',
			instanceId: 'inst-ws-2',
			transport: { kind: 'cloudflare', origin: 'https://demo.trycloudflare.com' },
			enabled: true,
			createdAt: 100,
		};

		let resolveSsh!: (v: { port: number; remotePort: number; token: string; pid: number }) => void;
		const sshLease: SshForwardLease = {
			remoteId: 'ssh-1',
			state: () => ({ status: 'starting' }) as SshForwardState,
			ready: () => new Promise((r) => (resolveSsh = r)),
			onChange: () => () => undefined,
			restart: vi.fn(),
			release: vi.fn(async () => undefined),
		};

		const sshFake = makeFakeClient();
		const pairedFake = makeFakeClient();
		const pairedEndpoint: PairedHostEndpoint = {
			kind: 'paired',
			wsUrl: 'wss://demo.trycloudflare.com/.well-known/maestro/connect/ws',
			credential: SAMPLE_CREDENTIAL,
		};
		const pushes: MirrorPush[] = [];

		let clientIndex = 0;
		const service = new PeerMirrorService({
			readRemotes: () => [sshRemote],
			readPairedStations: () => [pairedStation],
			acquireForward: () => sshLease,
			acquirePairedTransport: () => makePairedLease(pairedStation.stationId, pairedEndpoint),
			createClient: () => {
				// Paired station connects while SSH is still blocked in ready()!
				clientIndex++;
				return clientIndex === 1 ? pairedFake.client : sshFake.client;
			},
			push: (p) => pushes.push(p),
			reset: vi.fn(),
			now: () => 5000,
			reprobeIntervalMs: 0,
		});
		cleanups.push(() => service.stop());

		service.start();
		await settle();

		// Paired station connected even while SSH forward is still pending!
		const pairedSummary = service.peers().find((p) => p.remoteId === 'paired:ws-2');
		const sshSummary = service.peers().find((p) => p.remoteId === 'ssh-1');
		expect(sshSummary).toMatchObject({
			peerId: 'Workstation',
			connection: 'connecting',
			transport: 'ssh',
			transportKind: 'ssh',
		});
		expect(pairedSummary).toMatchObject({
			peerId: 'paired:ws-2',
			name: 'Workstation',
			connection: 'connected',
			transport: 'paired',
			transportKind: 'cloudflare',
			instanceId: 'inst-ws-2',
			temporary: true,
		});

		// Monotonic revisions and consistent generation across all pushes & snapshot.
		const snap = service.snapshot();
		expect(typeof snap.generation).toBe('number');
		expect(snap.revision).toBe(pushes[pushes.length - 1].revision);
		for (let i = 1; i < pushes.length; i++) {
			expect(pushes[i].generation).toBe(snap.generation);
			expect(pushes[i].revision!).toBeGreaterThan(pushes[i - 1].revision!);
		}

		// A second service instance gets a strictly greater generation.
		const service2 = new PeerMirrorService({
			readRemotes: () => [],
			acquireForward: () => sshLease,
			createClient: () => sshFake.client,
			push: vi.fn(),
			reset: vi.fn(),
			reprobeIntervalMs: 0,
		});
		cleanups.push(() => service2.stop());
		expect(service2.snapshot().generation!).toBeGreaterThan(snap.generation!);

		// Unblock SSH so stop() cleans up cleanly.
		resolveSsh({ port: 50000, remotePort: 40000, token: 'tok', pid: 1 });
		await settle();
	});

	it('surfaces Cloudflare tunnel changed message on 403/404 connect failure', async () => {
		const cfStation: PairedStationConfig = {
			stationId: 'paired:cf-expired',
			displayName: 'Quick Tunnel',
			instanceId: 'inst-cf-2',
			transport: { kind: 'cloudflare', origin: 'https://expired.trycloudflare.com' },
			enabled: true,
			createdAt: 100,
		};
		const failingClient = makeFakeClient({
			connectResult: {
				ok: false,
				error: {
					code: 'pairing-revoked',
					message: 'Paired access was revoked or not authorized for Federation',
					method: 'connection.connect',
				},
			},
		});
		const service = new PeerMirrorService({
			readRemotes: () => [],
			readPairedStations: () => [cfStation],
			acquireForward: vi.fn(),
			acquirePairedTransport: () =>
				makePairedLease(cfStation.stationId, {
					kind: 'paired',
					wsUrl: 'wss://expired.trycloudflare.com/.well-known/maestro/connect/ws',
					credential: SAMPLE_CREDENTIAL,
				}),
			createClient: () => failingClient.client,
			push: vi.fn(),
			reset: vi.fn(),
			reprobeIntervalMs: 0,
		});
		cleanups.push(() => service.stop());

		service.start();
		await settle();

		const summary = service.peers()[0];
		expect(summary.connection).toBe('pairing-revoked');
		expect(summary.error).toBe(CLOUDFLARE_TUNNEL_CHANGED_MESSAGE);
	});

	it('refuses act() on a mirrored agent that carries a liftedTo pointer (anti-loop P0.5)', async () => {
		const liftedAgent: AgentRecord = {
			id: 'loop-agent',
			name: 'Loop Agent',
			toolType: 'claude-code',
			aiTabs: [{ id: 't1' }],
			liftedTo: { peer: 'another-box', agentId: 'remote-a1', at: 1234 },
		};
		const fake = makeFakeClient({ agents: [liftedAgent] });
		const station: PairedStationConfig = {
			stationId: 'paired:hop',
			displayName: 'Hop Host',
			instanceId: 'inst-hop',
			transport: { kind: 'lan', origin: 'http://192.168.1.50:56036' },
			enabled: true,
			createdAt: 100,
		};

		const service = new PeerMirrorService({
			readRemotes: () => [],
			readPairedStations: () => [station],
			acquireForward: vi.fn(),
			acquirePairedTransport: () =>
				makePairedLease(station.stationId, {
					kind: 'paired',
					wsUrl: 'ws://127.0.0.1:49200/.well-known/maestro/connect/ws',
					credential: SAMPLE_CREDENTIAL,
				}),
			createClient: () => fake.client,
			push: vi.fn(),
			reset: vi.fn(),
			reprobeIntervalMs: 0,
		});
		cleanups.push(() => service.stop());

		service.start();
		await settle();

		const answer = await service.act('Hop Host', 'loop-agent', {
			kind: 'send',
			tabId: 't1',
			text: 'hello',
		});
		expect(answer).toMatchObject({
			ok: false,
			code: 'rejected',
			notSent: true,
		});
		expect(fake.client.turns.send).not.toHaveBeenCalled();
	});

	it('supports createAgent (with 60s timeout + roster reconcile), listProviders, and listModels', async () => {
		const fake = makeFakeClient();
		const station: PairedStationConfig = {
			stationId: 'paired:studio',
			displayName: 'Studio',
			instanceId: 'inst-studio',
			transport: { kind: 'lan', origin: 'http://192.168.1.60:56036' },
			enabled: true,
			createdAt: 100,
		};
		const service = new PeerMirrorService({
			readRemotes: () => [],
			readPairedStations: () => [station],
			acquireForward: vi.fn(),
			acquirePairedTransport: () =>
				makePairedLease(station.stationId, {
					kind: 'paired',
					wsUrl: 'ws://127.0.0.1:49201/.well-known/maestro/connect/ws',
					credential: SAMPLE_CREDENTIAL,
				}),
			createClient: () => fake.client,
			push: vi.fn(),
			reset: vi.fn(),
			reprobeIntervalMs: 0,
		});
		cleanups.push(() => service.stop());

		service.start();
		await settle();

		const created = await service.createAgent('Studio', {
			name: 'Created Agent',
			provider: 'claude-code',
			cwd: '/repo',
		});
		expect(fake.create).toHaveBeenCalledWith(
			{ name: 'Created Agent', provider: 'claude-code', cwd: '/repo' },
			{ timeoutMs: 60_000 }
		);
		expect(created).toEqual({
			ok: true,
			agent: expect.objectContaining({ id: 'new-agent-1', name: 'Created Agent' }),
		});
		expect(service.snapshot().peers[0].agents.some((a) => a.id === 'new-agent-1')).toBe(true);

		expect(await service.listProviders('Studio')).toEqual({
			ok: true,
			providers: [{ id: 'claude-code', name: 'Claude Code', available: true }],
		});
		expect(await service.listModels('Studio', 'claude-code', true)).toEqual({
			ok: true,
			models: ['claude-sonnet-4-6'],
		});
		expect(fake.providersModels).toHaveBeenCalledWith('claude-code', { refresh: true });
	});

	it('reconnectPairedStation rebuilds a revoked paired lease even when the origin did not change', async () => {
		const revokedClient = makeFakeClient({
			connectResult: {
				ok: false,
				error: {
					code: 'pairing-revoked',
					message: 'Paired access was revoked or not authorized for Federation',
					method: 'connection.connect',
				},
			},
		});
		const healthyClient = makeFakeClient();
		const station: PairedStationConfig = {
			stationId: 'paired:revoked-studio',
			displayName: 'Studio',
			instanceId: 'inst-studio',
			transport: { kind: 'lan', origin: 'http://192.168.1.60:56036' },
			enabled: true,
			createdAt: 100,
		};

		let attempts = 0;
		const acquirePairedTransport = vi.fn(() => {
			attempts++;
			return makePairedLease(`${station.stationId}-${attempts}`, {
				kind: 'paired',
				wsUrl: 'ws://127.0.0.1:49202/.well-known/maestro/connect/ws',
				credential: SAMPLE_CREDENTIAL,
			});
		});

		const service = new PeerMirrorService({
			readRemotes: () => [],
			readPairedStations: () => [station],
			acquireForward: vi.fn(),
			acquirePairedTransport,
			createClient: () => (attempts === 1 ? revokedClient.client : healthyClient.client),
			push: vi.fn(),
			reset: vi.fn(),
			reprobeIntervalMs: 0,
		});
		cleanups.push(() => service.stop());

		service.start();
		await settle();
		expect(service.snapshot().peers[0].connection).toBe('pairing-revoked');
		expect(acquirePairedTransport).toHaveBeenCalledTimes(1);

		// Re-pairing at the exact same origin forces the revoked lease to rebuild and connect.
		service.reconnectPairedStation(station.stationId);
		await settle();
		expect(acquirePairedTransport).toHaveBeenCalledTimes(2);
		expect(service.snapshot().peers[0].connection).toBe('connected');
	});

	it('keeps an agent link open exactly as long as the connection to a paired station', async () => {
		const station: PairedStationConfig = {
			stationId: 'paired:desk',
			displayName: 'Desk',
			instanceId: 'inst-desk',
			transport: { kind: 'lan', origin: 'http://192.168.1.2:4123' },
			enabled: true,
			createdAt: 1,
		};
		const fake = makeFakeClient();
		const sendFrame = vi.fn(() => true);
		Object.assign(fake.client, { agentLink: { send: sendFrame } });
		const receive = vi.fn();
		const close = vi.fn();
		const connectAgentLink = vi.fn((_station: PairedStationConfig, send) => {
			send({ type: 'agent_link_state', on: false });
			return { receive, close };
		});
		const service = new PeerMirrorService({
			readRemotes: () => [],
			readPairedStations: () => [station],
			acquireForward: vi.fn() as never,
			acquirePairedTransport: () =>
				makePairedLease(station.stationId, {
					kind: 'paired',
					wsUrl: 'ws://192.168.1.2:4123/.well-known/maestro/connect/ws',
					credential: SAMPLE_CREDENTIAL,
				}),
			createClient: () => fake.client,
			push: vi.fn(),
			reset: vi.fn(),
			connectAgentLink,
		});
		service.start();
		await vi.waitFor(() => expect(connectAgentLink).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(sendFrame).toHaveBeenCalledWith({ type: 'agent_link_state', on: false });

		const frame = { type: 'agent_link_state', on: true, agents: [] };
		fake.emit({ type: 'agentLink.frame', frame });
		expect(receive).toHaveBeenCalledExactlyOnceWith(frame);

		fake.emit({ type: 'host.lost', reason: 'gone' });
		expect(close).toHaveBeenCalledTimes(1);
		fake.emit({ type: 'agentLink.frame', frame });
		expect(receive).toHaveBeenCalledTimes(1);

		// The client came back by itself: a new link, which says this side's state again.
		fake.emit({
			type: 'host.connected',
			host: { kind: 'desktop', label: 'desktop' } as never,
			resumed: true,
		});
		expect(connectAgentLink).toHaveBeenCalledTimes(2);
		await service.stop();
		expect(close).toHaveBeenCalledTimes(2);
	});
});

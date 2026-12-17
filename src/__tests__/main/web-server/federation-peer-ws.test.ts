// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;

const hoisted = vi.hoisted(() => ({
	invokeHandlers: new Map<string, IpcHandler>(),
	sendListeners: new Map<string, IpcHandler>(),
	allowFederationEvent: false,
}));

vi.mock('electron', () => ({
	ipcRenderer: { invoke: vi.fn() },
	ipcMain: {
		_invokeHandlers: hoisted.invokeHandlers,
		listenerCount: (channel: string) => (hoisted.sendListeners.has(channel) ? 1 : 0),
		emit: (channel: string, event: unknown, ...args: unknown[]) => {
			const listener = hoisted.sendListeners.get(channel);
			if (!listener) return false;
			listener(event, ...args);
			return true;
		},
	},
	app: { getVersion: () => '1.0.0' },
}));

vi.mock('../../../main/web-server/handlers/bridgeDenyList', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../main/web-server/handlers/bridgeDenyList')>();
	return {
		...actual,
		isRemoteEventAllowed: (channel: string) =>
			(hoisted.allowFederationEvent && channel === 'federation:event') ||
			actual.isRemoteEventAllowed(channel),
	};
});

import { PairingHost } from '../../../main/lite/pairing/host';
import { PairedDevices } from '../../../main/lite/pairing/paired-devices';
import { ADMISSION_HEADER, CONNECT_PATH } from '../../../main/lite/pairing/protocol';
import { registerLiteConnectionRoutes } from '../../../main/web-server/routes/liteConnectionRoutes';
import { WsRoute } from '../../../main/web-server/routes/wsRoute';
import { BroadcastService } from '../../../main/web-server/services/broadcastService';
import {
	broadcastBridgeEvent,
	handleBridgeInvoke,
	handleBridgeSend,
	installWebContentsBridgeHook,
	isFederationPeerBridgeInvokeEvent,
	uninstallWebContentsBridgeHook,
} from '../../../main/web-server/handlers/bridgeHandlers';
import { remoteDeniedChannelError } from '../../../main/web-server/handlers/bridgeDenyList';
import { registerSessionCallbacks } from '../../../main/web-server/callbacks/sessionCallbacks';
import { QUEUE_CHANGES_QUERY_PARAM } from '../../../shared/queueSnapshot';
import type { GetSessionsCallback, SessionData, WebClient } from '../../../main/web-server/types';

function makeMockSocket() {
	return {
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		send: vi.fn(),
		close: vi.fn(),
		terminate: vi.fn(),
	} as unknown as WebSocket;
}

describe('Zero-SSH Federation peer WS admission, delivery, anti-chaining, and owned roster', () => {
	const servers: FastifyInstance[] = [];
	const sockets: WebSocket[] = [];

	beforeEach(() => {
		hoisted.invokeHandlers.clear();
		hoisted.sendListeners.clear();
		hoisted.allowFederationEvent = false;
	});

	afterEach(async () => {
		uninstallWebContentsBridgeHook();
		for (const socket of sockets.splice(0)) {
			try {
				socket.terminate();
			} catch {
				// Ignore cleanup errors
			}
		}
		await Promise.all(servers.splice(0).map((s) => s.close()));
	});

	it('closes ?federationPeer=1 with 4403 for Lite-only paired device and admits purpose: federation device', async () => {
		const server = Fastify();
		servers.push(server);
		await server.register(websocket);

		const wsRoute = new WsRoute('unused-token');
		const connectedClients: WebClient[] = [];
		const getSessionsCalls: Array<boolean | 'owned' | undefined> = [];
		const sessions: SessionData[] = [
			{
				id: 'owned-1',
				name: 'Owned Agent',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/tmp/owned',
				groupId: null,
				groupName: null,
				groupEmoji: null,
			},
		];

		wsRoute.setCallbacks({
			isOriginAllowed: () => true,
			getSessions: (hostRoster) => {
				getSessionsCalls.push(hostRoster);
				return sessions;
			},
			getTheme: () => null,
			getBionifyReadingMode: () => false,
			getCustomCommands: () => [],
			getAutoRunStates: () => new Map(),
			getLiveSessionInfo: () => undefined,
			isSessionLive: () => false,
			onClientConnect: (client) => connectedClients.push(client),
			onClientDisconnect: () => {},
			onClientError: () => {},
			handleMessage: () => {},
		});

		const devices = new PairedDevices();
		let host: PairingHost | undefined;
		registerLiteConnectionRoutes(server, {
			getHost: () => host,
			webDesktopPath: null,
			webAssetsPath: null,
			apiRoutes: { registerRoutes: () => {} } as never,
			wsRoute,
			getHostStatus: async () => ({}) as never,
		});

		await server.listen({ host: '127.0.0.1', port: 0 });
		const { port } = server.server.address() as AddressInfo;
		const origin = 'https://station.synthetic.ts.net';
		const hostHeader = new URL(origin).host;
		host = await PairingHost.create(
			'Station Host',
			'inst-host',
			[origin],
			Date.now,
			false,
			devices,
			() => true
		);

		const liteCred = 'L'.repeat(43) + '.' + '1'.repeat(43);
		const fedCred = 'F'.repeat(43) + '.' + '2'.repeat(43);
		await devices.add(liteCred, 'Lite Phone', 'inst-host', origin);
		await devices.add(fedCred, 'Hub Desktop', 'inst-host', origin, 'federation');

		// 1. Lite-only device requesting ?federationPeer=1 must be rejected with 4403.
		const rejectedClose = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${CONNECT_PATH}/ws?federationPeer=1`, {
				headers: { host: hostHeader, [ADMISSION_HEADER]: liteCred },
			});
			sockets.push(ws);
			ws.on('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
			ws.on('error', reject);
		});
		expect(rejectedClose.code).toBe(4403);
		expect(rejectedClose.reason).toContain('Federation access was not granted');
		expect(connectedClients).toHaveLength(0);

		// 2. Lite-only device connecting without ?federationPeer=1 succeeds normally without federationPeer.
		const liteFrames: Array<Record<string, unknown>> = [];
		await new Promise<void>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${CONNECT_PATH}/ws`, {
				headers: { host: hostHeader, [ADMISSION_HEADER]: liteCred },
			});
			sockets.push(ws);
			ws.on('message', (raw) => {
				const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
				liteFrames.push(parsed);
				if (liteFrames.some((f) => f.type === 'sessions_list')) resolve();
			});
			ws.on('close', (code) => reject(new Error(`Unexpected close: ${code}`)));
			ws.on('error', reject);
		});
		expect(connectedClients).toHaveLength(1);
		expect(connectedClients[0].federationPeer).toBeUndefined();
		expect(liteFrames.find((f) => f.type === 'connected')?.federationPeer).toBeUndefined();
		expect(getSessionsCalls).toEqual([false]);

		// 3. Federation-approved device requesting ?federationPeer=1&queueChanges=1 succeeds.
		const frames: Array<Record<string, unknown>> = [];
		await new Promise<void>((resolve, reject) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${port}${CONNECT_PATH}/ws?federationPeer=1&${QUEUE_CHANGES_QUERY_PARAM}=1`,
				{ headers: { host: hostHeader, [ADMISSION_HEADER]: fedCred } }
			);
			sockets.push(ws);
			ws.on('message', (raw) => {
				const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
				frames.push(parsed);
				if (frames.some((f) => f.type === 'sessions_list')) resolve();
			});
			ws.on('close', (code) => reject(new Error(`Unexpected close: ${code}`)));
			ws.on('error', reject);
		});

		expect(connectedClients).toHaveLength(2);
		expect(connectedClients[1].federationPeer).toBe(true);
		expect(connectedClients[1].readsQueueChanges).toBe(true);
		expect(connectedClients[1].cliAuthenticated).toBe(false);
		expect(getSessionsCalls).toEqual([false, 'owned']);

		const connectedFrame = frames.find((f) => f.type === 'connected');
		expect(connectedFrame?.federationPeer).toBe(true);
	});

	it('delivers bridge.event and queue_changed frames to federationPeer clients and counts them in getCliClientCounts()', () => {
		const service = new BroadcastService();
		const fedChangesSocket = makeMockSocket();
		const fedWholeSocket = makeMockSocket();
		const browserSocket = makeMockSocket();

		const clients = new Map<string, WebClient>([
			[
				'fed-changes',
				{
					id: 'fed-changes',
					socket: fedChangesSocket,
					connectedAt: Date.now(),
					cliAuthenticated: false,
					federationPeer: true,
					readsQueueChanges: true,
				},
			],
			[
				'fed-whole',
				{
					id: 'fed-whole',
					socket: fedWholeSocket,
					connectedAt: Date.now(),
					cliAuthenticated: false,
					federationPeer: true,
				},
			],
			[
				'browser',
				{
					id: 'browser',
					socket: browserSocket,
					connectedAt: Date.now(),
					cliAuthenticated: false,
					bridgeClient: true,
				},
			],
		]);
		service.setGetWebClientsCallback(() => clients);

		expect(service.getCliClientCounts()).toEqual({
			'queue-changes': 1,
			'whole-queue': 1,
		});

		// Bridge event reaches federationPeer (not dropped as legacy client) and browser.
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:transcriptSync',
			args: [{ sessionId: 's1' }],
		});
		expect(fedChangesSocket.send).toHaveBeenCalledTimes(1);
		expect(fedWholeSocket.send).toHaveBeenCalledTimes(1);
		expect(browserSocket.send).toHaveBeenCalledTimes(1);

		// CLI-scoped queue_changed (queue-changes audience) reaches only fed-changes.
		service.broadcastToCliClients(
			{
				type: 'queue_changed',
				sessionId: 's1',
				changes: { seq: 1, base: 0, order: [], changed: [] },
			},
			'queue-changes'
		);
		expect(fedChangesSocket.send).toHaveBeenCalledTimes(2);
		expect(fedWholeSocket.send).toHaveBeenCalledTimes(1);
		expect(browserSocket.send).toHaveBeenCalledTimes(1);

		// CLI-scoped queue_changed (whole-queue audience) reaches only fed-whole.
		service.broadcastToCliClients(
			{ type: 'queue_changed', sessionId: 's1', items: [] },
			'whole-queue'
		);
		expect(fedChangesSocket.send).toHaveBeenCalledTimes(2);
		expect(fedWholeSocket.send).toHaveBeenCalledTimes(2);
		expect(browserSocket.send).toHaveBeenCalledTimes(1);

		// Browser-scoped frame skips federationPeer clients and reaches browser only.
		service.broadcastToBrowsers({
			type: 'bridge.event',
			channel: 'sessions:lifecycleSync',
			args: [{ added: [], removedIds: [] }],
		});
		expect(fedChangesSocket.send).toHaveBeenCalledTimes(2);
		expect(fedWholeSocket.send).toHaveBeenCalledTimes(2);
		expect(browserSocket.send).toHaveBeenCalledTimes(2);
	});

	it('refuses federation:* channels on handleBridgeInvoke and handleBridgeSend from federationPeer sockets', async () => {
		const invokeSpy = vi.fn().mockResolvedValue({ ok: true });
		const sendSpy = vi.fn();
		hoisted.invokeHandlers.set('federation:listPeers', invokeSpy);
		hoisted.sendListeners.set('federation:sync', sendSpy);

		const fedClient = {
			id: 'fed-peer-1',
			cli: false,
			federationPeer: true,
			socket: makeMockSocket(),
			isAuthorized: () => true,
		};
		const sentFrames: object[] = [];

		await handleBridgeInvoke(
			fedClient,
			{ type: 'bridge.invoke', requestId: 'req-1', channel: 'federation:listPeers', args: [] },
			(_client, payload) => sentFrames.push(payload)
		);
		expect(invokeSpy).not.toHaveBeenCalled();
		expect(sentFrames).toEqual([
			{
				type: 'bridge.response',
				requestId: 'req-1',
				ok: false,
				error: remoteDeniedChannelError('federation:listPeers'),
			},
		]);

		await handleBridgeSend(fedClient, {
			type: 'bridge.send',
			channel: 'federation:sync',
			args: [],
		});
		expect(sendSpy).not.toHaveBeenCalled();

		// Allowed non-federation channels still pass event.federationPeer === true to the handler.
		let capturedEvent: unknown;
		hoisted.invokeHandlers.set('sessions:getAll', (event) => {
			capturedEvent = event;
			return [];
		});
		await handleBridgeInvoke(
			fedClient,
			{ type: 'bridge.invoke', requestId: 'req-2', channel: 'sessions:getAll', args: [] },
			(_client, payload) => sentFrames.push(payload)
		);
		expect(isFederationPeerBridgeInvokeEvent(capturedEvent)).toBe(true);
	});

	it('sanitizes secret fields from federation:event payloads in broadcastBridgeEvent', () => {
		hoisted.allowFederationEvent = true;
		const broadcastService = new BroadcastService();
		const socket = makeMockSocket();
		broadcastService.setGetWebClientsCallback(
			() =>
				new Map([
					[
						'browser-1',
						{
							id: 'browser-1',
							socket,
							connectedAt: Date.now(),
							bridgeClient: true,
						},
					],
				])
		);
		installWebContentsBridgeHook(broadcastService);

		broadcastBridgeEvent('federation:event', [
			{
				peerId: 'station-1',
				name: 'Workstation',
				apiKey: 'sk-super-secret',
				accessToken: 'tok-secret',
				nested: { password: 'pw', customEnvVars: { SECRET: '1' }, safe: 'visible' },
			},
		]);

		expect(socket.send).toHaveBeenCalledTimes(1);
		const frame = JSON.parse(vi.mocked(socket.send).mock.calls[0][0] as string) as {
			channel: string;
			args: Array<Record<string, unknown>>;
		};
		expect(frame.channel).toBe('federation:event');
		expect(frame.args[0]).toEqual({
			peerId: 'station-1',
			name: 'Workstation',
			nested: { safe: 'visible' },
		});
	});

	it('filters both station pointers and individually lifted pointers when hostRoster is owned', () => {
		const stored = [
			{ id: 'local-1', name: 'Local Agent' },
			{
				id: 'lifted-1',
				name: 'Individually Lifted',
				liftedTo: { peer: 'peer-b', agentId: 'b-1', at: 100 },
			},
			{
				id: 'station-1',
				name: 'Station Pointer',
				liftedTo: { peer: 'peer-b', agentId: 'b-2', at: 200, stationRemoteId: 'ssh-b' },
			},
		];
		let getSessions!: GetSessionsCallback;
		const server = {
			registerCallbacks: (partial: { getSessions?: GetSessionsCallback }) => {
				if (partial.getSessions) getSessions = partial.getSessions;
			},
		};
		registerSessionCallbacks(
			server as never,
			{
				sessionsStore: { get: () => stored },
				groupsStore: { get: () => [] },
				getProcessManager: () => null,
			} as never
		);

		expect(getSessions().map((s) => s.id)).toEqual(['local-1', 'lifted-1', 'station-1']);
		expect(getSessions(true).map((s) => s.id)).toEqual(['local-1', 'lifted-1']);
		expect(getSessions('owned').map((s) => s.id)).toEqual(['local-1']);
	});
});

/**
 * @file federationPairedCommand.test.ts
 * @description Tests for the CLI-only WebSocket `federation_command` actions added for
 * zero-SSH paired stations, shared `FederationPairingSession`, remote agent creation,
 * and remote provider/model inspection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { MirrorPeerSummary } from '../../../../shared/maestro-lib/client/peer-mirror';
import type { DiscoveryPairingState } from '../../../../shared/lite-discovery';

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));

const PEERS: MirrorPeerSummary[] = [
	{
		peerId: 'mac-studio',
		remoteId: 'paired:station-1',
		name: 'Mac Studio',
		connection: 'connected',
		agentCount: 1,
		transport: 'paired',
		transportKind: 'tailscale',
	},
];

const service = {
	peers: vi.fn(() => PEERS),
	reconnect: vi.fn(async () => ({ ok: true, peer: PEERS[0] })),
	createAgent: vi.fn(async () => ({
		ok: true as const,
		agent: {
			id: 'remote-agent-1',
			name: 'Worker',
			toolType: 'claude-code',
			cwd: '/srv/app',
			aiTabs: [],
		},
	})),
	listProviders: vi.fn(async () => ({
		ok: true as const,
		providers: [{ id: 'claude-code', name: 'Claude Code', available: true, version: '2.0.0' }],
	})),
	listModels: vi.fn(async () => ({
		ok: true as const,
		models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
	})),
};

const running = vi.hoisted(() => ({ on: true }));

vi.mock('../../../../main/federation', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/federation')>()),
	getPeerMirrorService: () => (running.on ? service : null),
}));

import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';
import {
	createPairedStationsStore,
	setPairedStationsStoreForTests,
	type PairedStationsStore,
} from '../../../../main/federation/paired-stations-store';
import {
	createFederationStationsStore,
	setFederationStationsStoreForTests,
	type FederationStationsStore,
} from '../../../../main/federation/stations-store';
import {
	FEDERATION_STATIONS_CHANGED_CHANNEL,
	ensureSharedFederationPairingSession,
	setFederationDeviceCredentialsForTests,
	setSharedFederationPairingSession,
	setSharedFederationPairingSessionFactory,
	setSharedFederationSafeSend,
	type FederationPairingSession,
} from '../../../../main/federation/pairing-session';
import type { DeviceCredentials } from '../../../../main/lite/device-credentials';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../../shared/federationCommands';

const EMPTY_PAIR_STATE: DiscoveryPairingState = {
	discovery: {
		running: false,
		generation: 0,
		candidates: [],
		errors: [],
		sources: {},
	},
	pairing: { phase: 'idle' },
};

function makeClient(cli: boolean): WebClient {
	return {
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: cli ? 'cli-1' : 'browser-1',
		connectedAt: 0,
		...(cli ? { cli: true } : {}),
	};
}

function lastResponse(c: WebClient): Record<string, unknown> {
	const calls = (c.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

describe('federation_command paired-station, pairing, and remote agent actions', () => {
	let handler: WebSocketMessageHandler;
	let tempDir: string;
	let pairedStore: PairedStationsStore;
	let stationsStore: FederationStationsStore;
	let safeSend: ReturnType<typeof vi.fn>;
	let credentials: { forget: ReturnType<typeof vi.fn> };
	let fakePairingSession: {
		status: ReturnType<typeof vi.fn>;
		start: ReturnType<typeof vi.fn>;
		stop: ReturnType<typeof vi.fn>;
		importInvitation: ReturnType<typeof vi.fn>;
		request: ReturnType<typeof vi.fn>;
		submit: ReturnType<typeof vi.fn>;
		cancel: ReturnType<typeof vi.fn>;
		close: ReturnType<typeof vi.fn>;
	};

	async function send(c: WebClient, payload: Record<string, unknown>) {
		const sendMock = c.socket.send as ReturnType<typeof vi.fn>;
		const before = sendMock.mock.calls.length;
		handler.handleMessage(c, {
			type: 'federation_command',
			requestId: 'req-1',
			...payload,
		} as never);
		await vi.waitFor(
			() => {
				expect(sendMock.mock.calls.length).toBeGreaterThan(before);
			},
			{ interval: 5 }
		);
		return lastResponse(c);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		running.on = true;
		tempDir = mkdtempSync(join(tmpdir(), 'maestro-fed-ws-paired-'));
		pairedStore = createPairedStationsStore({ userDataDir: tempDir });
		stationsStore = createFederationStationsStore({ userDataDir: tempDir });
		safeSend = vi.fn();
		credentials = { forget: vi.fn(async () => undefined) };

		fakePairingSession = {
			status: vi.fn(() => EMPTY_PAIR_STATE),
			start: vi.fn(async () => ({
				...EMPTY_PAIR_STATE,
				discovery: { ...EMPTY_PAIR_STATE.discovery, running: true, generation: 1 },
			})),
			stop: vi.fn(async () => undefined),
			importInvitation: vi.fn(async () => ({
				...EMPTY_PAIR_STATE,
				discovery: { ...EMPTY_PAIR_STATE.discovery, generation: 2 },
			})),
			request: vi.fn(async () => ({
				...EMPTY_PAIR_STATE,
				pairing: { phase: 'pin-issued', instanceId: 'remote-inst-1' },
			})),
			submit: vi.fn(async () => ({
				...EMPTY_PAIR_STATE,
				pairing: { phase: 'connected', instanceId: 'remote-inst-1' },
			})),
			cancel: vi.fn(async () => EMPTY_PAIR_STATE),
			close: vi.fn(),
		};

		setPairedStationsStoreForTests(pairedStore);
		setFederationStationsStoreForTests(stationsStore);
		setFederationDeviceCredentialsForTests(credentials as unknown as DeviceCredentials);
		setSharedFederationSafeSend(safeSend);
		setSharedFederationPairingSessionFactory(null);
		setSharedFederationPairingSession(fakePairingSession as unknown as FederationPairingSession);

		handler = new WebSocketMessageHandler();
		handler.setCallbacks({} as never);
	});

	afterEach(() => {
		setPairedStationsStoreForTests(null);
		setFederationStationsStoreForTests(null);
		setFederationDeviceCredentialsForTests(null);
		setSharedFederationSafeSend(null);
		setSharedFederationPairingSession(null);
		setSharedFederationPairingSessionFactory(null);
		rmSync(tempDir, { recursive: true, force: true });
	});

	it('refuses browser (non-CLI) clients on every new action without side effects', async () => {
		const browser = makeClient(false);
		const actions = [
			{ action: 'paired-list' },
			{ action: 'paired-remove', remoteId: 'paired:station-1' },
			{ action: 'pair-status' },
			{ action: 'pair-start', tailscale: true },
			{ action: 'pair-stop' },
			{ action: 'pair-import', invitation: 'https://host.trycloudflare.com' },
			{ action: 'pair-request', key: 'host:1', generation: 1, name: 'Studio' },
			{ action: 'pair-submit', pin: '123456' },
			{ action: 'pair-cancel' },
			{
				action: 'create-agent',
				peer: 'mac-studio',
				createInput: { name: 'W', provider: 'claude-code', cwd: '/srv/app' },
			},
			{ action: 'providers', peer: 'mac-studio' },
			{ action: 'models', peer: 'mac-studio', provider: 'claude-code' },
		];

		for (const payload of actions) {
			const res = await send(browser, payload);
			expect(res).toMatchObject({
				type: 'federation_command_result',
				success: false,
				error: 'Federation is not available over the web interface',
			});
		}
		expect(fakePairingSession.status).not.toHaveBeenCalled();
		expect(fakePairingSession.start).not.toHaveBeenCalled();
		expect(service.createAgent).not.toHaveBeenCalled();
		expect(service.listProviders).not.toHaveBeenCalled();
		expect(service.listModels).not.toHaveBeenCalled();
	});

	it('lists and removes paired stations, unlinks, broadcasts stationsChanged, and forgets credentials even with mirror off', async () => {
		running.on = false;
		await pairedStore.upsert({
			stationId: 'paired:station-1',
			displayName: 'Mac Studio',
			instanceId: 'inst-1',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.10:4123',
				tailscaleNodeId: 'node-1',
			},
			enabled: true,
			createdAt: 1_700_000_000_000,
		});
		await stationsStore.link({ remoteId: 'paired:station-1', name: 'Mac Studio' });

		const listed = await send(makeClient(true), { action: 'paired-list' });
		expect(listed).toMatchObject({
			success: true,
			pairedStations: [expect.objectContaining({ stationId: 'paired:station-1' })],
		});

		const missingId = await send(makeClient(true), { action: 'paired-remove' });
		expect(missingId).toMatchObject({
			success: false,
			error: 'Name the paired station by its station ID',
		});

		const removed = await send(makeClient(true), {
			action: 'paired-remove',
			remoteId: 'paired:station-1',
		});
		expect(removed).toMatchObject({ success: true, removed: true });
		expect(pairedStore.list()).toEqual([]);

		const links = await stationsStore.list();
		expect(links.find((l) => l.remoteId === 'paired:station-1')).toMatchObject({ linked: false });
		expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
		expect(credentials.forget).toHaveBeenCalledWith(
			'http://100.64.0.10:4123',
			undefined,
			'federation'
		);
	});

	it('drives the shared FederationPairingSession singleton across all pair-* actions', async () => {
		running.on = false;
		expect(await ensureSharedFederationPairingSession()).toBe(fakePairingSession);

		expect(await send(makeClient(true), { action: 'pair-status' })).toMatchObject({
			success: true,
			pairState: EMPTY_PAIR_STATE,
		});

		expect(
			await send(makeClient(true), { action: 'pair-start', tailscale: false, lan: true })
		).toMatchObject({
			success: true,
			pairState: expect.objectContaining({
				discovery: expect.objectContaining({ running: true, generation: 1 }),
			}),
		});
		expect(fakePairingSession.start).toHaveBeenCalledWith({ tailscale: false, lan: true });

		expect(
			await send(makeClient(true), {
				action: 'pair-import',
				invitation: 'https://example.trycloudflare.com',
			})
		).toMatchObject({ success: true });
		expect(fakePairingSession.importInvitation).toHaveBeenCalledWith(
			'https://example.trycloudflare.com'
		);

		expect(
			await send(makeClient(true), {
				action: 'pair-request',
				key: 'host:inst-1',
				generation: 2,
				name: 'Mac Studio',
			})
		).toMatchObject({
			success: true,
			pairState: expect.objectContaining({
				pairing: expect.objectContaining({ phase: 'pin-issued' }),
			}),
		});
		expect(fakePairingSession.request).toHaveBeenCalledWith({
			key: 'host:inst-1',
			generation: 2,
			name: 'Mac Studio',
		});

		expect(await send(makeClient(true), { action: 'pair-submit', pin: '654321' })).toMatchObject({
			success: true,
			pairState: expect.objectContaining({
				pairing: expect.objectContaining({ phase: 'connected' }),
			}),
		});
		expect(fakePairingSession.submit).toHaveBeenCalledWith('654321');

		expect(await send(makeClient(true), { action: 'pair-cancel' })).toMatchObject({
			success: true,
			pairState: EMPTY_PAIR_STATE,
		});
		expect(fakePairingSession.cancel).toHaveBeenCalledTimes(1);

		expect(await send(makeClient(true), { action: 'pair-stop' })).toMatchObject({
			success: true,
			pairState: EMPTY_PAIR_STATE,
		});
		expect(fakePairingSession.stop).toHaveBeenCalledTimes(1);
	});

	it('validates pair-import, pair-request, and pair-submit inputs', async () => {
		expect(await send(makeClient(true), { action: 'pair-import', invitation: '  ' })).toMatchObject(
			{
				success: false,
				error: 'Host invitation required',
			}
		);
		expect(
			await send(makeClient(true), { action: 'pair-request', generation: 1, name: 'X' })
		).toMatchObject({
			success: false,
			error: 'Missing candidate key',
		});
		expect(
			await send(makeClient(true), { action: 'pair-request', key: 'k', generation: '1' })
		).toMatchObject({
			success: false,
			error: 'Missing discovery generation',
		});
		expect(await send(makeClient(true), { action: 'pair-submit', pin: '' })).toMatchObject({
			success: false,
			error: 'PIN required',
		});
	});

	it('forwards create-agent, providers, and models to PeerMirrorService and rejects when stopped', async () => {
		const createInput = {
			name: 'Worker',
			provider: 'claude-code',
			cwd: '/srv/app',
			model: 'claude-sonnet-4-5',
		};
		const created = await send(makeClient(true), {
			action: 'create-agent',
			peer: 'Mac Studio',
			createInput,
		});
		expect(created).toMatchObject({
			success: true,
			createdAgent: expect.objectContaining({ id: 'remote-agent-1', name: 'Worker' }),
		});
		expect(service.createAgent).toHaveBeenCalledWith('mac-studio', createInput);

		// Also accepts explicit remoteId directly.
		await send(makeClient(true), {
			action: 'create-agent',
			remoteId: 'paired:station-1',
			createInput,
		});
		expect(service.createAgent).toHaveBeenLastCalledWith(
			{ remoteId: 'paired:station-1' },
			createInput
		);

		const providers = await send(makeClient(true), {
			action: 'providers',
			peer: 'paired:station-1',
		});
		expect(providers).toMatchObject({
			success: true,
			providers: [{ id: 'claude-code', name: 'Claude Code', available: true, version: '2.0.0' }],
		});
		expect(service.listProviders).toHaveBeenCalledWith('mac-studio');

		const models = await send(makeClient(true), {
			action: 'models',
			peer: 'mac-studio',
			provider: 'claude-code',
			refresh: true,
		});
		expect(models).toMatchObject({
			success: true,
			models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
		});
		expect(service.listModels).toHaveBeenCalledWith('mac-studio', 'claude-code', true);

		// Validation errors.
		expect(
			await send(makeClient(true), {
				action: 'create-agent',
				peer: 'mac-studio',
				createInput: { name: 'W' },
			})
		).toMatchObject({
			success: false,
			error: 'Agent creation input requires name, provider, and cwd.',
		});
		expect(await send(makeClient(true), { action: 'models', peer: 'mac-studio' })).toMatchObject({
			success: false,
			error: 'Name the provider to list models for',
		});

		// PeerMirrorService stopped.
		running.on = false;
		expect(await send(makeClient(true), { action: 'providers', peer: 'mac-studio' })).toMatchObject(
			{
				success: false,
				error: FEDERATION_NOT_RUNNING_MESSAGE,
			}
		);
		expect(
			await send(makeClient(true), { action: 'create-agent', peer: 'mac-studio', createInput })
		).toMatchObject({
			success: false,
			error: FEDERATION_NOT_RUNNING_MESSAGE,
		});
	});

	it('lists the computers paired with this one and changes their network access, for the CLI only', async () => {
		const laptop = { id: 'laptop', name: 'Laptop', instanceId: 'me', origin: 'x', createdAt: 5 };
		const change = vi.fn(async (_id: string, allowed: boolean) => ({
			...laptop,
			networkAccess: allowed,
		}));
		handler.setCallbacks({
			getFederationDevices: async () => [laptop],
			setFederationDeviceNetworkAccess: change,
		});
		const summary = { id: 'laptop', name: 'Laptop', createdAt: 5 };
		expect(await send(makeClient(true), { action: 'device-list' })).toMatchObject({
			success: true,
			devices: [{ ...summary, networkAccess: false }],
		});

		const on = { action: 'device-network-access', deviceId: 'laptop', allowed: true };
		expect(await send(makeClient(true), on)).toMatchObject({
			success: true,
			devices: [{ ...summary, networkAccess: true }],
		});
		expect(change).toHaveBeenCalledExactlyOnceWith('laptop', true);

		// A paired computer is a Federation peer on this socket, and never the CLI.
		const peer = { ...makeClient(false), federationPeer: true } as WebClient;
		expect(await send(peer, on)).toMatchObject({ success: false });
		expect(await send(makeClient(true), { ...on, allowed: 'yes' })).toMatchObject({
			success: false,
		});
		expect(change).toHaveBeenCalledTimes(1);
	});
});

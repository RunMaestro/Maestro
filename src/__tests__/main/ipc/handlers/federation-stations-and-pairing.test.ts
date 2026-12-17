/**
 * Tests for zero-SSH Federation stations persistence IPCs, remote createAgent/providers/models
 * IPCs, desktop-only pairing/paired-stations IPCs (P0.7), and `FederationPairingSession`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: { getVersion: () => '1.0.0' },
	})
);
vi.mock('../../../../main/maestro-cli-manager', () => ({
	resolveBundledCliPathSync: () => null,
}));
vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (win: unknown) => Boolean(win),
}));
vi.mock('../../../../main/utils/agent-busy', () => ({
	isAgentBusy: () => false,
}));

import {
	FEDERATION_DESKTOP_ONLY_CHANNELS,
	registerFederationHandlers,
} from '../../../../main/ipc/handlers/federation';
import {
	__resetDesktopOnlyChannelsForTests,
	isDesktopOnlyChannel,
} from '../../../../main/ipc/desktop-only-channels';
import {
	createFederationStationsStore,
	createPairedStationsStore,
	isPairedStationId,
	setPeerMirrorServiceForTests,
	type FederationStationsStore,
	type PairedStationConfig,
	type PairedStationsStore,
	type PeerMirrorService,
} from '../../../../main/federation';
import {
	FEDERATION_PAIR_STATE_CHANNEL,
	FEDERATION_STATIONS_CHANGED_CHANNEL,
	FederationPairingSession,
	type PairingControllerLike,
} from '../../../../main/federation/pairing-session';
import {
	DiscoveryController,
	type DiscoveredConnection,
} from '../../../../main/lite/discovery/controller';
import type { DeviceCredentials } from '../../../../main/lite/device-credentials';
import type { DiscoveryPairingState } from '../../../../shared/lite-discovery';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../../shared/federationCommands';

const DESKTOP_EVENT = {
	sender: { id: 1, isDestroyed: () => false },
	senderFrame: { url: 'app://maestro' },
};

const BRIDGE_EVENT = {
	type: 'bridge',
	senderFrame: null,
	frameId: -1,
	processId: -1,
};

const EMPTY_PAIRING_STATE: DiscoveryPairingState = {
	discovery: {
		running: false,
		generation: 0,
		candidates: [],
		errors: [],
		sources: {},
	},
	pairing: { phase: 'idle' },
};

function makeFakeCredentials() {
	return {
		get: vi.fn(async () => undefined),
		save: vi.fn(async () => undefined),
		forget: vi.fn(async () => undefined),
		assertAvailable: vi.fn(),
		partitionKeysForOrigin: vi.fn(async () => []),
	} as unknown as DeviceCredentials & {
		get: ReturnType<typeof vi.fn>;
		save: ReturnType<typeof vi.fn>;
		forget: ReturnType<typeof vi.fn>;
	};
}

describe('Federation stations, agent creation, and pairing IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const safeSend = vi.fn();
	let tempDir: string;
	let stationsStore: FederationStationsStore;
	let pairedStationsStore: PairedStationsStore;
	let credentials: ReturnType<typeof makeFakeCredentials>;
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

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), 'maestro-fed-ipc-'));
		stationsStore = createFederationStationsStore({ userDataDir: tempDir });
		pairedStationsStore = createPairedStationsStore({ userDataDir: tempDir });
		credentials = makeFakeCredentials();
		fakePairingSession = {
			status: vi.fn(() => EMPTY_PAIRING_STATE),
			start: vi.fn(async () => ({
				...EMPTY_PAIRING_STATE,
				discovery: { ...EMPTY_PAIRING_STATE.discovery, running: true, generation: 1 },
			})),
			stop: vi.fn(async () => undefined),
			importInvitation: vi.fn(async () => EMPTY_PAIRING_STATE),
			request: vi.fn(async () => ({
				...EMPTY_PAIRING_STATE,
				pairing: { phase: 'pin-issued', instanceId: 'remote-inst-1' },
			})),
			submit: vi.fn(async () => ({
				...EMPTY_PAIRING_STATE,
				pairing: { phase: 'connected', instanceId: 'remote-inst-1' },
			})),
			cancel: vi.fn(async () => EMPTY_PAIRING_STATE),
			close: vi.fn(),
		};

		__resetDesktopOnlyChannelsForTests();
		ipc.clear();
		safeSend.mockReset();
		setPeerMirrorServiceForTests(null);

		registerFederationHandlers({
			readSessions: () => [],
			readSshRemotes: () => [],
			readAgentConfigs: () => ({}),
			getMainWindow: () => ({ webContents: DESKTOP_EVENT.sender }) as never,
			getProcessManager: () => null,
			readAutoMove: () => false,
			hosting: { isOn: () => true, watch: () => () => undefined },
			safeSend,
			getSelfInstanceId: () => 'self-instance-id',
			stationsStore,
			pairedStationsStore,
			pairingSession: fakePairingSession as unknown as FederationPairingSession,
			deviceCredentials: credentials,
		});
	});

	afterEach(() => {
		setPeerMirrorServiceForTests(null);
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe('stations persistence IPCs', () => {
		it('lists, links, unlinks, and broadcasts federation:stationsChanged', async () => {
			expect(await ipc.invoke('federation:stations')).toEqual([]);

			const afterLink = await ipc.invoke('federation:linkStation', {
				remoteId: 'remote-1',
				name: 'Build Box',
				peerId: 'peer-1',
			});
			expect(afterLink).toHaveLength(1);
			expect(afterLink[0]).toMatchObject({
				remoteId: 'remote-1',
				name: 'Build Box',
				peerId: 'peer-1',
				linked: true,
			});
			expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, afterLink);

			safeSend.mockClear();
			const afterUnlink = await ipc.invoke('federation:unlinkStation', 'remote-1');
			expect(afterUnlink).toHaveLength(1);
			expect(afterUnlink[0]).toMatchObject({
				remoteId: 'remote-1',
				name: 'Build Box',
				linked: false,
			});
			expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, afterUnlink);
		});

		it('migrates renderer stations idempotently and broadcasts only when records are added', async () => {
			await ipc.invoke('federation:unlinkStation', 'tombstoned-remote');
			safeSend.mockClear();

			const firstMigrate = await ipc.invoke('federation:migrateStations', [
				{ remoteId: 'tombstoned-remote', name: 'Old Name', linked: true },
				{ remoteId: 'migrated-remote', name: 'Studio Mac', linked: true },
			]);

			expect(firstMigrate).toHaveLength(2);
			expect(
				firstMigrate.find((r: { remoteId: string }) => r.remoteId === 'tombstoned-remote')
			).toMatchObject({ linked: false });
			expect(
				firstMigrate.find((r: { remoteId: string }) => r.remoteId === 'migrated-remote')
			).toMatchObject({ name: 'Studio Mac', linked: true });
			expect(safeSend).toHaveBeenCalledTimes(1);
			expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, firstMigrate);

			safeSend.mockClear();
			const secondMigrate = await ipc.invoke('federation:migrateStations', [
				{ remoteId: 'migrated-remote', name: 'Changed Name', linked: false },
			]);
			expect(secondMigrate).toEqual(firstMigrate);
			expect(safeSend).not.toHaveBeenCalled();
		});
	});

	describe('createAgent, listProviders, and listModels IPCs', () => {
		it('answers FEDERATION_NOT_RUNNING_MESSAGE when the peer mirror service is stopped', async () => {
			expect(
				await ipc.invoke('federation:createAgent', 'peer-1', {
					name: 'Worker',
					provider: 'claude-code',
					cwd: '/repo',
				})
			).toEqual({ ok: false, error: FEDERATION_NOT_RUNNING_MESSAGE });
			expect(await ipc.invoke('federation:listProviders', 'peer-1')).toEqual({
				ok: false,
				error: FEDERATION_NOT_RUNNING_MESSAGE,
			});
			expect(await ipc.invoke('federation:listModels', 'peer-1', 'claude-code', true)).toEqual({
				ok: false,
				error: FEDERATION_NOT_RUNNING_MESSAGE,
			});
		});

		it('forwards createAgent, listProviders, and listModels to PeerMirrorService', async () => {
			const createdAgent = {
				id: 'agent-99',
				name: 'Remote Worker',
				toolType: 'claude-code',
				cwd: '/srv/app',
				aiTabs: [],
			};
			const service = {
				createAgent: vi.fn(async () => ({ ok: true as const, agent: createdAgent })),
				listProviders: vi.fn(async () => ({
					ok: true as const,
					providers: [{ id: 'claude-code', name: 'Claude Code', available: true }],
				})),
				listModels: vi.fn(async () => ({
					ok: true as const,
					models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
				})),
			};
			setPeerMirrorServiceForTests(service as unknown as PeerMirrorService);

			const createRes = await ipc.invoke(
				'federation:createAgent',
				{ remoteId: 'paired:station-1' },
				{ name: 'Remote Worker', provider: 'claude-code', cwd: '/srv/app' }
			);
			expect(createRes).toEqual({ ok: true, agent: createdAgent });
			expect(service.createAgent).toHaveBeenCalledWith(
				{ remoteId: 'paired:station-1' },
				{ name: 'Remote Worker', provider: 'claude-code', cwd: '/srv/app' }
			);

			const providersRes = await ipc.invoke('federation:listProviders', 'peer-1');
			expect(providersRes).toEqual({
				ok: true,
				providers: [{ id: 'claude-code', name: 'Claude Code', available: true }],
			});
			expect(service.listProviders).toHaveBeenCalledWith('peer-1');

			const modelsRes = await ipc.invoke('federation:listModels', 'peer-1', 'claude-code', true);
			expect(modelsRes).toEqual({
				ok: true,
				models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
			});
			expect(service.listModels).toHaveBeenCalledWith('peer-1', 'claude-code', true);

			await ipc.invoke('federation:listModels', 'peer-1', 'claude-code');
			expect(service.listModels).toHaveBeenLastCalledWith('peer-1', 'claude-code', false);
		});
	});

	describe('desktop-only pairing and paired stations IPCs (P0.7)', () => {
		const desktopInvokeChannels = FEDERATION_DESKTOP_ONLY_CHANNELS.filter(
			(channel) => channel !== FEDERATION_PAIR_STATE_CHANNEL
		);

		it('marks every pairing and paired-station channel as desktop-only', () => {
			for (const channel of FEDERATION_DESKTOP_ONLY_CHANNELS) {
				expect(isDesktopOnlyChannel(channel)).toBe(true);
			}
			expect(isDesktopOnlyChannel(FEDERATION_PAIR_STATE_CHANNEL)).toBe(true);
			// Remote-safe channels must not be marked desktop-only.
			expect(isDesktopOnlyChannel('federation:stations')).toBe(false);
			expect(isDesktopOnlyChannel('federation:linkStation')).toBe(false);
			expect(isDesktopOnlyChannel('federation:createAgent')).toBe(false);
		});

		it('rejects synthetic bridge events and missing sender/frame on every desktop-only channel', async () => {
			for (const channel of desktopInvokeChannels) {
				await expect(ipc.invokeWithEvent(channel, BRIDGE_EVENT)).rejects.toThrow(
					/restricted to the Maestro desktop app/i
				);
				await expect(ipc.invokeWithEvent(channel, {})).rejects.toThrow(
					/restricted to the Maestro desktop app/i
				);
				await expect(
					ipc.invokeWithEvent(channel, { sender: DESKTOP_EVENT.sender, senderFrame: null })
				).rejects.toThrow(/restricted to the Maestro desktop app/i);
			}
		});

		it('lists and removes paired stations, unlinks from stations store, and forgets credentials', async () => {
			await pairedStationsStore.upsert({
				stationId: 'paired:station-1',
				displayName: 'Mac Studio',
				instanceId: 'remote-inst-1',
				transport: {
					kind: 'tailscale',
					origin: 'http://100.64.0.2:4123',
					tailscaleNodeId: 'node-123',
				},
				enabled: true,
				createdAt: 1_700_000_000_000,
			});
			await stationsStore.link({
				remoteId: 'paired:station-1',
				name: 'Mac Studio',
			});
			safeSend.mockClear();

			const listed = await ipc.invokeWithEvent('federation:listPairedStations', DESKTOP_EVENT);
			expect(listed).toHaveLength(1);
			expect(listed[0].stationId).toBe('paired:station-1');

			const removed = await ipc.invokeWithEvent(
				'federation:removePairedStation',
				DESKTOP_EVENT,
				'paired:station-1'
			);
			expect(removed).toBe(true);
			expect(pairedStationsStore.list()).toEqual([]);

			const links = await stationsStore.list();
			expect(links.find((item) => item.remoteId === 'paired:station-1')).toMatchObject({
				linked: false,
			});
			expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
			expect(credentials.forget).toHaveBeenCalledWith(
				'http://100.64.0.2:4123',
				undefined,
				'federation'
			);
		});

		it('unlinks a lingering paired station record on retry and ignores non-paired SSH IDs', async () => {
			await stationsStore.link({
				remoteId: 'paired:stale-1',
				name: 'Stale Mac',
			});
			await stationsStore.link({
				remoteId: 'ssh-remote-1',
				name: 'SSH Host',
			});
			safeSend.mockClear();

			// Non-paired SSH IDs must be rejected without touching their station link.
			const removedSsh = await ipc.invokeWithEvent(
				'federation:removePairedStation',
				DESKTOP_EVENT,
				'ssh-remote-1'
			);
			expect(removedSsh).toBe(false);
			expect(
				(await stationsStore.list()).find((item) => item.remoteId === 'ssh-remote-1')?.linked
			).toBe(true);

			// Paired config is already absent from pairedStationsStore, but station link still exists.
			const removed = await ipc.invokeWithEvent(
				'federation:removePairedStation',
				DESKTOP_EVENT,
				'paired:stale-1'
			);
			expect(removed).toBe(true);
			const links = await stationsStore.list();
			expect(links.find((item) => item.remoteId === 'paired:stale-1')).toMatchObject({
				linked: false,
			});
			expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
		});

		it('delegates pairing control IPCs to FederationPairingSession for desktop senders', async () => {
			expect(await ipc.invokeWithEvent('federation:pairStatus', DESKTOP_EVENT)).toEqual(
				EMPTY_PAIRING_STATE
			);
			await ipc.invokeWithEvent('federation:pairStart', DESKTOP_EVENT, {
				tailscale: true,
				lan: false,
			});
			expect(fakePairingSession.start).toHaveBeenCalledWith({ tailscale: true, lan: false });

			await ipc.invokeWithEvent(
				'federation:pairImport',
				DESKTOP_EVENT,
				'https://example.trycloudflare.com'
			);
			expect(fakePairingSession.importInvitation).toHaveBeenCalledWith(
				'https://example.trycloudflare.com'
			);

			await ipc.invokeWithEvent('federation:pairRequest', DESKTOP_EVENT, {
				key: 'host:remote-inst-1',
				generation: 1,
				name: 'Mac Studio',
			});
			expect(fakePairingSession.request).toHaveBeenCalledWith({
				key: 'host:remote-inst-1',
				generation: 1,
				name: 'Mac Studio',
			});

			await ipc.invokeWithEvent('federation:pairSubmit', DESKTOP_EVENT, '123456');
			expect(fakePairingSession.submit).toHaveBeenCalledWith('123456');

			await ipc.invokeWithEvent('federation:pairCancel', DESKTOP_EVENT);
			expect(fakePairingSession.cancel).toHaveBeenCalledTimes(1);

			await ipc.invokeWithEvent('federation:pairStop', DESKTOP_EVENT);
			expect(fakePairingSession.stop).toHaveBeenCalledTimes(1);
		});
	});
});

describe('FederationPairingSession', () => {
	let tempDir: string;
	let stationsStore: FederationStationsStore;
	let pairedStationsStore: PairedStationsStore;
	let credentials: ReturnType<typeof makeFakeCredentials>;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), 'maestro-fed-pair-'));
		stationsStore = createFederationStationsStore({ userDataDir: tempDir });
		pairedStationsStore = createPairedStationsStore({ userDataDir: tempDir });
		credentials = makeFakeCredentials();
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it('passes purpose="federation" and selfInstanceId to the controller, persists station, links it, and reconciles', async () => {
		const safeSend = vi.fn();
		const reconcilePeerMirror = vi.fn();
		let capturedPurpose: unknown;
		let capturedConnect: ((connection: DiscoveredConnection) => void) | undefined;
		let capturedChanged: (() => void) | undefined;

		const fakeController: PairingControllerLike = {
			snapshot: vi.fn(() => EMPTY_PAIRING_STATE),
			control: vi.fn(async () => undefined),
			close: vi.fn(),
		};

		const session = new FederationPairingSession({
			pairedStationsStore,
			stationsStore,
			credentials,
			selfInstanceId: () => 'local-self-id',
			safeSend,
			reconcilePeerMirror,
			now: () => 1_700_000_000_000,
			createController: (changed, _profiles, connect, _revoked, _creds, purpose) => {
				capturedChanged = changed;
				capturedConnect = connect;
				capturedPurpose = purpose;
				return fakeController;
			},
		});

		expect(capturedPurpose).toBe('federation');

		// State notifications push on federation:pairState.
		capturedChanged?.();
		expect(safeSend).toHaveBeenCalledWith(FEDERATION_PAIR_STATE_CHANNEL, EMPTY_PAIRING_STATE);

		// Reject self-pairing synchronously in connect callback and in completeConnection.
		const selfConnection: DiscoveredConnection = {
			profile: {
				id: 'discovered-1',
				name: 'This Mac',
				transport: 'tailscale',
				url: 'http://100.64.0.10:4123/.well-known/maestro/connect',
				instanceId: 'local-self-id',
			},
			capabilities: ['sessions'],
			credential: 'cred-token',
			peerId: 'node-self',
		};
		expect(() => capturedConnect?.(selfConnection)).toThrow(
			/Cannot pair this Maestro instance with itself/i
		);
		await expect(session.completeConnection(selfConnection)).rejects.toThrow(
			/Cannot pair this Maestro instance with itself/i
		);
		expect(pairedStationsStore.list()).toEqual([]);

		// Completing a valid Tailscale connection persists, links, broadcasts, and reconciles.
		safeSend.mockClear();
		capturedConnect?.({
			profile: {
				id: 'discovered-2',
				name: 'Mac Mini',
				transport: 'tailscale',
				url: 'http://100.64.0.42:4123/.well-known/maestro/connect',
				instanceId: 'remote-mac-mini',
			},
			capabilities: ['sessions'],
			credential: 'cred-token',
			peerId: 'node-mini',
		});
		await session.flushPending();

		const stations = pairedStationsStore.list();
		expect(stations).toHaveLength(1);
		expect(isPairedStationId(stations[0].stationId)).toBe(true);
		expect(stations[0]).toMatchObject({
			displayName: 'Mac Mini',
			instanceId: 'remote-mac-mini',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.42:4123',
				tailscaleNodeId: 'node-mini',
			},
			enabled: true,
			createdAt: 1_700_000_000_000,
		});

		const links = await stationsStore.list();
		expect(links).toHaveLength(1);
		expect(links[0]).toMatchObject({
			remoteId: stations[0].stationId,
			name: 'Mac Mini',
			linked: true,
		});
		expect(safeSend).toHaveBeenCalledWith(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
		expect(safeSend).toHaveBeenCalledWith(FEDERATION_PAIR_STATE_CHANNEL, EMPTY_PAIRING_STATE);
		expect(reconcilePeerMirror).toHaveBeenCalledTimes(1);

		// Re-pairing the same instanceId over HTTPS (Cloudflare) reuses stationId and maps transport to cloudflare.
		const originalStationId = stations[0].stationId;
		const repaired = await session.completeConnection({
			profile: {
				id: 'discovered-3',
				name: 'Mac Mini (Tunnel)',
				transport: 'https',
				url: 'https://new-tunnel.trycloudflare.com/.well-known/maestro/connect',
				instanceId: 'remote-mac-mini',
			},
			capabilities: ['sessions'],
			credential: 'cred-token-2',
		});
		expect(repaired.stationId).toBe(originalStationId);
		expect(repaired.transport).toEqual({
			kind: 'cloudflare',
			origin: 'https://new-tunnel.trycloudflare.com',
		});
		expect(repaired.createdAt).toBe(1_700_000_000_000);
		expect(pairedStationsStore.list()).toHaveLength(1);
		expect(reconcilePeerMirror).toHaveBeenCalledTimes(2);
	});

	it('DiscoveryController rejects self-pairing in pair-request before calling PairingClient', async () => {
		const controller = new DiscoveryController(
			() => undefined,
			() => [],
			() => undefined,
			() => undefined,
			credentials,
			'federation',
			() => 'self-host-123'
		);
		vi.spyOn(controller.discovery, 'select').mockReturnValue({
			key: 'host:self-host-123',
			id: 'self-host-123',
			name: 'My Own Host',
			endpoint: 'http://192.168.1.50:4123',
			source: 'lan',
			expiresAt: Date.now() + 60_000,
			availability: 'ready',
			connection: {
				path: '/.well-known/maestro/connect',
				authentication: 'device-pairing',
				admission: 'device',
				capabilities: ['sessions'],
			},
		});

		await expect(
			controller.control('pair-request', {
				key: 'host:self-host-123',
				generation: 1,
				name: 'My Own Host',
			})
		).rejects.toThrow(/Cannot pair this Maestro instance with itself/i);
		expect(credentials.get).not.toHaveBeenCalled();
		controller.close();
	});

	it('reports phase="finishing" until station persistence settles, then reports connected or cancelled error', async () => {
		const safeSend = vi.fn();
		let capturedConnect: ((connection: DiscoveredConnection) => void) | undefined;
		let capturedChanged: (() => void) | undefined;

		let resolveUpsert: ((value: PairedStationConfig) => void) | undefined;
		let rejectUpsert: ((reason?: unknown) => void) | undefined;
		const upsertSpy = vi.spyOn(pairedStationsStore, 'upsert');

		const connectedState: DiscoveryPairingState = {
			...EMPTY_PAIRING_STATE,
			pairing: { phase: 'connected' },
		};
		const fakeController: PairingControllerLike = {
			snapshot: vi.fn(() => connectedState),
			control: vi.fn(async () => undefined),
			close: vi.fn(),
		};

		const session = new FederationPairingSession({
			pairedStationsStore,
			stationsStore,
			credentials,
			safeSend,
			createController: (changed, _profiles, connect) => {
				capturedChanged = changed;
				capturedConnect = connect;
				return fakeController;
			},
		});

		const conn: DiscoveredConnection = {
			profile: {
				id: 'discovered-finishing',
				name: 'Studio Mac',
				transport: 'tailscale',
				url: 'http://100.64.0.99:4123/.well-known/maestro/connect',
				instanceId: 'remote-studio-mac',
			},
			capabilities: ['sessions'],
			credential: 'cred-token',
			peerId: 'node-studio',
		};

		// 1. Success path: while upsert is pending, status() and pushed snapshots report "finishing",
		// never "connected", until persistence completes.
		upsertSpy.mockImplementationOnce(
			() =>
				new Promise<PairedStationConfig>((resolve) => {
					resolveUpsert = resolve;
				})
		);
		capturedConnect?.(conn);
		capturedChanged?.();
		expect(session.status().pairing.phase).toBe('finishing');
		expect(safeSend).toHaveBeenLastCalledWith(
			FEDERATION_PAIR_STATE_CHANNEL,
			expect.objectContaining({ pairing: expect.objectContaining({ phase: 'finishing' }) })
		);

		resolveUpsert?.({
			stationId: 'paired:studio-1',
			displayName: 'Studio Mac',
			instanceId: 'remote-studio-mac',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.99:4123',
				tailscaleNodeId: 'node-studio',
			},
			enabled: true,
			createdAt: 1_700_000_000_000,
		});
		await session.flushPending();
		expect(session.status().pairing.phase).toBe('connected');
		expect(safeSend).toHaveBeenLastCalledWith(
			FEDERATION_PAIR_STATE_CHANNEL,
			expect.objectContaining({ pairing: expect.objectContaining({ phase: 'connected' }) })
		);

		// 2. Failure path: if persistence fails, status() moves from "finishing" to "cancelled" with error.
		safeSend.mockClear();
		upsertSpy.mockImplementationOnce(
			() =>
				new Promise<PairedStationConfig>((_resolve, reject) => {
					rejectUpsert = reject;
				})
		);
		capturedConnect?.(conn);
		expect(session.status().pairing.phase).toBe('finishing');

		rejectUpsert?.(new Error('disk full'));
		await session.flushPending();
		expect(session.status().pairing).toEqual({ phase: 'cancelled', error: 'disk full' });
		expect(safeSend).toHaveBeenLastCalledWith(
			FEDERATION_PAIR_STATE_CHANNEL,
			expect.objectContaining({ pairing: { phase: 'cancelled', error: 'disk full' } })
		);

		// 3. Superseded attempt failure must not overwrite a newer in-flight pairing attempt.
		let rejectFirst: ((error: Error) => void) | undefined;
		let resolveSecond: ((record: PairedStationConfig) => void) | undefined;
		upsertSpy.mockImplementationOnce(
			() =>
				new Promise<PairedStationConfig>((_resolve, reject) => {
					rejectFirst = reject;
				})
		);
		upsertSpy.mockImplementationOnce(
			() =>
				new Promise<PairedStationConfig>((resolve) => {
					resolveSecond = resolve;
				})
		);
		capturedConnect?.(conn);
		capturedConnect?.(conn);
		rejectFirst?.(new Error('stale failure'));
		await Promise.resolve();
		await Promise.resolve();
		expect(session.status().pairing.phase).toBe('finishing');
		resolveSecond?.({
			stationId: 'paired:studio-2',
			displayName: 'Studio Mac',
			instanceId: 'remote-studio-mac',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.99:4123',
				tailscaleNodeId: 'node-studio',
			},
			enabled: true,
			createdAt: 1_700_000_000_000,
		});
		await session.flushPending();
		expect(session.status().pairing.phase).toBe('connected');
	});

	it('skips saved credential reuse on interactive pair-request without deleting the existing grant and passes stationId to reconcilePeerMirror', async () => {
		const forgetMock = vi.fn(async () => undefined);
		const testCredentials = { forget: forgetMock } as unknown as DeviceCredentials;
		const reconcilePeerMirror = vi.fn();

		await pairedStationsStore.upsert({
			stationId: 'paired:revoked-1',
			displayName: 'Studio Mac',
			instanceId: 'remote-studio-mac',
			transport: {
				kind: 'tailscale',
				origin: 'http://100.64.0.99:4123',
				tailscaleNodeId: 'node-studio',
			},
			enabled: true,
			createdAt: 1_700_000_000_000,
		});

		const stateWithCandidate: DiscoveryPairingState = {
			discovery: {
				running: true,
				generation: 3,
				candidates: [
					{
						key: 'ts:studio',
						id: 'remote-studio-mac',
						name: 'Studio Mac',
						endpoint: 'http://100.64.0.99:4123',
						source: 'tailscale',
						expiresAt: Date.now() + 60_000,
						availability: 'ready',
					},
				],
				errors: [],
				sources: {},
			},
			pairing: { phase: 'awaiting-host' },
		};
		const controlMock = vi.fn(async () => undefined);
		const fakeController: PairingControllerLike = {
			snapshot: vi.fn(() => stateWithCandidate),
			control: controlMock,
			close: vi.fn(),
		};

		const session = new FederationPairingSession({
			pairedStationsStore,
			stationsStore,
			credentials: testCredentials,
			reconcilePeerMirror,
			createController: () => fakeController,
		});

		await session.request({ key: 'ts:studio', generation: 3, name: 'Build Box' });
		expect(forgetMock).not.toHaveBeenCalled();
		expect(controlMock).toHaveBeenCalledWith('pair-request', {
			key: 'ts:studio',
			generation: 3,
			name: 'Build Box',
			skipSavedCredential: true,
		});

		const saved = await session.completeConnection(
			{
				profile: {
					id: 'ts:studio',
					name: 'Studio Mac',
					transport: 'tailscale',
					url: 'http://100.64.0.99:4123/.well-known/maestro/connect',
					instanceId: 'remote-studio-mac',
				},
				capabilities: ['sessions'],
				credential: 'new-cred-token',
				peerId: 'node-studio',
			},
			'Build Box'
		);
		expect(saved.stationId).toBe('paired:revoked-1');
		expect(saved.displayName).toBe('Build Box');
		expect(reconcilePeerMirror).toHaveBeenCalledWith('paired:revoked-1');
	});

	it('maps raw protocol paired phase to finishing even before pendingCompletion is installed', () => {
		const pairedState: DiscoveryPairingState = {
			...EMPTY_PAIRING_STATE,
			pairing: { phase: 'paired' },
		};
		const fakeController: PairingControllerLike = {
			snapshot: vi.fn(() => pairedState),
			control: vi.fn(async () => undefined),
			close: vi.fn(),
		};
		const session = new FederationPairingSession({
			pairedStationsStore,
			stationsStore,
			credentials,
			createController: () => fakeController,
		});
		expect(session.status().pairing.phase).toBe('finishing');
	});

	it('completes cleanly when silent pair-request delivers synchronously during controller.control', async () => {
		let capturedConnect: ((connection: DiscoveredConnection) => void) | undefined;
		let currentPhase: DiscoveryPairingState['pairing']['phase'] = 'idle';
		const fakeController: PairingControllerLike = {
			snapshot: vi.fn(() => ({
				...EMPTY_PAIRING_STATE,
				pairing: { phase: currentPhase },
			})),
			control: vi.fn(async (action: string) => {
				if (action === 'pair-request') {
					currentPhase = 'connected';
					capturedConnect?.({
						profile: {
							id: 'ts:studio',
							name: 'Studio Mac',
							transport: 'tailscale',
							url: 'http://100.64.0.99:4123/.well-known/maestro/connect',
							instanceId: 'remote-silent-1',
						},
						capabilities: ['sessions'],
						credential: 'saved-cred-token',
						peerId: 'node-studio',
					});
				}
			}),
			close: vi.fn(),
		};

		const session = new FederationPairingSession({
			pairedStationsStore,
			stationsStore,
			credentials,
			createController: (_changed, _profiles, connect) => {
				capturedConnect = connect;
				return fakeController;
			},
		});

		const state = await session.request({
			key: 'ts:studio',
			generation: 1,
			name: 'Studio Mac',
			silent: true,
		});
		expect(state.pairing.phase).toBe('connected');
	});
});

import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostCue } from '../../../cli/services/host-cue';
import { startRuntimeHost } from '../../../cli/services/runtime-host';
import { CrewService } from '../../../main/crew/crew-service';
import {
	answerCrewMirrorMessage,
	buildLocalCrewMirrorEgressPayload,
	FederationCrewMirror,
	isRegulatedEnclaveRecord,
	parseRawCrewMirrorFrame,
	sanitizeCrewMirrorPayload,
	type FederationPeerClientSource,
} from '../../../main/crew/federation-crew-mirror';
import { isDesktopOnlyChannel } from '../../../main/ipc/desktop-only-channels';
import { isRemoteMethodAllowed } from '../../../main/web-server/handlers/bridgeDenyList';
import { CREW_FEDERATION_IPC_CHANNELS } from '../../../shared/crew/ipc';
import {
	CREW_FEDERATION_MAX_EDGES,
	CREW_FEDERATION_MAX_FRAME_BYTES,
	CREW_FEDERATION_MAX_NODES,
	CREW_FEDERATION_MAX_PEERS,
	CREW_MIRROR_REQUEST_TYPE,
	CREW_MIRROR_RESULT_TYPE,
	hasForbiddenCrewDtoKeys,
	type CrewGraphModel,
	type CrewTaskSession,
} from '../../../shared/crew/types';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { createWsMaestroClient } from '../../../shared/maestro-lib/client/ws-client';
import {
	getCrewMirrorSnapshot,
	setMaestroLibCrewMirrorProvider,
} from '../../../shared/maestro-lib/host';
import { createRequestHandler } from '../../../shared/maestro-lib/runtime/server-requests';
import { makeSettingsStore, makeTempDir, writeFlashmobBoard } from '../../helpers/crewFixtures';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

function makeValidPayload(overrides: Record<string, unknown> = {}) {
	return {
		tasks: [
			{
				taskId: 'task-1',
				workspaceHash: 'ws_abc',
				workspaceLabel: 'studio-repo',
				maestroSessionId: null,
				maestroTabId: null,
				flashmobSlug: 'slug-1',
				effortId: 'eff-1',
				sourceKind: 'board_only',
				title: 'Implement OAuth flow',
				promptPreview: 'Ship OAuth safely',
				status: 'running',
				progressPct: 55,
				engagedPersonas: ['neckbeard', 'edgelord'],
				tokensTotal: 12000,
				costUsd: 0.12,
				vvProduced: 4,
				boardAuditGates: {
					disjointOwnership: 'pass',
					verified1to4: 'pass',
					idempotentBoard: 'pass',
				},
				startedAtMs: 1_700_000_000_000,
				updatedAtMs: 1_700_000_001_000,
				endedAtMs: null,
			},
		],
		roster: [],
		alerts: [],
		graphsByTaskId: {},
		...overrides,
	};
}

function makePeerSource(
	peerId: string,
	hostLabel: string,
	getSnapshot: () => Promise<unknown>
): FederationPeerClientSource {
	return {
		peerId,
		hostLabel,
		connection: 'connected',
		client: { crewMirror: { getSnapshot } } as unknown as MaestroClient,
	};
}

function makeDeferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe('FederationCrewMirror (Floor #7 P0)', () => {
	afterEach(() => {
		setMaestroLibCrewMirrorProvider(() => ({ supported: false }));
	});

	it('rejects incoming Crew mirror frames > 256 KB strictly PRE-PARSE before JSON.parse', () => {
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			const oversized = 'x'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 1);
			expect(parseRawCrewMirrorFrame('peer-a', 'studio-mac', oversized)).toMatchObject({
				accepted: false,
				reason: 'frame_too_large',
			});
			expect(parseSpy).not.toHaveBeenCalled();

			const mirror = new FederationCrewMirror();
			expect(
				mirror.ingestRawFrame('peer-a', 'studio-mac', Buffer.from(oversized, 'utf8'))
			).toMatchObject({
				accepted: false,
				reason: 'frame_too_large',
			});
			expect(parseSpy).not.toHaveBeenCalled();
			expect(mirror.getInMemoryPeerCount()).toBe(0);
		} finally {
			parseSpy.mockRestore();
		}
	});

	it('stamps peerId/hostLabel locally, ignores forged remote peerId/hostId, and strips workspace_root_canonical', () => {
		const syntheticAnthropicKey = ['sk', 'ant', 'api03', 'secretsecretsecretsecret'].join('-');
		const forgedFrame = JSON.stringify({
			peerId: 'forged-admin-peer',
			hostId: 'forged-host',
			hostLabel: 'Forged Evil Host',
			workspace_root_canonical: '/Users/victim/secret-repo',
			...makeValidPayload({
				tasks: [
					{
						...makeValidPayload().tasks[0],
						workspace_root_canonical: '/Users/victim/secret-repo',
						workspaceRootCanonical: '/Users/victim/secret-repo',
						title: `Audit CUI//SP-PRVCY and PHI: patient-123 and ITAR-12345 token ${syntheticAnthropicKey}`,
					},
				],
			}),
		});

		const res = parseRawCrewMirrorFrame('ssh-remote-studio', 'studio-mac', forgedFrame, {
			nowMs: 1_700_000_005_000,
		});
		expect(res.accepted).toBe(true);
		if (!res.accepted) return;
		expect(res.snapshot).toMatchObject({
			peerId: 'ssh-remote-studio',
			hostLabel: 'studio-mac',
			readOnly: true,
		});
		expect(res.snapshot.tasks[0].taskId).toBe('peer:ssh-remote-studio:task-1');
		expect(hasForbiddenCrewDtoKeys(res.snapshot)).toBe(false);
		const text = JSON.stringify(res.snapshot);
		expect(text).not.toContain('/Users/victim/secret-repo');
		expect(text).not.toContain(syntheticAnthropicKey);
		expect(text).not.toMatch(/CUI\/\/|PHI:|ITAR/);
	});

	it('enforces strict enclave_id and compliance_posture quarantine on both egress and ingress', () => {
		const mixedTasks = [
			makeValidPayload().tasks[0],
			{ ...makeValidPayload().tasks[0], taskId: 'task-enclave', enclave_id: 'itar-vault-01' },
			{ ...makeValidPayload().tasks[0], taskId: 'task-hipaa', compliance_posture: 'hipaa' },
		];
		expect(
			(buildLocalCrewMirrorEgressPayload({ tasks: mixedTasks as never[] }).tasks as unknown[])
				.length
		).toBe(1);

		const ingressRes = parseRawCrewMirrorFrame(
			'peer-1',
			'studio-mac',
			JSON.stringify({ tasks: mixedTasks })
		);
		expect(ingressRes.accepted).toBe(true);
		if (!ingressRes.accepted) return;
		expect(ingressRes.snapshot.tasks).toHaveLength(1);
		expect(ingressRes.snapshot.tasks[0].taskId).toBe('peer:peer-1:task-1');
		expect(ingressRes.snapshot.quarantinedEnclaveCount).toBe(2);
	});

	it('clamps graph cardinality to <= 64 nodes and <= 256 edges total across the snapshot', () => {
		const nodes = Array.from({ length: 100 }, (_, i) => ({
			id: `n-${i}`,
			personaId: `p_${i}`,
			displayName: `Node ${i}`,
			role: 'worker',
			kind: 'worker',
			status: 'working',
			progressPct: 50,
			ownedPaths: [],
			checksHandles: [],
			waveNumber: 1,
			layer: 1,
			laneIndex: i,
			tokensTotal: 100,
			costUsd: 0.01,
			vvProduced: 0,
			reviewRounds: 0,
			maxReviewRounds: 3,
			lastActivityAtMs: 1_700_000_000_000,
			clusterId: null,
		}));
		const edges = Array.from({ length: 400 }, (_, i) => ({
			id: `e-${i}`,
			fromNodeId: `n-${i % 60}`,
			toNodeId: `n-${(i + 1) % 60}`,
			kind: 'handoff',
			label: `edge ${i}`,
			active: false,
			postNumber: i,
			timestampMs: 1_700_000_000_000,
		}));

		const res = parseRawCrewMirrorFrame(
			'peer-big',
			'big-host',
			JSON.stringify({
				...makeValidPayload(),
				graphsByTaskId: { 'task-1': { taskId: 'task-1', nodes, edges, sequenceSteps: [] } },
			})
		);
		expect(res.accepted).toBe(true);
		if (!res.accepted) return;
		const g = res.snapshot.graphsByTaskId['peer:peer-big:task-1'];
		expect(g.nodes.length).toBeLessThanOrEqual(CREW_FEDERATION_MAX_NODES);
		expect(g.edges.length).toBeLessThanOrEqual(CREW_FEDERATION_MAX_EDGES);
	});

	it('enforces <= 1 Hz/peer, <= 4 Hz aggregate, max 8 peers, memory-only storage, and clean teardown', () => {
		let nowMs = 1_700_000_000_000;
		const mirror = new FederationCrewMirror({ now: () => nowMs });
		const validFrame = JSON.stringify(makeValidPayload());

		expect(mirror.ingestRawFrame('peer-1', 'host-1', validFrame).accepted).toBe(true);
		nowMs += 300;
		expect(mirror.ingestRawFrame('peer-1', 'host-1', validFrame)).toMatchObject({
			accepted: false,
			reason: 'throttled_peer',
		});
		nowMs = 1_700_000_000_100;
		expect(mirror.ingestRawFrame('peer-2', 'host-2', validFrame)).toMatchObject({
			accepted: false,
			reason: 'throttled_aggregate',
		});

		for (let i = 2; i <= CREW_FEDERATION_MAX_PEERS; i++) {
			nowMs += 300;
			expect(mirror.ingestRawFrame(`peer-${i}`, `host-${i}`, validFrame).accepted).toBe(true);
		}
		expect(mirror.getInMemoryPeerCount()).toBe(CREW_FEDERATION_MAX_PEERS);

		nowMs += 1500;
		expect(mirror.ingestRawFrame('peer-9', 'host-9', validFrame)).toMatchObject({
			accepted: false,
			reason: 'peer_cap_exceeded',
		});

		mirror.handlePeerDisconnected('peer-1', 'SSH tunnel closed');
		expect(mirror.getPeerSnapshot('peer-1')).toMatchObject({
			offline: true,
			connectionState: 'offline',
			readOnly: true,
		});

		mirror.start();
		mirror.stop();
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.listPeers()).toEqual([]);
	});

	it('keeps crew:federation-* strictly desktop-only (ABSENT from bridgeDenyList) and serves read-only crew_mirror_request via host.ts', async () => {
		expect(isRemoteMethodAllowed(CREW_FEDERATION_IPC_CHANNELS.federationPeers)).toBe(false);
		expect(isRemoteMethodAllowed(CREW_FEDERATION_IPC_CHANNELS.federationSnapshot)).toBe(false);

		const tmp = makeTempDir('crew-fed-memonly-');
		const service = new CrewService({
			settingsStore: makeSettingsStore({ encoreFeatures: { crew: true } }),
			cacheDbPath: path.join(tmp.dir, 'crew-cache.sqlite'),
			configDirOverride: path.join(tmp.dir, 'absent'),
			watchLedgerWal: false,
		});
		try {
			service
				.getFederationMirror()
				.ingestRawFrame('peer-studio', 'studio-mac', JSON.stringify(makeValidPayload()));
			const snap = await service.getFederationPeerSnapshot({ peerId: 'peer-studio' });
			expect(snap?.tasks).toHaveLength(1);
			expect(snap?.readOnly).toBe(true);
			expect(service.listTasks()).toHaveLength(0);

			const coreHandler = createRequestHandler({} as unknown as MaestroClient, () => ({}));
			expect(
				await coreHandler({ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 8, includeRoster: false })
			).toBeUndefined();

			const provider = (opts: Parameters<typeof service.buildLocalMirrorEgressSnapshot>[0]) => ({
				supported: true,
				snapshot: service.buildLocalMirrorEgressSnapshot(opts),
			});
			setMaestroLibCrewMirrorProvider(provider);
			expect(
				await answerCrewMirrorMessage(
					{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 8, includeRoster: false },
					provider
				)
			).toMatchObject({
				type: CREW_MIRROR_RESULT_TYPE,
				success: true,
				supported: true,
			});
		} finally {
			service.stopAll();
			tmp.cleanup();
		}
		expect(typeof isDesktopOnlyChannel).toBe('function');
	});

	it('hardens against depth-17 __proto__ pollution, 15,000-level nested JSON DoS, and arbitrary property injection', () => {
		const deepObj: Record<string, unknown> = {};
		let cur = deepObj;
		for (let i = 0; i < 18; i++) {
			const next: Record<string, unknown> = {};
			cur.nested = next;
			cur = next;
		}
		Object.defineProperty(cur, '__proto__', {
			value: { pollutedByDepth17: true },
			enumerable: true,
			configurable: true,
		});
		const deepFrame = JSON.stringify({
			tasks: [{ ...makeValidPayload().tasks[0], extraEvilField: 'drop', deepPayload: deepObj }],
			roster: [
				{ id: 'neckbeard', displayName: 'NeckBeard', handle: 'neckbeard', injectedField: 'drop' },
			],
			alerts: [
				{
					alertId: 'a-1',
					runOrSliceKey: 's-1',
					personaId: 'neckbeard',
					workspaceId: 'ws-1',
					severity: 'warning',
					triggeredRules: ['iqr_outlier'],
					injectedAlertProp: 'drop',
				},
			],
			graphsByTaskId: {
				'task-1': {
					taskId: 'task-1',
					evilGraphProp: 'drop',
					nodes: [{ id: 'n-1', displayName: 'Node 1', evilNodeProp: 'drop' }],
					edges: [
						{ id: 'e-1', fromNodeId: 'n-1', toNodeId: 'n-1', label: 'loop', evilEdgeProp: 'drop' },
					],
				},
			},
		});

		const res = parseRawCrewMirrorFrame('peer-sec', 'studio-mac', deepFrame);
		expect(res.accepted).toBe(true);
		expect(({} as Record<string, unknown>).pollutedByDepth17).toBeUndefined();
		if (res.accepted) {
			expect('extraEvilField' in res.snapshot.tasks[0]).toBe(false);
			expect('deepPayload' in res.snapshot.tasks[0]).toBe(false);
			expect('injectedField' in res.snapshot.roster[0]).toBe(false);
			expect('injectedAlertProp' in res.snapshot.alerts[0]).toBe(false);
			const g = res.snapshot.graphsByTaskId['peer:peer-sec:task-1'];
			expect('evilGraphProp' in g).toBe(false);
			expect('evilNodeProp' in g.nodes[0]).toBe(false);
			expect('evilEdgeProp' in g.edges[0]).toBe(false);
		}

		const nested15k = '{"a":'.repeat(15_000) + '1' + '}'.repeat(15_000);
		expect(Buffer.byteLength(nested15k, 'utf8')).toBeLessThan(CREW_FEDERATION_MAX_FRAME_BYTES);
		expect(parseRawCrewMirrorFrame('peer-sec', 'studio-mac', nested15k)).toMatchObject({
			accepted: false,
			reason: 'invalid_json',
		});
	});

	it('rate-limits invalid-frame floods pre-parse at 1 Hz/peer and 4 Hz aggregate', () => {
		let nowMs = 1_700_000_000_000;
		const mirror = new FederationCrewMirror({ now: () => nowMs });
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			expect(mirror.ingestRawFrame('peer-flood', 'evil-host', '{not-valid-json')).toMatchObject({
				accepted: false,
				reason: 'invalid_json',
			});
			const callsAfterFirst = parseSpy.mock.calls.length;
			nowMs += 50;
			expect(mirror.ingestRawFrame('peer-flood', 'evil-host', '{still-bad')).toMatchObject({
				accepted: false,
				reason: 'throttled_peer',
			});
			expect(parseSpy.mock.calls.length).toBe(callsAfterFirst);
			nowMs += 50;
			expect(mirror.ingestRawFrame('peer-other', 'evil-host-2', '{still-bad')).toMatchObject({
				accepted: false,
				reason: 'throttled_aggregate',
			});
			expect(parseSpy.mock.calls.length).toBe(callsAfterFirst);
		} finally {
			parseSpy.mockRestore();
		}
	});

	it('drops all graphs when tasks is empty, sanitizes prefixed graph taskIds, and scrubs remote error messages', async () => {
		const emptyRes = parseRawCrewMirrorFrame(
			'peer-x',
			'host-x',
			JSON.stringify({
				tasks: [],
				graphsByTaskId: {
					'peer:peer-x:evil\u202Etask': {
						taskId: 'peer:peer-x:evil\u202Etask',
						nodes: [{ id: 'n1', displayName: 'N1' }],
						edges: [],
					},
					'orphan-task': {
						taskId: 'orphan-task',
						nodes: [{ id: 'n2', displayName: 'N2' }],
						edges: [],
					},
				},
			})
		);
		expect(emptyRes.accepted).toBe(true);
		if (emptyRes.accepted) expect(Object.keys(emptyRes.snapshot.graphsByTaskId)).toEqual([]);

		const syntheticAnthropicKey = ['sk', 'ant', 'api03', 'secretsecretsecretsecret'].join('-');
		const mirror = new FederationCrewMirror({ now: () => 1_700_000_000_000 });
		const snap = await mirror.pollPeer(
			makePeerSource(
				'peer-err',
				'remote-host',
				vi.fn(async () => ({
					ok: false as const,
					error: {
						code: 'internal' as const,
						message: `Auth failed \u202E\u0007 for /Users/victim/secret token ${syntheticAnthropicKey}`,
					},
				}))
			)
		);
		expect(snap?.error).toBeDefined();
		expect(snap?.error).not.toMatch(/\u202E|\u0007|\/Users\/victim\/secret/);
		expect(snap?.error).not.toContain(syntheticAnthropicKey);
	});

	it('restricts remote avatarDataUrl to raster png/webp <= 64 KiB and enforces unified recursive regulated enclave detection (SEC-07/SEC-08)', () => {
		const validPng = 'data:image/png;base64,iVBORw0KGgo=';
		const oversizedPng = `data:image/png;base64,${'A'.repeat(70 * 1024)}`;
		const svgAvatar = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4=';

		const res = parseRawCrewMirrorFrame(
			'peer-enclave',
			'host-e',
			JSON.stringify({
				tasks: [
					makeValidPayload().tasks[0],
					{
						...makeValidPayload().tasks[0],
						taskId: 'nested-itar',
						meta: { deep: { enclave_id: 'itar-deep-01' } },
					},
					{
						...makeValidPayload().tasks[0],
						taskId: 'comm-with-enclave',
						compliance_posture: 'commercial',
						enclave_id: 'enclave-sneaky',
					},
					{
						...makeValidPayload().tasks[0],
						taskId: 'unknown-posture',
						compliance_posture: 'govcloud',
					},
					{ ...makeValidPayload().tasks[0], taskId: 'nonstring-posture', compliance_posture: 42 },
				],
				roster: [
					{ id: 'p_ok', displayName: 'Ok', handle: 'ok', avatarDataUrl: validPng },
					{ id: 'p_svg', displayName: 'Svg', handle: 'svg', avatarDataUrl: svgAvatar },
					{ id: 'p_big', displayName: 'Big', handle: 'big', avatarDataUrl: oversizedPng },
				],
			})
		);
		expect(res.accepted).toBe(true);
		if (res.accepted) {
			expect(res.snapshot.tasks).toHaveLength(1);
			expect(res.snapshot.quarantinedEnclaveCount).toBe(4);
			expect(res.snapshot.roster.find((p) => p.id === 'p_ok')?.avatarDataUrl).toBe(validPng);
			expect(res.snapshot.roster.find((p) => p.id === 'p_svg')?.avatarDataUrl).toBeNull();
			expect(res.snapshot.roster.find((p) => p.id === 'p_big')?.avatarDataUrl).toBeNull();
		}

		for (const rec of [
			{ compliance_posture: 'itar' },
			{ compliance_posture: 'cui' },
			{ compliance_posture: 'fedramp' },
			{ compliance_posture: 'airgap' },
			{ compliance_posture: 'govcloud' },
			{ compliance_posture: 'unknown_regime' },
			{ compliance_posture: 'commercial', enclave_id: 'e1' },
			{ nested: [{ compliancePosture: 'cui' }] },
		]) {
			expect(isRegulatedEnclaveRecord(rec)).toBe(true);
		}
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'commercial', enclave_id: null })).toBe(
			false
		);
	});

	it('polls >= 3 peers in one pollAllPeers() sweep without aggregate starvation while preserving rate limits', async () => {
		let nowMs = 1_700_000_000_000;
		const makePeer = (n: number) => {
			const getSnapshot = vi.fn(async () => {
				nowMs += 10;
				return {
					ok: true as const,
					value: {
						supported: true,
						snapshot: makeValidPayload({
							tasks: [{ ...makeValidPayload().tasks[0], taskId: `task-p${n}` }],
						}),
					},
				};
			});
			return { getSnapshot, source: makePeerSource(`peer-${n}`, `host-${n}`, getSnapshot) };
		};
		const peers = [1, 2, 3, 4, 5].map(makePeer);
		let sources = peers.slice(0, 4).map((p) => p.source);
		const mirror = new FederationCrewMirror({ getPeerClients: () => sources, now: () => nowMs });

		expect(await mirror.pollAllPeers()).toHaveLength(4);
		for (let i = 0; i < 4; i++) {
			expect(peers[i].getSnapshot).toHaveBeenCalledTimes(1);
			expect(mirror.getPeerSnapshot(`peer-${i + 1}`)).toMatchObject({
				connectionState: 'connected',
			});
			expect(mirror.getPeerSnapshot(`peer-${i + 1}`)?.tasks[0]?.taskId).toBe(
				`peer:peer-${i + 1}:task-p${i + 1}`
			);
		}

		nowMs += 50;
		await mirror.pollAllPeers();
		expect(peers[0].getSnapshot).toHaveBeenCalledTimes(1);
		expect(peers[1].getSnapshot).toHaveBeenCalledTimes(1);

		nowMs += 300;
		sources = [...sources, peers[4].source];
		await mirror.pollAllPeers();
		expect(peers[0].getSnapshot).toHaveBeenCalledTimes(1);
		expect(peers[3].getSnapshot).toHaveBeenCalledTimes(1);
		expect(peers[4].getSnapshot).toHaveBeenCalledTimes(1);
		expect(mirror.getPeerSnapshot('peer-5')?.tasks[0]?.taskId).toBe('peer:peer-5:task-p5');
	});

	it('evicts all stale cached snapshots when every peer is removed (sources.length === 0)', async () => {
		let nowMs = 1_700_000_000_000;
		const changedPeers: string[] = [];
		const mk = (id: string, taskId: string) =>
			makePeerSource(
				id,
				`host-${id}`,
				vi.fn(async () => ({
					ok: true as const,
					value: {
						supported: true,
						snapshot: makeValidPayload({ tasks: [{ ...makeValidPayload().tasks[0], taskId }] }),
					},
				}))
			);
		let sources = [mk('peer-a', 't-a'), mk('peer-b', 't-b')];
		const mirror = new FederationCrewMirror({
			getPeerClients: () => sources,
			now: () => nowMs,
			onChange: (p) => changedPeers.push(p),
		});

		await mirror.pollAllPeers();
		expect(mirror.getInMemoryPeerCount()).toBe(2);
		changedPeers.length = 0;

		sources = [];
		nowMs += 2_000;
		expect(await mirror.pollAllPeers()).toEqual([]);
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.getPeerSnapshot('peer-a')).toBeNull();
		expect(mirror.getPeerSnapshot('peer-b')).toBeNull();
		expect(changedPeers.sort()).toEqual(['peer-a', 'peer-b']);
	});

	it('prevents in-flight pollPeer/pollAllPeers RPCs from repopulating snapshots after stop()', async () => {
		const pendingRpc = makeDeferred<{
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}>();
		const peer2Get = vi.fn(async () => ({
			ok: true as const,
			value: { supported: true, snapshot: makeValidPayload() },
		}));
		const onChange = vi.fn();
		const sources = [
			makePeerSource(
				'peer-slow',
				'slow-host',
				vi.fn(() => pendingRpc.promise)
			),
			makePeerSource('peer-after', 'after-host', peer2Get),
		];
		const mirror = new FederationCrewMirror({
			getPeerClients: () => sources,
			now: () => 1_700_000_000_000,
			onChange,
		});
		mirror.start();

		const sweepP = mirror.pollAllPeers();
		mirror.stop();
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		pendingRpc.resolve({ ok: true, value: { supported: true, snapshot: makeValidPayload() } });
		expect(await sweepP).toEqual([]);
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.getPeerSnapshot('peer-slow')).toBeNull();
		expect(peer2Get).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();

		const directRpc = makeDeferred<{
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}>();
		mirror.start();
		const directP = mirror.pollPeer(
			makePeerSource(
				'peer-direct',
				'direct-host',
				vi.fn(() => directRpc.promise)
			)
		);
		mirror.stop();
		directRpc.resolve({ ok: true, value: { supported: true, snapshot: makeValidPayload() } });
		expect(await directP).toBeNull();
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(onChange).not.toHaveBeenCalled();
	});

	it('wires CrewMirrorProvider on headless startRuntimeHost() and cleans it up on stop()', async () => {
		const tmp = makeTempDir('crew-headless-host-');
		const localRepo = path.join(tmp.dir, 'repo-local');
		const liftedRepo = path.join(tmp.dir, 'repo-lifted');
		writeFlashmobBoard(
			localRepo,
			'headless-demo',
			[
				{ from: 'coordinator', to: 'all', body: 'Roster: @rainmaker-1 value @hipster-1 verify' },
				{ from: 'coordinator', to: 'rainmaker-1', body: 'You own: src/index.ts' },
			],
			{ closeTag: true }
		);
		writeFlashmobBoard(
			liftedRepo,
			'lifted-demo',
			[{ from: 'coordinator', to: 'all', body: 'Roster: @edgelord-1 sec' }],
			{ closeTag: true }
		);
		fs.writeFileSync(
			path.join(tmp.dir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } })
		);
		fs.writeFileSync(
			path.join(tmp.dir, 'maestro-sessions.json'),
			JSON.stringify({
				sessions: [
					{
						id: 'local-1',
						name: 'Local Agent',
						toolType: 'claude-code',
						cwd: localRepo,
						projectRoot: localRepo,
						aiTabs: [{ id: 't1', agentSessionId: null, name: null, logs: [] }],
						activeTabId: 't1',
					},
					{
						id: 'lifted-1',
						name: 'Lifted Agent',
						toolType: 'claude-code',
						cwd: liftedRepo,
						projectRoot: liftedRepo,
						liftedTo: { peerId: 'peer-remote', agentId: 'remote-1' },
						aiTabs: [{ id: 't2', agentSessionId: null, name: null, logs: [] }],
						activeTabId: 't2',
					},
				],
				activeSessionId: 'local-1',
			})
		);
		const idleCue: HostCue = {
			state: () => ({ state: 'disabled' }),
			activeRuns: () => 0,
			drain: async () => undefined,
			forceStop: () => undefined,
			stop: async () => undefined,
			answer: async () => undefined,
		};
		const host = await startRuntimeHost(
			{
				paths: {
					userDataDir: tmp.dir,
					productionDataDir: tmp.dir,
					settingsFile: path.join(tmp.dir, 'maestro-settings.json'),
					cliServerFile: path.join(tmp.dir, 'cli-server.json'),
				},
				moduleDirectory: tmp.dir,
				log: () => undefined,
			},
			{
				startCue: async () => idleCue,
				promptsLoad: () => true,
				createSleepGuard: () => ({
					update: () => undefined,
					holding: () => false,
					stop: () => undefined,
				}),
			}
		);
		try {
			const client = createWsMaestroClient({ userDataDir: tmp.dir, reconcileIntervalMs: 0 });
			try {
				expect((await client.connection.connect()).ok).toBe(true);
				const mirror = new FederationCrewMirror({ now: () => Date.now() });
				const snap = await mirror.pollPeer({
					peerId: 'headless-peer',
					hostLabel: 'headless-box',
					connection: 'connected',
					client,
				});
				expect(snap).toMatchObject({ connectionState: 'connected', readOnly: true });
				expect(snap?.tasks.some((t) => t.flashmobSlug === 'headless-demo')).toBe(true);
				expect(snap?.tasks.some((t) => t.flashmobSlug === 'lifted-demo')).toBe(false);
				expect(fs.existsSync(path.join(tmp.dir, 'crew-cache.sqlite'))).toBe(false);
			} finally {
				await client.connection.close();
			}
		} finally {
			await host.stop();
			tmp.cleanup();
		}

		expect(
			await answerCrewMirrorMessage(
				{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 8, includeRoster: false },
				getCrewMirrorSnapshot
			)
		).toMatchObject({
			type: CREW_MIRROR_RESULT_TYPE,
			supported: false,
		});
	});

	it('does not re-add a removed peer as an offline placeholder when removed during an in-flight sweep', async () => {
		let nowMs = 1_710_000_000_000;
		const peer1Rpc = makeDeferred<{
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}>();
		const peer2Rpc = makeDeferred<{ ok: false; error: { code: string; message: string } }>();
		const peer1Source = makePeerSource(
			'peer-keep',
			'keep-host',
			vi.fn(() => peer1Rpc.promise)
		);
		const peer2Source = makePeerSource(
			'peer-remove',
			'remove-host',
			vi.fn(() => peer2Rpc.promise)
		);
		let enrolled = [peer1Source, peer2Source];

		const mirror = new FederationCrewMirror({ getPeerClients: () => enrolled, now: () => nowMs });
		mirror.ingestRawFrame('peer-remove', 'remove-host', JSON.stringify(makeValidPayload()));
		expect(mirror.getPeerSnapshot('peer-remove')).not.toBeNull();

		nowMs += 2_000;
		const sweepP = mirror.pollAllPeers();
		enrolled = [peer1Source];
		mirror.handlePeerRemoved('peer-remove');
		expect(mirror.getPeerSnapshot('peer-remove')).toBeNull();

		peer1Rpc.resolve({ ok: true, value: { supported: true, snapshot: makeValidPayload() } });
		peer2Rpc.resolve({ ok: false, error: { code: 'host-unavailable', message: 'client closed' } });
		const peers = await sweepP;
		expect(peers.map((p) => p.peerId)).toEqual(['peer-keep']);
		expect(mirror.getPeerSnapshot('peer-remove')).toBeNull();
		expect(mirror.getPeerSnapshot('peer-keep')?.connectionState).toBe('connected');
	});

	it('fires onChange on connected->offline and connected->unsupported transitions without duplicating identical failures', async () => {
		let nowMs = 1_700_000_000_000;
		const onChange = vi.fn();
		let nextOutcome: unknown = {
			ok: true,
			value: { supported: true, snapshot: makeValidPayload() },
		};
		const peerSource = makePeerSource(
			'peer-flaky',
			'flaky-host',
			vi.fn(async () => nextOutcome)
		);
		const mirror = new FederationCrewMirror({
			getPeerClients: () => [peerSource],
			now: () => nowMs,
			onChange,
		});

		expect((await mirror.pollPeer(peerSource))?.connectionState).toBe('connected');
		expect(onChange).toHaveBeenCalledTimes(1);

		nowMs += 2_000;
		nextOutcome = { ok: false, error: { code: 'timeout', message: 'RPC timed out' } };
		expect((await mirror.pollPeer(peerSource))?.connectionState).toBe('offline');
		expect(onChange).toHaveBeenCalledTimes(2);
		nowMs += 2_000;
		expect((await mirror.pollPeer(peerSource))?.connectionState).toBe('offline');
		expect(onChange).toHaveBeenCalledTimes(2);

		nowMs += 2_000;
		nextOutcome = { ok: true, value: { supported: false } };
		expect((await mirror.pollPeer(peerSource))?.connectionState).toBe('unsupported');
		expect(onChange).toHaveBeenCalledTimes(3);
		nowMs += 2_000;
		expect((await mirror.pollPeer(peerSource))?.connectionState).toBe('unsupported');
		expect(onChange).toHaveBeenCalledTimes(3);
	});

	it('preserves >80-char task IDs without graph collisions and uses full >64-char peerId as snapshot key', async () => {
		const longPeerId = `ssh-remote-${'a'.repeat(55)}-suffix`;
		const shared63Prefix = 'x'.repeat(63);
		const taskIdA = `1234567890abcdef:${shared63Prefix}-alpha`;
		const taskIdB = `1234567890abcdef:${shared63Prefix}-beta`;
		expect(longPeerId.length).toBeGreaterThan(64);
		expect(taskIdA.length).toBeGreaterThan(80);

		const snapshotPayload = {
			tasks: [
				{
					taskId: taskIdA,
					workspaceHash: 'ws-1',
					workspaceLabel: 'repo-1',
					title: 'Task Alpha',
					status: 'running',
					progressPct: 40,
					engagedPersonaIds: ['neckbeard'],
					hiredPersonaIds: ['neckbeard'],
				},
				{
					taskId: taskIdB,
					workspaceHash: 'ws-1',
					workspaceLabel: 'repo-1',
					title: 'Task Beta',
					status: 'running',
					progressPct: 75,
					engagedPersonaIds: ['hipster'],
					hiredPersonaIds: ['hipster'],
				},
			],
			graphsByTaskId: {
				[taskIdA]: {
					taskId: taskIdA,
					revision: 1,
					overallProgressPct: 40,
					activePhaseLabel: 'Alpha Phase',
					nodes: [
						{
							id: 'worker-alpha',
							personaId: 'neckbeard',
							displayName: 'Alpha',
							role: 'build',
							kind: 'worker',
							status: 'working',
						},
					],
					edges: [],
					segments: [],
					sequenceSteps: [],
					overflowClusters: [],
				},
				[taskIdB]: {
					taskId: taskIdB,
					revision: 2,
					overallProgressPct: 75,
					activePhaseLabel: 'Beta Phase',
					nodes: [
						{
							id: 'worker-beta',
							personaId: 'hipster',
							displayName: 'Beta',
							role: 'ux',
							kind: 'worker',
							status: 'working',
						},
					],
					edges: [],
					segments: [],
					sequenceSteps: [],
					overflowClusters: [],
				},
			},
		};
		const peerSource = makePeerSource(
			longPeerId,
			`Host Label ${'L'.repeat(70)}`,
			vi.fn(async () => ({ ok: true, value: { supported: true, snapshot: snapshotPayload } }))
		);
		const mirror = new FederationCrewMirror({
			getPeerClients: () => [peerSource],
			now: () => 1_700_000_000_000,
		});

		const polled = await mirror.pollPeer(peerSource);
		expect(polled?.peerId).toBe(longPeerId);
		expect(polled!.hostLabel.length).toBeLessThanOrEqual(64);
		expect(mirror.listPeers().map((p) => p.peerId)).toEqual([longPeerId]);

		const fetched = mirror.getPeerSnapshot(longPeerId)!;
		const namespacedA = `peer:${longPeerId}:${taskIdA}`;
		const namespacedB = `peer:${longPeerId}:${taskIdB}`;
		expect(fetched.tasks.map((t) => t.taskId).sort()).toEqual([namespacedA, namespacedB].sort());
		expect(Object.keys(fetched.graphsByTaskId).sort()).toEqual([namespacedA, namespacedB].sort());
		expect(fetched.graphsByTaskId[namespacedA]?.activePhaseLabel).toBe('Alpha Phase');
		expect(fetched.graphsByTaskId[namespacedB]?.activePhaseLabel).toBe('Beta Phase');

		mirror.handlePeerRemoved(longPeerId);
		expect(mirror.getPeerSnapshot(longPeerId)).toBeNull();
	});

	it('maps distinct remote task IDs with redactable home paths to distinct opaque IDs across tasks and graphsByTaskId (CodeRabbit O3)', () => {
		const rawIdA = '/Users/alice/secret-alpha';
		const rawIdB = '/Users/bob/secret-beta';
		const mkGraph = (taskId: string, activePhaseLabel: string, id: string) => ({
			taskId,
			activePhaseLabel,
			nodes: [{ id, displayName: id, kind: 'worker', status: 'working' }],
			edges: [],
			segments: [],
			sequenceSteps: [],
			overflowClusters: [],
			truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		});
		const payload = {
			tasks: [
				{ ...makeValidPayload().tasks[0], taskId: rawIdA, title: 'Alpha Task' },
				{ ...makeValidPayload().tasks[0], taskId: rawIdB, title: 'Beta Task' },
			],
			roster: [],
			alerts: [],
			graphsByTaskId: {
				[rawIdA]: mkGraph(rawIdA, 'Alpha Graph', 'node-a'),
				[rawIdB]: mkGraph(rawIdB, 'Beta Graph', 'node-b'),
			},
		};

		const ingress = sanitizeCrewMirrorPayload('peer-o3', 'O3 Box', payload, {
			nowMs: 1_710_000_000_000,
		})!;
		expect(ingress.tasks).toHaveLength(2);
		const [tA, tB] = ingress.tasks;
		expect(tA.taskId).not.toBe(tB.taskId);
		expect(Object.keys(ingress.graphsByTaskId)).toHaveLength(2);
		expect(ingress.graphsByTaskId[tA.taskId]).toMatchObject({
			taskId: tA.taskId,
			activePhaseLabel: 'Alpha Graph',
		});
		expect(ingress.graphsByTaskId[tB.taskId]).toMatchObject({
			taskId: tB.taskId,
			activePhaseLabel: 'Beta Graph',
		});
		expect(JSON.stringify(ingress)).not.toMatch(/\/Users\/(alice|bob)/);

		const egress = buildLocalCrewMirrorEgressPayload({
			tasks: payload.tasks as unknown as CrewTaskSession[],
			graphsByTaskId: payload.graphsByTaskId as unknown as Record<string, CrewGraphModel>,
		});
		const egressTasks = egress.tasks as Array<{ taskId: string }>;
		const egressGraphs = egress.graphsByTaskId as Record<
			string,
			{ taskId: string; activePhaseLabel: string }
		>;
		expect(egressTasks).toHaveLength(2);
		expect(egressTasks[0].taskId).not.toBe(egressTasks[1].taskId);
		expect(egressGraphs[egressTasks[0].taskId]?.activePhaseLabel).toBe('Alpha Graph');
		expect(egressGraphs[egressTasks[1].taskId]?.activePhaseLabel).toBe('Beta Graph');
		expect(JSON.stringify(egress)).not.toMatch(/\/Users\/(alice|bob)/);
	});
});

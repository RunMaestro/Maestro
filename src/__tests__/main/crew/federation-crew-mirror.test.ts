import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	CREW_FEDERATION_MAX_EDGES,
	CREW_FEDERATION_MAX_FRAME_BYTES,
	CREW_FEDERATION_MAX_NODES,
	CREW_FEDERATION_MAX_PEERS,
	CREW_MIRROR_REQUEST_TYPE,
	CREW_MIRROR_RESULT_TYPE,
	hasForbiddenCrewDtoKeys,
} from '../../../shared/crew/types';
import { CREW_FEDERATION_IPC_CHANNELS } from '../../../shared/crew/ipc';
import {
	answerCrewMirrorMessage,
	buildLocalCrewMirrorEgressPayload,
	FederationCrewMirror,
	isRegulatedEnclaveRecord,
	parseRawCrewMirrorFrame,
	sanitizeCrewMirrorPayload,
} from '../../../main/crew/federation-crew-mirror';
import { CrewService } from '../../../main/crew/crew-service';
import { isRemoteMethodAllowed } from '../../../main/web-server/handlers/bridgeDenyList';
import { isDesktopOnlyChannel } from '../../../main/ipc/desktop-only-channels';
import { setMaestroLibCrewMirrorProvider } from '../../../shared/maestro-lib/host';
import { createWsMaestroClient } from '../../../shared/maestro-lib';
import { createRequestHandler } from '../../../shared/maestro-lib/runtime/server-requests';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { startRuntimeHost } from '../../../cli/services/runtime-host';
import type { HostCue } from '../../../cli/services/host-cue';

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

describe('FederationCrewMirror (Floor #7 P0)', () => {
	afterEach(() => {
		setMaestroLibCrewMirrorProvider(() => ({ supported: false }));
	});

	it('is 100% Electron-free, memory-only, and contains zero SQLite/SSHFS writes', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/federation-crew-mirror.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/from\s+['"]electron['"]/);
		expect(src).not.toMatch(/better-sqlite3/);
		expect(src).not.toMatch(/crew-cache-db/);
		expect(src).not.toMatch(/from\s+['"]fs['"]/);
		expect(src).not.toMatch(/child_process/);
	});

	it('rejects incoming Crew mirror frames > 256 KB strictly PRE-PARSE before JSON.parse', () => {
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			const oversized = 'x'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 1);
			const res = parseRawCrewMirrorFrame('peer-a', 'studio-mac', oversized);
			expect(res.accepted).toBe(false);
			if (!res.accepted) {
				expect(res.reason).toBe('frame_too_large');
			}
			// JSON.parse must NEVER have been invoked for an oversized frame
			expect(parseSpy).not.toHaveBeenCalled();

			const mirror = new FederationCrewMirror();
			const mirrorRes = mirror.ingestRawFrame(
				'peer-a',
				'studio-mac',
				Buffer.from(oversized, 'utf8')
			);
			expect(mirrorRes.accepted).toBe(false);
			if (!mirrorRes.accepted) {
				expect(mirrorRes.reason).toBe('frame_too_large');
			}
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

		expect(res.snapshot.peerId).toBe('ssh-remote-studio');
		expect(res.snapshot.hostLabel).toBe('studio-mac');
		expect(res.snapshot.readOnly).toBe(true);
		expect(res.snapshot.tasks[0].taskId).toBe('peer:ssh-remote-studio:task-1');
		expect(hasForbiddenCrewDtoKeys(res.snapshot)).toBe(false);
		expect(JSON.stringify(res.snapshot)).not.toContain('/Users/victim/secret-repo');
		expect(JSON.stringify(res.snapshot)).not.toContain(syntheticAnthropicKey);
		expect(JSON.stringify(res.snapshot)).not.toContain('CUI//');
		expect(JSON.stringify(res.snapshot)).not.toContain('PHI:');
		expect(JSON.stringify(res.snapshot)).not.toContain('ITAR');
	});

	it('enforces strict enclave_id and compliance_posture quarantine on both egress and ingress', () => {
		const mixedTasks = [
			makeValidPayload().tasks[0],
			{
				...makeValidPayload().tasks[0],
				taskId: 'task-enclave',
				enclave_id: 'itar-vault-01',
			},
			{
				...makeValidPayload().tasks[0],
				taskId: 'task-hipaa',
				compliance_posture: 'hipaa',
			},
		];

		// Egress wall drops both regulated tasks
		const egress = buildLocalCrewMirrorEgressPayload({
			tasks: mixedTasks as never[],
		});
		expect((egress.tasks as unknown[]).length).toBe(1);

		// Ingress wall independently quarantines regulated tasks even if a hostile remote sent them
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
				graphsByTaskId: {
					'task-1': {
						taskId: 'task-1',
						nodes,
						edges,
						sequenceSteps: [],
					},
				},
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

		// First frame accepted
		expect(mirror.ingestRawFrame('peer-1', 'host-1', validFrame).accepted).toBe(true);

		// Immediate second frame for same peer (< 1000ms) -> throttled_peer
		nowMs += 300;
		const rPeer = mirror.ingestRawFrame('peer-1', 'host-1', validFrame);
		expect(rPeer.accepted).toBe(false);
		if (!rPeer.accepted) expect(rPeer.reason).toBe('throttled_peer');

		// Immediate frame for different peer (< 250ms aggregate) -> throttled_aggregate
		nowMs = 1_700_000_000_100;
		const rAgg = mirror.ingestRawFrame('peer-2', 'host-2', validFrame);
		expect(rAgg.accepted).toBe(false);
		if (!rAgg.accepted) expect(rAgg.reason).toBe('throttled_aggregate');

		// Accept peers 2..8 spaced by >= 250ms
		for (let i = 2; i <= CREW_FEDERATION_MAX_PEERS; i++) {
			nowMs += 300;
			expect(mirror.ingestRawFrame(`peer-${i}`, `host-${i}`, validFrame).accepted).toBe(true);
		}
		expect(mirror.getInMemoryPeerCount()).toBe(CREW_FEDERATION_MAX_PEERS);

		// 9th peer rejected by max 8 peers cap
		nowMs += 1500;
		const rCap = mirror.ingestRawFrame('peer-9', 'host-9', validFrame);
		expect(rCap.accepted).toBe(false);
		if (!rCap.accepted) expect(rCap.reason).toBe('peer_cap_exceeded');

		// Disconnect marks peer offline cleanly
		mirror.handlePeerDisconnected('peer-1', 'SSH tunnel closed');
		const offlineSnap = mirror.getPeerSnapshot('peer-1');
		expect(offlineSnap?.offline).toBe(true);
		expect(offlineSnap?.connectionState).toBe('offline');
		expect(offlineSnap?.readOnly).toBe(true);

		// Stop tears down all timers and wipes memory completely
		mirror.start();
		mirror.stop();
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.listPeers()).toEqual([]);
	});

	it('keeps crew:federation-* strictly desktop-only (ABSENT from bridgeDenyList) and serves read-only crew_mirror_request via host.ts', async () => {
		// Floor #7 P0: crew:federation-* MUST be denied by web-desktop bridgeDenyList
		expect(isRemoteMethodAllowed(CREW_FEDERATION_IPC_CHANNELS.federationPeers)).toBe(false);
		expect(isRemoteMethodAllowed(CREW_FEDERATION_IPC_CHANNELS.federationSnapshot)).toBe(false);

		// Verify CrewService never writes mirrored peer tasks into local crew-cache.sqlite
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fed-memonly-'));
		const cacheDbPath = path.join(tmpDir, 'crew-cache.sqlite');
		const data = new Map<string, unknown>([['encoreFeatures', { crew: true }]]);
		const service = new CrewService({
			settingsStore: {
				get: (k) => data.get(k),
				set: (k, v) => {
					data.set(k, v);
				},
			},
			cacheDbPath,
			configDirOverride: path.join(tmpDir, 'absent'),
			watchLedgerWal: false,
		});
		try {
			service
				.getFederationMirror()
				.ingestRawFrame('peer-studio', 'studio-mac', JSON.stringify(makeValidPayload()));
			const snap = await service.getFederationPeerSnapshot({ peerId: 'peer-studio' });
			expect(snap?.tasks).toHaveLength(1);
			expect(snap?.readOnly).toBe(true);
			// Local tasks list (from local crew-cache.sqlite) remains completely untouched!
			expect(service.listTasks()).toHaveLength(0);

			// Core maestro-lib request handler leaves crew_mirror_request unhandled (handled via RuntimeServerOptions.answer)
			const coreHandler = createRequestHandler({} as unknown as MaestroClient, () => ({}));
			expect(
				await coreHandler({
					type: CREW_MIRROR_REQUEST_TYPE,
					maxTasks: 8,
					includeRoster: false,
				})
			).toBeUndefined();

			// Crew mirror handler serves bounded DTO via answerCrewMirrorMessage + host.ts provider
			setMaestroLibCrewMirrorProvider((opts) => ({
				supported: true,
				snapshot: service.buildLocalMirrorEgressSnapshot(opts),
			}));
			const reply = await answerCrewMirrorMessage(
				{
					type: CREW_MIRROR_REQUEST_TYPE,
					maxTasks: 8,
					includeRoster: false,
				},
				(opts) => ({
					supported: true,
					snapshot: service.buildLocalMirrorEgressSnapshot(opts),
				})
			);
			expect(reply).toBeDefined();
			expect(reply?.type).toBe(CREW_MIRROR_RESULT_TYPE);
			expect(reply?.success).toBe(true);
			expect(reply?.supported).toBe(true);
		} finally {
			service.stopAll();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}

		// Sanity check desktop-only channel tracker helper is wired in ipc/handlers/crew.ts
		const ipcSrc = fs.readFileSync(
			path.resolve(__dirname, '../../../main/ipc/handlers/crew.ts'),
			'utf8'
		);
		expect(ipcSrc).toContain(
			'markDesktopOnlyChannel(CREW_FEDERATION_IPC_CHANNELS.federationPeers)'
		);
		expect(ipcSrc).toContain(
			'markDesktopOnlyChannel(CREW_FEDERATION_IPC_CHANNELS.federationSnapshot)'
		);
		expect(typeof isDesktopOnlyChannel).toBe('function');
	});

	it('hardens against depth-17 __proto__ pollution, 15,000-level nested JSON DoS, and arbitrary property injection', () => {
		// Depth-17 nested __proto__ payload must fail closed and never pollute Object.prototype
		let deepObj: Record<string, unknown> = {};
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
			tasks: [
				{
					...makeValidPayload().tasks[0],
					extraEvilField: 'should-be-dropped',
					deepPayload: deepObj,
				},
			],
			roster: [
				{
					id: 'neckbeard',
					displayName: 'NeckBeard',
					handle: 'neckbeard',
					injectedField: 'drop-me',
				},
			],
			alerts: [
				{
					alertId: 'a-1',
					runOrSliceKey: 's-1',
					personaId: 'neckbeard',
					workspaceId: 'ws-1',
					severity: 'warning',
					triggeredRules: ['iqr_outlier'],
					injectedAlertProp: 'drop-me',
				},
			],
			graphsByTaskId: {
				'task-1': {
					taskId: 'task-1',
					evilGraphProp: 'drop-me',
					nodes: [
						{
							id: 'n-1',
							displayName: 'Node 1',
							evilNodeProp: 'drop-me',
						},
					],
					edges: [
						{
							id: 'e-1',
							fromNodeId: 'n-1',
							toNodeId: 'n-1',
							label: 'loop',
							evilEdgeProp: 'drop-me',
						},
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

		// 15,000-level nested JSON (<256 KB) must fail closed without throwing RangeError
		const nested15k = '{"a":'.repeat(15_000) + '1' + '}'.repeat(15_000);
		expect(Buffer.byteLength(nested15k, 'utf8')).toBeLessThan(CREW_FEDERATION_MAX_FRAME_BYTES);
		const nestedRes = parseRawCrewMirrorFrame('peer-sec', 'studio-mac', nested15k);
		expect(nestedRes.accepted).toBe(false);
		if (!nestedRes.accepted) {
			expect(nestedRes.reason).toBe('invalid_json');
		}
	});

	it('rate-limits invalid-frame floods pre-parse at 1 Hz/peer and 4 Hz aggregate', () => {
		let nowMs = 1_700_000_000_000;
		const mirror = new FederationCrewMirror({ now: () => nowMs });
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			// First invalid JSON frame consumes the peer + aggregate rate budget
			const first = mirror.ingestRawFrame('peer-flood', 'evil-host', '{not-valid-json');
			expect(first.accepted).toBe(false);
			if (!first.accepted) expect(first.reason).toBe('invalid_json');
			const callsAfterFirst = parseSpy.mock.calls.length;

			// Immediate second invalid frame from same peer (<1000ms) is throttled BEFORE JSON.parse
			nowMs += 50;
			const second = mirror.ingestRawFrame('peer-flood', 'evil-host', '{still-bad');
			expect(second.accepted).toBe(false);
			if (!second.accepted) expect(second.reason).toBe('throttled_peer');
			expect(parseSpy.mock.calls.length).toBe(callsAfterFirst);

			// Immediate invalid frame from another peer (<250ms) is throttled_aggregate BEFORE JSON.parse
			nowMs += 50;
			const other = mirror.ingestRawFrame('peer-other', 'evil-host-2', '{still-bad');
			expect(other.accepted).toBe(false);
			if (!other.accepted) expect(other.reason).toBe('throttled_aggregate');
			expect(parseSpy.mock.calls.length).toBe(callsAfterFirst);
		} finally {
			parseSpy.mockRestore();
		}
	});

	it('drops all graphs when tasks is empty, sanitizes prefixed graph taskIds, and scrubs remote error messages', async () => {
		// When tasks is empty, clampGraphs must drop ALL graphs
		const emptyTasksFrame = JSON.stringify({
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
		});
		const emptyRes = parseRawCrewMirrorFrame('peer-x', 'host-x', emptyTasksFrame);
		expect(emptyRes.accepted).toBe(true);
		if (emptyRes.accepted) {
			expect(Object.keys(emptyRes.snapshot.graphsByTaskId)).toEqual([]);
		}

		// Remote result.error.message containing bidi overrides, control chars, and secrets is scrubbed
		const syntheticAnthropicKey = ['sk', 'ant', 'api03', 'secretsecretsecretsecret'].join('-');
		const mirror = new FederationCrewMirror({ now: () => 1_700_000_000_000 });
		const fakeClient = {
			crewMirror: {
				getSnapshot: vi.fn(async () => ({
					ok: false as const,
					error: {
						code: 'internal' as const,
						message: `Auth failed \u202E\u0007 for /Users/victim/secret token ${syntheticAnthropicKey}`,
					},
				})),
			},
		} as unknown as MaestroClient;
		const snap = await mirror.pollPeer({
			peerId: 'peer-err',
			hostLabel: 'remote-host',
			connection: 'connected',
			client: fakeClient,
		});
		expect(snap?.error).toBeDefined();
		expect(snap?.error).not.toContain('\u202E');
		expect(snap?.error).not.toContain('\u0007');
		expect(snap?.error).not.toContain('/Users/victim/secret');
		expect(snap?.error).not.toContain(syntheticAnthropicKey);
	});

	it('restricts remote avatarDataUrl to raster png/webp <= 64 KiB and enforces unified recursive regulated enclave detection (SEC-07/SEC-08)', () => {
		const validPng = 'data:image/png;base64,iVBORw0KGgo=';
		const oversizedPng = `data:image/png;base64,${'A'.repeat(70 * 1024)}`;
		const svgAvatar = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4=';

		const frame = JSON.stringify({
			tasks: [
				makeValidPayload().tasks[0],
				// Nested enclave metadata inside a task must be caught recursively
				{
					...makeValidPayload().tasks[0],
					taskId: 'nested-itar',
					meta: { deep: { enclave_id: 'itar-deep-01' } },
				},
				// Commercial posture with non-empty enclave_id must be quarantined
				{
					...makeValidPayload().tasks[0],
					taskId: 'comm-with-enclave',
					compliance_posture: 'commercial',
					enclave_id: 'enclave-sneaky',
				},
				// Unknown / non-string compliance posture fails closed
				{
					...makeValidPayload().tasks[0],
					taskId: 'unknown-posture',
					compliance_posture: 'govcloud',
				},
				{
					...makeValidPayload().tasks[0],
					taskId: 'nonstring-posture',
					compliance_posture: 42,
				},
			],
			roster: [
				{ id: 'p_ok', displayName: 'Ok', handle: 'ok', avatarDataUrl: validPng },
				{ id: 'p_svg', displayName: 'Svg', handle: 'svg', avatarDataUrl: svgAvatar },
				{ id: 'p_big', displayName: 'Big', handle: 'big', avatarDataUrl: oversizedPng },
			],
		});

		const res = parseRawCrewMirrorFrame('peer-enclave', 'host-e', frame);
		expect(res.accepted).toBe(true);
		if (res.accepted) {
			expect(res.snapshot.tasks).toHaveLength(1);
			expect(res.snapshot.quarantinedEnclaveCount).toBe(4);
			expect(res.snapshot.roster.find((p) => p.id === 'p_ok')?.avatarDataUrl).toBe(validPng);
			expect(res.snapshot.roster.find((p) => p.id === 'p_svg')?.avatarDataUrl).toBeNull();
			expect(res.snapshot.roster.find((p) => p.id === 'p_big')?.avatarDataUrl).toBeNull();
		}

		// Direct unit checks on unified isRegulatedEnclaveRecord()
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'itar' })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'cui' })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'fedramp' })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'airgap' })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'govcloud' })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'unknown_regime' })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'commercial', enclave_id: 'e1' })).toBe(
			true
		);
		expect(isRegulatedEnclaveRecord({ nested: [{ compliancePosture: 'cui' }] })).toBe(true);
		expect(isRegulatedEnclaveRecord({ compliance_posture: 'commercial', enclave_id: null })).toBe(
			false
		);
	});

	it('polls >= 3 peers in one pollAllPeers() sweep without aggregate starvation while preserving rate limits', async () => {
		let nowMs = 1_700_000_000_000;
		const makeClient = (taskId: string) => {
			const getSnapshot = vi.fn(async () => {
				// Simulate a fast <250ms LAN/SSH response (10ms) that previously starved peers 2..8
				nowMs += 10;
				return {
					ok: true as const,
					value: {
						supported: true,
						snapshot: makeValidPayload({
							tasks: [{ ...makeValidPayload().tasks[0], taskId }],
						}),
					},
				};
			});
			return {
				getSnapshot,
				client: { crewMirror: { getSnapshot } } as unknown as MaestroClient,
			};
		};

		const c1 = makeClient('task-p1');
		const c2 = makeClient('task-p2');
		const c3 = makeClient('task-p3');
		const c4 = makeClient('task-p4');
		const c5 = makeClient('task-p5');

		let sources = [
			{
				peerId: 'peer-1',
				hostLabel: 'host-1',
				connection: 'connected' as const,
				client: c1.client,
			},
			{
				peerId: 'peer-2',
				hostLabel: 'host-2',
				connection: 'connected' as const,
				client: c2.client,
			},
			{
				peerId: 'peer-3',
				hostLabel: 'host-3',
				connection: 'connected' as const,
				client: c3.client,
			},
			{
				peerId: 'peer-4',
				hostLabel: 'host-4',
				connection: 'connected' as const,
				client: c4.client,
			},
		];

		const mirror = new FederationCrewMirror({
			getPeerClients: () => sources,
			now: () => nowMs,
		});

		// Single sweep must poll all 4 peers despite <250ms responses
		const peers = await mirror.pollAllPeers();
		expect(peers).toHaveLength(4);
		expect(c1.getSnapshot).toHaveBeenCalledTimes(1);
		expect(c2.getSnapshot).toHaveBeenCalledTimes(1);
		expect(c3.getSnapshot).toHaveBeenCalledTimes(1);
		expect(c4.getSnapshot).toHaveBeenCalledTimes(1);
		for (let i = 1; i <= 4; i++) {
			const snap = mirror.getPeerSnapshot(`peer-${i}`);
			expect(snap?.connectionState).toBe('connected');
			expect(snap?.tasks[0]?.taskId).toBe(`peer:peer-${i}:task-p${i}`);
		}

		// Immediate second sweep (<250ms) is rejected by the aggregate ceiling
		nowMs += 50;
		await mirror.pollAllPeers();
		expect(c1.getSnapshot).toHaveBeenCalledTimes(1);
		expect(c2.getSnapshot).toHaveBeenCalledTimes(1);

		// After >=250ms aggregate cooldown but <1000ms per-peer ceiling:
		// peers 1..4 stay throttled_peer, while a newly added peer-5 is polled
		nowMs += 300;
		sources = [
			...sources,
			{
				peerId: 'peer-5',
				hostLabel: 'host-5',
				connection: 'connected' as const,
				client: c5.client,
			},
		];
		await mirror.pollAllPeers();
		expect(c1.getSnapshot).toHaveBeenCalledTimes(1);
		expect(c4.getSnapshot).toHaveBeenCalledTimes(1);
		expect(c5.getSnapshot).toHaveBeenCalledTimes(1);
		expect(mirror.getPeerSnapshot('peer-5')?.tasks[0]?.taskId).toBe('peer:peer-5:task-p5');
	});

	it('evicts all stale cached snapshots when every peer is removed (sources.length === 0)', async () => {
		let nowMs = 1_700_000_000_000;
		const changedPeers: string[] = [];
		const makeClient = (taskId: string) =>
			({
				crewMirror: {
					getSnapshot: vi.fn(async () => ({
						ok: true as const,
						value: {
							supported: true,
							snapshot: makeValidPayload({
								tasks: [{ ...makeValidPayload().tasks[0], taskId }],
							}),
						},
					})),
				},
			}) as unknown as MaestroClient;

		let sources = [
			{
				peerId: 'peer-a',
				hostLabel: 'host-a',
				connection: 'connected' as const,
				client: makeClient('t-a'),
			},
			{
				peerId: 'peer-b',
				hostLabel: 'host-b',
				connection: 'connected' as const,
				client: makeClient('t-b'),
			},
		];

		const mirror = new FederationCrewMirror({
			getPeerClients: () => sources,
			now: () => nowMs,
			onChange: (peerId) => changedPeers.push(peerId),
		});

		await mirror.pollAllPeers();
		expect(mirror.getInMemoryPeerCount()).toBe(2);
		changedPeers.length = 0;

		// All peers removed -> pollAllPeers() must evict stale snapshots instead of retaining them
		sources = [];
		nowMs += 2_000;
		const remaining = await mirror.pollAllPeers();
		expect(remaining).toEqual([]);
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.getPeerSnapshot('peer-a')).toBeNull();
		expect(mirror.getPeerSnapshot('peer-b')).toBeNull();
		expect(changedPeers.sort()).toEqual(['peer-a', 'peer-b']);
	});

	it('prevents in-flight pollPeer/pollAllPeers RPCs from repopulating snapshots after stop()', async () => {
		let resolveRpc!: (value: {
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}) => void;
		const pendingRpc = new Promise<{
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}>((resolve) => {
			resolveRpc = resolve;
		});

		const peer2GetSnapshot = vi.fn(async () => ({
			ok: true as const,
			value: { supported: true, snapshot: makeValidPayload() },
		}));
		const onChange = vi.fn();

		const sources = [
			{
				peerId: 'peer-slow',
				hostLabel: 'slow-host',
				connection: 'connected' as const,
				client: {
					crewMirror: {
						getSnapshot: vi.fn(() => pendingRpc),
					},
				} as unknown as MaestroClient,
			},
			{
				peerId: 'peer-after',
				hostLabel: 'after-host',
				connection: 'connected' as const,
				client: {
					crewMirror: {
						getSnapshot: peer2GetSnapshot,
					},
				} as unknown as MaestroClient,
			},
		];

		const mirror = new FederationCrewMirror({
			getPeerClients: () => sources,
			now: () => 1_700_000_000_000,
			onChange,
		});
		mirror.start();

		const sweepPromise = mirror.pollAllPeers();
		// Stop while peer-slow's RPC is still in flight
		mirror.stop();
		expect(mirror.getInMemoryPeerCount()).toBe(0);

		// Resolve the stale in-flight RPC after stop()
		resolveRpc({
			ok: true,
			value: { supported: true, snapshot: makeValidPayload() },
		});
		const summaryAfterStop = await sweepPromise;

		expect(summaryAfterStop).toEqual([]);
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.getPeerSnapshot('peer-slow')).toBeNull();
		expect(peer2GetSnapshot).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();

		// Direct pollPeer() racing with stop() must also return null and never write back
		let resolveDirect!: (value: {
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}) => void;
		const directRpc = new Promise<{
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}>((resolve) => {
			resolveDirect = resolve;
		});
		mirror.start();
		const directPromise = mirror.pollPeer({
			peerId: 'peer-direct',
			hostLabel: 'direct-host',
			connection: 'connected',
			client: {
				crewMirror: {
					getSnapshot: vi.fn(() => directRpc),
				},
			} as unknown as MaestroClient,
		});
		mirror.stop();
		resolveDirect({
			ok: true,
			value: { supported: true, snapshot: makeValidPayload() },
		});
		expect(await directPromise).toBeNull();
		expect(mirror.getInMemoryPeerCount()).toBe(0);
		expect(mirror.getPeerSnapshot('peer-direct')).toBeNull();
		expect(onChange).not.toHaveBeenCalled();
	});

	it('wires CrewMirrorProvider on headless startRuntimeHost() and cleans it up on stop()', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-headless-host-'));
		const localRepo = path.join(tmpDir, 'repo-local');
		const liftedRepo = path.join(tmpDir, 'repo-lifted');
		fs.mkdirSync(path.join(localRepo, '.crew', 'flashmob', 'headless-demo'), { recursive: true });
		fs.mkdirSync(path.join(liftedRepo, '.crew', 'flashmob', 'lifted-demo'), { recursive: true });

		fs.writeFileSync(
			path.join(localRepo, '.crew', 'flashmob', 'headless-demo', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=headless-demo -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @rainmaker-1 value @hipster-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=rainmaker-1 -->',
				'You own: src/index.ts',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);
		fs.writeFileSync(
			path.join(liftedRepo, '.crew', 'flashmob', 'lifted-demo', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=lifted-demo -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @edgelord-1 sec',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);
		fs.writeFileSync(
			path.join(tmpDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } }, null, 2)
		);
		fs.writeFileSync(
			path.join(tmpDir, 'maestro-sessions.json'),
			JSON.stringify(
				{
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
				},
				null,
				2
			)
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
					userDataDir: tmpDir,
					productionDataDir: tmpDir,
					settingsFile: path.join(tmpDir, 'maestro-settings.json'),
					cliServerFile: path.join(tmpDir, 'cli-server.json'),
				},
				moduleDirectory: tmpDir,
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
			const client = createWsMaestroClient({ userDataDir: tmpDir, reconcileIntervalMs: 0 });
			try {
				const connected = await client.connection.connect();
				expect(connected.ok).toBe(true);
				const mirror = new FederationCrewMirror({ now: () => Date.now() });
				const snap = await mirror.pollPeer({
					peerId: 'headless-peer',
					hostLabel: 'headless-box',
					connection: 'connected',
					client,
				});
				expect(snap).not.toBeNull();
				expect(snap?.connectionState).toBe('connected');
				expect(snap?.readOnly).toBe(true);
				expect(snap?.tasks.some((t) => t.flashmobSlug === 'headless-demo')).toBe(true);
				expect(snap?.tasks.some((t) => t.flashmobSlug === 'lifted-demo')).toBe(false);
				// Headless read-only mirror provider MUST NOT create crew-cache.sqlite on disk
				expect(fs.existsSync(path.join(tmpDir, 'crew-cache.sqlite'))).toBe(false);
			} finally {
				await client.connection.close();
			}
		} finally {
			await host.stop();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}

		// After host.stop(), provider is cleaned up back to unsupported
		const { getCrewMirrorSnapshot } = await import('../../../shared/maestro-lib/host');
		const replyAfterStop = await answerCrewMirrorMessage(
			{
				type: CREW_MIRROR_REQUEST_TYPE,
				maxTasks: 8,
				includeRoster: false,
			},
			getCrewMirrorSnapshot
		);
		expect(replyAfterStop?.type).toBe(CREW_MIRROR_RESULT_TYPE);
		expect(replyAfterStop?.supported).toBe(false);
	});

	it('does not re-add a removed peer as an offline placeholder when removed during an in-flight sweep', async () => {
		let nowMs = 1_710_000_000_000;
		let rejectPeer2!: (value: { ok: false; error: { code: string; message: string } }) => void;
		const peer2Rpc = new Promise<{ ok: false; error: { code: string; message: string } }>(
			(resolve) => {
				rejectPeer2 = resolve;
			}
		);
		let resolvePeer1!: (value: {
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}) => void;
		const peer1Rpc = new Promise<{
			ok: true;
			value: { supported: boolean; snapshot: Record<string, unknown> };
		}>((resolve) => {
			resolvePeer1 = resolve;
		});

		const peer1Source: FederationPeerClientSource = {
			peerId: 'peer-keep',
			hostLabel: 'keep-host',
			connection: 'connected',
			client: {
				crewMirror: {
					getSnapshot: vi.fn(() => peer1Rpc),
				},
			} as unknown as MaestroClient,
		};
		const peer2Source: FederationPeerClientSource = {
			peerId: 'peer-remove',
			hostLabel: 'remove-host',
			connection: 'connected',
			client: {
				crewMirror: {
					getSnapshot: vi.fn(() => peer2Rpc),
				},
			} as unknown as MaestroClient,
		};

		let enrolled: FederationPeerClientSource[] = [peer1Source, peer2Source];
		const mirror = new FederationCrewMirror({
			getPeerClients: () => enrolled,
			now: () => nowMs,
		});

		// Seed peer-remove so we verify immediate removal invalidation as well
		mirror.ingestRawFrame('peer-remove', 'remove-host', JSON.stringify(makeValidPayload()));
		expect(mirror.getPeerSnapshot('peer-remove')).not.toBeNull();

		nowMs += 2_000;
		const sweepPromise = mirror.pollAllPeers();

		// Remove peer-remove mid-sweep while peer-keep is still in flight
		enrolled = [peer1Source];
		mirror.handlePeerRemoved('peer-remove');
		expect(mirror.getPeerSnapshot('peer-remove')).toBeNull();

		resolvePeer1({
			ok: true,
			value: { supported: true, snapshot: makeValidPayload() },
		});
		rejectPeer2({
			ok: false,
			error: { code: 'host-unavailable', message: 'client closed' },
		});

		const peers = await sweepPromise;
		expect(peers.map((p) => p.peerId)).toEqual(['peer-keep']);
		expect(mirror.getPeerSnapshot('peer-remove')).toBeNull();
		expect(mirror.getPeerSnapshot('peer-keep')?.connectionState).toBe('connected');
	});

	it('fires onChange on connected->offline and connected->unsupported transitions without duplicating identical failures', async () => {
		let nowMs = 1_700_000_000_000;
		const onChange = vi.fn();
		let nextOutcome:
			| { ok: true; value: { supported: boolean; snapshot?: Record<string, unknown> } }
			| { ok: false; error: { code: string; message: string } } = {
			ok: true,
			value: { supported: true, snapshot: makeValidPayload() },
		};

		const peerSource: FederationPeerClientSource = {
			peerId: 'peer-flaky',
			hostLabel: 'flaky-host',
			connection: 'connected',
			client: {
				crewMirror: {
					getSnapshot: vi.fn(async () => nextOutcome),
				},
			} as unknown as MaestroClient,
		};

		const mirror = new FederationCrewMirror({
			getPeerClients: () => [peerSource],
			now: () => nowMs,
			onChange,
		});

		// 1. Initial healthy poll notifies once
		const healthy = await mirror.pollPeer(peerSource);
		expect(healthy?.connectionState).toBe('connected');
		expect(onChange).toHaveBeenCalledTimes(1);

		// 2. Transition connected -> offline notifies once
		nowMs += 2_000;
		nextOutcome = { ok: false, error: { code: 'timeout', message: 'RPC timed out' } };
		const offline1 = await mirror.pollPeer(peerSource);
		expect(offline1?.connectionState).toBe('offline');
		expect(onChange).toHaveBeenCalledTimes(2);

		// 3. Repeated identical offline failure must NOT fire duplicate onChange
		nowMs += 2_000;
		const offline2 = await mirror.pollPeer(peerSource);
		expect(offline2?.connectionState).toBe('offline');
		expect(onChange).toHaveBeenCalledTimes(2);

		// 4. Transition offline -> unsupported notifies once
		nowMs += 2_000;
		nextOutcome = { ok: true, value: { supported: false } };
		const unsup1 = await mirror.pollPeer(peerSource);
		expect(unsup1?.connectionState).toBe('unsupported');
		expect(onChange).toHaveBeenCalledTimes(3);

		// 5. Repeated identical unsupported response must NOT fire duplicate onChange
		nowMs += 2_000;
		const unsup2 = await mirror.pollPeer(peerSource);
		expect(unsup2?.connectionState).toBe('unsupported');
		expect(onChange).toHaveBeenCalledTimes(3);
	});

	it('preserves >80-char task IDs without graph collisions and uses full >64-char peerId as snapshot key', async () => {
		const longPeerId = `ssh-remote-${'a'.repeat(55)}-suffix`;
		expect(longPeerId.length).toBeGreaterThan(64);

		const shared63Prefix = 'x'.repeat(63);
		const taskIdA = `1234567890abcdef:${shared63Prefix}-alpha`;
		const taskIdB = `1234567890abcdef:${shared63Prefix}-beta`;
		expect(taskIdA.length).toBeGreaterThan(80);
		expect(taskIdB.length).toBeGreaterThan(80);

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

		const peerSource: FederationPeerClientSource = {
			peerId: longPeerId,
			hostLabel: `Host Label ${'L'.repeat(70)}`,
			connection: 'connected',
			client: {
				crewMirror: {
					getSnapshot: vi.fn(async () => ({
						ok: true as const,
						value: { supported: true, snapshot: snapshotPayload },
					})),
				},
			} as unknown as MaestroClient,
		};

		const mirror = new FederationCrewMirror({
			getPeerClients: () => [peerSource],
			now: () => 1_700_000_000_000,
		});

		const polled = await mirror.pollPeer(peerSource);
		expect(polled).not.toBeNull();
		expect(polled?.peerId).toBe(longPeerId);
		expect(polled?.hostLabel.length).toBeLessThanOrEqual(64);

		// Snapshot lookup and peer list MUST use the full peerId without duplicate truncated entries
		const peers = mirror.listPeers();
		expect(peers).toHaveLength(1);
		expect(peers[0].peerId).toBe(longPeerId);
		const fetched = mirror.getPeerSnapshot(longPeerId);
		expect(fetched).not.toBeNull();
		expect(fetched?.tasks).toHaveLength(2);

		const namespacedA = `peer:${longPeerId}:${taskIdA}`;
		const namespacedB = `peer:${longPeerId}:${taskIdB}`;
		expect(fetched?.tasks.map((t) => t.taskId).sort()).toEqual([namespacedA, namespacedB].sort());
		expect(Object.keys(fetched?.graphsByTaskId ?? {}).sort()).toEqual(
			[namespacedA, namespacedB].sort()
		);
		expect(fetched?.graphsByTaskId[namespacedA]?.activePhaseLabel).toBe('Alpha Phase');
		expect(fetched?.graphsByTaskId[namespacedB]?.activePhaseLabel).toBe('Beta Phase');

		// Removal with full peerId cleans up cleanly
		mirror.handlePeerRemoved(longPeerId);
		expect(mirror.getPeerSnapshot(longPeerId)).toBeNull();
	});

	it('maps distinct remote task IDs with redactable home paths to distinct opaque IDs across tasks and graphsByTaskId (CodeRabbit O3)', () => {
		const rawIdA = '/Users/alice/secret-alpha';
		const rawIdB = '/Users/bob/secret-beta';
		const payload = {
			tasks: [
				{ ...makeValidPayload().tasks[0], taskId: rawIdA, title: 'Alpha Task' },
				{ ...makeValidPayload().tasks[0], taskId: rawIdB, title: 'Beta Task' },
			],
			roster: [],
			alerts: [],
			graphsByTaskId: {
				[rawIdA]: {
					taskId: rawIdA,
					activePhaseLabel: 'Alpha Graph',
					nodes: [{ id: 'node-a', displayName: 'Node A', kind: 'worker', status: 'working' }],
					edges: [],
					segments: [],
					sequenceSteps: [],
					overflowClusters: [],
					truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
				},
				[rawIdB]: {
					taskId: rawIdB,
					activePhaseLabel: 'Beta Graph',
					nodes: [{ id: 'node-b', displayName: 'Node B', kind: 'worker', status: 'working' }],
					edges: [],
					segments: [],
					sequenceSteps: [],
					overflowClusters: [],
					truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
				},
			},
		};

		// Ingress sanitization
		const ingress = sanitizeCrewMirrorPayload('peer-o3', 'O3 Box', payload, {
			nowMs: 1_710_000_000_000,
		});
		expect(ingress).not.toBeNull();
		expect(ingress!.tasks).toHaveLength(2);
		const [tA, tB] = ingress!.tasks;
		expect(tA.taskId).not.toBe(tB.taskId);
		expect(Object.keys(ingress!.graphsByTaskId)).toHaveLength(2);
		expect(ingress!.graphsByTaskId[tA.taskId]?.taskId).toBe(tA.taskId);
		expect(ingress!.graphsByTaskId[tA.taskId]?.activePhaseLabel).toBe('Alpha Graph');
		expect(ingress!.graphsByTaskId[tB.taskId]?.taskId).toBe(tB.taskId);
		expect(ingress!.graphsByTaskId[tB.taskId]?.activePhaseLabel).toBe('Beta Graph');
		const serializedIngress = JSON.stringify(ingress);
		expect(serializedIngress).not.toContain('/Users/alice');
		expect(serializedIngress).not.toContain('/Users/bob');

		// Egress sanitization preserves distinct entries too
		const egress = buildLocalCrewMirrorEgressPayload({
			tasks: payload.tasks as unknown as import('../../../shared/crew/types').CrewTaskSession[],
			graphsByTaskId: payload.graphsByTaskId as unknown as Record<
				string,
				import('../../../shared/crew/types').CrewGraphModel
			>,
		});
		const egressTasks = egress.tasks as Array<{ taskId: string }>;
		const egressGraphs = egress.graphsByTaskId as Record<
			string,
			{ taskId: string; activePhaseLabel: string }
		>;
		expect(egressTasks).toHaveLength(2);
		expect(egressTasks[0].taskId).not.toBe(egressTasks[1].taskId);
		expect(Object.keys(egressGraphs)).toHaveLength(2);
		expect(egressGraphs[egressTasks[0].taskId]?.activePhaseLabel).toBe('Alpha Graph');
		expect(egressGraphs[egressTasks[1].taskId]?.activePhaseLabel).toBe('Beta Graph');
		expect(JSON.stringify(egress)).not.toContain('/Users/alice');
		expect(JSON.stringify(egress)).not.toContain('/Users/bob');
	});
});

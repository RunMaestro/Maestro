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
	buildLocalCrewMirrorEgressPayload,
	FederationCrewMirror,
	parseRawCrewMirrorFrame,
} from '../../../main/crew/federation-crew-mirror';
import { CrewService } from '../../../main/crew/crew-service';
import { isRemoteMethodAllowed } from '../../../main/web-server/handlers/bridgeDenyList';
import { isDesktopOnlyChannel } from '../../../main/ipc/desktop-only-channels';
import { setMaestroLibCrewMirrorProvider } from '../../../shared/maestro-lib/host';
import { createRequestHandler } from '../../../shared/maestro-lib/runtime/server-requests';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';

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
						title:
							'Audit CUI//SP-PRVCY and PHI: patient-123 and ITAR-12345 token sk-ant-api03-secretsecretsecretsecret',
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
		expect(JSON.stringify(res.snapshot)).not.toContain(['sk', 'ant', 'api03', 'secretsecretsecretsecret'].join('-'));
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

			// Remote host provider serves bounded DTO over server-requests.ts
			setMaestroLibCrewMirrorProvider((opts) => ({
				supported: true,
				snapshot: service.buildLocalMirrorEgressSnapshot(opts),
			}));
			const handler = createRequestHandler({} as unknown as MaestroClient, () => ({}));
			const reply = await handler({
				type: CREW_MIRROR_REQUEST_TYPE,
				maxTasks: 8,
				includeRoster: false,
			});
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
});

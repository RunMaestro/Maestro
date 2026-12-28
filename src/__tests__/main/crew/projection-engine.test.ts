import { describe, expect, it } from 'vitest';
import { resolveCrewGraphTaskStatus } from '../../../main/crew/crew-service-helpers';
import { parseBoardMarkdown } from '../../../main/crew/ingestors/board-parser';
import {
	exportCrewGraphToMermaid,
	exportCrewGraphToSvg,
	projectCrewTaskGraph,
} from '../../../main/crew/projection-engine';
import {
	MAX_INGESTED_GRAPH_NODES,
	MAX_VISIBLE_GRAPH_EDGES,
	MAX_VISIBLE_GRAPH_NODES,
	OVERVIEW_CLUSTER_MAX_EDGES,
	OVERVIEW_CLUSTER_MAX_NODES,
} from '../../../shared/crew/constants';

const SAMPLE_BOARD = `<!-- crew-board:v1 flashmob=demo-sprint -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-alpha code @worker-beta ux @verifier-sec verify
<!-- /post -->
<!-- post 2 from=coordinator to=worker-alpha -->
You are NeckBeard (code) in flashmob demo-sprint.
Goal: Implement unifier
You own: src/main/crew/unifier.ts
[RAINMAKER-TASK] Deliver deduplicated metrics.
<!-- /post -->
<!-- post 3 from=coordinator to=worker-beta -->
You are Hipster (ux) in flashmob demo-sprint.
Goal: Design live stage
You own: src/renderer/components/Crew/Stage.tsx
[PROPELLERHEAD-SPEC] Pure SVG layout.
<!-- /post -->
<!-- post 4 from=coordinator to=verifier-sec -->
You are EdgeLord (verify) in flashmob demo-sprint.
Check these workers: worker-alpha, worker-beta
<!-- /post -->
<!-- post 5 from=worker-alpha to=all -->
[NECKBEARD-DONE] Implemented unifier.
<!-- /post -->
<!-- post 6 from=verifier-sec to=worker-alpha -->
[EDGELORD-REPORT] CHANGES REQUESTED: missing intra-Tier-C dedup.
<!-- /post -->
<!-- post 7 from=verifier-sec to=worker-alpha -->
[EDGELORD-REPORT] APPROVED: fixed intra-Tier-C dedup.
<!-- /post -->
<!-- post 8 from=verifier-sec to=worker-beta -->
[HIPSTER-VERIFIED] APPROVED: clean 5-second visual hierarchy.
<!-- /post -->
`;

describe('Crew Deterministic Progress & UML Projection Engine', () => {
	it('projects board.md into deterministic Sequence Steps, Activity DAG, 3-gate pills, and critic-loop bottlenecks', () => {
		const board = parseBoardMarkdown(SAMPLE_BOARD);
		const model = projectCrewTaskGraph(
			{
				taskId: 'task-demo',
				workspaceHash: 'ws-demo',
				workspaceLabel: 'Maestro',
				board,
			},
			{ nowMs: 1_700_000_000_000 }
		);

		expect(model.boardAuditGates).toEqual({
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		});
		expect(model.totalSteps).toBe(8);
		expect(model.atStep).toBeNull();
		expect(model.overallProgressPct).toBe(100);
		expect(model.activePhaseLabel).toBe('Completed');

		// worker-alpha had 2 review rounds (reject + approve -> critic-loop bottleneck)
		const alpha = model.nodes.find((n) => n.id === 'worker-alpha');
		expect(alpha).toBeDefined();
		expect(alpha?.status).toBe('verified');
		expect(alpha?.reviewRounds).toBe(2);

		// Sequence steps preserve chronological wire tags
		const wireTags = model.sequenceSteps.map((s) => s.wireTag).filter(Boolean);
		expect(wireTags).toEqual([
			'[RAINMAKER-TASK]',
			'[PROPELLERHEAD-SPEC]',
			'[NECKBEARD-DONE]',
			'[EDGELORD-REPORT]',
			'[EDGELORD-REPORT]',
			'[HIPSTER-VERIFIED]',
		]);
	});

	it('replays historical state deterministically with atStep time-travel scrubbing', () => {
		const board = parseBoardMarkdown(SAMPLE_BOARD);

		// Step 6: verifier-sec just rejected worker-alpha; worker-beta not verified yet
		const atStep6 = projectCrewTaskGraph(
			{ taskId: 'task-demo', board },
			{ atStep: 6, nowMs: 1_700_000_000_000 }
		);
		expect(atStep6.atStep).toBe(6);
		expect(atStep6.totalSteps).toBe(8);
		expect(atStep6.sequenceSteps).toHaveLength(6);

		const alphaAt6 = atStep6.nodes.find((n) => n.id === 'worker-alpha');
		const betaAt6 = atStep6.nodes.find((n) => n.id === 'worker-beta');
		expect(alphaAt6?.status).toBe('changes_requested');
		expect(alphaAt6?.reviewRounds).toBe(1);
		expect(betaAt6?.status).toBe('dispatched');
		expect(atStep6.overallProgressPct).toBeLessThan(100);
		expect(atStep6.activePhaseLabel).toBe('Critic Loop Revision');

		// Determinism check: identical call yields identical JSON
		const atStep6Repeat = projectCrewTaskGraph(
			{ taskId: 'task-demo', board },
			{ atStep: 6, nowMs: 1_700_000_000_000 }
		);
		expect(atStep6Repeat).toEqual(atStep6);
	});

	it('enforces 32/64 expanded visible caps and <=9/<=12 overview auto-clustering with overflow clusters', () => {
		const slices = Array.from({ length: 45 }, (_, i) => ({
			sliceId: `slice-${String(i + 1).padStart(2, '0')}`,
			personaId: 'neckbeard',
			handle: `worker-${String(i + 1).padStart(2, '0')}`,
			ownedPaths: [`src/mod-${i}.ts`],
			checkerHandle: i % 4 === 0 ? `verifier-${Math.floor(i / 4) + 1}` : null,
		}));

		const expanded = projectCrewTaskGraph(
			{
				taskId: 'task-large',
				plan: { slug: 'large', title: 'Large Swarm', wavesCount: 2, slices },
			},
			{ overview: false, nowMs: 1_700_000_000_000 }
		);

		expect(expanded.nodes.length).toBeLessThanOrEqual(MAX_VISIBLE_GRAPH_NODES);
		expect(expanded.edges.length).toBeLessThanOrEqual(MAX_VISIBLE_GRAPH_EDGES);
		expect(expanded.truncated.nodesOmitted).toBeGreaterThan(0);
		expect(expanded.overflowClusters.length).toBeGreaterThan(0);
		expect(expanded.overflowClusters[0].label).toMatch(/\+\d+ omitted/);

		const overview = projectCrewTaskGraph(
			{
				taskId: 'task-large',
				plan: { slug: 'large', title: 'Large Swarm', wavesCount: 2, slices },
			},
			{ overview: true, nowMs: 1_700_000_000_000 }
		);
		expect(overview.nodes.length).toBeLessThanOrEqual(OVERVIEW_CLUSTER_MAX_NODES);
		expect(overview.edges.length).toBeLessThanOrEqual(OVERVIEW_CLUSTER_MAX_EDGES);
		expect(overview.overflowClusters.length).toBeGreaterThan(0);
	});

	it('exports XML-safe SVG and text-only Mermaid with DLP scrubbing and --sanitized codenames', () => {
		const hostileBoard = parseBoardMarkdown(`<!-- crew-board:v1 flashmob=hostile-test -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-xss code
<!-- /post -->
<!-- post 2 from=worker-xss to=all -->
[NECKBEARD-DONE] <svg onload=alert(1)><script>evil()</script> Token ghp_1234567890abcdefghijklmnopqrstuv at /Users/alice/secret/repo
<!-- /post -->
`);

		const model = projectCrewTaskGraph(
			{
				taskId: 'task-<svg onload=alert(1)>',
				workspaceHash: 'ws-secret-hash',
				workspaceLabel: 'SecretRepo',
				board: hostileBoard,
			},
			{ sanitized: true, nowMs: 1_700_000_000_000 }
		);

		const svgActivity = exportCrewGraphToSvg(model, {
			view: 'activity',
			sanitized: true,
			workspaceHash: 'ws-secret-hash',
		});
		const svgSequence = exportCrewGraphToSvg(model, {
			view: 'sequence',
			sanitized: true,
			workspaceHash: 'ws-secret-hash',
		});
		const mmdSequence = exportCrewGraphToMermaid(model, {
			view: 'sequence',
			sanitized: true,
			workspaceHash: 'ws-secret-hash',
		});
		const mmdActivity = exportCrewGraphToMermaid(model, {
			view: 'activity',
			sanitized: true,
			workspaceHash: 'ws-secret-hash',
		});

		for (const svg of [svgActivity, svgSequence]) {
			expect(svg.startsWith('<svg ')).toBe(true);
			expect(svg).toContain('REDACTION VERIFIED');
			expect(svg).not.toMatch(/<script\b/i);
			expect(svg).not.toMatch(/<foreignObject\b/i);
			expect(svg).not.toMatch(/\bonload\s*=/i);
			expect(svg).not.toContain('ghp_1234567890');
			expect(svg).not.toContain('/Users/alice');
		}

		expect(mmdSequence).toContain('sequenceDiagram');
		expect(mmdSequence).toContain('REDACTION VERIFIED');
		expect(mmdSequence).not.toContain('ghp_1234567890');
		expect(mmdActivity).toContain('flowchart LR');
		expect(mmdActivity).toContain('REDACTION VERIFIED');
	});

	it('keeps coordinator out of Revising/reviewRounds when workers report audit FAIL findings to coordinator', () => {
		const auditBoard = parseBoardMarkdown(`<!-- crew-board:v1 flashmob=public-release-audit -->
<!-- post 1 from=coordinator to=all -->
Roster: @code-arch implement @ux-exp experience @reviewer-1 verify @monitor monitor
<!-- /post -->
<!-- post 2 from=coordinator to=code-arch -->
You are NeckBeard (implement) in flashmob public-release-audit.
You own: src/core.ts
<!-- /post -->
<!-- post 3 from=coordinator to=ux-exp -->
You are Hipster (experience) in flashmob public-release-audit.
You own: src/ui.ts
<!-- /post -->
<!-- post 4 from=coordinator to=reviewer-1 -->
You are NeckBeard (verify) in flashmob public-release-audit.
Check these workers: code-arch, ux-exp
<!-- /post -->
<!-- post 5 from=code-arch to=coordinator -->
NeckBeard audit complete. Unit tests run: 61 pass / 0 fail.
<!-- /post -->
<!-- post 6 from=ux-exp to=coordinator -->
Hipster audit complete. Gates: Obvious=FAIL, Polished=WARN.
<!-- /post -->
<!-- post 7 from=reviewer-1 to=code-arch -->
PASS WITH NOTES (round 1/3). Verified 61 pass / 0 fail.
<!-- /post -->
<!-- post 8 from=reviewer-1 to=ux-exp -->
APPROVED / PASS (round 1/3).
<!-- /post -->
<!-- post 9 from=monitor to=coordinator -->
Monitor wave completion check on @coordinator: APPROVED / PASS.
<!-- /post -->
`);

		// Mid-wave after worker audit reports containing FAIL findings: coordinator must NOT be changes_requested
		const midWave = projectCrewTaskGraph(
			{ taskId: 'ws:public-release-audit', board: auditBoard },
			{ atStep: 6, nowMs: 1_700_000_000_000 }
		);
		const midCoord = midWave.nodes.find((n) => n.id === 'coordinator');
		expect(midCoord?.status).not.toBe('changes_requested');
		expect(midCoord?.reviewRounds).toBe(0);
		expect(midWave.edges.filter((e) => e.kind === 'review_reject')).toHaveLength(0);

		// Completed wave: coordinator is verified with 0 reviewRounds and 100% progress
		const completed = projectCrewTaskGraph(
			{ taskId: 'ws:public-release-audit', board: auditBoard },
			{ nowMs: 1_700_000_000_000 }
		);
		const doneCoord = completed.nodes.find((n) => n.id === 'coordinator');
		expect(doneCoord?.status).toBe('verified');
		expect(doneCoord?.reviewRounds).toBe(0);
		expect(completed.overallProgressPct).toBe(100);
		expect(completed.activePhaseLabel).toBe('Completed');
	});

	it('enforces 1-based atStep replay (non-empty step 0/1 through N), prevents premature verifier 100%, resolves cipherpunk & DomainCraft IDs, and exports >40 sequence steps cleanly', () => {
		const board = parseBoardMarkdown(SAMPLE_BOARD);

		// Defensive clamp: atStep 0 and atStep 1 both replay 1 non-empty step (1-based stepIndex 1)
		const atStep0 = projectCrewTaskGraph(
			{ taskId: 'task-demo', board },
			{ atStep: 0, nowMs: 1_700_000_000_000 }
		);
		const atStep1 = projectCrewTaskGraph(
			{ taskId: 'task-demo', board },
			{ atStep: 1, nowMs: 1_700_000_000_000 }
		);
		expect(atStep0.atStep).toBe(1);
		expect(atStep0.sequenceSteps).toHaveLength(1);
		expect(atStep0.sequenceSteps[0].stepIndex).toBe(1);
		expect(atStep1).toEqual(atStep0);

		// At step 7, verifier-sec approved worker-alpha (1 of 2 checked workers), while worker-beta is still dispatched:
		// verifier-sec MUST NOT hit 100% / verified prematurely!
		const atStep7 = projectCrewTaskGraph(
			{ taskId: 'task-demo', board },
			{ atStep: 7, nowMs: 1_700_000_000_000 }
		);
		const verifierAt7 = atStep7.nodes.find((n) => n.id === 'verifier-sec');
		expect(verifierAt7?.status).toBe('in_review');
		expect(verifierAt7?.progressPct).toBeLessThan(100);

		// At step 8, verifier-sec approved worker-beta (2 of 2 checked workers) -> now verified at 100%
		const atStep8 = projectCrewTaskGraph(
			{ taskId: 'task-demo', board },
			{ atStep: 8, nowMs: 1_700_000_000_000 }
		);
		const verifierAt8 = atStep8.nodes.find((n) => n.id === 'verifier-sec');
		expect(verifierAt8?.status).toBe('verified');
		expect(verifierAt8?.progressPct).toBe(100);

		// Dynamic open-string persona resolution: cipherpunk + custom DomainCraft persona + worker-to-verifier handoff
		const customBoard = parseBoardMarkdown(`<!-- crew-board:v1 flashmob=pqc-upgrade -->
<!-- post 1 from=coordinator to=all -->
Roster: @CipherPunk-S1 crypto @bio_ops-s1 genomics @edgelord verify
<!-- /post -->
<!-- post 2 from=coordinator to=CipherPunk-S1 -->
You are CipherPunk (crypto) in flashmob pqc-upgrade.
Goal: Migrate KEM envelope to ML-KEM-768
You own: src/crypto/kem.ts
<!-- /post -->
<!-- post 3 from=coordinator to=bio_ops-s1 -->
You are BioOps (genomics) in flashmob pqc-upgrade.
Goal: Validate FASTA parser
You own: src/bio/fasta.ts
<!-- /post -->
<!-- post 4 from=coordinator to=edgelord -->
You are EdgeLord (verify) in flashmob pqc-upgrade.
Check these workers: CipherPunk-S1, bio_ops-s1
<!-- /post -->
<!-- post 5 from=CipherPunk-S1 to=edgelord -->
[CIPHERPUNK-DONE] ML-KEM-768 envelope tests PASS. Ready for review.
<!-- /post -->
`);
		const customModel = projectCrewTaskGraph(
			{
				taskId: 'ws:pqc-upgrade',
				board: customBoard,
				knownPersonas: [
					{ id: 'cipherpunk', displayName: 'CipherPunk', handle: 'CipherPunk' },
					{ id: 'bio_ops', displayName: 'BioOps', handle: 'BioOps' },
				],
			},
			{ nowMs: 1_700_000_000_000 }
		);
		const cpNode = customModel.nodes.find((n) => n.id === 'CipherPunk-S1');
		const bioNode = customModel.nodes.find((n) => n.id === 'bio_ops-s1');
		const edgeNode = customModel.nodes.find((n) => n.id === 'edgelord');
		expect(cpNode?.personaId).toBe('cipherpunk');
		expect(bioNode?.personaId).toBe('bio_ops');
		// Post 5 is worker -> verifier handoff with "PASS" text: must stay handoff + in_review, NOT verified!
		const post5Step = customModel.sequenceSteps[customModel.sequenceSteps.length - 1];
		expect(post5Step.kind).toBe('handoff');
		expect(cpNode?.status).toBe('in_review');
		expect(edgeNode?.status).toBe('in_review');
		expect(edgeNode?.progressPct).toBeLessThan(100);

		// SVG sequence export renders >40 steps (latest window) instead of silently truncating to oldest 40
		const manyPosts = Array.from({ length: 55 }, (_, i) =>
			[
				`<!-- post ${i + 1} from=worker-alpha to=all -->`,
				`StepMarker-${i + 1} progress update`,
				'<!-- /post -->',
			].join('\n')
		).join('\n');
		const longBoard = parseBoardMarkdown(
			`<!-- crew-board:v1 flashmob=long-sprint -->\n${manyPosts}`
		);
		const longModel = projectCrewTaskGraph(
			{ taskId: 'ws:long-sprint', board: longBoard },
			{ nowMs: 1_700_000_000_000 }
		);
		const svgLong = exportCrewGraphToSvg(longModel, { view: 'sequence' });
		expect(svgLong).toContain('StepMarker-55');
		expect(svgLong).toContain('StepMarker-1');

		// When sequence steps exceed MAX_SEQUENCE_STEPS (truncated), SVG renders latest window + omission banner
		const truncatedModel = {
			...longModel,
			truncated: { ...longModel.truncated, stepsOmitted: 12 },
		};
		const svgTruncated = exportCrewGraphToSvg(truncatedModel, { view: 'sequence' });
		expect(svgTruncated).toContain('12 earlier omitted');
		expect(svgTruncated).toContain('StepMarker-55');
	});

	it('joins wave telemetry onto planned workers by sliceId and applies newest verdict when waveEvents arrive newest-first', () => {
		const model = projectCrewTaskGraph(
			{
				taskId: 'ws:slice-join-and-order',
				plan: {
					slug: 'slice-join-and-order',
					title: 'Slice Join & Order',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'S1',
							personaId: 'neckbeard',
							handle: 'neckbeard-1',
							ownedPaths: ['src/core.ts'],
							checkerHandle: 'edgelord-v',
						},
					],
				},
				// wave-telemetry-reader emits newest-first: newer reject at 2000, older pass at 1000
				waveTelemetry: [
					{
						recordedAtMs: 1_700_000_002_000,
						flashmobSlug: 'slice-join-and-order',
						waveNumber: 1,
						sliceId: 'S1',
						personaId: 'neckbeard',
						lane: 'build',
						checkerHandle: 'edgelord-v',
						workerModelFamily: 'claude',
						checkerModelFamily: 'openai',
						latencyMs: 500,
						retryCount: 1,
						checkerVerdict: 'reject',
						tokensInput: 1000,
						tokensOutput: 200,
						tokensCacheRead: 0,
						estimatedCostUsd: 0.02,
						filesOwnedCount: 1,
					},
					{
						recordedAtMs: 1_700_000_001_000,
						flashmobSlug: 'slice-join-and-order',
						waveNumber: 1,
						sliceId: 'S1',
						personaId: 'neckbeard',
						lane: 'build',
						checkerHandle: 'edgelord-v',
						workerModelFamily: 'claude',
						checkerModelFamily: 'openai',
						latencyMs: 400,
						retryCount: 0,
						checkerVerdict: 'pass',
						tokensInput: 800,
						tokensOutput: 100,
						tokensCacheRead: 0,
						estimatedCostUsd: 0.01,
						filesOwnedCount: 1,
					},
				],
			},
			{ nowMs: 1_700_000_005_000 }
		);

		// Telemetry for sliceId "S1" MUST join onto planned worker "neckbeard-1" without creating a duplicate "S1" node
		const workerNodes = model.nodes.filter((n) => n.kind === 'worker');
		expect(workerNodes).toHaveLength(1);
		expect(workerNodes[0].id).toBe('neckbeard-1');
		// Newer reject must NOT be overwritten by older pass; usage & retries still aggregate
		expect(workerNodes[0].status).toBe('changes_requested');
		expect(workerNodes[0].reviewRounds).toBe(2);
		expect(workerNodes[0].tokensTotal).toBe(2100);
	});

	it('requires a distinct verifier for worker verdicts and prevents older wave passes from overwriting newer board rejections', () => {
		// 1. Worker-to-worker post with "tests PASS" MUST stay handoff (neither worker becomes verified)
		const peerBoard = parseBoardMarkdown(`<!-- crew-board:v1 flashmob=peer-pass -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-a build @worker-b build @verifier-1 verify
<!-- /post -->
<!-- post 2 from=coordinator to=worker-a -->
You own: src/a.ts
<!-- /post -->
<!-- post 3 from=coordinator to=worker-b -->
You own: src/b.ts
<!-- /post -->
<!-- post 4 from=coordinator to=verifier-1 -->
Check these workers: worker-a, worker-b
<!-- /post -->
<!-- post 5 from=worker-a to=worker-b -->
Implemented helper, tests PASS.
<!-- /post -->
`);
		const peerModel = projectCrewTaskGraph(
			{ taskId: 'ws:peer-pass', board: peerBoard },
			{ nowMs: 1_700_000_000_000 }
		);
		const step5 = peerModel.sequenceSteps[peerModel.sequenceSteps.length - 1];
		expect(step5.kind).toBe('handoff');
		expect(peerModel.nodes.find((n) => n.id === 'worker-a')?.status).not.toBe('verified');
		expect(peerModel.nodes.find((n) => n.id === 'worker-b')?.status).not.toBe('verified');

		// 2. Newer timestamped board rejection MUST NOT be overwritten by an older wave telemetry pass
		const boardWithNewerReject = parseBoardMarkdown(`<!-- crew-board:v1 flashmob=cross-source -->
<!-- post 1 from=coordinator to=all ts=1700000001000 -->
Roster: @neckbeard-1 build @edgelord-v verify
<!-- /post -->
<!-- post 2 from=coordinator to=neckbeard-1 ts=1700000001500 -->
You own: src/core.ts
<!-- /post -->
<!-- post 3 from=coordinator to=edgelord-v ts=1700000001600 -->
Check these workers: neckbeard-1
<!-- /post -->
<!-- post 4 from=edgelord-v to=neckbeard-1 ts=1700000005000 -->
CHANGES REQUESTED: regression detected after wave 1.
<!-- /post -->
`);
		const crossModel = projectCrewTaskGraph(
			{
				taskId: 'ws:cross-source',
				board: boardWithNewerReject,
				plan: {
					slug: 'cross-source',
					title: 'Cross Source',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'S1',
							personaId: 'neckbeard',
							handle: 'neckbeard-1',
							ownedPaths: ['src/core.ts'],
							checkerHandle: 'edgelord-v',
						},
					],
				},
				waveTelemetry: [
					{
						recordedAtMs: 1_700_000_002_000, // older than post 4 rejection at 1_700_000_005_000
						flashmobSlug: 'cross-source',
						waveNumber: 1,
						sliceId: 'S1',
						personaId: 'neckbeard',
						lane: 'build',
						checkerHandle: 'edgelord-v',
						workerModelFamily: 'claude',
						checkerModelFamily: 'openai',
						latencyMs: 400,
						retryCount: 1,
						checkerVerdict: 'pass',
						tokensInput: 800,
						tokensOutput: 100,
						tokensCacheRead: 0,
						estimatedCostUsd: 0.01,
						filesOwnedCount: 1,
					},
				],
			},
			{ nowMs: 1_700_000_010_000 }
		);
		const worker = crossModel.nodes.find((n) => n.id === 'neckbeard-1');
		expect(worker?.status).toBe('changes_requested');
		expect(worker?.reviewRounds).toBe(2);

		// 3. A newer wave telemetry pass (timestamp > board rejection) still updates status to verified
		const newerWaveModel = projectCrewTaskGraph(
			{
				taskId: 'ws:cross-source-newer',
				board: boardWithNewerReject,
				plan: {
					slug: 'cross-source',
					title: 'Cross Source',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'S1',
							personaId: 'neckbeard',
							handle: 'neckbeard-1',
							ownedPaths: ['src/core.ts'],
							checkerHandle: 'edgelord-v',
						},
					],
				},
				waveTelemetry: [
					{
						recordedAtMs: 1_700_000_008_000, // newer than post 4 rejection at 1_700_000_005_000
						flashmobSlug: 'cross-source',
						waveNumber: 2,
						sliceId: 'S1',
						personaId: 'neckbeard',
						lane: 'build',
						checkerHandle: 'edgelord-v',
						workerModelFamily: 'claude',
						checkerModelFamily: 'openai',
						latencyMs: 350,
						retryCount: 1,
						checkerVerdict: 'pass',
						tokensInput: 500,
						tokensOutput: 80,
						tokensCacheRead: 0,
						estimatedCostUsd: 0.01,
						filesOwnedCount: 1,
					},
				],
			},
			{ nowMs: 1_700_000_010_000 }
		);
		expect(newerWaveModel.nodes.find((n) => n.id === 'neckbeard-1')?.status).toBe('verified');
		expect(newerWaveModel.nodes.find((n) => n.id === 'neckbeard-1')?.waveNumber).toBe(2);
	});

	it('merges observed telemetry wave number onto matching planned slices while keeping wave 1 fallback for unobserved slices', () => {
		const model = projectCrewTaskGraph(
			{
				taskId: 'ws:wave-merge',
				plan: {
					slug: 'wave-merge',
					title: 'Wave Merge',
					wavesCount: 2,
					slices: [
						{
							sliceId: 'S1',
							personaId: 'neckbeard',
							handle: 'worker-w1',
							ownedPaths: ['src/w1.ts'],
							checkerHandle: 'verifier-1',
						},
						{
							sliceId: 'S2',
							personaId: 'hipster',
							handle: 'worker-w2',
							ownedPaths: ['src/w2.ts'],
							checkerHandle: 'verifier-1',
						},
					],
				},
				waveTelemetry: [
					{
						recordedAtMs: 1_700_000_009_000,
						flashmobSlug: 'wave-merge',
						waveNumber: 2,
						sliceId: 'S2',
						personaId: 'hipster',
						lane: 'ux',
						checkerHandle: 'verifier-1',
						workerModelFamily: 'claude',
						checkerModelFamily: 'openai',
						latencyMs: 400,
						retryCount: 0,
						checkerVerdict: 'pass',
						tokensInput: 600,
						tokensOutput: 120,
						tokensCacheRead: 0,
						estimatedCostUsd: 0.02,
						filesOwnedCount: 1,
					},
				],
			},
			{ nowMs: 1_700_000_010_000 }
		);

		expect(model.nodes.find((n) => n.id === 'worker-w1')?.waveNumber).toBe(1);
		expect(model.nodes.find((n) => n.id === 'worker-w2')?.waveNumber).toBe(2);
		expect(model.nodes.find((n) => n.id === 'coordinator')?.waveNumber).toBe(0);
	});

	it('CodeRabbit I4, I5, I28: clamps unfinished progress to <=99, preserves board pushback over older wave pass, and assigns unique Mermaid aliases', () => {
		// I4: 199 verified weight-1 segments + 1 dispatched weight-1 segment -> 99.575% raw -> clamped to 99 (NOT 100)
		const planSlices = Array.from({ length: 63 }, (_, i) => ({
			sliceId: `w-${i}`,
			personaId: 'neckbeard',
			handle: `w-${i}`,
			ownedPaths:
				i === 0 ? ['src/a.ts'] : Array.from({ length: 5 }, (__, j) => `src/s${i}/${j}.ts`),
			checkerHandle: null,
		}));
		const manyPosts = [
			'<!-- crew-board:v1 flashmob=progress-clamp -->',
			`<!-- post 1 from=coordinator to=all -->\nRoster: ${planSlices.map((s) => `@${s.handle} code`).join(' ')} @v1 verify\n<!-- /post -->`,
			'<!-- post 2 from=coordinator to=w-0 -->\nYou own: src/a.ts\n<!-- /post -->',
		];
		let pNum = 3;
		for (let i = 1; i < planSlices.length; i += 1) {
			manyPosts.push(`<!-- post ${pNum++} from=v1 to=w-${i} -->\nAPPROVED\n<!-- /post -->`);
		}
		const clampModel = projectCrewTaskGraph(
			{
				taskId: 'progress-clamp',
				board: parseBoardMarkdown(manyPosts.join('\n')),
				plan: { slug: 'progress-clamp', title: 'Clamp', wavesCount: 1, slices: planSlices },
			},
			{ nowMs: 1_700_000_000_000 }
		);
		expect(clampModel.activePhaseLabel).not.toBe('Completed');
		expect(clampModel.overallProgressPct).toBeLessThanOrEqual(99);

		// I5: Board [CREW-PUSHBACK] at t=2000 must NOT be overwritten back to verified by older wave pass at t=1000,
		// while preserving wave tokens/cost in usage totals.
		const pushbackBoard = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=pushback-guard -->',
				'<!-- post 1 from=coordinator to=all ts=1700000000500 -->',
				'Roster: @worker-alpha code @edgelord verify',
				'<!-- /post -->',
				'<!-- post 2 from=edgelord to=worker-alpha ts=1700000002000 -->',
				'[CREW-PUSHBACK id=PB-1 severity=critical] Missing boundary validation.',
				'<!-- /post -->',
			].join('\n')
		);
		const pushbackModel = projectCrewTaskGraph(
			{
				taskId: 'pushback-guard',
				board: pushbackBoard,
				waveTelemetry: [
					{
						flashmobSlug: 'pushback-guard',
						waveNumber: 1,
						recordedAtMs: 1_700_000_001_000,
						sliceId: 'worker-alpha',
						personaId: 'neckbeard',
						lane: 'code',
						checkerHandle: 'edgelord',
						workerModelFamily: 'claude',
						checkerModelFamily: 'openai',
						latencyMs: 500,
						retryCount: 0,
						checkerVerdict: 'pass',
						tokensInput: 2_000,
						tokensOutput: 400,
						tokensCacheRead: 100,
						estimatedCostUsd: 0.08,
						filesOwnedCount: 1,
					},
				],
			},
			{ nowMs: 1_700_000_005_000 }
		);
		const workerNode = pushbackModel.nodes.find((n) => n.id === 'worker-alpha');
		expect(workerNode?.status).toBe('blocked');
		expect(workerNode?.tokensTotal).toBe(2_500);
		expect(workerNode?.costUsd).toBeCloseTo(0.08, 4);

		// I28: Distinct IDs `worker-alpha` and `worker_alpha` receive distinct Mermaid aliases in both views
		const collisionBoard = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=alias-collision -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-alpha code @worker_alpha code',
				'<!-- /post -->',
				'<!-- post 2 from=worker-alpha to=worker_alpha -->',
				'Handoff between hyphen and underscore workers.',
				'<!-- /post -->',
			].join('\n')
		);
		const collisionModel = projectCrewTaskGraph(
			{ taskId: 'alias-collision', board: collisionBoard },
			{ nowMs: 1_700_000_000_000 }
		);
		const mmdActivity = exportCrewGraphToMermaid(collisionModel, { view: 'activity' });
		const mmdSequence = exportCrewGraphToMermaid(collisionModel, { view: 'sequence' });
		expect(mmdActivity).toContain('n_worker_alpha[');
		expect(mmdActivity).toContain('n_worker_alpha_2[');
		expect(mmdActivity).toContain('n_worker_alpha -->|"handoff"| n_worker_alpha_2');
		expect(mmdSequence).toContain('participant n_worker_alpha as');
		expect(mmdSequence).toContain('participant n_worker_alpha_2 as');
		expect(mmdSequence).toContain('n_worker_alpha->>n_worker_alpha_2:');
	});

	it('derives completion, progress, and phase from uncapped nodes so a 64-worker plan with 63 verified and 1 queued worker is never marked completed / 100%', () => {
		const slices = Array.from({ length: 64 }, (_, i) => {
			const idx = String(i + 1).padStart(2, '0');
			return {
				sliceId: `slice-${idx}`,
				personaId: 'neckbeard',
				handle: `worker-${idx}`,
				ownedPaths: [`src/mod-${idx}.ts`],
				checkerHandle: null,
			};
		});

		// First 63 workers pass via wave telemetry; worker-64 (the 65th node after coordinator) remains queued.
		const passEvents = slices.slice(0, 63).map((s, i) => ({
			recordedAtMs: 1_700_000_000_000 + i * 100,
			flashmobSlug: 'cap-64-workers',
			waveNumber: 1,
			sliceId: s.sliceId,
			personaId: 'neckbeard',
			lane: 'build',
			checkerHandle: 'edgelord-v',
			workerModelFamily: 'claude',
			checkerModelFamily: 'openai',
			latencyMs: 300,
			retryCount: 0,
			checkerVerdict: 'pass' as const,
			tokensInput: 500,
			tokensOutput: 100,
			tokensCacheRead: 0,
			estimatedCostUsd: 0.01,
			filesOwnedCount: 1,
		}));

		const partialModel = projectCrewTaskGraph(
			{
				taskId: 'ws:cap-64-workers',
				plan: { slug: 'cap-64-workers', title: '64 Worker Plan', wavesCount: 1, slices },
				waveTelemetry: passEvents,
			},
			{ nowMs: 1_700_000_100_000 }
		);

		// Rendered graph caps still hold (coordinator + 63 workers = 64 ingested -> 63 segments, <= 32 visible)
		expect(partialModel.nodes.length).toBeLessThanOrEqual(MAX_VISIBLE_GRAPH_NODES);
		expect(partialModel.segments.length).toBeLessThanOrEqual(MAX_INGESTED_GRAPH_NODES);
		expect(partialModel.segments).toHaveLength(63);
		expect(partialModel.truncated.nodesOmitted).toBeGreaterThan(0);

		// Uncapped completion/phase must reflect the 64th queued worker
		expect(partialModel.activePhaseLabel).not.toBe('Completed');
		expect(partialModel.activePhaseLabel).toBe('Active Execution');
		expect(partialModel.overallProgressPct).toBeLessThan(100);
		expect(partialModel.overallProgressPct).toBe(98);
		expect(resolveCrewGraphTaskStatus(partialModel)).toBe('running');

		// Once the 64th worker also verifies, task reaches Completed / 100%
		const fullModel = projectCrewTaskGraph(
			{
				taskId: 'ws:cap-64-workers',
				plan: { slug: 'cap-64-workers', title: '64 Worker Plan', wavesCount: 1, slices },
				waveTelemetry: [
					...passEvents,
					{
						...passEvents[0],
						recordedAtMs: 1_700_000_050_000,
						sliceId: 'slice-64',
					},
				],
			},
			{ nowMs: 1_700_000_100_000 }
		);
		expect(fullModel.activePhaseLabel).toBe('Completed');
		expect(fullModel.overallProgressPct).toBe(100);
		expect(resolveCrewGraphTaskStatus(fullModel)).toBe('completed');
	});
});

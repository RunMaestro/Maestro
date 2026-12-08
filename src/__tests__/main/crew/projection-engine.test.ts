import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBoardMarkdown } from '../../../main/crew/ingestors/board-parser';
import {
	exportCrewGraphToMermaid,
	exportCrewGraphToSvg,
	projectCrewTaskGraph,
} from '../../../main/crew/projection-engine';
import {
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

	it('remains 100% Electron-free and dash-clean', () => {
		const source = readFileSync(resolve('src/main/crew/projection-engine.ts'), 'utf8');
		expect(source).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(source).not.toMatch(/[\u2013\u2014]/);
	});
});

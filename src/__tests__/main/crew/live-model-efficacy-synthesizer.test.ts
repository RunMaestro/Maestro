import { describe, expect, it } from 'vitest';
import {
	parseBoardMarkdown,
	type ParsedFlashMobPlan,
} from '../../../main/crew/ingestors/board-parser';
import { synthesizeLiveModelRuns } from '../../../main/crew/ingestors/live-model-efficacy-synthesizer';
import {
	type CrewRawSessionRecord,
	normalizeModelRunRow,
} from '../../../main/crew/ingestors/model-efficacy-reader';
import { computeModelEfficacyReport } from '../../../main/crew/model-efficacy-engine';
import { formatMatrixMetricCell } from '../../../renderer/components/Crew/CrewModelEfficacyMatrix';

describe('live-model-efficacy-synthesizer & in_progress contract', () => {
	const nowMs = Date.parse('2026-12-10T20:00:00.000Z');
	const wsHash = 'a1b2c3d4e5f607189988776655443322';

	const gattDamnPlan: ParsedFlashMobPlan = {
		slug: 'gattdamn-full-audit-2',
		title: 'GattDamn Full Audit 2',
		host: 'claude',
		wavesCount: 1,
		slices: [
			{
				sliceId: 'ble-engine-review',
				personaId: 'neckbeard',
				handle: 'ble-engine-review',
				role: 'implement',
				kind: 'worker',
				ownedPaths: ['shared/ble-kable'],
				checkerHandle: null,
			},
			{
				sliceId: 'cloud-appsec',
				personaId: 'tinfoil',
				handle: 'cloud-appsec',
				role: 'audit',
				kind: 'worker',
				ownedPaths: ['cloud'],
				checkerHandle: null,
			},
			{
				sliceId: 'ux-audit',
				personaId: 'hipster',
				handle: 'ux-audit',
				role: 'experience',
				kind: 'worker',
				ownedPaths: ['composeApp/ui'],
				checkerHandle: null,
			},
			{
				sliceId: 'arch-quality',
				personaId: 'propellerhead',
				handle: 'arch-quality',
				role: 'decompose',
				kind: 'worker',
				ownedPaths: ['shared'],
				checkerHandle: null,
			},
		],
	};

	const activeBoardMd = `<!-- crew-board:v1 flashmob=gattdamn-full-audit-2 -->
<!-- post 1 from=coordinator to=all -->
Roster: @ble-engine-review implement @cloud-appsec audit @ux-audit experience @arch-quality decompose
<!-- /post -->
<!-- post 2 from=coordinator to=ble-engine-review -->
You are NeckBeard (implement) in flashmob gattdamn-full-audit-2.
You own: shared/ble-kable
<!-- /post -->
<!-- post 3 from=coordinator to=cloud-appsec -->
You are TinFoil (audit) in flashmob gattdamn-full-audit-2.
You own: cloud
<!-- /post -->
`;

	const gattDamnSession: CrewRawSessionRecord = {
		sessionKey: 'claude:772fbe181cabb2d126c5',
		harness: 'claude',
		project: 'GattDamn',
		model: 'claude-fable-5-2',
		turns: 117,
		inputTokens: 400_000,
		outputTokens: 80_000,
		cacheReadTokens: 1_200_000,
		costUsd: 16.0,
		agentComputeMs: 600_000,
		wallClockMs: 800_000,
		startedAtMs: Date.parse('2026-12-10T18:45:00.000Z'),
		endedAtMs: Date.parse('2026-12-10T19:24:54.000Z'),
		mtimeMs: Date.parse('2026-12-10T19:24:54.000Z'),
		personas: ['neckbeard', 'tinfoil', 'hipster', 'propellerhead'],
	};

	it('synthesizes in-progress multi-domain live FlashMob runs without polluting pass rates', () => {
		const board = parseBoardMarkdown(activeBoardMd, {
			fallbackSlug: 'gattdamn-full-audit-2',
			plan: gattDamnPlan,
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:18:00.000Z'),
		});

		const synthesized = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board] }],
			sessions: [gattDamnSession],
			nowMs,
		});

		expect(synthesized).toHaveLength(4);
		expect(synthesized.map((r) => r.workDomain).sort()).toEqual([
			'architecture',
			'security',
			'software-dev',
			'ui-ux',
		]);
		for (const r of synthesized) {
			expect(r.runSource).toBe('live_flashmob');
			expect(r.workspaceHash).toBe(wsHash.slice(0, 16));
			expect(r.modelId).toBe('claude-fable-5-2');
			expect(r.outcome).toBe('in_progress');
			expect(r.success).toBe(false);
			expect(r.timedOut).toBe(false);
			expect(r.failureReason).toBe('');
			expect(r.pricingKnown).toBe(true);
			expect(r.costUsd).toBe(4);
			expect(r.runId.startsWith(`live-fm:${wsHash.slice(0, 16)}:gattdamn-full-audit-2:`)).toBe(
				true
			);
		}

		// Verify computeModelEfficacyReport excludes in_progress from passRate / recommendations
		const benchPass = normalizeModelRunRow(
			{
				run_id: 'bench-1',
				recorded_at: '2026-12-10T18:00:00.000Z',
				model_id: 'claude-fable-5-2',
				harness: 'claude',
				task_type: 'security-audit',
				topology: 'flashmob-lean',
				prompt_weight: 'lean',
				slice_count: 2,
				success: 1,
				first_pass: 1,
				score: 100,
				checks_passed: 4,
				checks_total: 4,
				vvu: 10,
				wall_clock_ms: 90_000,
				cost_usd: 1.25,
				pricing_known: 1,
				tokens_known: 1,
				input_tokens: 10_000,
				output_tokens: 2_000,
				outcome: 'passed',
				work_domain: 'security',
				notes: 'source=crew-bench',
			},
			true
		)!;

		const report = computeModelEfficacyReport({
			runs: [benchPass, ...synthesized],
			nowMs,
		});

		expect(report.totalRuns).toBe(5);
		expect(report.liveRunCount).toBe(4);
		expect(report.benchmarkRunCount).toBe(1);
		expect(report.inProgressRunCount).toBe(4);

		const fable = report.byModel.find((m) => m.modelId === 'claude-fable-5-2')!;
		expect(fable.overall.n).toBe(1);
		expect(fable.overall.inProgressCount).toBe(4);
		expect(fable.overall.passRate).toBe(100);
		expect(fable.overall.failedOrTimeout).toBe(0);

		// In-progress-only ui-ux cell surfaces LIVE neutrally, never red 0%
		const uiUxCell = report.cells['claude-fable-5-2||ui-ux'];
		expect(uiUxCell).toBeDefined();
		expect(uiUxCell.n).toBe(0);
		expect(uiUxCell.inProgressCount).toBe(1);
		expect(uiUxCell.hasTimeoutOrFail).toBe(false);
		expect(uiUxCell.runs).toHaveLength(1);

		const matrixCell = formatMatrixMetricCell(uiUxCell, 'passRate');
		expect(matrixCell.primary).toBe('LIVE');
		expect(matrixCell.sub).toBe('1 active');
		expect(matrixCell.tone).toBe('neutral');
		expect(matrixCell.warn).toBe(false);
	});

	it('deduplicates cleanly when CrewFlashMob already recorded authoritative live_flashmob rows', () => {
		const board = parseBoardMarkdown(activeBoardMd, {
			fallbackSlug: 'gattdamn-full-audit-2',
			plan: gattDamnPlan,
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:18:00.000Z'),
		});

		const existingAuthoritative = normalizeModelRunRow(
			{
				run_id: `live-fm:${wsHash.slice(0, 16)}:gattdamn-full-audit-2:cloud-appsec`,
				recorded_at: '2026-12-10T19:20:00.000Z',
				model_id: 'claude-fable-5-2',
				harness: 'claude',
				task_type: 'security-audit',
				topology: 'flashmob-audit',
				outcome: 'passed',
				success: 1,
				first_pass: 1,
				run_source: 'live_flashmob',
				workspace_hash: wsHash.slice(0, 16),
				notes: `source=live_flashmob flashmob=gattdamn-full-audit-2 workspace=${wsHash.slice(0, 16)}`,
			},
			true
		)!;

		const synthesized = synthesizeLiveModelRuns({
			existingRuns: [existingAuthoritative],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board] }],
			sessions: [gattDamnSession],
			nowMs,
		});

		expect(synthesized).toHaveLength(0);
	});

	it('marks a board with passing landing gates and explicit approval as settled passed', () => {
		const passedBoardMd = `<!-- crew-board:v1 flashmob=settled-feature -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-1 implement @verifier-1 verify
<!-- /post -->
<!-- post 2 from=coordinator to=worker-1 -->
You are NeckBeard (implement) in flashmob settled-feature.
You own: src/a.ts
<!-- /post -->
<!-- post 3 from=coordinator to=verifier-1 -->
You are EdgeLord (verify) in flashmob settled-feature.
Check these workers: @worker-1
<!-- /post -->
<!-- post 4 from=worker-1 to=verifier-1 -->
Implemented feature cleanly.
<!-- /post -->
<!-- post 5 from=verifier-1 to=worker-1 -->
APPROVED — all checks pass.
<!-- /post -->
`;
		const board = parseBoardMarkdown(passedBoardMd, {
			fallbackSlug: 'settled-feature',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z'),
		});

		const synthesized = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board] }],
			sessions: [gattDamnSession],
			nowMs,
		});

		// Verifier slices are excluded from synthesized worker model runs
		expect(synthesized).toHaveLength(1);
		const workerRun = synthesized.find((r) => r.runId.endsWith(':worker-1'));
		expect(workerRun).toBeDefined();
		expect(workerRun?.outcome).toBe('passed');
		expect(workerRun?.success).toBe(true);
		expect(workerRun?.firstPass).toBe(true);
	});

	it('never lets worker self-posts pass a slice, never scores verifiers as failed, and isolates to=all verdicts', () => {
		const selfPassAndRejectBoardMd = `<!-- crew-board:v1 flashmob=review-integrity -->
<!-- post 1 from=coordinator to=all -->
Roster: @slice-a implement @slice-b implement @verifier-1 verify
<!-- /post -->
<!-- post 2 from=slice-a to=coordinator -->
Implemented auth middleware; all tests pass and verified locally, ready for review.
<!-- /post -->
<!-- post 3 from=slice-b to=coordinator -->
Implemented billing endpoint.
<!-- /post -->
<!-- post 4 from=verifier-1 to=all -->
REJECTED @slice-b — missing idempotency check.
<!-- /post -->
`;
		const board = parseBoardMarkdown(selfPassAndRejectBoardMd, {
			fallbackSlug: 'review-integrity',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
		});

		const synthesized = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board] }],
			sessions: [gattDamnSession],
			nowMs,
		});

		// Only the 2 worker slices are synthesized - verifier-1 is never emitted as a failed run
		expect(synthesized).toHaveLength(2);
		expect(synthesized.find((r) => r.runId.endsWith(':verifier-1'))).toBeUndefined();

		const sliceA = synthesized.find((r) => r.runId.endsWith(':slice-a'));
		const sliceB = synthesized.find((r) => r.runId.endsWith(':slice-b'));
		// slice-a's own "all tests pass" handoff must remain in_progress (and NOT contaminated by slice-b's to=all rejection)
		expect(sliceA?.outcome).toBe('in_progress');
		expect(sliceA?.success).toBe(false);
		// slice-b received an explicit verifier rejection mentioning @slice-b
		expect(sliceB?.outcome).toBe('failed');
		expect(sliceB?.rejections).toBe(1);
	});

	it('preserves multi-workspace same-slug boards and skips synthesis when neither session nor plan.host is known', () => {
		const wsHashB = 'ffeeddccbbaa99887766554433221100';
		const sharedBoardMd = activeBoardMd.replace(/gattdamn-full-audit-2/g, 'shared-audit');
		const boardA = parseBoardMarkdown(sharedBoardMd, {
			fallbackSlug: 'shared-audit',
			plan: { ...gattDamnPlan, slug: 'shared-audit' },
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:18:00.000Z'),
		});
		const boardB = parseBoardMarkdown(sharedBoardMd, {
			fallbackSlug: 'shared-audit',
			plan: { ...gattDamnPlan, slug: 'shared-audit' },
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:18:00.000Z'),
		});

		const existingWsA = normalizeModelRunRow(
			{
				run_id: `live-fm:${wsHash.slice(0, 16)}:shared-audit:cloud-appsec`,
				recorded_at: '2026-12-10T19:20:00.000Z',
				model_id: 'claude-fable-5-2',
				harness: 'claude',
				outcome: 'passed',
				success: 1,
				run_source: 'live_flashmob',
				workspace_hash: wsHash.slice(0, 16),
				notes: `source=live_flashmob flashmob=shared-audit workspace=${wsHash.slice(0, 16)}`,
			},
			true
		)!;

		const synthesized = synthesizeLiveModelRuns({
			existingRuns: [existingWsA],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [boardA] },
				{ workspaceHash: wsHashB, workspaceLabel: 'OtherRepo', boards: [boardB] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});

		// Workspace A yields to authoritative SQLite row; Workspace B's same-slug board is still synthesized
		expect(synthesized).toHaveLength(4);
		expect(synthesized.every((r) => r.workspaceHash === wsHashB.slice(0, 16))).toBe(true);

		// A board with no matched session and no plan.host must not fabricate an `unknown-default` model
		const unknownBoard = parseBoardMarkdown(activeBoardMd, {
			fallbackSlug: 'no-host-board',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:18:00.000Z'),
		});
		const noHostSynthesized = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [
				{ workspaceHash: wsHashB, workspaceLabel: 'UnmatchedRepo', boards: [unknownBoard] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(noHostSynthesized).toHaveLength(0);
	});

	it('excludes manual runs from benchmarkRunCount and excludes in_progress runs from topologyComparisons/sliceDegradation', () => {
		const manualRun = normalizeModelRunRow(
			{
				run_id: 'manual-1',
				recorded_at: '2026-12-10T19:00:00.000Z',
				model_id: 'claude-fable-5-2',
				harness: 'claude',
				topology: 'single-freehand',
				slice_count: 1,
				outcome: 'passed',
				success: 1,
				first_pass: 1,
				run_source: 'manual',
			},
			true
		)!;
		const activeOnlyRun = normalizeModelRunRow(
			{
				run_id: `live-fm:${wsHash.slice(0, 16)}:active-only:s1`,
				recorded_at: '2026-12-10T19:10:00.000Z',
				model_id: 'claude-fable-5-2',
				harness: 'claude',
				topology: 'flashmob-lean',
				slice_count: 4,
				outcome: 'in_progress',
				success: 0,
				run_source: 'live_flashmob',
				workspace_hash: wsHash.slice(0, 16),
			},
			true
		)!;

		const report = computeModelEfficacyReport({
			runs: [manualRun, activeOnlyRun],
			nowMs,
		});
		expect(report.totalRuns).toBe(2);
		expect(report.liveRunCount).toBe(1);
		expect(report.benchmarkRunCount).toBe(0);
		expect(report.inProgressRunCount).toBe(1);
		const topo = report.topologyComparisons.find((t) => t.modelId === 'claude-fable-5-2');
		expect(topo?.singleFreehand?.n).toBe(1);
		expect(topo?.flashmobLean).toBeNull();
		const deg = report.sliceDegradation.find((d) => d.modelId === 'claude-fable-5-2');
		expect(deg?.bucket1to2?.n).toBe(1);
		expect(deg?.bucket3to4).toBeNull();
	});
});

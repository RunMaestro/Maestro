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
				ownedPaths: ['shared/architecture'],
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
		workspaceHash: wsHash.slice(0, 16),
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

		// Yield ONLY the slice that already has an authoritative SQLite row; keep the other 3 active slices synthesized
		expect(synthesized).toHaveLength(3);
		expect(synthesized.some((r) => r.runId.endsWith(':cloud-appsec'))).toBe(false);
		expect(synthesized.map((r) => r.taskLabel).sort()).toEqual([
			'gattdamn-full-audit-2:arch-quality',
			'gattdamn-full-audit-2:ble-engine-review',
			'gattdamn-full-audit-2:ux-audit',
		]);

		// Board-level authoritative row (`live-fm:<wsHash16>:<slug>`) yields the full board
		const existingBoardLevel = normalizeModelRunRow(
			{
				run_id: `live-fm:${wsHash.slice(0, 16)}:gattdamn-full-audit-2`,
				recorded_at: '2026-12-10T19:20:00.000Z',
				model_id: 'claude-fable-5-2',
				harness: 'claude',
				outcome: 'passed',
				success: 1,
				run_source: 'live_flashmob',
				workspace_hash: wsHash.slice(0, 16),
				notes: `source=live_flashmob flashmob=gattdamn-full-audit-2 workspace=${wsHash.slice(0, 16)}`,
			},
			true
		)!;
		const fullBoardYielded = synthesizeLiveModelRuns({
			existingRuns: [existingBoardLevel],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board] }],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(fullBoardYielded).toHaveLength(0);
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
APPROVED - all checks pass.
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
REJECTED @slice-b - missing idempotency check.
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
				run_id: `live-fm:${wsHash.slice(0, 16)}:shared-audit`,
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

		// Workspace A yields to board-level authoritative SQLite row; Workspace B's same-slug board is still synthesized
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

	it('requires workspaceHash identity for session attribution, never lets monitors pass slices, and keeps reworked rejections in_progress', () => {
		const wsHashOther = '11223344556677889900aabbccddeeff';
		// 1. Two repos sharing basename "app" must NOT cross-attribute session telemetry
		const appSessionOtherWs: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:other-app-session',
			project: 'app',
			workspaceHash: wsHashOther.slice(0, 16),
		};
		const untaggedAppSession: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:untagged-app-session',
			project: 'app',
			workspaceHash: '',
		};
		const appBoard = parseBoardMarkdown(activeBoardMd, {
			fallbackSlug: 'app-audit',
			plan: { ...gattDamnPlan, slug: 'app-audit' },
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:18:00.000Z'),
		});
		const crossWsRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'app', boards: [appBoard] }],
			sessions: [appSessionOtherWs, untaggedAppSession],
			nowMs,
		});
		// Falls back to plan.host (`claude-default`) with zero cost/tokens instead of attributing other workspace's session
		expect(crossWsRuns).toHaveLength(4);
		for (const r of crossWsRuns) {
			expect(r.modelId).toBe('claude-default');
			expect(r.costUsd).toBe(0);
			expect(r.pricingKnown).toBe(false);
		}

		// 2. Monitor posts must NEVER act as fallback verifiers
		const monitorOnlyBoardMd = `<!-- crew-board:v1 flashmob=monitor-only -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-1 implement @monitor monitor
<!-- /post -->
<!-- post 2 from=worker-1 to=coordinator -->
Finished slice.
<!-- /post -->
<!-- post 3 from=monitor to=worker-1 -->
APPROVED and PASS.
<!-- /post -->
`;
		const monitorBoard = parseBoardMarkdown(monitorOnlyBoardMd, {
			fallbackSlug: 'monitor-only',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
		});
		const monitorRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [monitorBoard] }],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(monitorRuns).toHaveLength(1);
		expect(monitorRuns[0].outcome).toBe('in_progress');
		expect(monitorRuns[0].success).toBe(false);

		// 3. Rejected slice with subsequent worker rework post stays in_progress (and later approval settles passed with firstPass=false)
		const reworkOpenMd = `<!-- crew-board:v1 flashmob=rework-open -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-1 implement @verifier-1 verify
<!-- /post -->
<!-- post 2 from=coordinator to=worker-1 -->
You own: src/a.ts
<!-- /post -->
<!-- post 3 from=coordinator to=verifier-1 -->
Check these workers: worker-1
<!-- /post -->
<!-- post 4 from=worker-1 to=verifier-1 -->
Initial PR ready.
<!-- /post -->
<!-- post 5 from=verifier-1 to=worker-1 -->
CHANGES REQUESTED: handle null edge case.
<!-- /post -->
<!-- post 6 from=worker-1 to=verifier-1 -->
Addressed null edge case and updated tests, ready for re-review.
<!-- /post -->
`;
		const reworkOpenBoard = parseBoardMarkdown(reworkOpenMd, {
			fallbackSlug: 'rework-open',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:20:00.000Z'),
		});
		const reworkRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [reworkOpenBoard] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(reworkRuns).toHaveLength(1);
		expect(reworkRuns[0].outcome).toBe('in_progress');
		expect(reworkRuns[0].rejections).toBe(1);

		// Subsequent verifier approval settles it as passed with firstPass=false
		const reworkApprovedMd = `${reworkOpenMd}<!-- post 7 from=verifier-1 to=worker-1 -->
APPROVED after rework.
<!-- /post -->
`;
		const reworkApprovedBoard = parseBoardMarkdown(reworkApprovedMd, {
			fallbackSlug: 'rework-open',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:25:00.000Z'),
		});
		const approvedRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [reworkApprovedBoard] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(approvedRuns).toHaveLength(1);
		expect(approvedRuns[0].outcome).toBe('passed');
		expect(approvedRuns[0].success).toBe(true);
		expect(approvedRuns[0].firstPass).toBe(false);
		expect(approvedRuns[0].rejections).toBe(1);
	});

	it('allocates session tokens/cost once across boards, survives out-of-range timestamps, and preserves distinct long runIds', () => {
		// 1. Two boards overlapping one $1.00 / 1000-token session must NOT double-count cost/tokens
		const singleSession: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:once-only-session',
			costUsd: 1.0,
			inputTokens: 1000,
			outputTokens: 200,
			cacheReadTokens: 500,
		};
		const board1 = parseBoardMarkdown(
			`<!-- crew-board:v1 flashmob=wave-one -->
<!-- post 1 from=coordinator to=all -->
Roster: @w1 implement
<!-- /post -->`,
			{
				fallbackSlug: 'wave-one',
				createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z'),
			}
		);
		const board2 = parseBoardMarkdown(
			`<!-- crew-board:v1 flashmob=wave-two -->
<!-- post 1 from=coordinator to=all -->
Roster: @w2 implement
<!-- /post -->`,
			{
				fallbackSlug: 'wave-two',
				createdAtMs: Date.parse('2026-12-10T19:05:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
			}
		);
		const multiBoardRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board1, board2] }],
			sessions: [singleSession],
			nowMs,
		});
		expect(multiBoardRuns).toHaveLength(2);
		const totalCost = multiBoardRuns.reduce((sum, r) => sum + r.costUsd, 0);
		const totalIn = multiBoardRuns.reduce((sum, r) => sum + r.inputTokens, 0);
		expect(totalCost).toBeCloseTo(1.0, 4);
		expect(totalIn).toBe(1000);

		// 2. Corrupt out-of-range session mtimeMs (8640000000000001) falls back to valid board timestamp instead of throwing RangeError
		const corruptTsSession: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:corrupt-ts',
			mtimeMs: 8_640_000_000_000_001,
		};
		const safeTsRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [board1] }],
			sessions: [corruptTsSession],
			nowMs,
		});
		expect(safeTsRuns).toHaveLength(1);
		expect(safeTsRuns[0].recordedAt).toBe('2026-12-10T19:10:00.000Z');

		// 3. Long 42-char slug with two distinct workers must preserve distinct runIds through normalization
		const longSlug = 'very-long-flashmob-slug-for-collision-test';
		const longBoard = parseBoardMarkdown(
			`<!-- crew-board:v1 flashmob=${longSlug} -->
<!-- post 1 from=coordinator to=all -->
Roster: @worker-alpha implement @worker-beta implement
<!-- /post -->`,
			{
				fallbackSlug: longSlug,
				createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z'),
			}
		);
		const longRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [longBoard] }],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(longRuns).toHaveLength(2);
		expect(new Set(longRuns.map((r) => r.runId)).size).toBe(2);
		expect(longRuns.map((r) => r.runId).sort()).toEqual([
			`live-fm:${wsHash.slice(0, 16)}:${longSlug}:worker-alpha`,
			`live-fm:${wsHash.slice(0, 16)}:${longSlug}:worker-beta`,
		]);
	});

	it('resolves role-only verify plan entries as verifiers and honors rejections past MAX_BOARD_POSTS', () => {
		// 1. Plan entry with role: 'verify' and no explicit kind must act as a verifier (not a worker)
		const roleOnlyPlan: ParsedFlashMobPlan = {
			slug: 'role-only-verifier',
			title: 'Role Only Verifier',
			host: 'claude',
			wavesCount: 1,
			slices: [
				{
					sliceId: 'worker-a',
					personaId: 'neckbeard',
					handle: 'worker-a',
					role: 'implement',
					ownedPaths: ['src/a.ts'],
					checkerHandle: null,
				},
				{
					sliceId: 'checker-x',
					personaId: 'edgelord',
					handle: 'checker-x',
					role: 'verify',
					ownedPaths: [],
					checkerHandle: null,
				},
			],
		};
		const roleOnlyBoard = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=role-only-verifier -->',
				'<!-- post 1 from=coordinator to=worker-a -->',
				'You own: src/a.ts',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=checker-x -->',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 3 from=checker-x to=worker-a -->',
				'APPROVED vv=5.0 accepted_by=rainmaker',
				'<!-- /post -->',
			].join('\n'),
			{
				fallbackSlug: 'role-only-verifier',
				plan: roleOnlyPlan,
				createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z'),
			}
		);
		const roleRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [roleOnlyBoard] }],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(roleRuns).toHaveLength(1);
		expect(roleRuns[0].runId).toContain(':worker-a');
		expect(roleRuns[0].outcome).toBe('passed');
		expect(roleRuns[0].success).toBe(true);

		// 2. Rejection at post 201 must supersede post 100 approval in synthesized outcome
		const lines = [
			'<!-- crew-board:v1 flashmob=over-200-reject -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-a implement @verifier-1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-a -->',
			'You own: src/a.ts',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=verifier-1 -->',
			'Check these workers: worker-a',
			'<!-- /post -->',
		];
		for (let p = 4; p <= 200; p += 1) {
			if (p === 100) {
				lines.push('<!-- post 100 from=verifier-1 to=worker-a -->\nAPPROVED\n<!-- /post -->');
			} else {
				lines.push(`<!-- post ${p} from=coordinator to=all -->\nNote ${p}\n<!-- /post -->`);
			}
		}
		lines.push('<!-- post 201 from=verifier-1 to=worker-a -->\nREJECTED: bug\n<!-- /post -->');
		const over200Board = parseBoardMarkdown(lines.join('\n'), {
			fallbackSlug: 'over-200-reject',
			createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
			updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
		});
		const over200Runs = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [over200Board] }],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(over200Runs).toHaveLength(1);
		expect(over200Runs[0].outcome).toBe('failed');
		expect(over200Runs[0].success).toBe(false);
	});

	it('assigns session telemetry by best temporal match quality across candidate boards rather than directory-name order', () => {
		const sessionStart = Date.parse('2026-12-10T18:00:00.000Z');
		const sessionEnd = Date.parse('2026-12-10T18:30:00.000Z');
		const sharedSession: CrewRawSessionRecord = {
			sessionKey: 'claude:overlap-owner-check',
			harness: 'claude',
			project: 'GattDamn',
			workspaceHash: wsHash.slice(0, 16),
			model: 'claude-sonnet-4-6',
			turns: 12,
			inputTokens: 100_000,
			outputTokens: 20_000,
			cacheReadTokens: 50_000,
			costUsd: 2.5,
			agentComputeMs: 120_000,
			wallClockMs: 180_000,
			startedAtMs: sessionStart,
			endedAtMs: sessionEnd,
			mtimeMs: sessionEnd,
			personas: ['neckbeard'],
		};

		// Board `a-distant` comes first alphabetically but is 4 hours away from the session
		const boardA = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=a-distant -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a implement @verifier-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You own: src/a.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-1 -->',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 4 from=verifier-1 to=worker-a -->',
				'APPROVED',
				'<!-- /post -->',
			].join('\n'),
			{
				fallbackSlug: 'a-distant',
				createdAtMs: sessionEnd + 4 * 60 * 60 * 1000,
				updatedAtMs: sessionEnd + 4 * 60 * 60 * 1000 + 10 * 60 * 1000,
			}
		);

		// Board `b-overlapping` comes second alphabetically but directly overlaps the session
		const boardB = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=b-overlapping -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-b implement @verifier-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-b -->',
				'You own: src/b.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-1 -->',
				'Check these workers: worker-b',
				'<!-- /post -->',
				'<!-- post 4 from=verifier-1 to=worker-b -->',
				'APPROVED',
				'<!-- /post -->',
			].join('\n'),
			{
				fallbackSlug: 'b-overlapping',
				createdAtMs: sessionStart + 5 * 60 * 1000,
				updatedAtMs: sessionEnd - 5 * 60 * 1000,
			}
		);

		const runs = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [boardA, boardB] }],
			sessions: [sharedSession],
			nowMs: sessionEnd + 5 * 60 * 60 * 1000,
		});
		expect(runs).toHaveLength(2);
		const runA = runs.find((r) => r.runId.includes(':a-distant:'));
		const runB = runs.find((r) => r.runId.includes(':b-overlapping:'));
		expect(runA).toBeDefined();
		expect(runB).toBeDefined();
		// b-overlapping owns the session's cost & tokens; a-distant gets only the model label
		expect(runB?.pricingKnown).toBe(true);
		expect(runB?.tokensKnown).toBe(true);
		expect(runB?.costUsd).toBe(2.5);
		expect(runB?.inputTokens).toBe(100_000);
		expect(runA?.modelId).toBe('claude-sonnet-4-6');
		expect(runA?.pricingKnown).toBe(false);
		expect(runA?.tokensKnown).toBe(false);
		expect(runA?.costUsd).toBe(0);
	});

	it('recognizes brief-discovered verifiers consistently on both sides of the 200-post cap', () => {
		const planOnlyWorker: ParsedFlashMobPlan = {
			slug: 'brief-verifier-parity',
			title: 'Brief Verifier Parity',
			host: 'claude',
			wavesCount: 1,
			slices: [
				{
					sliceId: 'worker-a',
					personaId: 'neckbeard',
					handle: 'worker-a',
					role: 'implement',
					ownedPaths: ['src/a.ts'],
					checkerHandle: null,
				},
			],
		};

		const buildBoard = (extraNotes: number) => {
			const lines = [
				'<!-- crew-board:v1 flashmob=brief-verifier-parity -->',
				'<!-- post 1 from=coordinator to=worker-a -->',
				'You own: src/a.ts',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=audit-verifier -->',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 3 from=audit-verifier to=worker-a -->',
				'APPROVED',
				'<!-- /post -->',
			];
			for (let i = 0; i < extraNotes; i += 1) {
				lines.push(`<!-- post ${i + 4} from=coordinator to=all -->\nNote ${i}\n<!-- /post -->`);
			}
			return parseBoardMarkdown(lines.join('\n'), {
				fallbackSlug: 'brief-verifier-parity',
				plan: planOnlyWorker,
				createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z'),
			});
		};

		const underCapRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [buildBoard(0)] }],
			sessions: [gattDamnSession],
			nowMs,
		});
		const overCapRuns = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [buildBoard(205)] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});

		expect(underCapRuns).toHaveLength(1);
		expect(overCapRuns).toHaveLength(1);
		expect(underCapRuns[0].outcome).toBe('passed');
		expect(overCapRuns[0].outcome).toBe('passed');
		expect(underCapRuns[0].success).toBe(true);
		expect(overCapRuns[0].success).toBe(true);
	});

	it('CodeRabbit I24: reserves best-matching session for boards already covered by authoritative SQLite rows so worse-matching boards never inherit cost/tokens', () => {
		const sessionStart = Date.parse('2026-12-10T18:00:00.000Z');
		const sessionEnd = Date.parse('2026-12-10T18:30:00.000Z');
		const sharedSession: CrewRawSessionRecord = {
			sessionKey: 'claude:auth-reserved-session',
			harness: 'claude',
			project: 'GattDamn',
			workspaceHash: wsHash.slice(0, 16),
			model: 'claude-sonnet-4-6',
			turns: 16,
			inputTokens: 120_000,
			outputTokens: 25_000,
			cacheReadTokens: 40_000,
			costUsd: 3.75,
			agentComputeMs: 140_000,
			wallClockMs: 200_000,
			startedAtMs: sessionStart,
			endedAtMs: sessionEnd,
			mtimeMs: sessionEnd,
			personas: ['neckbeard'],
		};

		// Board A directly overlaps the session and ALREADY has an authoritative SQLite row
		const boardAuth = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=auth-covered-board -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a implement @verifier-1 verify',
				'<!-- /post -->',
			].join('\n'),
			{
				fallbackSlug: 'auth-covered-board',
				createdAtMs: sessionStart + 2 * 60 * 1000,
				updatedAtMs: sessionEnd - 2 * 60 * 1000,
			}
		);
		// Board B is 3 hours later (worse match) and lacks SQLite rows
		const boardLater = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=later-unsynced-board -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-b implement @verifier-1 verify',
				'<!-- /post -->',
			].join('\n'),
			{
				fallbackSlug: 'later-unsynced-board',
				createdAtMs: sessionEnd + 3 * 60 * 60 * 1000,
				updatedAtMs: sessionEnd + 3 * 60 * 60 * 1000 + 10 * 60 * 1000,
			}
		);

		const existingAuthRow = normalizeModelRunRow(
			{
				run_id: `live-fm:${wsHash.slice(0, 16)}:auth-covered-board`,
				recorded_at: '2026-12-10T18:30:00.000Z',
				model_id: 'claude-sonnet-4-6',
				harness: 'claude',
				outcome: 'passed',
				success: 1,
				cost_usd: 3.75,
				pricing_known: 1,
				input_tokens: 120_000,
				output_tokens: 25_000,
				tokens_known: 1,
				run_source: 'live_flashmob',
				workspace_hash: wsHash.slice(0, 16),
			},
			true
		)!;

		const runs = synthesizeLiveModelRuns({
			existingRuns: [existingAuthRow],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [boardAuth, boardLater] },
			],
			sessions: [sharedSession],
			nowMs: sessionEnd + 4 * 60 * 60 * 1000,
		});

		expect(runs).toHaveLength(1);
		expect(runs[0].runId).toContain(':later-unsynced-board:');
		expect(runs[0].costUsd).toBe(0);
		expect(runs[0].pricingKnown).toBe(false);
		expect(runs[0].inputTokens).toBe(0);
		expect(runs[0].tokensKnown).toBe(false);
	});

	it('CodeRabbit O4: preserves full >48-char canonical worker handles when joining verifier approvals and review rounds', () => {
		const longWorkerHandle = 'worker-with-very-long-canonical-identifier-exceeding-48-chars';
		expect(longWorkerHandle.length).toBeGreaterThan(48);
		expect(longWorkerHandle.length).toBeLessThanOrEqual(64);

		const longHandleBoard = parseBoardMarkdown(
			[
				'<!-- crew-board:v1 flashmob=long-handle-check -->',
				'<!-- post 1 from=coordinator to=all -->',
				`Roster: @${longWorkerHandle} implement @verifier-1 verify`,
				'<!-- /post -->',
				`<!-- post 2 from=coordinator to=${longWorkerHandle} -->`,
				'You are NeckBeard (implement) in flashmob long-handle-check.',
				'You own: src/long-handle.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-1 -->',
				`Check these workers: ${longWorkerHandle}`,
				'<!-- /post -->',
				`<!-- post 4 from=verifier-1 to=${longWorkerHandle} -->`,
				'CHANGES REQUESTED: add bounds check.',
				'<!-- /post -->',
				`<!-- post 5 from=${longWorkerHandle} to=verifier-1 -->`,
				'Fixed bounds check.',
				'<!-- /post -->',
				`<!-- post 6 from=verifier-1 to=${longWorkerHandle} -->`,
				'APPROVED - all checks pass.',
				'<!-- /post -->',
			].join('\n'),
			{
				fallbackSlug: 'long-handle-check',
				createdAtMs: Date.parse('2026-12-10T19:00:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
			}
		);

		const runs = synthesizeLiveModelRuns({
			existingRuns: [],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [longHandleBoard] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});

		expect(runs).toHaveLength(1);
		expect(runs[0].outcome).toBe('passed');
		expect(runs[0].success).toBe(true);
		expect(runs[0].retries).toBe(1);
		expect(runs[0].rejections).toBe(1);
		expect(runs[0].firstPass).toBe(false);
	});
});

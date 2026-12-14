import { describe, expect, it } from 'vitest';
import {
	parseBoardMarkdown,
	type ParsedFlashMobBoard,
	type ParsedFlashMobPlan,
} from '../../../main/crew/ingestors/board-parser';
import { synthesizeLiveModelRuns } from '../../../main/crew/ingestors/live-model-efficacy-synthesizer';
import {
	type CrewRawSessionRecord,
	normalizeModelRunRow,
} from '../../../main/crew/ingestors/model-efficacy-reader';
import { computeModelEfficacyReport } from '../../../main/crew/model-efficacy-engine';
import { formatMatrixMetricCell } from '../../../renderer/components/Crew/CrewModelEfficacyMatrix';
import type { CrewModelRunRecord } from '../../../shared/crew/types';
import { type BoardPostSpec, formatBoardMd } from '../../helpers/crewFixtures';

const nowMs = Date.parse('2026-12-10T20:00:00.000Z');
const T_START = Date.parse('2026-12-10T19:00:00.000Z');
const T_END = Date.parse('2026-12-10T19:18:00.000Z');
const wsHash = 'a1b2c3d4e5f607189988776655443322';
const wsHash16 = wsHash.slice(0, 16);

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

const activeBoardPosts: BoardPostSpec[] = [
	{
		num: 1,
		from: 'coordinator',
		to: 'all',
		body: 'Roster: @ble-engine-review implement @cloud-appsec audit @ux-audit experience @arch-quality decompose',
	},
	{
		num: 2,
		from: 'coordinator',
		to: 'ble-engine-review',
		body: 'You are NeckBeard (implement) in flashmob gattdamn-full-audit-2.\nYou own: shared/ble-kable',
	},
	{
		num: 3,
		from: 'coordinator',
		to: 'cloud-appsec',
		body: 'You are TinFoil (audit) in flashmob gattdamn-full-audit-2.\nYou own: cloud',
	},
];

const gattDamnSession: CrewRawSessionRecord = {
	sessionKey: 'claude:772fbe181cabb2d126c5',
	harness: 'claude',
	project: 'GattDamn',
	workspaceHash: wsHash16,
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

const parseBoard = (
	slug: string,
	posts: BoardPostSpec[],
	opts: { plan?: ParsedFlashMobPlan; createdAtMs?: number; updatedAtMs?: number } = {}
): ParsedFlashMobBoard =>
	parseBoardMarkdown(formatBoardMd(slug, posts), {
		fallbackSlug: slug,
		createdAtMs: opts.createdAtMs ?? T_START,
		updatedAtMs: opts.updatedAtMs ?? T_END,
		...(opts.plan ? { plan: opts.plan } : {}),
	});

const synth = (
	boards: ParsedFlashMobBoard[],
	opts: {
		existingRuns?: CrewModelRunRecord[];
		sessions?: CrewRawSessionRecord[];
		workspaceLabel?: string;
		nowMs?: number;
	} = {}
) =>
	synthesizeLiveModelRuns({
		existingRuns: opts.existingRuns ?? [],
		workspaces: [
			{ workspaceHash: wsHash, workspaceLabel: opts.workspaceLabel ?? 'GattDamn', boards },
		],
		sessions: opts.sessions ?? [gattDamnSession],
		nowMs: opts.nowMs ?? nowMs,
	});

const normRow = (row: Record<string, unknown>) =>
	normalizeModelRunRow(
		{
			recorded_at: '2026-12-10T19:20:00.000Z',
			model_id: 'claude-fable-5-2',
			harness: 'claude',
			...row,
		},
		true
	)!;

describe('live-model-efficacy-synthesizer & in_progress contract', () => {
	it('synthesizes in-progress multi-domain live FlashMob runs without polluting pass rates', () => {
		const board = parseBoard('gattdamn-full-audit-2', activeBoardPosts, { plan: gattDamnPlan });
		const synthesized = synth([board]);

		expect(synthesized).toHaveLength(4);
		expect(synthesized.map((r) => r.workDomain).sort()).toEqual([
			'architecture',
			'security',
			'software-dev',
			'ui-ux',
		]);
		for (const r of synthesized) {
			expect(r).toMatchObject({
				runSource: 'live_flashmob',
				workspaceHash: wsHash16,
				modelId: 'claude-fable-5-2',
				outcome: 'in_progress',
				success: false,
				timedOut: false,
				failureReason: '',
				pricingKnown: true,
				costUsd: 4,
			});
			expect(r.runId.startsWith(`live-fm:${wsHash16}:gattdamn-full-audit-2:`)).toBe(true);
		}

		const benchPass = normRow({
			run_id: 'bench-1',
			recorded_at: '2026-12-10T18:00:00.000Z',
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
		});

		const report = computeModelEfficacyReport({ runs: [benchPass, ...synthesized], nowMs });
		expect(report).toMatchObject({
			totalRuns: 5,
			liveRunCount: 4,
			benchmarkRunCount: 1,
			inProgressRunCount: 4,
		});

		const fable = report.byModel.find((m) => m.modelId === 'claude-fable-5-2')!;
		expect(fable.overall).toMatchObject({
			n: 1,
			inProgressCount: 4,
			passRate: 100,
			failedOrTimeout: 0,
		});

		const uiUxCell = report.cells['claude-fable-5-2||ui-ux'];
		expect(uiUxCell).toMatchObject({ n: 0, inProgressCount: 1, hasTimeoutOrFail: false });
		expect(uiUxCell.runs).toHaveLength(1);
		expect(formatMatrixMetricCell(uiUxCell, 'passRate')).toMatchObject({
			primary: 'LIVE',
			sub: '1 active',
			tone: 'neutral',
			warn: false,
		});
	});

	it('deduplicates cleanly when CrewFlashMob already recorded authoritative live_flashmob rows', () => {
		const board = parseBoard('gattdamn-full-audit-2', activeBoardPosts, { plan: gattDamnPlan });

		const existingAuthoritative = normRow({
			run_id: `live-fm:${wsHash16}:gattdamn-full-audit-2:cloud-appsec`,
			task_type: 'security-audit',
			topology: 'flashmob-audit',
			outcome: 'passed',
			success: 1,
			first_pass: 1,
			run_source: 'live_flashmob',
			workspace_hash: wsHash16,
			notes: `source=live_flashmob flashmob=gattdamn-full-audit-2 workspace=${wsHash16}`,
		});
		const synthesized = synth([board], { existingRuns: [existingAuthoritative] });
		expect(synthesized).toHaveLength(3);
		expect(synthesized.some((r) => r.runId.endsWith(':cloud-appsec'))).toBe(false);
		expect(synthesized.map((r) => r.taskLabel).sort()).toEqual([
			'gattdamn-full-audit-2:arch-quality',
			'gattdamn-full-audit-2:ble-engine-review',
			'gattdamn-full-audit-2:ux-audit',
		]);

		const existingBoardLevel = normRow({
			run_id: `live-fm:${wsHash16}:gattdamn-full-audit-2`,
			outcome: 'passed',
			success: 1,
			run_source: 'live_flashmob',
			workspace_hash: wsHash16,
			notes: `source=live_flashmob flashmob=gattdamn-full-audit-2 workspace=${wsHash16}`,
		});
		expect(synth([board], { existingRuns: [existingBoardLevel] })).toHaveLength(0);
	});

	it('marks a board with passing landing gates and explicit approval as settled passed', () => {
		const board = parseBoard(
			'settled-feature',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-1 implement @verifier-1 verify',
				},
				{
					num: 2,
					from: 'coordinator',
					to: 'worker-1',
					body: 'You are NeckBeard (implement) in flashmob settled-feature.\nYou own: src/a.ts',
				},
				{
					num: 3,
					from: 'coordinator',
					to: 'verifier-1',
					body: 'You are EdgeLord (verify) in flashmob settled-feature.\nCheck these workers: @worker-1',
				},
				{ num: 4, from: 'worker-1', to: 'verifier-1', body: 'Implemented feature cleanly.' },
				{ num: 5, from: 'verifier-1', to: 'worker-1', body: 'APPROVED - all checks pass.' },
			],
			{ updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z') }
		);

		const synthesized = synth([board]);
		expect(synthesized).toHaveLength(1);
		expect(synthesized.find((r) => r.runId.endsWith(':worker-1'))).toMatchObject({
			outcome: 'passed',
			success: true,
			firstPass: true,
		});
	});

	it('never lets worker self-posts pass a slice, never scores verifiers as failed, and isolates to=all verdicts', () => {
		const board = parseBoard(
			'review-integrity',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @slice-a implement @slice-b implement @verifier-1 verify',
				},
				{
					num: 2,
					from: 'slice-a',
					to: 'coordinator',
					body: 'Implemented auth middleware; all tests pass and verified locally, ready for review.',
				},
				{ num: 3, from: 'slice-b', to: 'coordinator', body: 'Implemented billing endpoint.' },
				{
					num: 4,
					from: 'verifier-1',
					to: 'all',
					body: 'REJECTED @slice-b - missing idempotency check.',
				},
			],
			{ updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z') }
		);

		const synthesized = synth([board]);
		expect(synthesized).toHaveLength(2);
		expect(synthesized.find((r) => r.runId.endsWith(':verifier-1'))).toBeUndefined();
		expect(synthesized.find((r) => r.runId.endsWith(':slice-a'))).toMatchObject({
			outcome: 'in_progress',
			success: false,
		});
		expect(synthesized.find((r) => r.runId.endsWith(':slice-b'))).toMatchObject({
			outcome: 'failed',
			rejections: 1,
		});
	});

	it('preserves multi-workspace same-slug boards and skips synthesis when neither session nor plan.host is known', () => {
		const wsHashB = 'ffeeddccbbaa99887766554433221100';
		const sharedPlan = { ...gattDamnPlan, slug: 'shared-audit' };
		const boardA = parseBoard('shared-audit', activeBoardPosts, { plan: sharedPlan });
		const boardB = parseBoard('shared-audit', activeBoardPosts, { plan: sharedPlan });

		const existingWsA = normRow({
			run_id: `live-fm:${wsHash16}:shared-audit`,
			outcome: 'passed',
			success: 1,
			run_source: 'live_flashmob',
			workspace_hash: wsHash16,
			notes: `source=live_flashmob flashmob=shared-audit workspace=${wsHash16}`,
		});

		const synthesized = synthesizeLiveModelRuns({
			existingRuns: [existingWsA],
			workspaces: [
				{ workspaceHash: wsHash, workspaceLabel: 'GattDamn', boards: [boardA] },
				{ workspaceHash: wsHashB, workspaceLabel: 'OtherRepo', boards: [boardB] },
			],
			sessions: [gattDamnSession],
			nowMs,
		});
		expect(synthesized).toHaveLength(4);
		expect(synthesized.every((r) => r.workspaceHash === wsHashB.slice(0, 16))).toBe(true);

		const unknownBoard = parseBoard('no-host-board', activeBoardPosts);
		expect(
			synthesizeLiveModelRuns({
				existingRuns: [],
				workspaces: [
					{ workspaceHash: wsHashB, workspaceLabel: 'UnmatchedRepo', boards: [unknownBoard] },
				],
				sessions: [gattDamnSession],
				nowMs,
			})
		).toHaveLength(0);
	});

	it('excludes manual runs from benchmarkRunCount and excludes in_progress runs from topologyComparisons/sliceDegradation', () => {
		const manualRun = normRow({
			run_id: 'manual-1',
			recorded_at: '2026-12-10T19:00:00.000Z',
			topology: 'single-freehand',
			slice_count: 1,
			outcome: 'passed',
			success: 1,
			first_pass: 1,
			run_source: 'manual',
		});
		const activeOnlyRun = normRow({
			run_id: `live-fm:${wsHash16}:active-only:s1`,
			recorded_at: '2026-12-10T19:10:00.000Z',
			topology: 'flashmob-lean',
			slice_count: 4,
			outcome: 'in_progress',
			success: 0,
			run_source: 'live_flashmob',
			workspace_hash: wsHash16,
		});

		const report = computeModelEfficacyReport({ runs: [manualRun, activeOnlyRun], nowMs });
		expect(report).toMatchObject({
			totalRuns: 2,
			liveRunCount: 1,
			benchmarkRunCount: 0,
			inProgressRunCount: 1,
		});
		expect(report.topologyComparisons.find((t) => t.modelId === 'claude-fable-5-2')).toMatchObject({
			singleFreehand: { n: 1 },
			flashmobLean: null,
		});
		expect(report.sliceDegradation.find((d) => d.modelId === 'claude-fable-5-2')).toMatchObject({
			bucket1to2: { n: 1 },
			bucket3to4: null,
		});
	});

	it('requires workspaceHash identity for session attribution, never lets monitors pass slices, and keeps reworked rejections in_progress', () => {
		const wsHashOther = '11223344556677889900aabbccddeeff';
		const appBoard = parseBoard('app-audit', activeBoardPosts, {
			plan: { ...gattDamnPlan, slug: 'app-audit' },
		});
		const crossWsRuns = synth([appBoard], {
			workspaceLabel: 'app',
			sessions: [
				{
					...gattDamnSession,
					sessionKey: 'claude:other-app-session',
					project: 'app',
					workspaceHash: wsHashOther.slice(0, 16),
				},
				{
					...gattDamnSession,
					sessionKey: 'claude:untagged-app-session',
					project: 'app',
					workspaceHash: '',
				},
			],
		});
		expect(crossWsRuns).toHaveLength(4);
		for (const r of crossWsRuns) {
			expect(r).toMatchObject({ modelId: 'claude-default', costUsd: 0, pricingKnown: false });
		}

		// Monitor posts must never act as fallback verifiers
		const monitorBoard = parseBoard(
			'monitor-only',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-1 implement @monitor monitor',
				},
				{ num: 2, from: 'worker-1', to: 'coordinator', body: 'Finished slice.' },
				{ num: 3, from: 'monitor', to: 'worker-1', body: 'APPROVED and PASS.' },
			],
			{ updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z') }
		);
		const monitorRuns = synth([monitorBoard]);
		expect(monitorRuns).toHaveLength(1);
		expect(monitorRuns[0]).toMatchObject({ outcome: 'in_progress', success: false });

		// Rejected slice with rework stays in_progress; later approval settles passed with firstPass=false
		const reworkPosts: BoardPostSpec[] = [
			{
				num: 1,
				from: 'coordinator',
				to: 'all',
				body: 'Roster: @worker-1 implement @verifier-1 verify',
			},
			{ num: 2, from: 'coordinator', to: 'worker-1', body: 'You own: src/a.ts' },
			{ num: 3, from: 'coordinator', to: 'verifier-1', body: 'Check these workers: worker-1' },
			{ num: 4, from: 'worker-1', to: 'verifier-1', body: 'Initial PR ready.' },
			{
				num: 5,
				from: 'verifier-1',
				to: 'worker-1',
				body: 'CHANGES REQUESTED: handle null edge case.',
			},
			{
				num: 6,
				from: 'worker-1',
				to: 'verifier-1',
				body: 'Addressed null edge case and updated tests, ready for re-review.',
			},
		];
		const reworkRuns = synth([
			parseBoard('rework-open', reworkPosts, {
				updatedAtMs: Date.parse('2026-12-10T19:20:00.000Z'),
			}),
		]);
		expect(reworkRuns).toHaveLength(1);
		expect(reworkRuns[0]).toMatchObject({ outcome: 'in_progress', rejections: 1 });

		const approvedRuns = synth([
			parseBoard(
				'rework-open',
				[
					...reworkPosts,
					{ num: 7, from: 'verifier-1', to: 'worker-1', body: 'APPROVED after rework.' },
				],
				{ updatedAtMs: Date.parse('2026-12-10T19:25:00.000Z') }
			),
		]);
		expect(approvedRuns).toHaveLength(1);
		expect(approvedRuns[0]).toMatchObject({
			outcome: 'passed',
			success: true,
			firstPass: false,
			rejections: 1,
		});
	});

	it('allocates session tokens/cost once across boards, survives out-of-range timestamps, and preserves distinct long runIds', () => {
		const singleSession: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:once-only-session',
			costUsd: 1.0,
			inputTokens: 1000,
			outputTokens: 200,
			cacheReadTokens: 500,
		};
		const board1 = parseBoard(
			'wave-one',
			[{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 implement' }],
			{
				updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z'),
			}
		);
		const board2 = parseBoard(
			'wave-two',
			[{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w2 implement' }],
			{
				createdAtMs: Date.parse('2026-12-10T19:05:00.000Z'),
				updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
			}
		);

		const multiBoardRuns = synth([board1, board2], { sessions: [singleSession] });
		expect(multiBoardRuns).toHaveLength(2);
		expect(multiBoardRuns.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(1.0, 4);
		expect(multiBoardRuns.reduce((sum, r) => sum + r.inputTokens, 0)).toBe(1000);

		const safeTsRuns = synth([board1], {
			sessions: [
				{ ...gattDamnSession, sessionKey: 'claude:corrupt-ts', mtimeMs: 8_640_000_000_000_001 },
			],
		});
		expect(safeTsRuns).toHaveLength(1);
		expect(safeTsRuns[0].recordedAt).toBe('2026-12-10T19:10:00.000Z');

		const longSlug = 'very-long-flashmob-slug-for-collision-test';
		const longBoard = parseBoard(
			longSlug,
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-alpha implement @worker-beta implement',
				},
			],
			{ updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z') }
		);
		const longRuns = synth([longBoard]);
		expect(longRuns).toHaveLength(2);
		expect(new Set(longRuns.map((r) => r.runId)).size).toBe(2);
		expect(longRuns.map((r) => r.runId).sort()).toEqual([
			`live-fm:${wsHash16}:${longSlug}:worker-alpha`,
			`live-fm:${wsHash16}:${longSlug}:worker-beta`,
		]);
	});

	it('resolves role-only verify plan entries as verifiers and honors rejections past MAX_BOARD_POSTS', () => {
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
		const roleOnlyBoard = parseBoard(
			'role-only-verifier',
			[
				{ num: 1, from: 'coordinator', to: 'worker-a', body: 'You own: src/a.ts' },
				{ num: 2, from: 'coordinator', to: 'checker-x', body: 'Check these workers: worker-a' },
				{
					num: 3,
					from: 'checker-x',
					to: 'worker-a',
					body: 'APPROVED vv=5.0 accepted_by=rainmaker',
				},
			],
			{ plan: roleOnlyPlan, updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z') }
		);
		const roleRuns = synth([roleOnlyBoard]);
		expect(roleRuns).toHaveLength(1);
		expect(roleRuns[0].runId).toContain(':worker-a');
		expect(roleRuns[0]).toMatchObject({ outcome: 'passed', success: true });

		const over200Posts: BoardPostSpec[] = [
			{
				num: 1,
				from: 'coordinator',
				to: 'all',
				body: 'Roster: @worker-a implement @verifier-1 verify',
			},
			{ num: 2, from: 'coordinator', to: 'worker-a', body: 'You own: src/a.ts' },
			{ num: 3, from: 'coordinator', to: 'verifier-1', body: 'Check these workers: worker-a' },
			...Array.from({ length: 197 }, (_, idx): BoardPostSpec => {
				const num = idx + 4;
				return num === 100
					? { num, from: 'verifier-1', to: 'worker-a', body: 'APPROVED' }
					: { num, from: 'coordinator', to: 'all', body: `Note ${num}` };
			}),
			{ num: 201, from: 'verifier-1', to: 'worker-a', body: 'REJECTED: bug' },
		];
		const over200Runs = synth([
			parseBoard('over-200-reject', over200Posts, {
				updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z'),
			}),
		]);
		expect(over200Runs).toHaveLength(1);
		expect(over200Runs[0]).toMatchObject({ outcome: 'failed', success: false });
	});

	it('assigns session telemetry by best temporal match quality across candidate boards rather than directory-name order', () => {
		const sessionStart = Date.parse('2026-12-10T18:00:00.000Z');
		const sessionEnd = Date.parse('2026-12-10T18:30:00.000Z');
		const sharedSession: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:overlap-owner-check',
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
		const makeApprovedBoard = (
			slug: string,
			worker: string,
			createdAtMs: number,
			updatedAtMs: number
		) =>
			parseBoard(
				slug,
				[
					{
						num: 1,
						from: 'coordinator',
						to: 'all',
						body: `Roster: @${worker} implement @verifier-1 verify`,
					},
					{ num: 2, from: 'coordinator', to: worker, body: `You own: src/${worker}.ts` },
					{ num: 3, from: 'coordinator', to: 'verifier-1', body: `Check these workers: ${worker}` },
					{ num: 4, from: 'verifier-1', to: worker, body: 'APPROVED' },
				],
				{ createdAtMs, updatedAtMs }
			);

		const boardA = makeApprovedBoard(
			'a-distant',
			'worker-a',
			sessionEnd + 4 * 3_600_000,
			sessionEnd + 4 * 3_600_000 + 600_000
		);
		const boardB = makeApprovedBoard(
			'b-overlapping',
			'worker-b',
			sessionStart + 300_000,
			sessionEnd - 300_000
		);

		const runs = synth([boardA, boardB], {
			sessions: [sharedSession],
			nowMs: sessionEnd + 5 * 3_600_000,
		});
		expect(runs).toHaveLength(2);
		expect(runs.find((r) => r.runId.includes(':b-overlapping:'))).toMatchObject({
			pricingKnown: true,
			tokensKnown: true,
			costUsd: 2.5,
			inputTokens: 100_000,
		});
		expect(runs.find((r) => r.runId.includes(':a-distant:'))).toMatchObject({
			modelId: 'claude-sonnet-4-6',
			pricingKnown: false,
			tokensKnown: false,
			costUsd: 0,
		});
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
		const buildBoard = (extraNotes: number) =>
			parseBoard(
				'brief-verifier-parity',
				[
					{ num: 1, from: 'coordinator', to: 'worker-a', body: 'You own: src/a.ts' },
					{
						num: 2,
						from: 'coordinator',
						to: 'audit-verifier',
						body: 'Check these workers: worker-a',
					},
					{ num: 3, from: 'audit-verifier', to: 'worker-a', body: 'APPROVED' },
					...Array.from({ length: extraNotes }, (_, i) => ({
						num: i + 4,
						from: 'coordinator',
						to: 'all',
						body: `Note ${i}`,
					})),
				],
				{ plan: planOnlyWorker, updatedAtMs: Date.parse('2026-12-10T19:10:00.000Z') }
			);

		for (const extra of [0, 205]) {
			const runs = synth([buildBoard(extra)]);
			expect(runs).toHaveLength(1);
			expect(runs[0]).toMatchObject({ outcome: 'passed', success: true });
		}
	});

	it('CodeRabbit I24: reserves best-matching session for boards already covered by authoritative SQLite rows so worse-matching boards never inherit cost/tokens', () => {
		const sessionStart = Date.parse('2026-12-10T18:00:00.000Z');
		const sessionEnd = Date.parse('2026-12-10T18:30:00.000Z');
		const sharedSession: CrewRawSessionRecord = {
			...gattDamnSession,
			sessionKey: 'claude:auth-reserved-session',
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

		const boardAuth = parseBoard(
			'auth-covered-board',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-a implement @verifier-1 verify',
				},
			],
			{ createdAtMs: sessionStart + 120_000, updatedAtMs: sessionEnd - 120_000 }
		);
		const boardLater = parseBoard(
			'later-unsynced-board',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-b implement @verifier-1 verify',
				},
			],
			{ createdAtMs: sessionEnd + 3 * 3_600_000, updatedAtMs: sessionEnd + 3 * 3_600_000 + 600_000 }
		);

		const existingAuthRow = normRow({
			run_id: `live-fm:${wsHash16}:auth-covered-board`,
			recorded_at: '2026-12-10T18:30:00.000Z',
			model_id: 'claude-sonnet-4-6',
			outcome: 'passed',
			success: 1,
			cost_usd: 3.75,
			pricing_known: 1,
			input_tokens: 120_000,
			output_tokens: 25_000,
			tokens_known: 1,
			run_source: 'live_flashmob',
			workspace_hash: wsHash16,
		});

		const runs = synth([boardAuth, boardLater], {
			existingRuns: [existingAuthRow],
			sessions: [sharedSession],
			nowMs: sessionEnd + 4 * 3_600_000,
		});
		expect(runs).toHaveLength(1);
		expect(runs[0].runId).toContain(':later-unsynced-board:');
		expect(runs[0]).toMatchObject({
			costUsd: 0,
			pricingKnown: false,
			inputTokens: 0,
			tokensKnown: false,
		});
	});

	it('CodeRabbit O4: preserves full >48-char canonical worker handles when joining verifier approvals and review rounds', () => {
		const longWorkerHandle = 'worker-with-very-long-canonical-identifier-exceeding-48-chars';
		expect(longWorkerHandle.length).toBeGreaterThan(48);
		expect(longWorkerHandle.length).toBeLessThanOrEqual(64);

		const longHandleBoard = parseBoard(
			'long-handle-check',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: `Roster: @${longWorkerHandle} implement @verifier-1 verify`,
				},
				{
					num: 2,
					from: 'coordinator',
					to: longWorkerHandle,
					body: 'You are NeckBeard (implement) in flashmob long-handle-check.\nYou own: src/long-handle.ts',
				},
				{
					num: 3,
					from: 'coordinator',
					to: 'verifier-1',
					body: `Check these workers: ${longWorkerHandle}`,
				},
				{
					num: 4,
					from: 'verifier-1',
					to: longWorkerHandle,
					body: 'CHANGES REQUESTED: add bounds check.',
				},
				{ num: 5, from: longWorkerHandle, to: 'verifier-1', body: 'Fixed bounds check.' },
				{ num: 6, from: 'verifier-1', to: longWorkerHandle, body: 'APPROVED - all checks pass.' },
			],
			{ updatedAtMs: Date.parse('2026-12-10T19:15:00.000Z') }
		);

		const runs = synth([longHandleBoard]);
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			outcome: 'passed',
			success: true,
			retries: 1,
			rejections: 1,
			firstPass: false,
		});
	});
});

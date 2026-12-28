import { describe, expect, it } from 'vitest';
import type { CrewRawSessionRecord } from '../../../main/crew/ingestors/model-efficacy-reader';
import type { CrewWaveTelemetryEvent } from '../../../main/crew/ingestors/wave-telemetry-reader';
import {
	classifyModelConfidenceTier,
	computeModelEfficacyReport,
	deriveModelTuningRecommendations,
	summarizeModelWorkCell,
	wilsonCI,
} from '../../../main/crew/model-efficacy-engine';
import type { CrewModelRunRecord } from '../../../shared/crew/types';
import {
	makeModelRun as baseModelRun,
	makeWaveEvent as baseWaveEvent,
} from '../../helpers/crewFixtures';

const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');

const makeRun = (overrides: Partial<CrewModelRunRecord> = {}): CrewModelRunRecord =>
	baseModelRun({ recordedAt: '2026-12-10T10:00:00.000Z', ...overrides });

const makeWaveEvent = (overrides: Partial<CrewWaveTelemetryEvent> = {}): CrewWaveTelemetryEvent =>
	baseWaveEvent({ recordedAtMs: NOW_MS - 3_600_000, ...overrides });

const makeRawSession = (overrides: Partial<CrewRawSessionRecord> = {}): CrewRawSessionRecord => ({
	sessionKey: 'claude:sess',
	harness: 'claude',
	project: 'repo-a',
	workspaceHash: 'aaaa111122223333',
	model: 'claude-sonnet-4-6',
	turns: 10,
	inputTokens: 10_000,
	outputTokens: 2_000,
	cacheReadTokens: 5_000,
	costUsd: 1.5,
	cacheSavingsUsd: 0.4,
	agentComputeMs: 30_000,
	wallClockMs: 40_000,
	startedAtMs: NOW_MS - 3_600_000,
	endedAtMs: NOW_MS - 1_800_000,
	mtimeMs: NOW_MS - 1_800_000,
	personas: ['neckbeard'],
	...overrides,
});

describe('ME-01-03: Pure $0 Model Efficacy Analytics Engine', () => {
	it('merges inconsistent version tags when groupVersions=true with versionBreakdowns, and splits when false', () => {
		const runs = [
			makeRun({
				runId: 'r1',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2',
			}),
			makeRun({
				runId: 'r2',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2',
			}),
			makeRun({
				runId: 'r3',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: 'claude-fable-5-2',
				workDomain: 'security',
				success: false,
				firstPass: false,
				outcome: 'failed',
				vvu: 0,
			}),
		];

		const grouped = computeModelEfficacyReport({ runs, groupVersions: true, nowMs: NOW_MS });
		expect(grouped.byModel).toHaveLength(1);
		expect(grouped.byModel[0]).toMatchObject({
			key: 'claude-fable-5-2',
			canonicalVersion: '5.2',
			versions: ['5.2', 'claude-fable-5-2'],
		});
		expect(grouped.byModel[0].versionBreakdowns).toHaveLength(2);
		expect(
			grouped.byModel[0].versionBreakdowns.find((v) => v.modelVersion === '5.2')?.overall
		).toMatchObject({ n: 2, passRate: 100 });
		expect(
			grouped.byModel[0].versionBreakdowns.find((v) => v.modelVersion === 'claude-fable-5-2')
				?.overall
		).toMatchObject({ n: 1, passRate: 0 });

		const split = computeModelEfficacyReport({ runs, groupVersions: false, nowMs: NOW_MS });
		expect(split.byModel.map((m) => m.key).sort()).toEqual([
			'claude-fable-5-2@5.2',
			'claude-fable-5-2@claude-fable-5-2',
		]);
	});

	it('supports Work Domain vs Task Shape lenses including custom open-string work domains', () => {
		const runs = [
			makeRun({ runId: 'd1', workDomain: 'finops-billing', taskType: 'refactor' }),
			makeRun({ runId: 'd2', workDomain: 'security', taskType: 'security-audit' }),
			makeRun({ runId: 'd3', workDomain: 'unclassified', taskType: 'custom' }),
		];

		const domainReport = computeModelEfficacyReport({
			runs,
			lens: 'domain',
			workspaceScope: 'all',
			nowMs: NOW_MS,
		});
		expect(domainReport.enclaveNotice).toBe(
			'All Workspaces (commercial compartment only; regulated enclaves excluded)'
		);
		expect(domainReport.buckets.some((b) => b.id === 'finops-billing')).toBe(true);
		expect(domainReport.buckets[domainReport.buckets.length - 1].id).toBe('unclassified');
		expect(domainReport.cells['claude-sonnet-4-6||finops-billing']?.n).toBe(1);
		expect(domainReport.untaggedRunCount).toBe(1);

		const taskReport = computeModelEfficacyReport({
			runs,
			lens: 'taskShape',
			workspaceScope: 'current',
			workspaceHash: 'ws-current-00001',
			nowMs: NOW_MS,
		});
		expect(taskReport.enclaveNotice).toBeNull();
		expect(taskReport.buckets[taskReport.buckets.length - 1].id).toBe('custom');
		for (const shape of ['refactor', 'security-audit', 'custom']) {
			expect(taskReport.cells[`claude-sonnet-4-6||${shape}`]?.n).toBe(1);
		}
	});

	it('excludes unpriced $0 runs from avgCostPriced/costPerPass and quarantines unpriced & 0-pass models in bench', () => {
		const runs = [
			makeRun({
				runId: 'p1',
				modelId: 'gpt-5-codex',
				provider: 'openai',
				costUsd: 0.2,
				pricingKnown: true,
				vvu: 2.0,
			}),
			makeRun({
				runId: 'p2',
				modelId: 'gpt-5-codex',
				provider: 'openai',
				costUsd: 0.4,
				pricingKnown: true,
				vvu: 2.0,
			}),
			makeRun({
				runId: 'p3',
				modelId: 'gpt-5-codex',
				provider: 'openai',
				costUsd: 0,
				pricingKnown: false,
				vvu: 2.0,
			}),
			makeRun({
				runId: 'l1',
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				costUsd: 0,
				pricingKnown: false,
				vvu: 1.5,
			}),
			makeRun({
				runId: 'z1',
				modelId: 'broken-model',
				provider: 'xai',
				success: false,
				firstPass: false,
				outcome: 'failed',
				costUsd: 0.5,
				pricingKnown: true,
				vvu: 0,
			}),
		];

		const report = computeModelEfficacyReport({ runs, nowMs: NOW_MS });
		expect(report.byModel.find((m) => m.modelId === 'gpt-5-codex')?.overall).toMatchObject({
			pricedCount: 2,
			unpricedCount: 1,
			avgCostPriced: 0.3,
			costPerPass: 0.3,
		});

		const costPareto = report.paretoByAxis.costPerPass;
		expect(costPareto.points.map((p) => p.modelId)).toEqual(['gpt-5-codex']);
		expect(costPareto.bench.find((b) => b.modelId === 'qwen3-coder-32b')?.reason).toBe(
			'Unpriced harness ($0)'
		);
		expect(costPareto.bench.find((b) => b.modelId === 'broken-model')?.reason).toBe(
			'No verified pass (0/1)'
		);
	});

	it('enforces timeout score=100% / success=0 honest pass rate and never recommends a 0%-pass winner', () => {
		const runs = [
			makeRun({ runId: 'pass-1', modelId: 'claude-fable-5-2', score: 95, wallClockMs: 90_000 }),
			makeRun({
				runId: 'to-1',
				modelId: 'claude-fable-5-2',
				topology: 'flashmob-guided',
				promptWeight: 'guided',
				success: false,
				firstPass: false,
				outcome: 'timeout',
				timedOut: true,
				score: 100,
				vvu: 0,
				wallClockMs: 360_000,
				costUsd: 0,
				pricingKnown: false,
			}),
			makeRun({
				runId: 'to-2',
				modelId: 'claude-fable-5-2',
				topology: 'flashmob-guided',
				promptWeight: 'guided',
				success: false,
				firstPass: false,
				outcome: 'timeout',
				timedOut: true,
				score: 100,
				vvu: 0,
				wallClockMs: 361_000,
				costUsd: 0,
				pricingKnown: false,
			}),
		];

		const cellTo = summarizeModelWorkCell(
			'claude-fable-5-2',
			'single-slice-bugfix',
			runs.slice(1)
		)!;
		expect(cellTo).toMatchObject({
			passes: 0,
			passRate: 0,
			avgScore: 100,
			timeouts: 2,
			hasTimeoutOrFail: true,
		});
		expect(cellTo.composite).toBeLessThanOrEqual(25);

		const recs = deriveModelTuningRecommendations(runs, {
			'claude-fable-5-2': { promptWeight: 'guided', preferSingleBelowSlices: 1 },
		});
		expect(recs.some((r) => r.winner === 'flashmob-guided')).toBe(false);
		expect(recs.find((r) => r.winner === 'single-freehand')).toMatchObject({
			loser: 'flashmob-guided',
			hasDiff: true,
			patch: { promptWeight: 'lean' },
		});

		const bothZero = deriveModelTuningRecommendations([
			makeRun({
				runId: 'z-single',
				modelId: 'all-fail',
				taskType: 'multi-slice-feature',
				topology: 'single-freehand',
				success: false,
				outcome: 'timeout',
				timedOut: true,
				score: 100,
			}),
			makeRun({
				runId: 'z-fm',
				modelId: 'all-fail',
				taskType: 'multi-slice-feature',
				topology: 'flashmob-lean',
				success: false,
				outcome: 'timeout',
				timedOut: true,
				score: 100,
			}),
		]);
		expect(bothZero.filter((r) => r.winner !== 'tuning-needed')).toEqual([]);
	});

	it('computes Wilson 95% CI, confidence tiers (n=0,1,2,3,5), and retryTaxMs accurately', () => {
		const tierCases: Array<[number, string]> = [
			[0, 'none'],
			[1, 'early'],
			[2, 'early'],
			[3, 'developing'],
			[4, 'developing'],
			[5, 'ranked'],
		];
		for (const [n, tier] of tierCases) expect(classifyModelConfidenceTier(n)).toBe(tier);

		expect(wilsonCI(0, 0)).toEqual([0, 0]);
		const [lo, hi] = wilsonCI(4, 5);
		expect(lo).toBeGreaterThan(30);
		expect(lo).toBeLessThan(80);
		expect(hi).toBeGreaterThan(80);
		expect(hi).toBeLessThanOrEqual(100);

		const cell = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			makeRun({ firstPass: true, retries: 0, wallClockMs: 50_000 }),
			makeRun({ firstPass: true, retries: 0, wallClockMs: 70_000 }),
			makeRun({ firstPass: false, retries: 1, wallClockMs: 130_000 }),
			makeRun({ firstPass: false, retries: 2, wallClockMs: 150_000 }),
		])!;
		expect(cell).toMatchObject({ retryTaxMs: 80_000, confidenceTier: 'developing' });
	});

	it('computes Pareto frontier accurately across lower-is-better and higher-is-better axes', () => {
		const runs = [
			makeRun({
				modelId: 'model-a',
				costUsd: 0.15,
				vvu: 3.0,
				wallClockMs: 50_000,
				inputTokens: 10_000,
				outputTokens: 2_000,
			}),
			makeRun({
				modelId: 'model-b',
				costUsd: 1.2,
				vvu: 1.0,
				wallClockMs: 240_000,
				firstPass: false,
				retries: 1,
				inputTokens: 80_000,
				outputTokens: 10_000,
			}),
			makeRun({
				modelId: 'model-b',
				costUsd: 1.2,
				vvu: 0,
				wallClockMs: 260_000,
				success: false,
				firstPass: false,
				outcome: 'failed',
				inputTokens: 80_000,
				outputTokens: 10_000,
			}),
		];

		const report = computeModelEfficacyReport({ runs, nowMs: NOW_MS });
		for (const axis of ['costPerPass', 'vvuPerDollar', 'medianSpeed', 'vvuPerMtok'] as const) {
			expect(report.paretoByAxis[axis].frontierModelKeysPassRate).toEqual(['model-a']);
		}
		expect(
			report.paretoByAxis.costPerPass.points.find((p) => p.modelId === 'model-b')
				?.onFrontierPassRate
		).toBe(false);
	});

	it('computes slice-size degradation (1-2, 3-4, 5+) and cross-family verifier rubber-stamp detection', () => {
		const localBase = { modelId: 'qwen3-coder-32b', provider: 'local', tier: 'local' as const };
		const runs = [
			makeRun({ ...localBase, sliceCount: 1, success: true }),
			makeRun({ ...localBase, sliceCount: 2, success: true }),
			makeRun({ ...localBase, sliceCount: 3, success: true }),
			makeRun({ ...localBase, sliceCount: 4, success: false, outcome: 'failed', firstPass: false }),
			makeRun({
				...localBase,
				sliceCount: 5,
				success: false,
				outcome: 'timeout',
				timedOut: true,
				firstPass: false,
			}),
		];
		const waveTelemetry: CrewWaveTelemetryEvent[] = [
			...Array.from({ length: 16 }, (_, i) =>
				makeWaveEvent({
					sliceId: `rs-${i}`,
					workerModelFamily: 'claude-sonnet',
					checkerModelFamily: 'claude-opus',
					checkerVerdict: 'pass',
				})
			),
			...Array.from({ length: 6 }, (_, i) =>
				makeWaveEvent({
					sliceId: `cf-${i}`,
					workerModelFamily: 'claude-sonnet',
					checkerModelFamily: 'gpt-5',
					checkerVerdict: i < 2 ? 'reject' : 'pass',
					retryCount: i < 2 ? 1 : 0,
				})
			),
		];

		const report = computeModelEfficacyReport({
			runs,
			waveTelemetry,
			userProfiles: { 'qwen3-coder-32b': { preferSingleBelowSlices: 2 } },
			nowMs: NOW_MS,
		});

		expect(report.sliceDegradation.find((s) => s.modelId === 'qwen3-coder-32b')).toMatchObject({
			preferSingleBelowSlices: 2,
			bucket1to2: { passRate: 100 },
			bucket3to4: { passRate: 50 },
			bucket5Plus: { passRate: 0 },
		});
		expect(report.verifierFamilies).toEqual(['claude', 'openai']);
		expect(
			report.verifierPairs.find((p) => p.workerFamily === 'claude' && p.verifierFamily === 'claude')
		).toMatchObject({
			isSameFamily: true,
			rubberStamp: true,
			approvedSlices: 16,
			rejectedSlices: 0,
		});
		expect(
			report.verifierPairs.find((p) => p.workerFamily === 'claude' && p.verifierFamily === 'openai')
		).toMatchObject({
			isSameFamily: false,
			rubberStamp: false,
			rejectedSlices: 2,
			catchRatePct: 100,
		});
		expect(report.personaLanes.length).toBeGreaterThan(0);
	});

	it('classifies Strengths & Weaknesses with explicit reasons and respects horizon & poison filters', () => {
		const runs = [
			makeRun({ workDomain: 'security', wallClockMs: 55_000 }),
			makeRun({ workDomain: 'security', wallClockMs: 60_000 }),
			makeRun({
				workDomain: 'ui-ux',
				success: false,
				firstPass: false,
				outcome: 'timeout',
				timedOut: true,
				wallClockMs: 360_000,
			}),
			makeRun({ workDomain: 'marketing', recordedAt: '2026-10-01T10:00:00.000Z' }),
			makeRun({ workDomain: 'research', recordedAtMs: NOW_MS + 999_999_999 }),
		];

		const report = computeModelEfficacyReport({
			runs,
			horizon: '1w',
			lens: 'domain',
			nowMs: NOW_MS,
		});
		expect(report.totalRuns).toBe(3);
		expect(report.byModel[0].strengths.map((s) => s.bucketId)).toContain('security');
		expect(report.byModel[0].weaknesses.map((w) => w.bucketId)).toContain('ui-ux');
		expect(report.byModel[0].weaknesses[0].reason).toBe('1 timeout');
	});

	it('ME-05-01 scale & data-honesty: handles N=0, 1, 39, 500 with 100% timeouts, $0 unpriced harnesses, split versions, custom domaincraft-quant, and Work Domain <-> Task Shape lens switching', () => {
		const empty = computeModelEfficacyReport({ runs: [], nowMs: NOW_MS });
		expect(empty).toMatchObject({ totalRuns: 0, byModel: [] });
		expect(empty.paretoByAxis.costPerPass).toMatchObject({ points: [], bench: [] });

		const models = [
			'claude-fable-5-2',
			'gpt-5-codex',
			'qwen3-coder-32b',
			'timeout-trap-v1',
		] as const;
		const providers = ['anthropic', 'openai', 'local', 'xai'] as const;
		const domains = ['domaincraft-quant', 'security', 'software-dev'] as const;

		for (const n of [1, 39, 500] as const) {
			const runs = Array.from({ length: n }, (_, i) => {
				const slot = i % 4;
				const isTimeoutTrap = slot === 3;
				const isUnpriced = slot === 2;
				const passed = !isTimeoutTrap && i % 5 !== 0;
				const modelId = models[slot];
				return makeRun({
					runId: `scale-${n}-${i}`,
					recordedAtMs: NOW_MS - (i + 1) * 30_000,
					modelId,
					modelFamily: modelId.split('-').slice(0, 2).join('-'),
					modelVersion: slot === 0 ? (i % 8 === 0 ? 'claude-fable-5-2' : '5.2') : '1.0',
					provider: providers[slot],
					tier: isUnpriced ? 'local' : 'frontier',
					workDomain: domains[i % 3],
					taskType: i % 2 === 0 ? 'security-audit' : 'single-slice-bugfix',
					success: passed,
					firstPass: passed && i % 2 === 0,
					outcome: isTimeoutTrap ? 'timeout' : passed ? 'passed' : 'failed',
					timedOut: isTimeoutTrap,
					score: isTimeoutTrap ? 100 : passed ? 95 : 40,
					vvu: passed ? 2.5 : 0,
					wallClockMs: isTimeoutTrap ? 360_000 : 60_000 + (i % 5) * 10_000,
					costUsd: isUnpriced ? 0 : 0.25,
					pricingKnown: !isUnpriced,
					tokensKnown: !isUnpriced,
				});
			});

			const domainGrouped = computeModelEfficacyReport({
				runs,
				lens: 'domain',
				groupVersions: true,
				nowMs: NOW_MS,
			});
			const taskSplit = computeModelEfficacyReport({
				runs,
				lens: 'taskShape',
				groupVersions: false,
				nowMs: NOW_MS,
			});

			expect(domainGrouped.totalRuns).toBe(n);
			expect(taskSplit.totalRuns).toBe(n);
			expect(domainGrouped.buckets.some((b) => b.id === 'domaincraft-quant')).toBe(true);
			expect(taskSplit.buckets.some((b) => b.id === 'security-audit')).toBe(true);

			for (const model of domainGrouped.byModel) {
				expect(Number.isFinite(model.overall.passRate)).toBe(true);
				expect(Number.isFinite(model.overall.composite)).toBe(true);
				if (model.overall.avgCostPriced !== null)
					expect(Number.isFinite(model.overall.avgCostPriced)).toBe(true);
			}

			if (n >= 39) {
				expect(
					domainGrouped.byModel.find((m) => m.modelId === 'claude-fable-5-2')?.versionBreakdowns
				).toHaveLength(2);
				expect(taskSplit.byModel.filter((m) => m.modelId === 'claude-fable-5-2')).toHaveLength(2);

				const costAxis = domainGrouped.paretoByAxis.costPerPass;
				expect(
					costAxis.points.some(
						(p) => p.modelId === 'qwen3-coder-32b' || p.modelId === 'timeout-trap-v1'
					)
				).toBe(false);
				expect(costAxis.bench.find((b) => b.modelId === 'qwen3-coder-32b')?.reason).toBe(
					'Unpriced harness ($0)'
				);
				expect(costAxis.bench.find((b) => b.modelId === 'timeout-trap-v1')?.reason).toMatch(
					/No verified pass \(0\/\d+\)/
				);

				const trap = domainGrouped.byModel.find((m) => m.modelId === 'timeout-trap-v1')!;
				expect(trap.overall).toMatchObject({ avgScore: 100, passRate: 0 });
				expect(trap.overall.composite).toBeLessThanOrEqual(25);
			}
		}
	});

	it('computes true 50th-percentile median latency, calculates vvuPerDollar strictly from priced runs, and scopes sessionFootprint before aggregation', () => {
		const medCell = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			makeRun({ runId: 'm1', wallClockMs: 9000 }),
			makeRun({ runId: 'm2', wallClockMs: 1000 }),
			makeRun({ runId: 'm3', wallClockMs: 2000 }),
		])!;
		expect(medCell.medianMs).toBe(2000);

		const vvuCell = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			makeRun({ runId: 'v1', costUsd: 1.0, pricingKnown: true, vvu: 5.0 }),
			makeRun({ runId: 'v2', costUsd: 0, pricingKnown: false, vvu: 10.0 }),
		])!;
		expect(vvuCell).toMatchObject({ totalVvu: 15, vvuPerDollar: 5 });

		const wsA = 'aaaa111122223333';
		const wsB = 'bbbb444455556666';
		const oldMs = NOW_MS - 40 * 86_400_000;
		const rawSessions = [
			makeRawSession({ sessionKey: 'claude:wsA-recent', workspaceHash: wsA }),
			makeRawSession({
				sessionKey: 'claude:wsA-old',
				workspaceHash: wsA,
				turns: 50,
				costUsd: 8.0,
				startedAtMs: oldMs,
				endedAtMs: oldMs,
				mtimeMs: oldMs,
			}),
			makeRawSession({
				sessionKey: 'claude:wsB-recent',
				project: 'repo-b',
				workspaceHash: wsB,
				turns: 25,
				costUsd: 4.5,
				personas: ['edgelord'],
			}),
			makeRawSession({
				sessionKey: 'claude:untagged',
				project: 'unknown',
				workspaceHash: '',
				turns: 99,
				costUsd: 9.9,
				personas: [],
			}),
		];

		const scopedReport = computeModelEfficacyReport({
			runs: [makeRun({ workspaceHash: wsA })],
			rawSessions,
			workspaceScope: 'current',
			workspaceHash: wsA,
			horizon: '1w',
			nowMs: NOW_MS,
		});
		expect(scopedReport.sessionFootprint).toHaveLength(1);
		expect(scopedReport.sessionFootprint[0]).toMatchObject({
			sessions: 1,
			turns: 10,
			costUsd: 1.5,
		});

		const enclaveNoRaw = computeModelEfficacyReport({
			runs: [makeRun({ workspaceHash: wsA })],
			sessionFootprint: scopedReport.sessionFootprint,
			workspaceScope: 'current',
			workspaceHash: wsA,
			enclaveId: 'itar-enclave',
			nowMs: NOW_MS,
		});
		expect(enclaveNoRaw.sessionFootprint).toEqual([]);
	});

	it('resolves userProfiles fallback chain (exact -> modelFamily -> default) for sliceDegradation and recommendations', () => {
		const runs = [
			makeRun({
				runId: 'def-single',
				topology: 'single-freehand',
				promptWeight: 'lean',
				wallClockMs: 50_000,
			}),
			makeRun({
				runId: 'def-fm',
				topology: 'flashmob-guided',
				promptWeight: 'strict',
				wallClockMs: 180_000,
			}),
			makeRun({
				runId: 'fam-run',
				modelId: 'gpt-5-codex',
				modelFamily: 'gpt-5',
				provider: 'openai',
				sliceCount: 2,
			}),
		];

		const withDefault = computeModelEfficacyReport({
			runs,
			userProfiles: {
				default: { promptWeight: 'lean', preferSingleBelowSlices: 3, boardCeremony: 'minimal' },
			},
			nowMs: NOW_MS,
		});
		expect(
			withDefault.sliceDegradation.find((s) => s.modelId === 'gpt-5-codex')?.preferSingleBelowSlices
		).toBe(3);
		expect(
			withDefault.recommendations.find(
				(r) => r.modelId === 'claude-sonnet-4-6' && r.winner === 'single-freehand'
			)
		).toMatchObject({
			currentProfile: { promptWeight: 'lean' },
			hasDiff: false,
		});

		const withLayered = computeModelEfficacyReport({
			runs,
			userProfiles: {
				default: { promptWeight: 'strict', preferSingleBelowSlices: 5 },
				'gpt-5': { preferSingleBelowSlices: 4 },
				'claude-sonnet-4-6': { preferSingleBelowSlices: 1 },
			},
			nowMs: NOW_MS,
		});
		expect(
			withLayered.sliceDegradation.find((s) => s.modelId === 'gpt-5-codex')?.preferSingleBelowSlices
		).toBe(4);
		expect(
			withLayered.sliceDegradation.find((s) => s.modelId === 'claude-sonnet-4-6')
				?.preferSingleBelowSlices
		).toBe(1);
		expect(
			withLayered.recommendations.find(
				(r) => r.modelId === 'claude-sonnet-4-6' && r.winner === 'single-freehand'
			)
		).toMatchObject({
			currentProfile: { promptWeight: 'strict', preferSingleBelowSlices: 1 },
			hasDiff: true,
		});
	});

	it('keeps active (in_progress) usage in cell totals when settled runs are present while keeping efficacy metrics settled-only', () => {
		const activeRun = makeRun({
			runId: 'active-1',
			outcome: 'in_progress',
			success: false,
			firstPass: false,
			vvu: 0,
			costUsd: 1.5,
			inputTokens: 8_000,
			outputTokens: 2_000,
			wallClockMs: 25_000,
		});
		const settledPass = makeRun({
			runId: 'settled-1',
			outcome: 'passed',
			vvu: 6.0,
			costUsd: 0.5,
			inputTokens: 3_000,
			outputTokens: 1_000,
			wallClockMs: 40_000,
		});
		const activeUnpriced = makeRun({
			runId: 'active-unpriced',
			outcome: 'in_progress',
			success: false,
			firstPass: false,
			vvu: 0,
			costUsd: 0,
			pricingKnown: false,
			inputTokens: 500,
			outputTokens: 500,
			wallClockMs: 10_000,
		});

		expect(summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [activeRun])).toMatchObject({
			n: 0,
			inProgressCount: 1,
			totalCostUsd: 1.5,
			totalTokens: 10_000,
			pricedCount: 1,
			unpricedCount: 0,
		});

		const mixed = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			activeRun,
			settledPass,
			activeUnpriced,
		])!;
		expect(mixed).toMatchObject({
			n: 1,
			inProgressCount: 2,
			totalCostUsd: 2.0,
			totalTokens: 15_000,
			pricedCount: 2,
			unpricedCount: 1,
			avgCostPriced: 1.0,
			passRate: 100,
			firstPassRate: 100,
			costPerPass: 0.5,
			vvuPerDollar: 12,
			vvuPerMtok: 1500,
		});
		expect(mixed.runs).toHaveLength(3);
	});

	it('returns an empty scoped report with warning instead of multi-workspace stats when workspaceScope is current and workspaceHash is unresolved', () => {
		const runs = [
			makeRun({ runId: 'ws-a-1', workspaceHash: 'aaaa1111bbbb2222', vvu: 8, costUsd: 0.4 }),
			makeRun({ runId: 'ws-b-1', workspaceHash: 'cccc3333dddd4444', vvu: 6, costUsd: 0.3 }),
		];
		const unresolved = computeModelEfficacyReport({
			runs,
			rawSessions: [
				makeRawSession({
					sessionKey: 'claude:ws-a',
					project: 'RepoA',
					workspaceHash: 'aaaa1111bbbb2222',
					costUsd: 1.2,
				}),
			],
			workspaceScope: 'current',
			workspaceHash: null,
			dataSource: 'sqlite',
			nowMs: NOW_MS,
		});
		expect(unresolved).toMatchObject({
			workspaceScope: 'current',
			totalRuns: 0,
			byModel: [],
			sessionFootprint: [],
			dataSource: 'empty',
		});
		expect(unresolved.warnings.some((w) => w.toLowerCase().includes('workspace'))).toBe(true);

		expect(
			computeModelEfficacyReport({ runs, workspaceScope: 'all', nowMs: NOW_MS }).totalRuns
		).toBe(2);
	});
});

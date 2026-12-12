import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import type { CrewWaveTelemetryEvent } from '../../../main/crew/ingestors/wave-telemetry-reader';
import {
	classifyModelConfidenceTier,
	computeModelEfficacyReport,
	deriveModelTuningRecommendations,
	summarizeModelWorkCell,
	wilsonCI,
} from '../../../main/crew/model-efficacy-engine';
import type { CrewModelRunRecord } from '../../../shared/crew/types';

const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');

function makeRun(overrides: Partial<CrewModelRunRecord> = {}): CrewModelRunRecord {
	const recordedAt = overrides.recordedAt ?? '2026-12-10T10:00:00.000Z';
	return {
		runId: overrides.runId ?? `mr-${Math.random().toString(36).slice(2, 10)}`,
		recordedAt,
		recordedAtMs: overrides.recordedAtMs ?? Date.parse(recordedAt),
		modelId: overrides.modelId ?? 'claude-sonnet-4-6',
		modelFamily: overrides.modelFamily ?? 'claude-sonnet',
		modelVersion: overrides.modelVersion ?? '4.6',
		provider: overrides.provider ?? 'anthropic',
		tier: overrides.tier ?? 'frontier',
		harness: overrides.harness ?? 'claude',
		taskType: overrides.taskType ?? 'single-slice-bugfix',
		topology: overrides.topology ?? 'single-freehand',
		promptWeight: overrides.promptWeight ?? 'lean',
		sliceCount: overrides.sliceCount ?? 1,
		success: overrides.success ?? true,
		firstPass: overrides.firstPass ?? true,
		score: overrides.score ?? 98,
		checksPassed: overrides.checksPassed ?? 8,
		checksTotal: overrides.checksTotal ?? 8,
		vvu: overrides.vvu ?? 2.0,
		retries: overrides.retries ?? 0,
		rejections: overrides.rejections ?? 0,
		wallClockMs: overrides.wallClockMs ?? 60_000,
		inputTokens: overrides.inputTokens ?? 20_000,
		outputTokens: overrides.outputTokens ?? 4_000,
		cachedTokens: overrides.cachedTokens ?? 10_000,
		costUsd: overrides.costUsd ?? 0.25,
		notes: overrides.notes ?? 'clean run',
		pricingKnown: overrides.pricingKnown ?? true,
		tokensKnown: overrides.tokensKnown ?? true,
		outcome: overrides.outcome ?? 'passed',
		timedOut: overrides.timedOut ?? false,
		failureReason: overrides.failureReason ?? '',
		taskLabel: overrides.taskLabel ?? '',
		benchmarkId: overrides.benchmarkId ?? '',
		personaId: overrides.personaId ?? 'neckbeard',
		lane: overrides.lane ?? 'implement',
		modelFallback: overrides.modelFallback ?? false,
		workDomain: overrides.workDomain ?? 'software-dev',
	};
}

function makeWaveEvent(overrides: Partial<CrewWaveTelemetryEvent> = {}): CrewWaveTelemetryEvent {
	return {
		recordedAtMs: overrides.recordedAtMs ?? NOW_MS - 3_600_000,
		flashmobSlug: overrides.flashmobSlug ?? 'demo-wave',
		waveNumber: overrides.waveNumber ?? 1,
		sliceId: overrides.sliceId ?? 'S1',
		personaId: overrides.personaId ?? 'neckbeard',
		lane: overrides.lane ?? 'implement',
		checkerHandle: overrides.checkerHandle ?? 'edgelord',
		workerModelFamily: overrides.workerModelFamily ?? 'claude-sonnet',
		checkerModelFamily: overrides.checkerModelFamily ?? 'gpt-5',
		latencyMs: overrides.latencyMs ?? 55_000,
		retryCount: overrides.retryCount ?? 0,
		checkerVerdict: overrides.checkerVerdict ?? 'pass',
		tokensInput: overrides.tokensInput ?? 15_000,
		tokensOutput: overrides.tokensOutput ?? 3_000,
		tokensCacheRead: overrides.tokensCacheRead ?? 10_000,
		estimatedCostUsd: overrides.estimatedCostUsd ?? 0.3,
		filesOwnedCount: overrides.filesOwnedCount ?? 2,
	};
}

describe('ME-01-03: Pure $0 Model Efficacy Analytics Engine', () => {
	it('is 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(path.resolve('src/main/crew/model-efficacy-engine.ts'), 'utf8');
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
	});

	it('merges inconsistent version tags when groupVersions=true with versionBreakdowns, and splits when false', () => {
		const runs = [
			makeRun({
				runId: 'r1',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2',
				workDomain: 'software-dev',
				success: true,
				outcome: 'passed',
			}),
			makeRun({
				runId: 'r2',
				modelId: 'claude-fable-5-2',
				modelFamily: 'claude-fable',
				modelVersion: '5.2',
				workDomain: 'software-dev',
				success: true,
				outcome: 'passed',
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

		const grouped = computeModelEfficacyReport({
			runs,
			groupVersions: true,
			nowMs: NOW_MS,
		});
		expect(grouped.byModel).toHaveLength(1);
		expect(grouped.byModel[0].key).toBe('claude-fable-5-2');
		expect(grouped.byModel[0].canonicalVersion).toBe('5.2');
		expect(grouped.byModel[0].versions).toEqual(['5.2', 'claude-fable-5-2']);
		expect(grouped.byModel[0].versionBreakdowns).toHaveLength(2);
		const v52 = grouped.byModel[0].versionBreakdowns.find((v) => v.modelVersion === '5.2')!;
		const vLegacy = grouped.byModel[0].versionBreakdowns.find(
			(v) => v.modelVersion === 'claude-fable-5-2'
		)!;
		expect(v52.overall.n).toBe(2);
		expect(v52.overall.passRate).toBe(100);
		expect(vLegacy.overall.n).toBe(1);
		expect(vLegacy.overall.passRate).toBe(0);

		const split = computeModelEfficacyReport({
			runs,
			groupVersions: false,
			nowMs: NOW_MS,
		});
		expect(split.byModel).toHaveLength(2);
		expect(split.byModel.map((m) => m.key).sort()).toEqual([
			'claude-fable-5-2@5.2',
			'claude-fable-5-2@claude-fable-5-2',
		]);
	});

	it('supports Work Domain vs Task Shape lenses including custom open-string work domains', () => {
		const runs = [
			makeRun({
				runId: 'd1',
				modelId: 'claude-sonnet-4-6',
				workDomain: 'finops-billing',
				taskType: 'refactor',
			}),
			makeRun({
				runId: 'd2',
				modelId: 'claude-sonnet-4-6',
				workDomain: 'security',
				taskType: 'security-audit',
			}),
			makeRun({
				runId: 'd3',
				modelId: 'claude-sonnet-4-6',
				workDomain: 'unclassified',
				taskType: 'custom',
			}),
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
		// Unclassified stays pinned rightmost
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
		expect(taskReport.cells['claude-sonnet-4-6||refactor']?.n).toBe(1);
		expect(taskReport.cells['claude-sonnet-4-6||security-audit']?.n).toBe(1);
		expect(taskReport.cells['claude-sonnet-4-6||custom']?.n).toBe(1);
	});

	it('excludes unpriced $0 runs from avgCostPriced/costPerPass and quarantines unpriced & 0-pass models in bench', () => {
		const runs = [
			// Priced passing model: 2 priced ($0.20, $0.40) + 1 unpriced ($0)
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
			// Free local model ($0 unpriced)
			makeRun({
				runId: 'l1',
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				costUsd: 0,
				pricingKnown: false,
				vvu: 1.5,
			}),
			// 0-pass model (even with cost)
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
		const gpt = report.byModel.find((m) => m.modelId === 'gpt-5-codex')!;
		expect(gpt.overall.pricedCount).toBe(2);
		expect(gpt.overall.unpricedCount).toBe(1);
		// avgCostPriced divides by 2 priced runs (0.60 / 2 = 0.30), NOT 3!
		expect(gpt.overall.avgCostPriced).toBe(0.3);
		expect(gpt.overall.costPerPass).toBe(0.3);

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
			// Passing single-freehand
			makeRun({
				runId: 'pass-1',
				modelId: 'claude-fable-5-2',
				taskType: 'single-slice-bugfix',
				topology: 'single-freehand',
				success: true,
				firstPass: true,
				outcome: 'passed',
				timedOut: false,
				score: 95,
				wallClockMs: 90_000,
			}),
			// Timed-out flashmob-guided with score=100%
			makeRun({
				runId: 'to-1',
				modelId: 'claude-fable-5-2',
				taskType: 'single-slice-bugfix',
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
				taskType: 'single-slice-bugfix',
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
		expect(cellTo.passes).toBe(0);
		expect(cellTo.passRate).toBe(0);
		expect(cellTo.avgScore).toBe(100);
		expect(cellTo.timeouts).toBe(2);
		expect(cellTo.hasTimeoutOrFail).toBe(true);
		// Composite is strictly capped at <= 25 when passes === 0
		expect(cellTo.composite).toBeLessThanOrEqual(25);

		const recs = deriveModelTuningRecommendations(runs, {
			'claude-fable-5-2': { promptWeight: 'guided', preferSingleBelowSlices: 1 },
		});
		expect(recs.some((r) => r.winner === 'flashmob-guided')).toBe(false);
		const winRec = recs.find((r) => r.winner === 'single-freehand')!;
		expect(winRec).toBeDefined();
		expect(winRec.loser).toBe('flashmob-guided');
		expect(winRec.hasDiff).toBe(true);
		expect(winRec.patch.promptWeight).toBe('lean');

		// If BOTH cells are 0%-pass/timed-out, neither can be recommended as a topology winner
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
		expect(classifyModelConfidenceTier(0)).toBe('none');
		expect(classifyModelConfidenceTier(1)).toBe('early');
		expect(classifyModelConfidenceTier(2)).toBe('early');
		expect(classifyModelConfidenceTier(3)).toBe('developing');
		expect(classifyModelConfidenceTier(4)).toBe('developing');
		expect(classifyModelConfidenceTier(5)).toBe('ranked');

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
		// Clean median = 60_000, retried median = 140_000 -> retryTaxMs = 80_000
		expect(cell.retryTaxMs).toBe(80_000);
		expect(cell.confidenceTier).toBe('developing');
	});

	it('computes Pareto frontier accurately across lower-is-better and higher-is-better axes', () => {
		const runs = [
			// Model A: cheap & high pass (frontier!)
			makeRun({
				modelId: 'model-a',
				costUsd: 0.15,
				vvu: 3.0,
				wallClockMs: 50_000,
				success: true,
				firstPass: true,
				inputTokens: 10_000,
				outputTokens: 2_000,
			}),
			// Model B: expensive & lower pass (dominated by Model A on every axis!)
			makeRun({
				modelId: 'model-b',
				costUsd: 1.2,
				vvu: 1.0,
				wallClockMs: 240_000,
				success: true,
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
		expect(report.paretoByAxis.costPerPass.frontierModelKeysPassRate).toEqual(['model-a']);
		expect(report.paretoByAxis.vvuPerDollar.frontierModelKeysPassRate).toEqual(['model-a']);
		expect(report.paretoByAxis.medianSpeed.frontierModelKeysPassRate).toEqual(['model-a']);
		expect(report.paretoByAxis.vvuPerMtok.frontierModelKeysPassRate).toEqual(['model-a']);

		const ptB = report.paretoByAxis.costPerPass.points.find((p) => p.modelId === 'model-b')!;
		expect(ptB.onFrontierPassRate).toBe(false);
	});

	it('computes slice-size degradation (1-2, 3-4, 5+) and cross-family verifier rubber-stamp detection', () => {
		const runs = [
			makeRun({
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				sliceCount: 1,
				success: true,
			}),
			makeRun({
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				sliceCount: 2,
				success: true,
			}),
			makeRun({
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				sliceCount: 3,
				success: true,
			}),
			makeRun({
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				sliceCount: 4,
				success: false,
				outcome: 'failed',
				firstPass: false,
			}),
			makeRun({
				modelId: 'qwen3-coder-32b',
				provider: 'local',
				tier: 'local',
				sliceCount: 5,
				success: false,
				outcome: 'timeout',
				timedOut: true,
				firstPass: false,
			}),
		];

		// 16 approved slices with 0 rejections -> triggers rubber-stamp alert
		const waveTelemetry: CrewWaveTelemetryEvent[] = [];
		for (let i = 0; i < 16; i += 1) {
			waveTelemetry.push(
				makeWaveEvent({
					sliceId: `rs-${i}`,
					workerModelFamily: 'claude-sonnet',
					checkerModelFamily: 'claude-opus',
					checkerVerdict: 'pass',
				})
			);
		}
		// Cross-family pair catching defects cleanly
		for (let i = 0; i < 6; i += 1) {
			waveTelemetry.push(
				makeWaveEvent({
					sliceId: `cf-${i}`,
					workerModelFamily: 'claude-sonnet',
					checkerModelFamily: 'gpt-5',
					checkerVerdict: i < 2 ? 'reject' : 'pass',
					retryCount: i < 2 ? 1 : 0,
				})
			);
		}

		const report = computeModelEfficacyReport({
			runs,
			waveTelemetry,
			userProfiles: { 'qwen3-coder-32b': { preferSingleBelowSlices: 2 } },
			nowMs: NOW_MS,
		});

		const deg = report.sliceDegradation.find((s) => s.modelId === 'qwen3-coder-32b')!;
		expect(deg.preferSingleBelowSlices).toBe(2);
		expect(deg.bucket1to2?.passRate).toBe(100);
		expect(deg.bucket3to4?.passRate).toBe(50);
		expect(deg.bucket5Plus?.passRate).toBe(0);

		expect(report.verifierFamilies).toEqual(['claude', 'openai']);
		const samePair = report.verifierPairs.find(
			(p) => p.workerFamily === 'claude' && p.verifierFamily === 'claude'
		)!;
		expect(samePair.isSameFamily).toBe(true);
		expect(samePair.rubberStamp).toBe(true);
		expect(samePair.approvedSlices).toBe(16);
		expect(samePair.rejectedSlices).toBe(0);

		const crossPair = report.verifierPairs.find(
			(p) => p.workerFamily === 'claude' && p.verifierFamily === 'openai'
		)!;
		expect(crossPair.isSameFamily).toBe(false);
		expect(crossPair.rubberStamp).toBe(false);
		expect(crossPair.rejectedSlices).toBe(2);
		expect(crossPair.catchRatePct).toBe(100);

		expect(report.personaLanes.length).toBeGreaterThan(0);
	});

	it('classifies Strengths & Weaknesses with explicit reasons and respects horizon & poison filters', () => {
		const runs = [
			// Strong at security (fast + 100% pass)
			makeRun({
				modelId: 'claude-sonnet-4-6',
				workDomain: 'security',
				success: true,
				firstPass: true,
				wallClockMs: 55_000,
			}),
			makeRun({
				modelId: 'claude-sonnet-4-6',
				workDomain: 'security',
				success: true,
				firstPass: true,
				wallClockMs: 60_000,
			}),
			// Weak at ui-ux (timeouts)
			makeRun({
				modelId: 'claude-sonnet-4-6',
				workDomain: 'ui-ux',
				success: false,
				firstPass: false,
				outcome: 'timeout',
				timedOut: true,
				wallClockMs: 360_000,
			}),
			// Old run outside 1w horizon -> excluded
			makeRun({
				modelId: 'claude-sonnet-4-6',
				workDomain: 'marketing',
				recordedAt: '2026-10-01T10:00:00.000Z',
			}),
			// Poisoned future timestamp -> excluded
			makeRun({
				modelId: 'claude-sonnet-4-6',
				workDomain: 'research',
				recordedAtMs: NOW_MS + 999_999_999,
			}),
		];

		const report = computeModelEfficacyReport({
			runs,
			horizon: '1w',
			lens: 'domain',
			nowMs: NOW_MS,
		});

		expect(report.totalRuns).toBe(3);
		const model = report.byModel[0];
		expect(model.strengths.map((s) => s.bucketId)).toContain('security');
		expect(model.weaknesses.map((w) => w.bucketId)).toContain('ui-ux');
		expect(model.weaknesses[0].reason).toBe('1 timeout');
	});

	it('ME-05-01 scale & data-honesty: handles N=0, 1, 39, 500 with 100% timeouts, $0 unpriced harnesses, split versions, custom domaincraft-quant, and Work Domain <-> Task Shape lens switching', () => {
		const empty = computeModelEfficacyReport({ runs: [], nowMs: NOW_MS });
		expect(empty.totalRuns).toBe(0);
		expect(empty.byModel).toEqual([]);
		expect(empty.paretoByAxis.costPerPass.points).toEqual([]);
		expect(empty.paretoByAxis.costPerPass.bench).toEqual([]);

		for (const n of [1, 39, 500] as const) {
			const runs: CrewModelRunRecord[] = [];
			for (let i = 0; i < n; i += 1) {
				const slot = i % 4;
				const isTimeoutTrap = slot === 3;
				const isUnpriced = slot === 2;
				const passed = !isTimeoutTrap && i % 5 !== 0;
				const timedOut = isTimeoutTrap;
				const modelId =
					slot === 0
						? 'claude-fable-5-2'
						: slot === 1
							? 'gpt-5-codex'
							: slot === 2
								? 'qwen3-coder-32b'
								: 'timeout-trap-v1';
				runs.push(
					makeRun({
						runId: `scale-${n}-${i}`,
						recordedAtMs: NOW_MS - (i + 1) * 30_000,
						modelId,
						modelFamily: modelId.split('-').slice(0, 2).join('-'),
						modelVersion: slot === 0 ? (i % 8 === 0 ? 'claude-fable-5-2' : '5.2') : '1.0',
						provider:
							slot === 0 ? 'anthropic' : slot === 1 ? 'openai' : slot === 2 ? 'local' : 'xai',
						tier: isUnpriced ? 'local' : 'frontier',
						workDomain:
							i % 3 === 0 ? 'domaincraft-quant' : i % 3 === 1 ? 'security' : 'software-dev',
						taskType: i % 2 === 0 ? 'security-audit' : 'single-slice-bugfix',
						success: passed,
						firstPass: passed && i % 2 === 0,
						outcome: timedOut ? 'timeout' : passed ? 'passed' : 'failed',
						timedOut,
						score: isTimeoutTrap ? 100 : passed ? 95 : 40,
						vvu: passed ? 2.5 : 0,
						wallClockMs: timedOut ? 360_000 : 60_000 + (i % 5) * 10_000,
						costUsd: isUnpriced ? 0 : 0.25,
						pricingKnown: !isUnpriced,
						tokensKnown: !isUnpriced,
					})
				);
			}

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

			// Ensure zero NaN / Infinity values leak anywhere in serialized report
			for (const model of domainGrouped.byModel) {
				expect(Number.isFinite(model.overall.passRate)).toBe(true);
				expect(Number.isFinite(model.overall.composite)).toBe(true);
				if (model.overall.avgCostPriced !== null) {
					expect(Number.isFinite(model.overall.avgCostPriced)).toBe(true);
				}
			}

			if (n >= 39) {
				// Version grouping merges claude-fable-5-2 tags; split separates them
				expect(
					domainGrouped.byModel.find((m) => m.modelId === 'claude-fable-5-2')?.versionBreakdowns
						.length
				).toBe(2);
				expect(taskSplit.byModel.filter((m) => m.modelId === 'claude-fable-5-2').length).toBe(2);

				// $0 unpriced & 100%-timeout models stay quarantined in bench
				const costAxis = domainGrouped.paretoByAxis.costPerPass;
				expect(costAxis.points.some((p) => p.modelId === 'qwen3-coder-32b')).toBe(false);
				expect(costAxis.points.some((p) => p.modelId === 'timeout-trap-v1')).toBe(false);
				expect(costAxis.bench.find((b) => b.modelId === 'qwen3-coder-32b')?.reason).toBe(
					'Unpriced harness ($0)'
				);
				expect(costAxis.bench.find((b) => b.modelId === 'timeout-trap-v1')?.reason).toMatch(
					/No verified pass \(0\/\d+\)/
				);

				// Timeout trap with score=100% still yields 0% passRate and <= 25 composite
				const trap = domainGrouped.byModel.find((m) => m.modelId === 'timeout-trap-v1')!;
				expect(trap.overall.avgScore).toBe(100);
				expect(trap.overall.passRate).toBe(0);
				expect(trap.overall.composite).toBeLessThanOrEqual(25);
			}
		}
	});

	it('computes true 50th-percentile median latency, calculates vvuPerDollar strictly from priced runs, and scopes sessionFootprint before aggregation', () => {
		// 1. Median of [1000, 2000, 9000] MUST be 2000 (50th percentile), NOT 1000
		const medCell = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			makeRun({ runId: 'm1', wallClockMs: 9000 }),
			makeRun({ runId: 'm2', wallClockMs: 1000 }),
			makeRun({ runId: 'm3', wallClockMs: 2000 }),
		])!;
		expect(medCell.medianMs).toBe(2000);

		// 2. vvuPerDollar MUST exclude unpriced runs' VVU from numerator while keeping totalVvu for display
		const vvuCell = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			makeRun({ runId: 'v1', costUsd: 1.0, pricingKnown: true, vvu: 5.0, success: true }),
			makeRun({ runId: 'v2', costUsd: 0, pricingKnown: false, vvu: 10.0, success: true }),
		])!;
		expect(vvuCell.totalVvu).toBe(15);
		expect(vvuCell.vvuPerDollar).toBe(5);

		// 3. sessionFootprint scoped by workspace, enclave, and horizon BEFORE aggregation
		const wsA = 'aaaa111122223333';
		const wsB = 'bbbb444455556666';
		const rawSessions = [
			{
				sessionKey: 'claude:wsA-recent',
				harness: 'claude',
				project: 'repo-a',
				workspaceHash: wsA,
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
			},
			{
				sessionKey: 'claude:wsA-old',
				harness: 'claude',
				project: 'repo-a',
				workspaceHash: wsA,
				model: 'claude-sonnet-4-6',
				turns: 50,
				inputTokens: 50_000,
				outputTokens: 10_000,
				cacheReadTokens: 20_000,
				costUsd: 8.0,
				cacheSavingsUsd: 2.0,
				agentComputeMs: 90_000,
				wallClockMs: 120_000,
				startedAtMs: NOW_MS - 40 * 86_400_000,
				endedAtMs: NOW_MS - 40 * 86_400_000,
				mtimeMs: NOW_MS - 40 * 86_400_000,
				personas: ['neckbeard'],
			},
			{
				sessionKey: 'claude:wsB-recent',
				harness: 'claude',
				project: 'repo-b',
				workspaceHash: wsB,
				model: 'claude-sonnet-4-6',
				turns: 25,
				inputTokens: 30_000,
				outputTokens: 5_000,
				cacheReadTokens: 10_000,
				costUsd: 4.5,
				cacheSavingsUsd: 1.0,
				agentComputeMs: 60_000,
				wallClockMs: 70_000,
				startedAtMs: NOW_MS - 3_600_000,
				endedAtMs: NOW_MS - 1_800_000,
				mtimeMs: NOW_MS - 1_800_000,
				personas: ['edgelord'],
			},
			{
				sessionKey: 'claude:untagged',
				harness: 'claude',
				project: 'unknown',
				workspaceHash: '',
				model: 'claude-sonnet-4-6',
				turns: 99,
				inputTokens: 99_000,
				outputTokens: 9_000,
				cacheReadTokens: 0,
				costUsd: 9.9,
				cacheSavingsUsd: 0,
				agentComputeMs: 99_000,
				wallClockMs: 99_000,
				startedAtMs: NOW_MS - 3_600_000,
				endedAtMs: NOW_MS - 1_800_000,
				mtimeMs: NOW_MS - 1_800_000,
				personas: [],
			},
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
		expect(scopedReport.sessionFootprint[0].sessions).toBe(1);
		expect(scopedReport.sessionFootprint[0].turns).toBe(10);
		expect(scopedReport.sessionFootprint[0].costUsd).toBe(1.5);

		// Enclave-scoped query with pre-aggregated global footprint omits global totals rather than leaking them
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
				modelId: 'claude-sonnet-4-6',
				modelFamily: 'claude-sonnet',
				taskType: 'single-slice-bugfix',
				topology: 'single-freehand',
				promptWeight: 'lean',
				success: true,
				wallClockMs: 50_000,
			}),
			makeRun({
				runId: 'def-fm',
				modelId: 'claude-sonnet-4-6',
				modelFamily: 'claude-sonnet',
				taskType: 'single-slice-bugfix',
				topology: 'flashmob-guided',
				promptWeight: 'strict',
				success: true,
				wallClockMs: 180_000,
			}),
			makeRun({
				runId: 'fam-run',
				modelId: 'gpt-5-codex',
				modelFamily: 'gpt-5',
				provider: 'openai',
				sliceCount: 2,
				success: true,
			}),
		];

		// 1. Only `default` profile present: both models inherit preferSingleBelowSlices=5 and recommendations see default as currentProfile
		const withDefault = computeModelEfficacyReport({
			runs,
			userProfiles: {
				default: {
					promptWeight: 'lean',
					preferSingleBelowSlices: 3,
					boardCeremony: 'minimal',
				},
			},
			nowMs: NOW_MS,
		});
		const gptDeg = withDefault.sliceDegradation.find((s) => s.modelId === 'gpt-5-codex')!;
		expect(gptDeg.preferSingleBelowSlices).toBe(3);

		const recWithDefault = withDefault.recommendations.find(
			(r) => r.modelId === 'claude-sonnet-4-6' && r.winner === 'single-freehand'
		)!;
		expect(recWithDefault).toBeDefined();
		expect(recWithDefault.currentProfile?.promptWeight).toBe('lean');
		expect(recWithDefault.hasDiff).toBe(false);

		// 2. Family overrides default, and exact modelId overrides family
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
		const recLayered = withLayered.recommendations.find(
			(r) => r.modelId === 'claude-sonnet-4-6' && r.winner === 'single-freehand'
		)!;
		expect(recLayered.currentProfile?.promptWeight).toBe('strict');
		expect(recLayered.currentProfile?.preferSingleBelowSlices).toBe(1);
		expect(recLayered.hasDiff).toBe(true);
	});

	it('keeps active (in_progress) usage in cell totals when settled runs are present while keeping efficacy metrics settled-only', () => {
		const activeRun = makeRun({
			runId: 'active-1',
			outcome: 'in_progress',
			success: false,
			firstPass: false,
			vvu: 0,
			costUsd: 1.5,
			pricingKnown: true,
			inputTokens: 8_000,
			outputTokens: 2_000,
			tokensKnown: true,
			wallClockMs: 25_000,
		});
		const settledPass = makeRun({
			runId: 'settled-1',
			outcome: 'passed',
			success: true,
			firstPass: true,
			vvu: 6.0,
			costUsd: 0.5,
			pricingKnown: true,
			inputTokens: 3_000,
			outputTokens: 1_000,
			tokensKnown: true,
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
			tokensKnown: true,
			wallClockMs: 10_000,
		});

		const activeOnly = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [activeRun])!;
		expect(activeOnly.n).toBe(0);
		expect(activeOnly.inProgressCount).toBe(1);
		expect(activeOnly.totalCostUsd).toBe(1.5);
		expect(activeOnly.totalTokens).toBe(10_000);
		expect(activeOnly.pricedCount).toBe(1);
		expect(activeOnly.unpricedCount).toBe(0);

		const mixed = summarizeModelWorkCell('claude-sonnet-4-6', 'software-dev', [
			activeRun,
			settledPass,
			activeUnpriced,
		])!;
		expect(mixed.n).toBe(1);
		expect(mixed.inProgressCount).toBe(2);
		// Observed usage includes active + settled runs consistently
		expect(mixed.totalCostUsd).toBe(2.0);
		expect(mixed.totalTokens).toBe(15_000);
		expect(mixed.pricedCount).toBe(2);
		expect(mixed.unpricedCount).toBe(1);
		expect(mixed.avgCostPriced).toBe(1.0);
		expect(mixed.runs).toHaveLength(3);
		// Settled-only efficacy metrics remain unaffected by in_progress runs
		expect(mixed.passRate).toBe(100);
		expect(mixed.firstPassRate).toBe(100);
		expect(mixed.costPerPass).toBe(0.5);
		expect(mixed.vvuPerDollar).toBe(12);
		expect(mixed.vvuPerMtok).toBe(1500);
	});

	it('returns an empty scoped report with warning instead of multi-workspace stats when workspaceScope is current and workspaceHash is unresolved', () => {
		const runs = [
			makeRun({ runId: 'ws-a-1', workspaceHash: 'aaaa1111bbbb2222', vvu: 8, costUsd: 0.4 }),
			makeRun({ runId: 'ws-b-1', workspaceHash: 'cccc3333dddd4444', vvu: 6, costUsd: 0.3 }),
		];
		const unresolved = computeModelEfficacyReport({
			runs,
			rawSessions: [
				{
					sessionKey: 'claude:ws-a',
					harness: 'claude',
					project: 'RepoA',
					workspaceHash: 'aaaa1111bbbb2222',
					model: 'claude-sonnet-4-6',
					turns: 8,
					inputTokens: 40_000,
					outputTokens: 8_000,
					cacheReadTokens: 10_000,
					costUsd: 1.2,
					cacheSavingsUsd: 0.1,
					agentComputeMs: 50_000,
					wallClockMs: 60_000,
					startedAtMs: NOW_MS - 3_600_000,
					endedAtMs: NOW_MS - 1_800_000,
					mtimeMs: NOW_MS - 1_800_000,
					personas: ['neckbeard'],
				},
			],
			workspaceScope: 'current',
			workspaceHash: null,
			dataSource: 'sqlite',
			nowMs: NOW_MS,
		});

		expect(unresolved.workspaceScope).toBe('current');
		expect(unresolved.totalRuns).toBe(0);
		expect(unresolved.byModel).toEqual([]);
		expect(unresolved.sessionFootprint).toEqual([]);
		expect(unresolved.dataSource).toBe('empty');
		expect(unresolved.warnings.some((w) => w.toLowerCase().includes('workspace'))).toBe(true);

		// Explicit All Workspaces path remains unaffected
		const allWs = computeModelEfficacyReport({
			runs,
			workspaceScope: 'all',
			nowMs: NOW_MS,
		});
		expect(allWs.totalRuns).toBe(2);
	});
});

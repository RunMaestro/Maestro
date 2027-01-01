/**
 * @file token-proxy-report.test.ts
 * @description The words of the token proxy report. Every surface (Settings, the
 * Usage Dashboard, `maestro-cli`) says the report through these functions, so the
 * cases pin what each line claims: a measured count is said with its coverage, an
 * unknown is said as unknown with its reason and never as 0, an older desktop's
 * mean is not sold as a measurement, and the originals read back stay apart from
 * the range's reduction.
 */

import { describe, expect, it } from 'vitest';
import { formatNumberWhole } from '../../../shared/formatters';
import {
	describeAddedLatency,
	describeTokensSaved,
	PROXY_LATENCY_MIN_SAMPLES,
	TOKEN_PROXY_MODE_LABELS,
	TOKEN_PROXY_ROUTES,
	TOKEN_PROXY_UNKNOWN_LABELS,
} from '../../../shared/local-models/token-proxy';
import {
	describeOpportunityDelivery,
	describeOpportunityIdentity,
	describeOpportunityKind,
	describeOpportunityPreview,
	describeProviderUsage,
	describeProviderUsageNote,
	describeProxyAlgorithmCohort,
	describeProxyEffectiveness,
	describeProxyHandling,
	describeProxyLatency,
	describeProxyMode,
	describeProxyNetSavings,
	describeProxyNetSavingsFigure,
	describeProxyOpportunities,
	describeProxyRecovery,
	describeProxyRoute,
	describeProxyTrend,
	PROXY_TREND_TEXT_DAYS,
	TOKEN_PROXY_NET_SAVINGS_NOTE,
	TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE,
	TOKEN_PROXY_PROVIDER_USAGE_NOTE,
	TOKEN_PROXY_RECOVERY_HEADING,
	TOKEN_PROXY_RESULTS_NOT_EVALUATED_NOTE,
	TOKEN_PROXY_TOTALS_ONLY_NOTE,
	TOKEN_PROXY_TREND_NOTE,
	type ProxyReportLine,
} from '../../../shared/local-models/token-proxy-report';
import {
	PROXY_PROVIDER_USAGE_CLASSES,
	type ProxyEffectiveness,
	type ProxyRequestTotals,
	type ProxyRequestUsage,
	type ProxyTrendDay,
} from '../../../shared/stats-types';
import {
	busyProxyEffectiveness,
	emptyProxyEffectiveness,
	proxyNetLoss,
	proxyNetSavings,
	proxyNetUnmeasured,
	readOpportunities,
	recoveryObservations,
} from '../../helpers/proxyTelemetryFixtures';

const TOTALS: ProxyRequestTotals = {
	requests: 120,
	compressRequests: 100,
	originalTokens: 40_000,
	sentTokens: 30_000,
	tokensSaved: 10_000,
	avgAddedLatencyMs: 14,
	timedRequests: 98,
	provider: {
		requests: 112,
		inputTokens: 4_000,
		cacheReadTokens: 120_000,
		cacheWriteTokens: 0,
		outputTokens: 600,
	},
};

function textOf(lines: ProxyReportLine[], label: string): string {
	const line = lines.find((entry) => entry.label === label);
	if (!line)
		throw new Error(`no "${label}" line in ${lines.map((entry) => entry.label).join(', ')}`);
	return line.text;
}

/** En dash and em dash, built from code points so this file holds neither. */
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);

function everyString(lines: ProxyReportLine[]): string[] {
	return lines.flatMap((line) => [line.label, line.text]);
}

describe('describeProxyNetSavings', () => {
	it('says a gain with what it is a share of, its two sides and what it leaves out', () => {
		const lines = describeProxyNetSavings(proxyNetSavings());
		expect(lines).toEqual([
			{
				label: 'Net savings',
				text: '$4.95 (0.4%) of $1,230.00 at list price without shortening, over 100 measured requests',
			},
			{
				label: 'Text left out',
				text: 'worth $5.55: $3.10 at the first request without it, $2.45 at later ones',
			},
			{
				label: 'Cache rewrites',
				text: 'cost $0.60 extra: 1 request paid again for 160.0K cached tokens',
			},
			{
				label: 'No model',
				text: '8 of 100 measured requests, recorded without a model and priced by fixed ratios',
			},
			{
				label: 'Not measured',
				text: '12 shortened requests not measured, with about 3.4K tokens left out: their saving or loss is unknown, and it is not in the net',
			},
		]);
	});

	it('says a loss with its sign, however small', () => {
		expect(textOf(describeProxyNetSavings(proxyNetLoss()), 'Net savings')).toContain(
			'-$19.45 (-1.6%) of $1,205.60'
		);
		expect(describeProxyNetSavingsFigure(proxyNetSavings({ netUsd: -0.004 }))).toBe(
			'-<$0.01 (-<0.1%)'
		);
	});

	it('says unknown, never $0, when no request was measured, and still counts them', () => {
		const lines = describeProxyNetSavings(proxyNetUnmeasured());
		expect(lines.map((line) => line.label)).toEqual(['Net savings', 'Not measured']);
		expect(lines[0].text).toMatch(/^unknown: /);
		expect(lines[0].text).not.toContain('$');
	});

	it('says a measured zero as zero, and nothing for an older desktop', () => {
		const idle = proxyNetSavings({
			netUsd: 0,
			firstSendUsd: 0,
			laterReadsUsd: 0,
			rewriteCostUsd: 0,
			rewrites: 0,
			unpricedRequests: 0,
			notMeasured: { requests: 0, tokensNotSent: 0 },
		});
		const lines = describeProxyNetSavings(idle);
		expect(lines.map((line) => line.label)).toEqual([
			'Net savings',
			'Text left out',
			'Cache rewrites',
		]);
		expect(lines[0].text).toMatch(/^\$0\.00 \(0%\) of /);
		expect(lines[2].text).toBe('none caused by shortening');
		expect(describeProxyNetSavings(undefined)).toEqual([]);
	});
});

describe('describeAddedLatency', () => {
	it('says a dash where the proxy read no request body', () => {
		expect(describeAddedLatency({ ...TOTALS, compressRequests: 0, timedRequests: 0 })).toBe('-');
		expect(describeAddedLatency({ ...TOTALS, compressRequests: 0, timedRequests: undefined })).toBe(
			'-'
		);
	});

	it('says the mean of the requests that carry a time, and a measured zero as 0 ms', () => {
		expect(describeAddedLatency({ ...TOTALS, timedRequests: 98 })).toBe('14 ms');
		expect(describeAddedLatency({ ...TOTALS, avgAddedLatencyMs: 0, timedRequests: 1 })).toBe(
			'0 ms'
		);
		expect(describeAddedLatency({ ...TOTALS, avgAddedLatencyMs: 1_234, timedRequests: 3 })).toBe(
			'1,234 ms'
		);
	});

	it('says unknown, never 0 ms, for a group whose read requests carry no time', () => {
		expect(describeAddedLatency({ ...TOTALS, avgAddedLatencyMs: 0, timedRequests: 0 })).toBe(
			'unknown'
		);
		// Whatever the mean field holds, there is no sample behind it.
		expect(describeAddedLatency({ ...TOTALS, avgAddedLatencyMs: 14, timedRequests: 0 })).toBe(
			'unknown'
		);
	});

	it('keeps an older desktop explicit: a mean without its sample, or unknown', () => {
		const legacy = { ...TOTALS, timedRequests: undefined };
		expect(describeAddedLatency({ ...legacy, avgAddedLatencyMs: 14 })).toBe(
			'14 ms (sample unknown)'
		);
		// A mean of 0 with no sample cannot be told from a measured 0.
		expect(describeAddedLatency({ ...legacy, avgAddedLatencyMs: 0 })).toBe('unknown');
	});

	it('prints "0 ms" for exactly one state: a mean of 0 over at least one timed request', () => {
		const states: string[] = [];
		for (const compressRequests of [0, 3]) {
			for (const timedRequests of [undefined, 0, 1, 5]) {
				for (const avgAddedLatencyMs of [0, 14]) {
					const text = describeAddedLatency({
						...TOTALS,
						compressRequests,
						timedRequests,
						avgAddedLatencyMs,
					});
					if (text === '0 ms')
						states.push(`${compressRequests}/${timedRequests}/${avgAddedLatencyMs}`);
				}
			}
		}
		expect(states).toEqual(['3/1/0', '3/5/0']);
	});

	it('leaves the saved-token description as it was', () => {
		expect(describeTokensSaved(TOTALS)).toBe('10,000 (25%)');
		expect(describeTokensSaved(TOTALS, formatNumberWhole)).toBe('10K (25%)');
		expect(describeTokensSaved({ ...TOTALS, compressRequests: 0 })).toBe('-');
		// A small share is said, never rounded to a 0% that reads as "nothing".
		const share = (tokensSaved: number) =>
			describeTokensSaved({ compressRequests: 1, originalTokens: 100_000, tokensSaved });
		expect(share(300)).toBe('300 (0.3%)');
		expect(share(20)).toBe('20 (<0.1%)');
		expect(share(0)).toBe('0 (0%)');
	});
});

describe('describeProxyMode', () => {
	it('names a mode as the picker does, and a historical request as not recorded', () => {
		expect(describeProxyMode('compress')).toBe(TOKEN_PROXY_MODE_LABELS.compress);
		expect(describeProxyMode('compress-early')).toBe(TOKEN_PROXY_MODE_LABELS['compress-early']);
		expect(describeProxyMode('passthrough')).toBe(TOKEN_PROXY_MODE_LABELS.passthrough);
		expect(describeProxyMode(null)).toBe(TOKEN_PROXY_UNKNOWN_LABELS['not-recorded']);
		expect(describeProxyMode(null)).toBe('not recorded (the request predates this measure)');
	});
});

describe('describeProxyRoute', () => {
	it('names a route as the Gateway does', () => {
		for (const [route, { label }] of Object.entries(TOKEN_PROXY_ROUTES)) {
			expect(describeProxyRoute(route)).toBe(label);
		}
		expect(describeProxyRoute('anthropic')).toBe('Claude Code');
	});

	it('keeps a stored route this build does not know, as it was stored', () => {
		expect(describeProxyRoute('acme-gateway')).toBe('acme-gateway');
		// Names that exist on every object are not routes.
		for (const inherited of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
			expect(describeProxyRoute(inherited)).toBe(inherited);
		}
	});

	it('says a request that stored no route has none recorded', () => {
		expect(describeProxyRoute('')).toBe(TOKEN_PROXY_UNKNOWN_LABELS['not-recorded']);
	});
});

describe('describeProxyLatency', () => {
	const base = { timed: 98, untimed: 0 };

	it('says the distribution with its sample, and the read requests that carry no time', () => {
		const { latency } = busyProxyEffectiveness();
		expect(describeProxyLatency(latency)).toBe(
			'p50 12ms, p95 80ms, p99 1.2s over 98 timed requests; 2 read requests without a time'
		);
		const one = {
			...base,
			timed: 1,
			untimed: 1,
			distribution: { count: 1, min: 5, p50: 5, p75: 5, p90: 5, p95: 5, p99: 5, max: 5 },
		};
		expect(describeProxyLatency(one)).toBe(
			'p50 5ms, p95 5ms, p99 5ms over 1 timed request; 1 read request without a time'
		);
	});

	it('withholds a distribution below the minimum and says how many samples there are', () => {
		expect(
			describeProxyLatency({
				timed: 12,
				untimed: 0,
				distribution: null,
				unknown: 'insufficient-samples',
			})
		).toBe(`too few samples to report (12 timed requests, ${PROXY_LATENCY_MIN_SAMPLES} needed)`);
		expect(
			describeProxyLatency({
				timed: 1,
				untimed: 3,
				distribution: null,
				unknown: 'insufficient-samples',
			})
		).toBe(
			`too few samples to report (1 timed request, ${PROXY_LATENCY_MIN_SAMPLES} needed); 3 read requests without a time`
		);
	});

	it('gives the reason when nothing was timed, and never a number', () => {
		expect(
			describeProxyLatency({ timed: 0, untimed: 0, distribution: null, unknown: 'not-read' })
		).toBe(TOKEN_PROXY_UNKNOWN_LABELS['not-read']);
		expect(
			describeProxyLatency({ timed: 0, untimed: 4, distribution: null, unknown: 'not-recorded' })
		).toBe(`${TOKEN_PROXY_UNKNOWN_LABELS['not-recorded']}; 4 read requests without a time`);
	});
});

describe('describeProxyEffectiveness', () => {
	it('says each fact of a busy range with its coverage', () => {
		const lines = describeProxyEffectiveness(busyProxyEffectiveness());

		expect(lines.map((line) => line.label)).toEqual([
			'Requests',
			'Blocks',
			'Set aside',
			'Skipped',
			'Processing time',
			'Algorithms',
		]);
		// The subsets of the carried requests overlap, so they are said as "of those".
		expect(textOf(lines, 'Requests')).toBe(
			"120 requests carried. Of those: 100 read, 8 forwarded without the compressor's result, 60 with a block shortened (210 blocks)"
		);
		// Counts are said with the share of read requests that carry them, and the
		// proxy's own cache is said not to be the provider's.
		expect(textOf(lines, 'Blocks')).toBe(
			"90 of 100 read requests counted: 300 candidate blocks (160 shortened, 50 kept whole, 80 under the size threshold, 10 left alone because the cache failed); a model summary failed on 2; 40 verdicts reused from Maestro's compression cache (not the provider's prompt cache)"
		);
		expect(textOf(lines, 'Set aside')).toBe(
			'120 recent or at a cache breakpoint, 3 failed results, 5 retrieved text carried forward; each went out whole'
		);
		expect(textOf(lines, 'Skipped')).toBe(
			'5 a body that is not UTF-8 text; 3 decoding or compressing failed, and the original was forwarded'
		);
		expect(textOf(lines, 'Processing time')).toBe(
			'p50 12ms, p95 80ms, p99 1.2s over 98 timed requests; 2 read requests without a time'
		);
		// The algorithms overlap: three lists of blocks, and a count of unique blocks
		// that covers only the requests that recorded their algorithms, said against
		// the range's total.
		expect(textOf(lines, 'Algorithms')).toBe(
			'json 150 blocks in 40 requests; logs 100 blocks in 30 requests; model 20 blocks in 10 requests. 200 unique blocks in the requests that recorded their algorithms, out of 210 shortened in the range; a block that two algorithms shortened is listed under each, so the lists do not add up'
		);
	});

	it('says an empty range as unknown, not as a row of zeros', () => {
		const lines = describeProxyEffectiveness(emptyProxyEffectiveness());

		expect(lines.map((line) => line.label)).toEqual(['Requests', 'Blocks', 'Processing time']);
		expect(textOf(lines, 'Blocks')).toBe(TOKEN_PROXY_UNKNOWN_LABELS['not-read']);
		expect(textOf(lines, 'Processing time')).toBe(TOKEN_PROXY_UNKNOWN_LABELS['not-read']);
		expect(textOf(lines, 'Requests')).toBe(
			"0 requests carried. Of those: 0 read, 0 forwarded without the compressor's result, 0 with a block shortened (0 blocks)"
		);
	});

	it('keeps requests read before counts were recorded apart from a count of zero', () => {
		const effectiveness: ProxyEffectiveness = {
			...emptyProxyEffectiveness(),
			traffic: { carried: 7, read: 7, skipped: 0, shortened: 4, blocksShortened: 9 },
			blocks: { coverage: { scope: 'range', counted: 0, of: 7 }, counts: null },
		};

		expect(textOf(describeProxyEffectiveness(effectiveness), 'Blocks')).toBe(
			`${TOKEN_PROXY_UNKNOWN_LABELS['not-recorded']}; none of 7 read requests carries counts`
		);

		// A counted zero is a fact: the compressor ran and found no candidate.
		const counted: ProxyEffectiveness = {
			...effectiveness,
			blocks: {
				coverage: { scope: 'range', counted: 7, of: 7 },
				counts: {
					protected: 0,
					vetoed: { failed: 0, recovery: 0, retrieval: 0 },
					candidates: 0,
					belowThreshold: 0,
					kept: 0,
					storeFailed: 0,
					modelFailed: 0,
					shortened: 0,
					verdictReuse: 0,
					requestsWithCandidates: 0,
				},
			},
		};
		const lines = describeProxyEffectiveness(counted);
		expect(textOf(lines, 'Blocks')).toBe(
			"7 of 7 read requests counted: 0 candidate blocks (0 shortened, 0 kept whole, 0 under the size threshold, 0 left alone because the cache failed); 0 verdicts reused from Maestro's compression cache (not the provider's prompt cache)"
		);
		// With nothing set aside there is no line about it, and no model failure to report.
		expect(lines.some((line) => line.label === 'Set aside')).toBe(false);
	});

	it('names a skip reason another build wrote, and counts none as zero', () => {
		const effectiveness: ProxyEffectiveness = {
			...busyProxyEffectiveness(),
			skips: [
				{ reason: 'too-large', requests: 4 },
				{ reason: 'unrecognized', requests: 1 },
			],
		};
		expect(textOf(describeProxyEffectiveness(effectiveness), 'Skipped')).toBe(
			'4 a body past the read limit; 1 a reason a newer build recorded'
		);
	});

	it('states the algorithm subtotal as a cohort, never as the range total', () => {
		// Six blocks were shortened; only the requests that recorded their algorithms
		// name three of them.
		const effectiveness: ProxyEffectiveness = {
			...busyProxyEffectiveness(),
			traffic: { carried: 2, read: 2, skipped: 0, shortened: 2, blocksShortened: 6 },
			algorithms: {
				uniqueBlocks: 3,
				algorithms: [
					{ algorithm: 'logs', blocks: 2, requests: 1 },
					{ algorithm: 'json', blocks: 1, requests: 1 },
				],
			},
		};

		const text = textOf(describeProxyEffectiveness(effectiveness), 'Algorithms');
		expect(text).toBe(
			'logs 2 blocks in 1 request; json 1 block in 1 request. 3 unique blocks in the requests that recorded their algorithms, out of 6 shortened in the range; a block that two algorithms shortened is listed under each, so the lists do not add up'
		);
		expect(text).not.toContain('3 blocks shortened in all');
	});

	it('says why there is no distribution', () => {
		const effectiveness: ProxyEffectiveness = {
			...busyProxyEffectiveness(),
			latency: { timed: 12, untimed: 0, distribution: null, unknown: 'insufficient-samples' },
		};
		expect(textOf(describeProxyEffectiveness(effectiveness), 'Processing time')).toBe(
			'too few samples to report (12 timed requests, 30 needed)'
		);
	});
});

describe('describeProxyHandling and describeProxyAlgorithmCohort', () => {
	it('is the first part of the effectiveness lines, for a surface that lays the rest out itself', () => {
		const effectiveness = busyProxyEffectiveness();
		const handling = describeProxyHandling(effectiveness);

		// Neither the processing time nor the algorithms: a surface draws those
		// from the same words (`describeProxyLatency`, the cohort) beside its widgets.
		expect(handling.map((line) => line.label)).toEqual([
			'Requests',
			'Blocks',
			'Set aside',
			'Skipped',
		]);
		// One set of words: the full report is these lines, then the other two.
		expect(describeProxyEffectiveness(effectiveness)).toEqual([
			...handling,
			{ label: 'Processing time', text: describeProxyLatency(effectiveness.latency) },
			{
				label: 'Algorithms',
				text: expect.stringContaining(
					describeProxyAlgorithmCohort(
						effectiveness.algorithms,
						effectiveness.traffic.blocksShortened
					)
				),
			},
		]);
	});

	it('says an empty range as the empty report does, with no line about skips', () => {
		expect(describeProxyHandling(emptyProxyEffectiveness()).map((line) => line.label)).toEqual([
			'Requests',
			'Blocks',
		]);
	});

	it('says the unique blocks as a cohort of the range total, and that the lists overlap', () => {
		expect(
			describeProxyAlgorithmCohort(
				{
					uniqueBlocks: 3,
					algorithms: [
						{ algorithm: 'logs', blocks: 2, requests: 1 },
						{ algorithm: 'json', blocks: 2, requests: 1 },
					],
				},
				6
			)
		).toBe(
			'3 unique blocks in the requests that recorded their algorithms, out of 6 shortened in the range; a block that two algorithms shortened is listed under each, so the lists do not add up'
		);
		// The noun agrees with one block.
		expect(describeProxyAlgorithmCohort({ uniqueBlocks: 1, algorithms: [] }, 1)).toMatch(
			/^1 unique block in the requests/
		);
	});
});

describe('describeProviderUsage', () => {
	const busy = (): Pick<ProxyRequestUsage, 'totals' | 'effectiveness'> => ({
		totals: TOTALS,
		effectiveness: busyProxyEffectiveness(),
	});

	it('says each class over the requests that reported it, and names the rest as unknown', () => {
		const lines = describeProviderUsage(busy());

		expect(lines.map((line) => line.label)).toEqual([
			'Input',
			'Cache read',
			'Cache write',
			'Output',
		]);
		expect(textOf(lines, 'Input')).toBe(
			'1.2M tokens on 100 of 120 requests. Other requests: 12 not reported in the answer (unknown, not zero); 8 recorded before reporting was tracked (unknown)'
		);
		expect(textOf(lines, 'Cache read')).toBe(
			'4.1M tokens on 100 of 120 requests. Other requests: 12 not reported in the answer (unknown, not zero); 8 recorded before reporting was tracked (unknown)'
		);
		// A measured zero keeps its coverage; a class the provider lacks is zero by definition.
		expect(textOf(lines, 'Cache write')).toBe(
			'0 tokens on 50 of 120 requests. Other requests: 50 not a class this provider has (zero by definition); 12 not reported in the answer (unknown, not zero); 8 recorded before reporting was tracked (unknown)'
		);
		expect(textOf(lines, 'Output')).toBe(
			'61.0K tokens on 112 of 120 requests. Other requests: 8 recorded before reporting was tracked (unknown)'
		);
	});

	it('does not read the stored sums when the classes are present', () => {
		const effectiveness = busyProxyEffectiveness();
		const lines = describeProviderUsage({
			totals: { ...TOTALS, provider: { ...TOTALS.provider, inputTokens: 999_999_999 } },
			effectiveness,
		});

		expect(textOf(lines, 'Input')).toContain('1.2M tokens');
		expect(everyString(lines).join('\n')).not.toContain('999');
	});

	it('says a class nobody reported as unknown with its reason', () => {
		const effectiveness = busyProxyEffectiveness();
		effectiveness.providerClasses.cacheRead = {
			tokens: { kind: 'measured', unit: 'tokens', value: null, unknown: 'not-observed' },
			rows: { ...effectiveness.providerClasses.cacheRead.rows, reported: 0, unreported: 112 },
		};

		expect(textOf(describeProviderUsage({ totals: TOTALS, effectiveness }), 'Cache read')).toBe(
			`unknown: ${TOKEN_PROXY_UNKNOWN_LABELS['not-observed']}. Other requests: 112 not reported in the answer (unknown, not zero); 8 recorded before reporting was tracked (unknown)`
		);
	});

	it('collapses to one line when no answer named any usage', () => {
		const effectiveness = emptyProxyEffectiveness();
		for (const name of PROXY_PROVIDER_USAGE_CLASSES) {
			effectiveness.providerClasses[name].rows.absent = 6;
		}

		expect(describeProviderUsage({ totals: { ...TOTALS, requests: 6 }, effectiveness })).toEqual([
			{
				label: 'All classes',
				text: 'unknown: the answer named no usage (unknown) for all 6 requests',
			},
		]);
	});

	it('says nothing for a range with no request', () => {
		expect(
			describeProviderUsage({
				totals: { ...TOTALS, requests: 0, provider: { ...TOTALS.provider, requests: 0 } },
				effectiveness: emptyProxyEffectiveness(),
			})
		).toEqual([]);
	});

	it('says the sums of an older desktop as stored sums of unknown provenance', () => {
		const lines = describeProviderUsage({ totals: TOTALS });

		expect(lines).toHaveLength(1);
		// Not "provider counted": nothing says which class an answer named.
		expect(lines[0].label).toBe('Stored sums');
		expect(lines[0].text).toBe(
			'unknown provenance and coverage for each class, over 112 requests with usage: input 4.0K, cache read 120.0K, cache write 0, output 600'
		);
		expect(JSON.stringify(lines)).not.toMatch(/reported|derived|measured/i);
		// A desktop that sent no provider block at all has nothing to say.
		const { provider: _provider, ...withoutProvider } = TOTALS;
		expect(describeProviderUsage({ totals: withoutProvider as ProxyRequestTotals })).toEqual([]);
		expect(
			describeProviderUsage({
				totals: { ...TOTALS, provider: { ...TOTALS.provider, requests: 0 } },
			})
		).toEqual([]);
	});

	it('puts the note for a class beside classes and the note for sums beside sums', () => {
		const classes = { totals: TOTALS, effectiveness: busyProxyEffectiveness() };
		expect(describeProviderUsageNote(classes)).toBe(TOKEN_PROXY_PROVIDER_USAGE_NOTE);
		expect(describeProviderUsageNote({ totals: TOTALS })).toBe(
			TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE
		);

		// The class note allows derived values: OpenAI's uncached input is a difference.
		expect(TOKEN_PROXY_PROVIDER_USAGE_NOTE).toContain('derived from what it reported');
		expect(TOKEN_PROXY_PROVIDER_USAGE_NOTE).not.toContain('did not change these counts');
		// The sum note promotes nothing: it says provenance and coverage are unknown.
		expect(TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE).toContain('unknown');
		expect(TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE).toContain('not a verified count');
		expect(TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE).not.toMatch(/what the provider reported/i);
	});

	it('keeps a measured zero beside the legacy requests of the same class', () => {
		const effectiveness = emptyProxyEffectiveness();
		// Two answers reported a cache write of zero and three predate reporting.
		effectiveness.providerClasses.cacheWrite = {
			tokens: {
				kind: 'measured',
				unit: 'tokens',
				value: 0,
				coverage: { scope: 'range', counted: 2, of: 5 },
			},
			rows: { ...effectiveness.providerClasses.cacheWrite.rows, reported: 2, legacy: 3 },
		};
		for (const name of ['input', 'cacheRead', 'output'] as const) {
			effectiveness.providerClasses[name].rows.legacy = 5;
		}

		const lines = describeProviderUsage({ totals: { ...TOTALS, requests: 5 }, effectiveness });

		expect(textOf(lines, 'Cache write')).toBe(
			'0 tokens on 2 of 5 requests. Other requests: 3 recorded before reporting was tracked (unknown)'
		);
		// A class no request reported stays unknown, and never reads as a zero.
		expect(textOf(lines, 'Input')).toBe(
			`unknown: ${TOKEN_PROXY_UNKNOWN_LABELS['not-observed']}. Other requests: 5 recorded before reporting was tracked (unknown)`
		);
	});
});

describe('describeProxyTrend', () => {
	const day = (date: string, overrides: Partial<ProxyTrendDay> = {}): ProxyTrendDay => ({
		date,
		requests: 10,
		compressRequests: 8,
		originalTokens: 40_000,
		sentTokens: 30_000,
		blocksShortened: 5,
		...overrides,
	});

	it('says each day with the share read, the estimate and the blocks', () => {
		expect(
			describeProxyTrend([
				day('2026-11-11'),
				day('2026-11-12', {
					requests: 1,
					compressRequests: 1,
					originalTokens: 4_000,
					sentTokens: 3_000,
					blocksShortened: 1,
				}),
			])
		).toEqual([
			{
				label: '2026-11-11',
				text: '10 requests, 8 read, est. tokens saved 10,000 (25%), 5 blocks shortened',
			},
			{
				label: '2026-11-12',
				text: '1 request, 1 read, est. tokens saved 1,000 (25%), 1 block shortened',
			},
		]);
	});

	it('says a day on which nothing was read has no estimate, not a saving of zero', () => {
		const [passthrough] = describeProxyTrend([
			day('2026-11-12', {
				compressRequests: 0,
				originalTokens: 0,
				sentTokens: 0,
				blocksShortened: 0,
			}),
		]);

		expect(passthrough.text).toBe('10 requests, none read');
		expect(passthrough.text).not.toContain('saved');
	});

	it('shows a late fallback as read with a saving of zero, and never divides by zero', () => {
		const lines = describeProxyTrend([
			day('2026-11-11', { originalTokens: 5_000, sentTokens: 5_000, blocksShortened: 0 }),
			day('2026-11-12', { originalTokens: 0, sentTokens: 0 }),
		]);

		expect(lines[0].text).toContain('est. tokens saved 0 (0%)');
		expect(lines[1].text).toContain('est. tokens saved 0 (0%)');
		expect(everyString(lines).join('\n')).not.toMatch(/NaN|Infinity/);
	});

	it('lists the latest days in order and leaves the rest to the JSON record', () => {
		const days = Array.from({ length: 10 }, (_, index) =>
			day(`2026-11-${String(index + 1).padStart(2, '0')}`)
		);

		const lines = describeProxyTrend(days);

		expect(PROXY_TREND_TEXT_DAYS).toBe(7);
		expect(lines.map((line) => line.label)).toEqual([
			'2026-11-04',
			'2026-11-05',
			'2026-11-06',
			'2026-11-07',
			'2026-11-08',
			'2026-11-09',
			'2026-11-10',
		]);
		expect(describeProxyTrend(days, 2).map((line) => line.label)).toEqual([
			'2026-11-09',
			'2026-11-10',
		]);
		expect(describeProxyTrend(days, 0)).toEqual([]);
		expect(describeProxyTrend([])).toEqual([]);
	});

	it('says what a day is and which one is partial', () => {
		expect(TOKEN_PROXY_TREND_NOTE).toContain('Local calendar days');
		expect(TOKEN_PROXY_TREND_NOTE).toContain('first day of a rolling range');
	});
});

describe('describeProxyRecovery', () => {
	const read = {
		mcpRetrieveTool: {
			invocations: 3,
			rangedInvocations: 3,
			recoveredOriginals: 2,
			missingOriginals: 1,
			returnedOriginalBytes: 18_432,
			returnedOriginalTokenEstimate: 4_608,
		},
		otherReads: {
			invocations: 2,
			recoveredOriginals: 1,
			unavailableBlocks: 1,
			returnedOriginalBytes: 2_048,
			returnedOriginalTokenEstimate: 512,
		},
	};

	it('says the retrieve tool apart from every other read', () => {
		const lines = describeProxyRecovery(recoveryObservations(read));

		expect(lines.map((line) => line.label)).toEqual([
			'Retrieve tool',
			'Other reads',
			'Not known',
			'Not subtracted',
		]);
		expect(textOf(lines, 'Retrieve tool')).toBe(
			'3 calls: 2 returned original text (18.0 KB, about 4.6K tokens, an estimate); 1 found the original no longer stored'
		);
		expect(textOf(lines, 'Other reads')).toBe(
			'2 reads: 1 returned original text (2.0 KB, about 512 tokens, an estimate); 1 named a block with no shortening on record; the actor is unknown (inspection, the CLI or a script)'
		);
	});

	it('claims neither receipt by a model nor a human actor, and no net saving', () => {
		const lines = describeProxyRecovery(recoveryObservations(read));

		expect(textOf(lines, 'Not known')).toBe(
			'whether a model read a returned original; retrievals made outside this app or before it started'
		);
		expect(textOf(lines, 'Not subtracted')).toBe(
			'a return lowers neither the tokens saved nor the net savings. Tokens saved counts a shortened block each time a later request sends it again, and a return counts the text once'
		);
		const text = everyString(lines).join('\n');
		expect(text).not.toMatch(/\bhuman\b|\bperson\b|\buser\b/i);
		expect(TOKEN_PROXY_RECOVERY_HEADING).toContain('not part of the range above');
	});

	it('keeps the two callers separate even when only one read anything', () => {
		const lines = describeProxyRecovery(
			recoveryObservations({
				mcpRetrieveTool: {
					invocations: 1,
					recoveredOriginals: 1,
					returnedOriginalBytes: 100,
					returnedOriginalTokenEstimate: 25,
				},
			})
		);

		expect(textOf(lines, 'Retrieve tool')).toBe(
			'1 call: 1 returned original text (100 B, about 25 tokens, an estimate)'
		);
		expect(textOf(lines, 'Other reads')).toContain(
			'0 reads: 0 returned original text (0 B, about 0 tokens, an estimate)'
		);
	});

	it('says a counter at its limit makes the figures lower bounds', () => {
		const saturated = describeProxyRecovery(recoveryObservations(read, true));
		expect(textOf(saturated, 'Limit')).toBe(
			'a counter reached its largest value, so these figures are lower bounds'
		);
		expect(describeProxyRecovery(recoveryObservations(read)).some((l) => l.label === 'Limit')).toBe(
			false
		);
	});
});

describe('describeProxyOpportunities', () => {
	it('says the coverage, then the reads, the re-read previews and the outlines, each with its refusals', () => {
		const lines = describeProxyOpportunities(readOpportunities());

		expect(lines.map((line) => line.label)).toEqual([
			'Since 1h ago',
			'Not examined',
			'Newest reads',
			'Re-read previews',
			'Source outlines',
		]);
		expect(textOf(lines, 'Since 1h ago')).toBe(
			'412 requests examined, 38 with a read among their newest results. Passthrough requests are not read.'
		);
		expect(textOf(lines, 'Not examined')).toBe(
			'2 an earlier request was still being examined; 1 the body is past the examination limit'
		);
		expect(textOf(lines, 'Newest reads')).toBe(
			'41 examined: 20 first, 9 identical re-reads, 4 changed re-reads, 8 not comparable (outside-workspace 5, partial-range 3)'
		);
		expect(textOf(lines, 'Re-read previews')).toBe(
			'9 unchanged, 3 delta, 1 refused (insufficient-reduction 1); potential reduction 4,200 tokens'
		);
		expect(textOf(lines, 'Source outlines')).toBe(
			'11 outlined, 2 refused (parse-error 2); potential reduction 31,000 tokens'
		);
	});

	it('groups the digits of a long-running count and says one request in the singular', () => {
		const base = readOpportunities();
		const lines = describeProxyOpportunities({
			...base,
			coverage: { ...base.coverage, observed: 1, withReads: 1_204 },
			previews: { ...base.previews, potentialTokens: 1_250_000 },
		});

		expect(textOf(lines, 'Since 1h ago')).toContain('1 request examined, 1,204 with a read');
		expect(textOf(lines, 'Re-read previews')).toContain('potential reduction 1,250,000 tokens');
	});

	it('says a work bound only when a request hit one', () => {
		const base = readOpportunities();
		const none = describeProxyOpportunities(base);
		const hit = describeProxyOpportunities({
			...base,
			coverage: { ...base.coverage, incomplete: 2 },
		});

		expect(none.some((line) => line.label === 'Work bound')).toBe(false);
		expect(textOf(hit, 'Work bound')).toBe(
			'2 requests hit a work bound; older reads went unexamined.'
		);
	});

	it('names a skip reason a newer build recorded as stored, and not as a missing label', () => {
		const base = readOpportunities();
		const lines = describeProxyOpportunities({
			...base,
			coverage: {
				...base.coverage,
				skipped: { ...base.coverage.skipped, 'newer-reason': 4, constructor: 1 } as never,
			},
		});

		const text = textOf(lines, 'Not examined');
		expect(text).toContain('4 newer-reason');
		expect(text).toContain('1 constructor');
		expect(text).not.toMatch(/undefined|function/);
	});

	it('says no coverage as counts, with no empty parentheses and no row invented', () => {
		const base = readOpportunities();
		const lines = describeProxyOpportunities({
			...base,
			coverage: {
				...base.coverage,
				observed: 0,
				withReads: 0,
				skipped: { busy: 0, 'too-large': 0, unreadable: 0, 'no-workspace': 0, failed: 0 },
			},
			reads: {
				examined: 0,
				first: 0,
				identical: 0,
				changed: 0,
				unsupported: 0,
				unsupportedByReason: {},
			},
		});

		expect(textOf(lines, 'Since 1h ago')).toContain('0 requests examined, 0 with a read');
		expect(lines.some((line) => line.label === 'Not examined')).toBe(false);
		expect(textOf(lines, 'Newest reads')).toBe(
			'0 examined: 0 first, 0 identical re-reads, 0 changed re-reads, 0 not comparable'
		);
	});

	it('says what the proxy cannot see, and why', () => {
		expect(describeOpportunityIdentity(readOpportunities().identity)).toBe(
			'tab, native-session, subagent, window. The proxy knows an agent, not a tab.'
		);
	});
});

describe('describeOpportunityPreview', () => {
	const entry = () => readOpportunities().recent[0];

	it('says an unchanged re-read: what it compares with, the potential and what the model was shown', () => {
		const lines = describeOpportunityPreview(entry());

		expect(lines.map((line) => line.label)).toEqual([
			'Kind',
			'File',
			'Request',
			'Text as sent',
			'Potential',
			'Delivery',
			'Compared with',
			'Preview text',
		]);
		expect(textOf(lines, 'Kind')).toBe('Unchanged re-read');
		expect(textOf(lines, 'File')).toBe('/work/app/src/a.ts');
		expect(textOf(lines, 'Request')).toBe('Claude Code, anthropic-messages; Read, call toolu_02');
		expect(textOf(lines, 'Potential')).toBe(
			'1,200 to 40 tokens, so 1,160 tokens could be removed (an estimate at 4 characters per token). Nothing was removed.'
		);
		expect(textOf(lines, 'Delivery')).toBe('The result went to the provider unchanged.');
		expect(textOf(lines, 'Compared with')).toBe(
			'the read of call toolu_01 (sha 3fa2c1d9e0b1), delivered whole in the same request'
		);
		expect(textOf(lines, 'Preview text')).toBe('80 characters');
	});

	it('says a changed re-read by its hunks and an outline by its grammar, and neither compares with a read it lacks', () => {
		const delta = describeOpportunityPreview({
			...entry(),
			kind: 'read-delta',
			changes: { hunks: 2, added: 5, removed: 1 },
		});
		const outline = describeOpportunityPreview({
			...entry(),
			kind: 'code-outline',
			baseline: null,
			baselineBasis: null,
			parser: { name: 'typescript', dialect: 'tsx' },
		});

		expect(textOf(delta, 'Kind')).toBe('Changed re-read');
		expect(textOf(delta, 'Changes')).toBe('2 hunks, 5 lines added, 1 line removed');
		expect(textOf(outline, 'Kind')).toBe('Source outline');
		expect(textOf(outline, 'Outline')).toBe('parsed as typescript (tsx)');
		expect(outline.some((line) => line.label === 'Compared with')).toBe(false);
		expect(
			textOf(
				describeOpportunityPreview({ ...entry(), parser: { name: 'python', dialect: null } }),
				'Outline'
			)
		).toBe('parsed as python');
	});

	it('says how the text on screen differs from the preview', () => {
		const lines = describeOpportunityPreview({
			...entry(),
			cut: true,
			redacted: true,
			textChars: 20_000,
		});

		expect(textOf(lines, 'Preview text')).toBe(
			'cut at a line break for display; the whole preview is 20,000 characters; text shaped like a secret was replaced'
		);
	});

	it('keeps a route, a kind and a tool this build does not know as they were stored', () => {
		const lines = describeOpportunityPreview({
			...entry(),
			kind: 'future-kind' as never,
			route: 'zeta',
			tool: null,
			callId: null,
			baseline: { callId: null, hash: 'abc123' },
		});

		expect(textOf(lines, 'Kind')).toBe('future-kind');
		expect(textOf(lines, 'Request')).toBe('zeta, anthropic-messages; unknown tool');
		expect(textOf(lines, 'Compared with')).toBe(
			'an earlier read (sha abc123), delivered whole in the same request'
		);
	});

	it('says that a shortened or unlined result overlaps the reduction already counted', () => {
		expect(describeOpportunityDelivery('replaced')).toContain(
			'overlaps the reduction already counted'
		);
		expect(describeOpportunityDelivery('unproven')).toContain('could not be lined up');
		expect(describeOpportunityDelivery('unproven')).toContain('may overlap');
		// A delivery a newer build wrote, and a name that is on every object, stay as stored.
		expect(describeOpportunityDelivery('future' as never)).toBe('future');
		expect(describeOpportunityDelivery('constructor' as never)).toBe('constructor');
		expect(describeOpportunityKind('toString' as never)).toBe('toString');
	});
});

describe('describeProxyEffectiveness for a range the proxy only partly counted', () => {
	it('says the share of read requests that carry counts, and unknown when none does', () => {
		const partial = busyProxyEffectiveness();
		const none = busyProxyEffectiveness();
		none.blocks = { coverage: { scope: 'range', counted: 0, of: 100 }, counts: null };

		expect(textOf(describeProxyEffectiveness(partial), 'Blocks')).toContain(
			'90 of 100 read requests counted'
		);
		expect(textOf(describeProxyEffectiveness(none), 'Blocks')).toBe(
			`${TOKEN_PROXY_UNKNOWN_LABELS['not-recorded']}; none of 100 read requests carries counts`
		);
		expect(textOf(describeProxyEffectiveness(emptyProxyEffectiveness()), 'Blocks')).toBe(
			TOKEN_PROXY_UNKNOWN_LABELS['not-read']
		);
	});
});

describe('every sentence the report says', () => {
	const all = (): string[] => {
		const effectiveness = busyProxyEffectiveness();
		return [
			...everyString(describeProxyEffectiveness(effectiveness)),
			...everyString(describeProxyEffectiveness(emptyProxyEffectiveness())),
			...everyString(describeProviderUsage({ totals: TOTALS, effectiveness })),
			...everyString(describeProviderUsage({ totals: TOTALS })),
			...everyString(
				describeProxyRecovery(
					recoveryObservations({ mcpRetrieveTool: { invocations: 1, failedReads: 1 } }, true)
				)
			),
			...everyString(describeProxyOpportunities(readOpportunities())),
			...everyString(describeOpportunityPreview(readOpportunities().recent[0])),
			describeOpportunityIdentity(readOpportunities().identity),
			describeOpportunityDelivery('whole'),
			describeOpportunityDelivery('replaced'),
			describeOpportunityDelivery('unproven'),
			TOKEN_PROXY_TOTALS_ONLY_NOTE,
			describeProxyMode(null),
			describeProxyRoute('anthropic'),
			describeProxyRoute(''),
			TOKEN_PROXY_PROVIDER_USAGE_NOTE,
			TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE,
			TOKEN_PROXY_RESULTS_NOT_EVALUATED_NOTE,
			TOKEN_PROXY_NET_SAVINGS_NOTE,
			...[proxyNetSavings(), proxyNetLoss(), proxyNetUnmeasured()].flatMap((net) =>
				everyString(describeProxyNetSavings(net))
			),
			TOKEN_PROXY_RECOVERY_HEADING,
			TOKEN_PROXY_TREND_NOTE,
			...everyString(
				describeProxyTrend([
					{
						date: '2026-11-12',
						requests: 3,
						compressRequests: 2,
						originalTokens: 0,
						sentTokens: 0,
						blocksShortened: 0,
					},
				])
			),
		];
	};

	it('never prints a value that is not a number or a word', () => {
		for (const text of all()) {
			expect(text).not.toMatch(/NaN|undefined|Infinity|\[object|null/);
		}
	});

	it('uses no em dash or en dash', () => {
		for (const text of all()) expect(text).not.toMatch(DASHES);
	});

	it('says no quality result exists, and puts dollars in the net savings only', () => {
		expect(TOKEN_PROXY_RESULTS_NOT_EVALUATED_NOTE).toContain('not evaluated');
		expect(TOKEN_PROXY_RESULTS_NOT_EVALUATED_NOTE).toContain('quality');
		const net = new Set(
			[proxyNetSavings(), proxyNetLoss()].flatMap((entry) =>
				describeProxyNetSavings(entry).map((line) => line.text)
			)
		);
		for (const text of all()) {
			if (net.has(text)) continue;
			expect(text).not.toMatch(/\$\s?\d/);
		}
		// The estimates are said not to be taken from the provider's own counts.
		expect(TOKEN_PROXY_PROVIDER_USAGE_NOTE).toContain('The estimates above are not subtracted');
		expect(TOKEN_PROXY_PROVIDER_STORED_SUMS_NOTE).toContain(
			'The estimates above are not subtracted'
		);
	});
});

import { describe, it, expect } from 'vitest';
import {
	CodexTokenSpeedTracker,
	StreamCallTimer,
	TOKEN_SPEED_MAX_CALL_MS,
	TOKEN_SPEED_PEAK_MIN_BUCKET_MS,
	TokenSpeedBucketer,
	computeClaudeTokenSpeed,
	createClaudeSpeedSampler,
	emptyTokenSpeedSummary,
	extractClaudeSpeedSamples,
	localHourStart,
	summarizeTokenSpeed,
	tokenGranularityFor,
	tokenHourPeaks,
	tokenSliceEnd,
	tokenSliceStart,
	tokenSliceStarts,
	type TokenSpeedBucket,
	type TokenSpeedSample,
	type TokenSpeedSummaryOptions,
} from '../../shared/tokenSpeed';

/** A fixed local time, so hour bucketing is independent of the test machine's zone. */
const BASE = new Date(2026, 9, 15, 10, 0, 0, 0).getTime();
const at = (secondsAfterBase: number) => new Date(BASE + secondsAfterBase * 1000).toISOString();

function userLine(seconds: number): string {
	return JSON.stringify({
		type: 'user',
		timestamp: at(seconds),
		message: { role: 'user', content: 'go' },
	});
}

function assistantLine(
	seconds: number,
	opts: {
		id: string;
		requestId?: string;
		model?: string;
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	}
): string {
	return JSON.stringify({
		type: 'assistant',
		timestamp: at(seconds),
		requestId: opts.requestId ?? `req_${opts.id}`,
		message: {
			id: opts.id,
			model: opts.model ?? 'claude-opus-5-5',
			usage: {
				input_tokens: opts.input ?? 10,
				output_tokens: opts.output ?? 100,
				cache_read_input_tokens: opts.cacheRead ?? 0,
				cache_creation_input_tokens: opts.cacheWrite ?? 0,
			},
		},
	});
}

const OPTIONS: TokenSpeedSummaryOptions = {
	agentLabel: (agent) => `label:${agent}`,
	modelKey: (model) => model || 'unknown',
	modelLabel: (key) => key,
	nowMs: BASE + 3_600_000,
};

function bucket(overrides: Partial<TokenSpeedBucket>): TokenSpeedBucket {
	return {
		startMs: BASE,
		model: 'claude-opus-5-5',
		calls: 1,
		inputTokens: 0,
		outputTokens: 0,
		durationMs: 1000,
		...overrides,
	};
}

describe('extractClaudeSpeedSamples', () => {
	it('times a response from the line that sent its request to its last block', () => {
		const content = [
			userLine(0),
			assistantLine(4, { id: 'm1', output: 50, input: 5, cacheRead: 1000, cacheWrite: 20 }),
			assistantLine(10, { id: 'm1', output: 50, input: 5, cacheRead: 1000, cacheWrite: 20 }),
		].join('\n');

		expect(extractClaudeSpeedSamples(content)).toEqual([
			{
				endMs: BASE + 10_000,
				durationMs: 10_000,
				model: 'claude-opus-5-5',
				// Every prompt token the call processed: fresh + cache write + cache read.
				inputTokens: 1025,
				outputTokens: 50,
			},
		]);
	});

	it('counts a response repeated across content blocks once, keeping the largest output', () => {
		const content = [
			userLine(0),
			assistantLine(2, { id: 'm1', output: 10 }),
			assistantLine(3, { id: 'm1', output: 80 }),
			assistantLine(5, { id: 'm1', output: 80 }),
		].join('\n');

		const samples = extractClaudeSpeedSamples(content);
		expect(samples).toHaveLength(1);
		expect(samples[0].outputTokens).toBe(80);
		expect(samples[0].durationMs).toBe(5000);
	});

	it('starts each follow-up call at the tool result before it', () => {
		const content = [
			userLine(0),
			assistantLine(3, { id: 'm1' }),
			userLine(20), // tool result after a 17s tool run
			assistantLine(26, { id: 'm2' }),
		].join('\n');

		expect(extractClaudeSpeedSamples(content).map((s) => s.durationMs)).toEqual([3000, 6000]);
	});

	it('ignores progress and system lines when deciding when a request was sent', () => {
		const progress = JSON.stringify({
			type: 'progress',
			timestamp: at(9),
			data: { message: { type: 'user', message: { content: 'nested' } } },
		});
		const system = JSON.stringify({ type: 'system', timestamp: at(9), content: 'x' });
		const content = [userLine(0), progress, system, assistantLine(10, { id: 'm1' })].join('\n');

		expect(extractClaudeSpeedSamples(content)[0].durationMs).toBe(10_000);
	});

	it('skips a response with no line before it and synthetic responses', () => {
		const content = [
			assistantLine(1, { id: 'orphan' }),
			userLine(2),
			assistantLine(4, { id: 'syn', model: '<synthetic>' }),
		].join('\n');

		expect(extractClaudeSpeedSamples(content)).toEqual([]);
	});

	it('tolerates malformed lines', () => {
		const content = [userLine(0), '{"usage": not json', assistantLine(2, { id: 'm1' })].join('\n');
		expect(extractClaudeSpeedSamples(content)).toHaveLength(1);
	});
});

describe('createClaudeSpeedSampler', () => {
	it('times a transcript fed line by line the same as the whole transcript', () => {
		const lines = [
			userLine(0),
			assistantLine(4, { id: 'm1', output: 50, input: 5 }),
			assistantLine(10, { id: 'm1', output: 60, input: 5 }),
			userLine(20),
			assistantLine(26, { id: 'm2', output: 30, input: 5 }),
		];
		const samples: TokenSpeedSample[] = [];
		const sampler = createClaudeSpeedSampler((sample) => samples.push(sample));
		for (const transcriptLine of lines) sampler.addLine(transcriptLine);
		// The last response is still open until the transcript ends.
		expect(samples).toHaveLength(1);
		sampler.finish();
		expect(samples).toEqual(extractClaudeSpeedSamples(lines.join('\n')));
		expect(samples).toHaveLength(2);
	});
});

describe('computeClaudeTokenSpeed', () => {
	it('times each transcript on its own, so a subagent call is not timed from the parent', () => {
		const parent = [userLine(0), assistantLine(5, { id: 'p1', output: 100 })].join('\n');
		// The subagent's first line comes long after the parent's last one; joined
		// into one document it would time the subagent's first call from t=5.
		const subagent = [userLine(600), assistantLine(610, { id: 's1', output: 200 })].join('\n');

		const [b] = computeClaudeTokenSpeed([parent, subagent]);
		expect(b.calls).toBe(2);
		expect(b.durationMs).toBe(15_000);
		expect(b.outputTokens).toBe(300);
	});
});

describe('TokenSpeedBucketer', () => {
	it('buckets calls by local hour and model, dropping untimeable calls', () => {
		const bucketer = new TokenSpeedBucketer();
		const base = { model: 'm', inputTokens: 10, outputTokens: 10 };
		bucketer.add({ ...base, endMs: BASE + 60_000, durationMs: 2000 });
		bucketer.add({ ...base, endMs: BASE + 120_000, durationMs: 3000 });
		bucketer.add({ ...base, endMs: BASE + 3_700_000, durationMs: 2000 });
		bucketer.add({ ...base, model: 'other', endMs: BASE + 60_000, durationMs: 2000 });
		// Too short to time, too long to be one call, and empty.
		bucketer.add({ ...base, endMs: BASE, durationMs: 500 });
		bucketer.add({ ...base, endMs: BASE, durationMs: TOKEN_SPEED_MAX_CALL_MS + 1 });
		bucketer.add({ model: 'm', endMs: BASE, durationMs: 2000, inputTokens: 0, outputTokens: 0 });

		const result = bucketer.result();
		expect(result.map((b) => [b.startMs - BASE, b.model, b.calls, b.durationMs])).toEqual([
			[0, 'm', 2, 5000],
			[0, 'other', 1, 2000],
			[3_600_000, 'm', 1, 2000],
		]);
	});
});

describe('CodexTokenSpeedTracker', () => {
	const line = (seconds: number, type: string, payload?: unknown) => ({
		timestamp: at(seconds),
		type,
		payload,
	});

	it('times a response from the user message to its token_usage_record', () => {
		const t = new CodexTokenSpeedTracker();
		t.observe(line(0, 'response_item', { type: 'message', role: 'user' }), 'gpt-6');
		t.observe(
			line(8, 'token_usage_record', {
				usage: { input_tokens: 4000, output_tokens: 60, reasoning_output_tokens: 20 },
			}),
			'gpt-6'
		);
		// The token_count that follows the tools describes the same response.
		t.observe(
			line(9, 'event_msg', {
				type: 'token_count',
				info: { last_token_usage: { input_tokens: 4000, output_tokens: 60 } },
			}),
			'gpt-6'
		);
		// The next request goes out after that token_count.
		t.observe(
			line(13, 'token_usage_record', { usage: { input_tokens: 5000, output_tokens: 40 } }),
			'gpt-6'
		);

		const [b] = t.result();
		expect(b.model).toBe('gpt-6');
		expect(b.calls).toBe(2);
		expect(b.durationMs).toBe(8000 + 4000);
		expect(b.inputTokens).toBe(9000);
		// Reasoning is a subset of output_tokens, so it is not added again.
		expect(b.outputTokens).toBe(100);
	});

	it('ends a call at token_count when the rollout predates token_usage_record', () => {
		const t = new CodexTokenSpeedTracker();
		t.observe(line(0, 'response_item', { type: 'message', role: 'user' }), 'gpt-5');
		t.observe(
			line(5, 'event_msg', {
				type: 'token_count',
				info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } },
			}),
			'gpt-5'
		);

		const [b] = t.result();
		expect(b.calls).toBe(1);
		expect(b.durationMs).toBe(5000);
	});

	it('ignores usage with no known request start', () => {
		const t = new CodexTokenSpeedTracker();
		t.observe(line(5, 'token_usage_record', { usage: { output_tokens: 50 } }), 'gpt-5');
		t.observe(null, 'gpt-5');
		t.observe({ type: 'event_msg' }, 'gpt-5');
		expect(t.result()).toEqual([]);
	});
});

describe('summarizeTokenSpeed', () => {
	it('computes token-weighted averages', () => {
		const summary = summarizeTokenSpeed(
			[
				{
					agentType: 'claude-code',
					buckets: [
						bucket({ calls: 1, inputTokens: 1000, outputTokens: 100, durationMs: 1000 }),
						bucket({
							startMs: BASE + 3_600_000,
							calls: 1,
							inputTokens: 0,
							outputTokens: 900,
							durationMs: 9000,
						}),
					],
				},
			],
			OPTIONS
		);

		// 1,000 output over 10s, not the mean of 100 and 100 tok/s.
		expect(summary.overall.avgOutputTps).toBeCloseTo(100);
		expect(summary.overall.avgInputTps).toBeCloseTo(100);
		expect(summary.overall.avgTotalTps).toBeCloseTo(200);
		expect(summary.overall.calls).toBe(2);
	});

	it('reads peaks from model-hours merged across sessions, gated on call time', () => {
		const half = TOKEN_SPEED_PEAK_MIN_BUCKET_MS / 2;
		const summary = summarizeTokenSpeed(
			[
				// Two sessions share one model-hour; neither alone has enough call
				// time to set a peak, together they do.
				{
					agentType: 'claude-code',
					buckets: [bucket({ outputTokens: 30_000, inputTokens: 60_000, durationMs: half })],
				},
				{
					agentType: 'claude-code',
					buckets: [bucket({ outputTokens: 30_000, inputTokens: 60_000, durationMs: half })],
				},
				// A faster hour that is too short to trust.
				{
					agentType: 'claude-code',
					buckets: [
						bucket({ startMs: BASE + 3_600_000, outputTokens: 50_000, durationMs: 10_000 }),
					],
				},
			],
			OPTIONS
		);

		const secs = TOKEN_SPEED_PEAK_MIN_BUCKET_MS / 1000;
		expect(summary.overall.peakOutputTps).toBeCloseTo(60_000 / secs);
		expect(summary.overall.peakInputTps).toBeCloseTo(120_000 / secs);
		expect(summary.overall.peakTotalTps).toBeCloseTo(180_000 / secs);
		expect(summary.overall.peakOutputAtMs).toBe(BASE);
		expect(summary.overall.peakOutputModel).toBe('claude-opus-5-5');
	});

	it('reports no peak when no hour has enough call time', () => {
		const summary = summarizeTokenSpeed(
			[{ agentType: 'codex', buckets: [bucket({ outputTokens: 100, durationMs: 2000 })] }],
			OPTIONS
		);
		expect(summary.overall.peakOutputTps).toBe(0);
		expect(summary.overall.peakOutputAtMs).toBeUndefined();
		expect(summary.overall.avgOutputTps).toBeCloseTo(50);
	});

	it('groups by provider and model, labeling each, busiest first', () => {
		const summary = summarizeTokenSpeed(
			[
				{
					agentType: 'claude-code',
					buckets: [bucket({ model: 'opus', outputTokens: 500 })],
				},
				{
					agentType: 'codex',
					buckets: [
						bucket({ model: 'gpt', outputTokens: 900 }),
						bucket({ model: '', outputTokens: 10 }),
					],
				},
			],
			OPTIONS
		);

		expect(summary.byAgent.map((g) => [g.key, g.label, g.outputTokens])).toEqual([
			['codex', 'label:codex', 910],
			['claude-code', 'label:claude-code', 500],
		]);
		expect(summary.byModel.map((g) => g.key)).toEqual(['gpt', 'opus', 'unknown']);
		expect(summary.measuredAgents).toEqual(['claude-code', 'codex']);
	});

	it('splits by local hour of day and finds the busiest fleet hour', () => {
		const summary = summarizeTokenSpeed(
			[
				{
					agentType: 'claude-code',
					buckets: [bucket({ inputTokens: 3600, outputTokens: 7200 })],
				},
				{
					agentType: 'codex',
					buckets: [
						bucket({ model: 'gpt', inputTokens: 3600, outputTokens: 0 }),
						bucket({ model: 'gpt', startMs: BASE + 3_600_000, outputTokens: 100 }),
					],
				},
			],
			OPTIONS
		);

		expect(summary.byHourOfDay).toHaveLength(24);
		expect(summary.byHourOfDay[10].calls).toBe(2);
		expect(summary.byHourOfDay[11].calls).toBe(1);
		expect(summary.busiestHour).toEqual({
			startMs: BASE,
			inputTps: 2,
			outputTps: 2,
			totalTps: 4,
		});
	});

	it('picks the best throughput hour by output, not by total tokens', () => {
		const summary = summarizeTokenSpeed(
			[
				{
					agentType: 'claude-code',
					buckets: [
						bucket({ inputTokens: 9_000_000, outputTokens: 3_600 }),
						bucket({ startMs: BASE + 3_600_000, inputTokens: 0, outputTokens: 180_000 }),
					],
				},
				{
					agentType: 'codex',
					buckets: [
						bucket({ startMs: BASE + 3_600_000, inputTokens: 0, outputTokens: 180_000 }),
						// Outside the window, so only the all-time record may see it.
						bucket({ startMs: BASE - 72 * 3_600_000, outputTokens: 7_200_000 }),
					],
				},
			],
			{ ...OPTIONS, sinceMs: BASE - 3_600_000 }
		);

		expect(summary.busiestHour?.startMs).toBe(BASE);
		expect(summary.throughput.bestHour).toEqual({
			startMs: BASE + 3_600_000,
			outputTokens: 360_000,
			outputTps: 100,
			level: 'Solo',
		});
		expect(summary.allTimeThroughput.bestHour).toMatchObject({
			startMs: BASE - 72 * 3_600_000,
			outputTps: 2_000,
			level: 'Chamber Orchestra',
		});
	});

	it("leaves hours before Maestro's first use out of the all-time record", () => {
		const buckets = [
			bucket({ startMs: BASE - 3_600_000, outputTokens: 7_200_000 }),
			bucket({ outputTokens: 3_600 }),
		];
		const summary = summarizeTokenSpeed([{ agentType: 'claude-code', buckets }], {
			...OPTIONS,
			// Mid-hour: the hour that holds the first use counts.
			recordSinceMs: BASE + 60_000,
		});

		expect(summary.allTimeThroughput.bestHour).toMatchObject({
			startMs: BASE,
			outputTokens: 3_600,
		});
	});

	it('keeps only buckets inside the window and aligns timelines by slice', () => {
		const day = 24 * 3_600_000;
		const summary = summarizeTokenSpeed(
			[
				{
					agentType: 'claude-code',
					buckets: [
						bucket({ startMs: BASE - 10 * day, outputTokens: 1 }),
						bucket({ startMs: BASE - day, outputTokens: 100 }),
						bucket({ startMs: BASE, outputTokens: 200 }),
					],
				},
			],
			{ ...OPTIONS, sinceMs: BASE - 3 * day, untilMs: BASE + day }
		);

		expect(summary.granularity).toBe('day');
		// Dense over the window: idle days are explicit empty points, so the axis
		// keeps every day from the window's start through its end.
		expect(summary.timeline.map((p) => p.outputTokens)).toEqual([0, 0, 100, 200, 0]);
		expect(summary.timeline.map((p) => p.calls)).toEqual([0, 0, 1, 1, 0]);
		// Per-group timelines stay sparse but sit on the same slice starts.
		const starts = new Set(summary.timeline.map((p) => p.startMs));
		for (const point of summary.timelineByAgent['claude-code']) {
			expect(starts.has(point.startMs)).toBe(true);
		}
		expect(summary.timelineByModel['claude-opus-5-5']).toHaveLength(2);
	});

	it('uses the granularity and window start the caller passes', () => {
		const day = 24 * 3_600_000;
		const summary = summarizeTokenSpeed(
			[{ agentType: 'claude-code', buckets: [bucket({ startMs: BASE, outputTokens: 10 })] }],
			{ ...OPTIONS, granularity: 'week', windowStartMs: BASE - 20 * day, nowMs: BASE + day }
		);
		expect(summary.granularity).toBe('week');
		// Three or four Monday-started weeks cover 21 days, each a slice.
		expect(summary.timeline.length).toBeGreaterThanOrEqual(3);
		for (const point of summary.timeline) {
			expect(new Date(point.startMs).getDay()).toBe(1);
		}
	});

	it('returns an empty summary for no data', () => {
		expect(summarizeTokenSpeed([], OPTIONS)).toEqual({
			...emptyTokenSpeedSummary(),
			granularity: 'hour',
		});
	});
});

describe('granularity helpers', () => {
	it('chooses a readable slice size for the span', () => {
		const day = 24 * 3_600_000;
		expect(tokenGranularityFor(day)).toBe('hour');
		expect(tokenGranularityFor(7 * day)).toBe('day');
		expect(tokenGranularityFor(30 * day)).toBe('day');
		expect(tokenGranularityFor(90 * day)).toBe('day');
		expect(tokenGranularityFor(365 * day)).toBe('week');
		expect(tokenGranularityFor(800 * day)).toBe('month');
	});

	it('ends a slice where the next one starts, by the calendar', () => {
		const jan31 = new Date(2026, 0, 31).getTime();
		expect(new Date(tokenSliceEnd(jan31, 'day')).getDate()).toBe(1);
		const jan1 = new Date(2026, 0, 1).getTime();
		expect(tokenSliceEnd(jan1, 'month')).toBe(new Date(2026, 1, 1).getTime());
		const monday = new Date(2026, 9, 12).getTime();
		expect(tokenSliceEnd(monday, 'week')).toBe(new Date(2026, 9, 19).getTime());
		const hour = new Date(2026, 9, 12, 13).getTime();
		expect(tokenSliceEnd(hour, 'hour')).toBe(new Date(2026, 9, 12, 14).getTime());
	});

	it('lists every slice start across a window, idle slices included', () => {
		const from = new Date(2026, 9, 12, 15).getTime();
		const to = new Date(2026, 9, 15, 9).getTime();
		expect(tokenSliceStarts(from, to, 'day')).toEqual([
			new Date(2026, 9, 12).getTime(),
			new Date(2026, 9, 13).getTime(),
			new Date(2026, 9, 14).getTime(),
			new Date(2026, 9, 15).getTime(),
		]);
		expect(tokenSliceStarts(to, from, 'day')).toEqual([]);
		expect(tokenSliceStarts(NaN, to, 'day')).toEqual([]);
	});

	it('starts weeks on Monday and months on the 1st, in local time', () => {
		const wed = new Date(2026, 9, 14, 15, 30).getTime();
		expect(tokenSliceStart(wed, 'hour')).toBe(localHourStart(wed));
		expect(new Date(tokenSliceStart(wed, 'day')).getHours()).toBe(0);
		expect(new Date(tokenSliceStart(wed, 'week')).getDay()).toBe(1);
		expect(new Date(tokenSliceStart(wed, 'month')).getDate()).toBe(1);
	});
});

describe('StreamCallTimer', () => {
	const T0 = new Date(2026, 10, 15, 10, 0, 0).getTime();
	const end = (inputTokens: number, outputTokens: number, extra: Record<string, unknown> = {}) =>
		({ kind: 'end', inputTokens, outputTokens, ...extra }) as const;

	it('times a call from the latest start to its end, wait for the first token included', () => {
		const t = new StreamCallTimer();
		expect(t.signal({ kind: 'start' }, T0)).toEqual([]);
		expect(t.signal(end(1000, 200, { model: 'm' }), T0 + 4_000)).toEqual([
			{ endMs: T0 + 4_000, durationMs: 4_000, model: 'm', inputTokens: 1000, outputTokens: 200 },
		]);
	});

	it('times back-to-back calls from the previous end when no new start arrives', () => {
		const t = new StreamCallTimer();
		t.signal({ kind: 'start' }, T0);
		t.signal(end(10, 10), T0 + 2_000);
		const [second] = t.signal(end(20, 20), T0 + 5_000);
		expect(second.durationMs).toBe(3_000);
	});

	it('folds a keyed end repeated per content block into one call, keeping the largest output', () => {
		const t = new StreamCallTimer();
		t.signal({ kind: 'start' }, T0);
		expect(t.signal(end(500, 40, { key: 'msg_1' }), T0 + 2_000)).toEqual([]);
		expect(t.signal(end(500, 90, { key: 'msg_1' }), T0 + 3_000)).toEqual([]);
		// The next start closes the open call at its LAST end.
		const [call] = t.signal({ kind: 'start' }, T0 + 8_000);
		expect(call).toMatchObject({ durationMs: 3_000, inputTokens: 500, outputTokens: 90 });
	});

	it('closes an open keyed call when the process exits', () => {
		const t = new StreamCallTimer();
		t.signal({ kind: 'start' }, T0);
		t.signal(end(100, 50, { key: 'k' }), T0 + 2_500);
		expect(t.finish()).toHaveLength(1);
		expect(t.finish()).toEqual([]);
	});

	it('drops a call it was told to discard, and times nothing until the next start', () => {
		const t = new StreamCallTimer();
		t.signal({ kind: 'start' }, T0);
		t.signal({ kind: 'discard' }, T0 + 1_000);
		expect(t.signal(end(100, 100), T0 + 30_000)).toEqual([]);
		t.signal({ kind: 'start' }, T0 + 31_000);
		expect(t.signal(end(100, 100), T0 + 33_000)).toHaveLength(1);
	});

	it('times nothing before the first start, and drops calls too short to time', () => {
		const t = new StreamCallTimer();
		expect(t.signal(end(100, 100), T0)).toEqual([]);
		t.signal({ kind: 'start' }, T0 + 1_000);
		expect(t.signal(end(100, 100), T0 + 1_200)).toEqual([]);
	});

	it('labels a call with no model with the fallback model', () => {
		const t = new StreamCallTimer('fallback-model');
		t.signal({ kind: 'start' }, T0);
		expect(t.signal(end(1, 1), T0 + 2_000)[0].model).toBe('fallback-model');
	});
});

describe('tokenHourPeaks', () => {
	const HOUR = 60 * 60 * 1000;
	const hour = (startMs: number, inputTokens: number, outputTokens: number): TokenSpeedBucket => ({
		startMs,
		model: 'm',
		calls: 1,
		inputTokens,
		outputTokens,
		durationMs: 1_000,
	});

	it('adds every agent in an hour and takes each record from its own hour', () => {
		expect(
			tokenHourPeaks([
				{ agentType: 'claude-code', buckets: [hour(BASE, 10, 300), hour(BASE + HOUR, 9_000, 50)] },
				{ agentType: 'codex', buckets: [hour(BASE, 0, 200)] },
			])
		).toEqual({ maxOutputTokensPerHour: 500, maxTokensPerHour: 9_050 });
	});

	it('leaves out hours before the start, keeping the hour that holds it', () => {
		const sources = [
			{ agentType: 'codex', buckets: [hour(BASE - HOUR, 0, 900), hour(BASE, 0, 100)] },
		];
		expect(tokenHourPeaks(sources, BASE + 5 * 60_000).maxOutputTokensPerHour).toBe(100);
	});
});

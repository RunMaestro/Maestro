import { describe, it, expect } from 'vitest';
import {
	LEADERBOARD_MAX_PROVIDERS,
	LEADERBOARD_TOKEN_ACCOUNTING_VERSION,
	LEADERBOARD_WEEK_MS,
	leaderboardActivityWeeks,
	leaderboardPeaks,
	leaderboardTokenUsage,
	type AgentTypeTokenTotals,
} from '../../shared/leaderboardActivity';
import { toActivityCounts } from '../../shared/activityCounters';

const row = (agentType: string, inputTokens: number, costUsd = 0): AgentTypeTokenTotals => ({
	agentType,
	inputTokens,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheCreationTokens: 0,
	costUsd,
	pricedTurns: 1,
});

describe('leaderboardTokenUsage', () => {
	it('sums providers and lists them most tokens first', () => {
		const usage = leaderboardTokenUsage(
			[row('codex', 0), row('claude-code', 0)],
			[row('codex', 10, 0.1), row('claude-code', 30, 0.2)]
		);
		expect(usage).toMatchObject({ inputTokens: 40, costUsd: 0.3, pricedTurns: 2 });
		expect(usage?.byProvider?.map((p) => p.agentType)).toEqual(['claude-code', 'codex']);
	});

	it('counts Claude and Codex from transcripts only, and keeps their recorded turn count', () => {
		// The recorded rows hold a resumed conversation's running total many times over.
		const usage = leaderboardTokenUsage(
			[
				{ ...row('codex', 9_000_000, 500), pricedTurns: 7 },
				{ ...row('claude-code', 5_000_000, 900), pricedTurns: 3 },
				row('opencode', 20, 0.5),
			],
			[row('codex', 100, 1)]
		);

		expect(usage).toMatchObject({ inputTokens: 120, costUsd: 1.5, pricedTurns: 8 });
		expect(usage?.byProvider?.map((p) => p.agentType)).toEqual(['codex', 'opencode']);
	});

	it('takes cache reads out of recorded input, but not out of transcript input', () => {
		const usage = leaderboardTokenUsage(
			[{ ...row('grok', 1_000), cacheReadTokens: 900 }],
			// Already fresh input: the ledger split it when it read the transcript.
			[{ ...row('codex', 100), cacheReadTokens: 5_000 }]
		);

		expect(usage).toMatchObject({ inputTokens: 200, cacheReadTokens: 5_900 });
		expect(usage?.byProvider).toEqual([
			expect.objectContaining({ agentType: 'codex', inputTokens: 100, cacheReadTokens: 5_000 }),
			expect.objectContaining({ agentType: 'grok', inputTokens: 100, cacheReadTokens: 900 }),
		]);
	});

	it('never sends a negative input, which would make the site drop the group', () => {
		const usage = leaderboardTokenUsage([{ ...row('grok', 10), cacheReadTokens: 50 }], []);
		expect(usage).toMatchObject({ inputTokens: 0, cacheReadTokens: 50 });
	});

	it('names its accounting version so the site can replace older counts', () => {
		expect(leaderboardTokenUsage([], [row('codex', 10)])?.accountingVersion).toBe(
			LEADERBOARD_TOKEN_ACCOUNTING_VERSION
		);
	});

	it('returns null when nothing was recorded', () => {
		expect(leaderboardTokenUsage([], [])).toBeNull();
		expect(leaderboardTokenUsage([], [row('claude-code', 0)])).toBeNull();
	});

	it('drops a provider row with a bad figure or id instead of sending it half wrong', () => {
		const usage = leaderboardTokenUsage(
			[row('Bad Agent!', 50), { ...row('opencode', 5), costUsd: -1 }],
			[row('claude-code', 30), row('codex', Number.NaN)]
		);
		expect(usage?.inputTokens).toBe(30);
		expect(usage?.byProvider?.map((p) => p.agentType)).toEqual(['claude-code']);
	});

	it('caps the provider list', () => {
		const rows = Array.from({ length: LEADERBOARD_MAX_PROVIDERS + 5 }, (_, i) =>
			row(`p${i}`, i + 1)
		);
		expect(leaderboardTokenUsage(rows, [])?.byProvider).toHaveLength(LEADERBOARD_MAX_PROVIDERS);
	});

	it('sends integer counts, since the site drops the group on a fraction', () => {
		const usage = leaderboardTokenUsage(
			[{ ...row('opencode', 10.6, 0.25), cacheReadTokens: 2.4, pricedTurns: 1.5 }],
			[]
		);
		expect(usage).toMatchObject({
			inputTokens: 11,
			cacheReadTokens: 2,
			pricedTurns: 2,
			costUsd: 0.25,
		});
		expect(usage?.byProvider?.[0]).toMatchObject({ inputTokens: 11, cacheReadTokens: 2 });
	});
});

describe('leaderboardActivityWeeks', () => {
	const HOUR = 60 * 60 * 1000;
	const WEEK = LEADERBOARD_WEEK_MS;
	const week = (busyMs: number, agentBusyMs: number, peakConcurrentAgents: number) => ({
		week: '2026-W44',
		busyMs,
		agentBusyMs,
		peakConcurrentAgents,
	});

	it('passes a valid week through unchanged', () => {
		expect(leaderboardActivityWeeks([week(HOUR, 3 * HOUR, 3)])).toEqual([week(HOUR, 3 * HOUR, 3)]);
	});

	it('clamps the autumn DST week (169 h) to the one-week cap', () => {
		expect(leaderboardActivityWeeks([week(WEEK + HOUR, WEEK + HOUR, 1)])).toEqual([
			week(WEEK, WEEK, 1),
		]);
		expect(leaderboardActivityWeeks([week(WEEK + HOUR, 2 * WEEK + 2 * HOUR, 2)])).toEqual([
			week(WEEK, 2 * WEEK, 2),
		]);
	});

	it('rounds fractional ms and keeps agent time at least the busy time', () => {
		expect(leaderboardActivityWeeks([week(1000.6, 1000.4, 1)])).toEqual([week(1001, 1001, 1)]);
	});

	it('leaves out a week the site would reject, keeping the rest', () => {
		expect(
			leaderboardActivityWeeks([
				week(0.4, 0.4, 1),
				week(HOUR, HOUR, 0),
				week(Number.NaN, HOUR, 1),
				week(HOUR, 2 * HOUR, 2),
			])
		).toEqual([week(HOUR, 2 * HOUR, 2)]);
	});
});

describe('leaderboardPeaks', () => {
	const noTokens = { maxOutputTokensPerHour: 0, maxTokensPerHour: 0 };
	const noDelegation = { maxDelegatedMsPerDay: 0, maxDelegationsPerDay: 0 };

	it('sends whole numbers and every stored high-water mark', () => {
		expect(
			leaderboardPeaks(
				{ maxOutputTokensPerHour: 10.6, maxTokensPerHour: 99.2 },
				{ maxDelegatedMsPerDay: 5_000, maxDelegationsPerDay: 3 },
				{ maxSimultaneousQueries: 7 }
			)
		).toEqual({
			maxOutputTokensPerHour: 11,
			maxTokensPerHour: 99,
			maxDelegatedMsPerDay: 5_000,
			maxDelegationsPerDay: 3,
			maxAgents: 0,
			maxDefinedAgents: 0,
			maxSimultaneousAutoRuns: 0,
			maxSimultaneousQueries: 7,
			maxQueueDepth: 0,
		});
	});

	it('reads a bad figure as zero, keeping the rest', () => {
		expect(
			leaderboardPeaks({ maxOutputTokensPerHour: Number.NaN, maxTokensPerHour: 50 }, noDelegation, {
				maxQueueDepth: -4,
			})
		).toMatchObject({ maxOutputTokensPerHour: 0, maxTokensPerHour: 50, maxQueueDepth: 0 });
	});

	it('returns null when no record was ever set', () => {
		expect(leaderboardPeaks(noTokens, noDelegation, undefined)).toBeNull();
	});
});

describe('toActivityCounts', () => {
	it('fills every counter, ignoring unknown names and invalid counts', () => {
		expect(
			toActivityCounts([
				{ counter: 'consults', count: 3 },
				{ counter: 'cueRuns', count: -2 },
				{ counter: 'retired', count: 9 },
			])
		).toEqual({ consults: 3, dispatches: 0, groupChatRounds: 0, cueRuns: 0 });
	});
});

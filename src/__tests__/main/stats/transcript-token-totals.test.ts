/**
 * The stored transcript token totals: read by a leaderboard submission, which
 * may ask for a new count but never waits on one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockDb = {
	isReady: vi.fn(() => true),
	getTranscriptTokenTotals: vi.fn(),
	setTranscriptTokenTotals: vi.fn(),
};
vi.mock('../../../main/stats/singleton', () => ({ getStatsDB: () => mockDb }));

vi.mock('../../../main/stores/getters', () => ({
	getClaudeSessionOriginsStore: () => ({
		get: () => ({ '/a': { 'AAAA-1': 'user' }, '/b': { 'bbbb-2': { origin: 'auto' } } }),
	}),
	getAgentSessionOriginsStore: () => ({
		get: () => ({ codex: { '/a': { 'cccc-3': { sessionName: 'Named' } } } }),
	}),
}));

const mockGetConversationTokens = vi.fn();
vi.mock('../../../main/stats/lifetime-usage/lifetime-usage-service', () => ({
	getConversationTokens: (...args: unknown[]) => mockGetConversationTokens(...args),
}));
vi.mock('../../../main/stats/token-usage/token-usage-accessor', () => ({}));

const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import { readTranscriptTokenTotals } from '../../../main/stats/transcript-token-totals';

const HOUR = 60 * 60 * 1000;
const T0 = new Date(2026, 11, 27, 9).getTime();
const statsOn = { get: () => undefined };
const statsOff = { get: (key: string) => (key === 'statsCollectionEnabled' ? false : undefined) };
const providers = [
	{
		agentType: 'claude-code',
		inputTokens: 1,
		outputTokens: 2,
		cacheReadTokens: 3,
		cacheCreationTokens: 4,
		costUsd: 5,
	},
];

beforeEach(() => {
	vi.clearAllMocks();
	mockGetConversationTokens.mockResolvedValue(providers);
});

describe('readTranscriptTokenTotals', () => {
	it('returns the stored totals without a count while the last one is fresh', () => {
		mockDb.getTranscriptTokenTotals.mockReturnValue({ countedAt: T0 - HOUR, providers });
		expect(readTranscriptTokenTotals(statsOn, T0)).toEqual(providers);
		expect(mockGetConversationTokens).not.toHaveBeenCalled();
	});

	it('does not count for a user who turned stats off', () => {
		mockDb.getTranscriptTokenTotals.mockReturnValue(null);
		expect(readTranscriptTokenTotals(statsOff, T0)).toBeNull();
		expect(mockGetConversationTokens).not.toHaveBeenCalled();
	});

	it('answers null at once, then stores one count of the conversations Maestro ran', async () => {
		mockDb.getTranscriptTokenTotals.mockReturnValue(null);

		expect(readTranscriptTokenTotals(statsOn, T0)).toBeNull();
		expect(readTranscriptTokenTotals(statsOn, T0)).toBeNull();

		await vi.waitFor(() => expect(mockDb.setTranscriptTokenTotals).toHaveBeenCalled(), {
			interval: 5,
		});
		expect(mockGetConversationTokens).toHaveBeenCalledTimes(1);
		expect(mockGetConversationTokens).toHaveBeenCalledWith(new Set(['aaaa-1', 'bbbb-2', 'cccc-3']));
		expect(mockDb.setTranscriptTokenTotals).toHaveBeenCalledWith({
			countedAt: expect.any(Number),
			providers,
		});
	});

	it('keeps the stored totals and reports it when a count fails', async () => {
		mockDb.getTranscriptTokenTotals.mockReturnValue({ countedAt: T0 - 25 * HOUR, providers });
		mockGetConversationTokens.mockRejectedValue(new Error('scan failed'));

		expect(readTranscriptTokenTotals(statsOn, T0)).toEqual(providers);

		await vi.waitFor(() => expect(mockCaptureException).toHaveBeenCalled(), { interval: 5 });
		expect(mockDb.setTranscriptTokenTotals).not.toHaveBeenCalled();
	});
});

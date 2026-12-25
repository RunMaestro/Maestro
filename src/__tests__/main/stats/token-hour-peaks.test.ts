/**
 * The stored busiest token hour: raised by each scan of this computer, read by
 * a leaderboard submission, which may ask for a new scan but never waits on one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockDb = {
	isReady: vi.fn(() => true),
	getTokenSpeedSources: vi.fn((): unknown[] => []),
	getTokenHourPeaks: vi.fn(),
	raiseTokenHourPeaks: vi.fn(),
};
vi.mock('../../../main/stats/singleton', () => ({ getStatsDB: () => mockDb }));

const mockLoadFirstUsedMs = vi.fn();
vi.mock('../../../main/stats/lifetime-usage/first-used', () => ({
	loadFirstUsedMs: () => mockLoadFirstUsedMs(),
}));

const mockScan = vi.fn();
vi.mock('../../../main/stats/token-usage/token-usage-accessor', () => ({
	getTokenUsageAggregate: () => mockScan(),
}));

const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import { observeTokenHourPeaks, readTokenHourPeaks } from '../../../main/stats/token-hour-peaks';
import { emitTokenUsageObserved } from '../../../main/stats/token-usage/token-usage-events';
import type { SessionTokenBreakdown } from '../../../shared/tokenUsage';

const HOUR = 60 * 60 * 1000;
const T0 = new Date(2026, 11, 16, 9).getTime();
const statsOn = { get: () => undefined };
const statsOff = { get: (key: string) => (key === 'statsCollectionEnabled' ? false : undefined) };

const bucket = (startMs: number, outputTokens: number) => ({
	startMs,
	model: 'm',
	calls: 1,
	inputTokens: 0,
	outputTokens,
	durationMs: 1_000,
});
const breakdown = (...speed: ReturnType<typeof bucket>[]) =>
	({ agentType: 'claude-code', speed }) as unknown as SessionTokenBreakdown;

let stopObserving: () => void = () => {};

beforeEach(() => {
	vi.clearAllMocks();
	mockLoadFirstUsedMs.mockResolvedValue(undefined);
	mockScan.mockResolvedValue({});
});
afterEach(() => stopObserving());

describe('observeTokenHourPeaks', () => {
	it('raises the peak from transcript and stream-timed calls in the same hour', async () => {
		mockDb.getTokenSpeedSources.mockReturnValueOnce([
			{ agentType: 'pi', buckets: [bucket(T0, 30)] },
		]);
		stopObserving = observeTokenHourPeaks(statsOn);
		emitTokenUsageObserved([breakdown(bucket(T0, 100)), breakdown(bucket(T0, 20))], 'local');

		await vi.waitFor(() => expect(mockDb.raiseTokenHourPeaks).toHaveBeenCalled(), { interval: 5 });
		expect(mockDb.raiseTokenHourPeaks).toHaveBeenCalledWith({
			maxOutputTokensPerHour: 150,
			maxTokensPerHour: 150,
		});
	});

	it('leaves out hours from before Maestro was first used', async () => {
		mockLoadFirstUsedMs.mockResolvedValue(T0);
		stopObserving = observeTokenHourPeaks(statsOn);
		emitTokenUsageObserved([breakdown(bucket(T0 - HOUR, 900), bucket(T0, 100))], 'local');

		await vi.waitFor(() => expect(mockDb.raiseTokenHourPeaks).toHaveBeenCalled(), { interval: 5 });
		expect(mockDb.raiseTokenHourPeaks.mock.calls[0][0].maxOutputTokensPerHour).toBe(100);
	});

	it('ignores another computer and a user who turned stats off', () => {
		stopObserving = observeTokenHourPeaks(statsOn);
		emitTokenUsageObserved([breakdown(bucket(T0, 100))], 'remote');
		stopObserving();
		stopObserving = observeTokenHourPeaks(statsOff);
		emitTokenUsageObserved([breakdown(bucket(T0, 100))], 'local');

		expect(mockLoadFirstUsedMs).not.toHaveBeenCalled();
	});
});

describe('readTokenHourPeaks', () => {
	const stored = (observedAt: number) => ({
		maxOutputTokensPerHour: 5,
		maxTokensPerHour: 9,
		observedAt,
	});
	const peaks = { maxOutputTokensPerHour: 5, maxTokensPerHour: 9 };

	it('returns the stored peak without a scan while the last one is fresh', () => {
		mockDb.getTokenHourPeaks.mockReturnValue(stored(T0 - HOUR));
		expect(readTokenHourPeaks(statsOn, T0)).toEqual(peaks);
		expect(mockScan).not.toHaveBeenCalled();
	});

	it('does not scan for a user who turned stats off', () => {
		mockDb.getTokenHourPeaks.mockReturnValue(stored(0));
		expect(readTokenHourPeaks(statsOff, T0)).toEqual(peaks);
		expect(mockScan).not.toHaveBeenCalled();
	});

	it('starts one background scan when the last one is a day old, and answers at once', async () => {
		mockDb.getTokenHourPeaks.mockReturnValue(stored(T0 - 25 * HOUR));
		let finish: (value: unknown) => void = () => {};
		mockScan.mockReturnValue(new Promise((resolve) => (finish = resolve)));

		expect(readTokenHourPeaks(statsOn, T0)).toEqual(peaks);
		expect(readTokenHourPeaks(statsOn, T0)).toEqual(peaks);
		await vi.waitFor(() => expect(mockScan).toHaveBeenCalled(), { interval: 5 });
		expect(mockScan).toHaveBeenCalledTimes(1);
		finish({});
	});
});

/**
 * Tests for createPostResetResampler (shared by Codex and Claude reset stores).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createPostResetResampler,
	POST_RESET_RESAMPLE_DELAYS_MS,
} from '../../../renderer/stores/postResetResample';

describe('createPostResetResampler', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('stops an old chain when schedule() replaces it while sample() is pending', async () => {
		let peak = 100;
		let resolveFirstSample: () => void = () => undefined;
		const sample = vi
			.fn<() => Promise<void>>()
			.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						resolveFirstSample = resolve;
					})
			)
			.mockImplementation(async () => {
				peak = 10;
			});

		const resampler = createPostResetResampler({
			peakPercent: () => peak,
			sample,
			logContext: '[Test]',
		});

		// Chain 1 starts and fires attempt 0, which hangs inside sample().
		resampler.schedule('acct-1', 100);
		await vi.advanceTimersByTimeAsync(POST_RESET_RESAMPLE_DELAYS_MS[0]);
		expect(sample).toHaveBeenCalledTimes(1);

		// Replace Chain 1 with Chain 2 while Chain 1's sample() is still pending.
		resampler.schedule('acct-1', 100);

		// Resolve Chain 1's sample(); it must NOT schedule attempt 1 of Chain 1.
		resolveFirstSample();
		await Promise.resolve();
		await Promise.resolve();

		// Advance past Chain 2's first delay: only Chain 2's single sample runs,
		// dropping peak to 10 and stopping cleanly.
		await vi.advanceTimersByTimeAsync(POST_RESET_RESAMPLE_DELAYS_MS[0]);
		expect(sample).toHaveBeenCalledTimes(2);

		await vi.runAllTimersAsync();
		expect(sample).toHaveBeenCalledTimes(2);
	});

	it('stops an in-flight chain when cancelAll() is called while sample() is pending', async () => {
		let resolveSample: () => void = () => undefined;
		const sample = vi.fn<() => Promise<void>>().mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveSample = resolve;
				})
		);

		const resampler = createPostResetResampler({
			peakPercent: () => 100,
			sample,
			logContext: '[Test]',
		});

		resampler.schedule('acct-1', 100);
		await vi.advanceTimersByTimeAsync(POST_RESET_RESAMPLE_DELAYS_MS[0]);
		expect(sample).toHaveBeenCalledTimes(1);

		resampler.cancelAll();
		resolveSample();
		await Promise.resolve();
		await Promise.resolve();

		await vi.runAllTimersAsync();
		expect(sample).toHaveBeenCalledTimes(1);
	});

	it('preserves Codex single-attempt behavior when peakBefore is 0 or undefined', async () => {
		// Mirrors codexResetCreditsStore: peakPercent returns 0 or undefined -> one delayed sample.
		const sample = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
		const resampler = createPostResetResampler({
			peakPercent: () => 0,
			sample,
			logContext: '[CodexResetCredits]',
		});

		resampler.schedule('codex-home', 0);
		await vi.advanceTimersByTimeAsync(POST_RESET_RESAMPLE_DELAYS_MS[0]);
		expect(sample).toHaveBeenCalledTimes(1);

		await vi.runAllTimersAsync();
		expect(sample).toHaveBeenCalledTimes(1);
	});
});

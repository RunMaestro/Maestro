/**
 * createPostResetResampler - keep re-sampling a provider's usage after a limit
 * reset until the bars actually drop.
 *
 * Shared by the Codex reset-credit store and the Claude reset-grant store.
 * Both providers' usage endpoints keep reporting the pre-reset numbers for a
 * second or two after a reset lands, so the immediate re-sample main runs
 * after a redemption often still shows a full bar, which reads as the reset
 * having failed. This re-samples on a short backoff (the same path the panel's
 * Refresh button takes) and stops as soon as the account's peak usage falls
 * below what it was before the spend.
 */

import { logger } from '../utils/logger';

/**
 * Follow-up re-samples after a successful reset whose immediate sample still
 * shows the pre-reset usage. Each delay is measured from the previous attempt.
 */
export const POST_RESET_RESAMPLE_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export interface PostResetResamplerOptions {
	/** Highest percent across the account's windows right now, or undefined when unknown. */
	peakPercent: (accountKey: string) => number | undefined;
	/** Re-sample every account on main (the store's `sample()`). */
	sample: () => Promise<void>;
	/** Log context for a failed re-sample. */
	logContext: string;
}

export interface PostResetResampler {
	/** Read the account's current peak, to pass to `schedule` after the spend. */
	peakPercent: (accountKey: string) => number | undefined;
	/**
	 * Start (or restart) the follow-up chain for one account. When the pre-spend
	 * usage was unknown or already 0 there is no drop to wait for, so one
	 * delayed sample is enough.
	 */
	schedule: (accountKey: string, peakBefore: number | undefined) => void;
	/** Cancel every pending follow-up (test reset). */
	cancelAll: () => void;
}

export function createPostResetResampler({
	peakPercent,
	sample,
	logContext,
}: PostResetResamplerOptions): PostResetResampler {
	/**
	 * Active chain per account, keyed by accountKey. Holding the token across
	 * the async `sample()` await lets `schedule()` or `cancelAll()` invalidate
	 * an in-flight chain before it schedules its next attempt.
	 */
	const chains = new Map<string, { token: symbol; timer?: ReturnType<typeof setTimeout> }>();

	const schedule = (accountKey: string, peakBefore: number | undefined) => {
		const existing = chains.get(accountKey);
		if (existing?.timer) clearTimeout(existing.timer);
		chains.delete(accountKey);

		const watchForDrop = peakBefore !== undefined && peakBefore > 0;
		const caughtUp = () => {
			if (!watchForDrop) return false;
			const now = peakPercent(accountKey);
			return now !== undefined && now < peakBefore;
		};
		if (caughtUp()) return;

		const token = Symbol(accountKey);
		chains.set(accountKey, { token });
		const isActive = () => chains.get(accountKey)?.token === token;

		const attempts = watchForDrop
			? POST_RESET_RESAMPLE_DELAYS_MS
			: POST_RESET_RESAMPLE_DELAYS_MS.slice(0, 1);

		const run = (index: number) => {
			if (!isActive() || index >= attempts.length) {
				if (isActive()) chains.delete(accountKey);
				return;
			}
			const timer = setTimeout(() => {
				const current = chains.get(accountKey);
				if (!current || current.token !== token) return;
				current.timer = undefined;
				void sample()
					.then(() => {
						if (!isActive()) return;
						if (caughtUp()) {
							chains.delete(accountKey);
							return;
						}
						run(index + 1);
					})
					.catch((error) => {
						if (isActive()) chains.delete(accountKey);
						logger.warn('Post-reset usage re-sample failed', logContext, { accountKey, error });
					});
			}, attempts[index]);
			const entry = chains.get(accountKey);
			if (entry && entry.token === token) {
				entry.timer = timer;
			} else {
				clearTimeout(timer);
			}
		};
		run(0);
	};

	return {
		peakPercent,
		schedule,
		cancelAll: () => {
			for (const chain of chains.values()) {
				if (chain.timer) clearTimeout(chain.timer);
			}
			chains.clear();
		},
	};
}

/** Highest of the given window percents, or undefined when none is known. */
export function peakOfPercents(percents: ReadonlyArray<number | undefined>): number | undefined {
	const known = percents.filter((p): p is number => typeof p === 'number');
	return known.length ? Math.max(...known) : undefined;
}

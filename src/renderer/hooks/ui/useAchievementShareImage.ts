/**
 * useAchievementShareImage - draw the achievement share card from a surface's
 * live props.
 *
 * Binds `renderAchievementShareImage()` to the component: one remote image
 * cache for the surface's lifetime, and global stats read when the card is
 * DRAWN rather than when Share was clicked. The stats stream in over seconds,
 * and a closure over the prop froze the click-time value (usually null).
 */

import { useCallback, useEffect, useRef } from 'react';
import type { AutoRunStats, LeaderboardRegistration, MaestroUsageStats } from '../../types';
import {
	ACHIEVEMENT_SHARE_STATS_WAIT_MS,
	createRemoteImageLoader,
	prewarmAchievementShareImages,
	renderAchievementShareImage,
	type AchievementShareGlobalStats,
} from '../../utils/achievementShareImage';

export interface UseAchievementShareImageOptions {
	autoRunStats: AutoRunStats;
	/**
	 * `undefined`: this surface supplies no stats at all (the Playground), so
	 * nothing is waited for. `null` or a partial result: a scan is in flight,
	 * and a draw waits up to ACHIEVEMENT_SHARE_STATS_WAIT_MS for it to finish.
	 */
	globalStats?: AchievementShareGlobalStats | null;
	usageStats?: MaestroUsageStats | null;
	handsOnTimeMs?: number;
	leaderboardRegistration?: LeaderboardRegistration | null;
}

export function useAchievementShareImage({
	autoRunStats,
	globalStats,
	usageStats,
	handsOnTimeMs,
	leaderboardRegistration,
}: UseAchievementShareImageOptions) {
	const loadRemoteImageRef = useRef(createRemoteImageLoader());

	const globalStatsRef = useRef(globalStats);
	globalStatsRef.current = globalStats;
	const globalStatsWaitersRef = useRef<Array<() => void>>([]);
	useEffect(() => {
		if (!globalStats?.isComplete) return;
		const waiters = globalStatsWaitersRef.current;
		globalStatsWaitersRef.current = [];
		waiters.forEach((resolve) => resolve());
	}, [globalStats]);

	const resolveGlobalStats = useCallback(async () => {
		if (globalStatsRef.current === undefined || globalStatsRef.current?.isComplete) {
			return globalStatsRef.current;
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ACHIEVEMENT_SHARE_STATS_WAIT_MS);
			globalStatsWaitersRef.current.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
		return globalStatsRef.current;
	}, []);

	/** Start the avatar and logo fetches: they take seconds (8s and 3s measured). */
	const prewarm = useCallback(() => {
		prewarmAchievementShareImages(loadRemoteImageRef.current, leaderboardRegistration);
	}, [leaderboardRegistration]);

	/** Draw the card as a PNG data URL. */
	const generate = useCallback(
		() =>
			renderAchievementShareImage(
				{ autoRunStats, usageStats, handsOnTimeMs, leaderboardRegistration },
				{ loadRemoteImage: loadRemoteImageRef.current, resolveGlobalStats }
			),
		[autoRunStats, usageStats, handsOnTimeMs, leaderboardRegistration, resolveGlobalStats]
	);

	return { generate, prewarm };
}

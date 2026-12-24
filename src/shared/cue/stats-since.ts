/**
 * Where Cue statistics start.
 *
 * Cue runs are pruned to the user's history retention, but their statistics are
 * kept (the daily rollup in `src/main/cue/stats/cue-daily-rollup.ts`). So a
 * range is only short of Cue data when it reaches back past the first day any
 * was counted, `CueStatsAggregation.statsSince`. Every surface that puts Cue
 * into a longer range says so with this one line.
 */

import { formatCalendarDay } from '../formatters';
import { toLocalYmd } from '../localDay';

/**
 * The note for a window that begins before Cue statistics do, or null when Cue
 * covers all of it (or never ran).
 *
 * @param windowStartYmd First local day (`YYYY-MM-DD`) of the window; null for
 *   an open-ended one (All Time), which has no first day to fall short of.
 * @param statsSince First local day Cue statistics cover.
 */
export function cueStatsStartNote(
	windowStartYmd: string | null | undefined,
	statsSince: string | null | undefined
): string | null {
	if (!windowStartYmd || !statsSince || windowStartYmd >= statsSince) return null;
	return `Cue stats start ${formatCalendarDay(statsSince)}`;
}

/** {@link cueStatsStartNote} for a Cue aggregation, whose window starts at 0 on All Time. */
export function cueAggregationStartNote(aggregation: {
	windowStartMs: number;
	statsSince: string | null;
}): string | null {
	const { windowStartMs, statsSince } = aggregation;
	return cueStatsStartNote(windowStartMs > 0 ? toLocalYmd(windowStartMs) : null, statsSince);
}

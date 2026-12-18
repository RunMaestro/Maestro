import type { AutoRunStats } from '../../../types';
import { CONDUCTOR_BADGES } from '../../../constants/conductorBadges';
import type { BadgeHistoryRow } from '../types';

export function formatBadgeHistoryDate(unlockedAt: number): string {
	return new Date(unlockedAt).toLocaleDateString(undefined, {
		month: 'short',
		day: 'numeric',
		year: 'numeric',
	});
}

export function getBadgeHistoryRows(badgeHistory: AutoRunStats['badgeHistory']): BadgeHistoryRow[] {
	return [...(badgeHistory ?? [])]
		.sort((a, b) => a.level - b.level)
		.flatMap((record) => {
			const badge = CONDUCTOR_BADGES.find((candidate) => candidate.level === record.level);
			if (!badge) return [];

			return [
				{
					level: record.level,
					unlockedAt: record.unlockedAt,
					badge,
					dateLabel: formatBadgeHistoryDate(record.unlockedAt),
				},
			];
		});
}

export function shouldShowBadgeHistory(badgeHistory: AutoRunStats['badgeHistory']): boolean {
	return (badgeHistory?.length ?? 0) > 1;
}

/**
 * The theatre timeline prints its rows in two columns of fixed-height rows, so
 * its height is known before it opens: About Maestro opens it only when the
 * window has that much to spare.
 */
export const THEATRE_TIMELINE_ROW_HEIGHT = 20;
const THEATRE_TIMELINE_PADDING = 8;
/** Air between the timeline's toggle and its panel, px. */
export const THEATRE_TIMELINE_GAP = 8;

/** Rows per column of the theatre timeline. */
export function theatreTimelineRowCount(entryCount: number): number {
	return Math.ceil(entryCount / 2);
}

/** Height of the theatre timeline's panel, px. */
export function theatreTimelinePanelHeight(entryCount: number): number {
	return (
		theatreTimelineRowCount(entryCount) * THEATRE_TIMELINE_ROW_HEIGHT + 2 * THEATRE_TIMELINE_PADDING
	);
}

/** Height the open theatre timeline adds to its card, px; 0 when there is no timeline to open. */
export function theatreTimelineHeight(badgeHistory: AutoRunStats['badgeHistory']): number {
	if (!shouldShowBadgeHistory(badgeHistory)) return 0;
	return (
		THEATRE_TIMELINE_GAP + theatreTimelinePanelHeight(getBadgeHistoryRows(badgeHistory).length)
	);
}

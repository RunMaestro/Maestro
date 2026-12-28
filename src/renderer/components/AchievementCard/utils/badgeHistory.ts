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

/**
 * One row per level reached, in level order.
 *
 * `badgeHistory` holds only the unlocks this machine saw happen. A leaderboard
 * sync raises the total (and the level) without one, so levels go unrecorded.
 * Such a level still gets its row: it was reached no later than the next
 * recorded level, and with no later record its date is unknown.
 */
export function getBadgeHistoryRows(
	badgeHistory: AutoRunStats['badgeHistory'],
	currentBadgeLevel: number
): BadgeHistoryRow[] {
	const records = [...(badgeHistory ?? [])].sort((a, b) => a.level - b.level);
	const topLevel = Math.max(currentBadgeLevel, records.at(-1)?.level ?? 0);

	return CONDUCTOR_BADGES.filter((badge) => badge.level <= topLevel).map((badge) => {
		// The first record at or above this level: its own, or the one that bounds it.
		const record = records.find((candidate) => candidate.level >= badge.level);
		if (!record) return { level: badge.level, badge, dateLabel: 'Date unknown' };

		const date = formatBadgeHistoryDate(record.unlockedAt);
		return {
			level: badge.level,
			badge,
			dateLabel: record.level === badge.level ? date : `by ${date}`,
		};
	});
}

/** One level is no path: the timeline shows from the second level on. */
export function shouldShowBadgeHistory(rows: BadgeHistoryRow[]): boolean {
	return rows.length > 1;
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
export function theatreTimelineHeight(
	badgeHistory: AutoRunStats['badgeHistory'],
	currentBadgeLevel: number
): number {
	const rows = getBadgeHistoryRows(badgeHistory, currentBadgeLevel);
	if (!shouldShowBadgeHistory(rows)) return 0;
	return THEATRE_TIMELINE_GAP + theatreTimelinePanelHeight(rows.length);
}

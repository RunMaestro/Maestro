import type { ReactNode } from 'react';
import type { AutoRunStats, LeaderboardRegistration, MaestroUsageStats, Theme } from '../../types';
import type { ConductorBadge } from '../../constants/conductorBadges';

export interface GlobalStatsSubset {
	totalSessions: number;
	totalMessages: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreationTokens: number;
	totalCostUsd: number;
	totalSizeBytes: number;
	isComplete?: boolean;
	hasCostData?: boolean;
	byProvider?: Record<string, unknown>;
}

export interface AchievementCardProps {
	theme: Theme;
	autoRunStats: AutoRunStats;
	globalStats?: GlobalStatsSubset | null;
	usageStats?: MaestroUsageStats | null;
	handsOnTimeMs?: number;
	leaderboardRegistration?: LeaderboardRegistration | null;
}

export type BadgeEscapeHandler = () => boolean;

export type BadgeEscapeHandlerRegistrar = (handler: BadgeEscapeHandler | null) => void;

/**
 * `standard` follows the theme throughout. `theatre` is About Maestro's look:
 * a gilt hairline card with a velvet glow, the portrait as a gold medallion
 * centered on the card's top edge, and the level pips as marquee bulbs.
 * Behaviour is the same in both.
 */
export type AchievementCardVariant = 'standard' | 'theatre';

export interface AchievementCardShellProps extends AchievementCardProps {
	onEscapeWithBadgeOpen?: BadgeEscapeHandlerRegistrar;
	variant?: AchievementCardVariant;
	/** Theatre only: the medallion's size, px. Half of it hangs above the card's top edge. */
	portraitSize?: number;
	/** The timeline's open state, when the owner decides it (About Maestro opens
	    it when the window has room). Absent, the timeline keeps its own. */
	timelineOpen?: boolean;
	onToggleTimeline?: () => void;
	/** Drawn under the stat tiles (About Maestro's leaderboard standing). */
	afterStats?: ReactNode;
	/** Appended to the Longest Run tile's label (the rank on that leaderboard). */
	longestRunNote?: { suffix: string; title?: string };
}

export interface AchievementCardViewModel {
	currentBadge: ConductorBadge | null;
	nextBadge: ConductorBadge | null;
	progressPercent: number;
	timeRemaining: string;
	currentLevel: number;
	cumulativeTimeFormatted: string;
	/** Portion of the cumulative time credited by autonomous Cue runs */
	cueTimeFormatted: string;
	/** Portion of the cumulative time credited by Auto Run (cumulative minus Cue) */
	autoRunTimeFormatted: string;
	/** Cue share of the cumulative time, 0-100 */
	cueSharePercent: number;
	/** Whether any Cue time has been recorded at all */
	hasCueTime: boolean;
	longestRunFormatted: string;
	totalRuns: number;
	unlockedCountLabel: string;
	hasMaxLevel: boolean;
	allBadges: ConductorBadge[];
}

export interface BadgeHistoryRow {
	level: number;
	unlockedAt: number;
	badge: ConductorBadge;
	dateLabel: string;
}

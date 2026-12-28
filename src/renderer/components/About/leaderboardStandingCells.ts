/**
 * The words in About Maestro's standing strip: the conductor ahead, the user's
 * own rank, the conductor behind. Kept apart from the component so the copy for
 * first place, last place and an unread list is tested without a DOM.
 */

import { formatCumulativeTime } from '../../../shared/duration';
import { formatCalendarDay, formatCount } from '../../../shared/formatters';
import { toLocalYmd } from '../../../shared/localDay';
import type {
	LeaderboardMovement,
	LeaderboardNeighbor,
	LeaderboardRank,
	LeaderboardStanding,
} from '../../../shared/leaderboardStanding';

export interface StandingCell {
	label: string;
	primary: string;
	secondary: string;
	/** Hover text: the neighbor's badge and total. */
	title?: string;
}

export interface StandingCells {
	ahead: StandingCell;
	own: StandingCell;
	behind: StandingCell;
}

function neighborCell(side: 'Ahead' | 'Behind', neighbor: LeaderboardNeighbor): StandingCell {
	return {
		label: `${side} · #${formatCount(neighbor.rank)}`,
		primary: neighbor.displayName,
		secondary: neighbor.gapMs > 0 ? `by ${formatCumulativeTime(neighbor.gapMs)}` : 'tied',
		title: `${neighbor.displayName}, ${neighbor.badgeName}, ${formatCumulativeTime(neighbor.cumulativeTimeMs)}`,
	};
}

/** A side with no neighbor: the end of the list, or a list that could not be read. */
function emptyCell(side: 'Ahead' | 'Behind', atEnd: boolean, endLine: string): StandingCell {
	return atEnd
		? { label: side, primary: 'Nobody', secondary: endLine }
		: { label: side, primary: '-', secondary: 'Not available' };
}

/** `▲3` or `▼2`; empty when the rank did not move. */
export function movementMark(movement: LeaderboardMovement | null): string {
	if (!movement || movement.places === 0) return '';
	return `${movement.places > 0 ? '▲' : '▼'}${formatCount(Math.abs(movement.places))}`;
}

/** "Up 3 places since your last visit (Dec 12, 2026), from #18"; empty with no movement. */
export function movementSentence(movement: LeaderboardMovement | null): string {
	if (!movement || movement.places === 0) return '';
	const places = Math.abs(movement.places);
	return (
		`${movement.places > 0 ? 'Up' : 'Down'} ${formatCount(places)} ${places === 1 ? 'place' : 'places'} ` +
		`since your last visit (${formatCalendarDay(toLocalYmd(movement.since))}), from #${formatCount(movement.previousRank)}`
	);
}

/** The Longest Run tile's label and hover text, with the user's rank on that board. */
export function longestRunRankLabel(rank: LeaderboardRank | null | undefined): {
	suffix: string;
	title?: string;
} {
	if (!rank) return { suffix: '' };
	return {
		suffix: ` · #${formatCount(rank.rank)}`,
		title: `#${formatCount(rank.rank)} of ${formatCount(rank.total)} on the Longest Run leaderboard`,
	};
}

export function leaderboardStandingCells(standing: LeaderboardStanding): StandingCells {
	const { rank, total, ahead, behind, movement } = standing;
	const mark = movementMark(movement);
	const moved = movementSentence(movement);
	return {
		ahead: ahead ? neighborCell('Ahead', ahead) : emptyCell('Ahead', rank === 1, 'Top of the bill'),
		own: {
			label: 'Your Rank',
			primary: `#${formatCount(rank)}`,
			secondary: `of ${formatCount(total)}${mark ? ` · ${mark}` : ''}`,
			title:
				`${standing.displayName}, ${formatCumulativeTime(standing.cumulativeTimeMs)}` +
				(moved ? `. ${moved}` : ''),
		},
		behind: behind
			? neighborCell('Behind', behind)
			: emptyCell('Behind', rank >= total, 'Bottom of the bill'),
	};
}

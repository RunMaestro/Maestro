// Leaderboard commands - read what About Maestro shows a registered conductor.
//
//   maestro-cli leaderboard-standing [--json]  -> rank, who is ahead and behind,
//                                                 movement, longest-run rank
//
// Routed through the running desktop app over the WebSocket bridge, which calls
// the same main-process read the About panel's standing strip does. The app
// holds the registration; the CLI never sees the email or the token.

import { withMaestroClient } from '../services/maestro-client';
import { exitIfMaestroNotRunning } from '../services/session-command';
import { formatError } from '../output/formatter';
import { formatCumulativeTime } from '../../shared/duration';
import { formatCount } from '../../shared/formatters';
import { toLocalYmd } from '../../shared/localDay';
import type {
	LeaderboardNeighbor,
	LeaderboardStanding,
	LeaderboardStandingResponse,
} from '../../shared/leaderboardStanding';

interface LeaderboardStandingReply {
	type: string;
	data: LeaderboardStandingResponse;
}

/** Two requests to runmaestro.ai, each with its own 30 s limit in the app. */
const LEADERBOARD_STANDING_TIMEOUT_MS = 90_000;

function neighborLine(neighbor: LeaderboardNeighbor, direction: 'ahead' | 'behind'): string {
	return (
		`#${formatCount(neighbor.rank)} ${neighbor.displayName} (${neighbor.badgeName}), ` +
		`${formatCumulativeTime(neighbor.cumulativeTimeMs)}, ${formatCumulativeTime(neighbor.gapMs)} ${direction}`
	);
}

/** The human summary of a standing read. */
export function formatLeaderboardStanding(standing: LeaderboardStanding): string {
	const { rank, total, ahead, behind, movement, longestRun } = standing;
	const lines = [
		'Leaderboard Standing',
		`  Conductor: ${standing.displayName}`,
		`  Rank:      #${formatCount(rank)} of ${formatCount(total)}`,
	];
	if (movement) {
		const places = Math.abs(movement.places);
		const moved =
			places === 0
				? 'no change'
				: `${movement.places > 0 ? 'up' : 'down'} ${formatCount(places)} ${places === 1 ? 'place' : 'places'}`;
		lines.push(
			`  Movement:  ${moved} since ${toLocalYmd(movement.since)} (was #${formatCount(movement.previousRank)})`
		);
	}
	lines.push(
		`  Time:      ${formatCumulativeTime(standing.cumulativeTimeMs)}`,
		`  Ahead:     ${ahead ? neighborLine(ahead, 'ahead') : rank === 1 ? 'nobody (first place)' : 'unknown'}`,
		`  Behind:    ${behind ? neighborLine(behind, 'behind') : rank >= total ? 'nobody (last place)' : 'unknown'}`
	);
	if (longestRun) {
		lines.push(
			`  Longest run rank: #${formatCount(longestRun.rank)} of ${formatCount(longestRun.total)}`
		);
	}
	return lines.join('\n');
}

/**
 * `maestro-cli leaderboard-standing` - the registered conductor's rank on the
 * runmaestro.ai leaderboard, the conductors directly ahead and behind with the
 * time between them, the movement since the last visit, and the rank on the
 * longest-run board. Exits 1 when this install is not registered or the
 * site cannot be reached.
 */
export async function leaderboardStanding(options: { json?: boolean }): Promise<void> {
	let reply: LeaderboardStandingResponse;
	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<LeaderboardStandingReply>(
				{ type: 'get_leaderboard_standing' },
				'leaderboard_standing',
				LEADERBOARD_STANDING_TIMEOUT_MS
			)
		);
		reply = result.data;
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json, stderrJson: true });
		const message = error instanceof Error ? error.message : String(error);
		console.error(options.json ? JSON.stringify({ error: message }) : formatError(message));
		process.exit(1);
	}
	if (!reply.success) {
		console.error(
			options.json
				? JSON.stringify({ error: reply.error, reason: reply.reason })
				: formatError(reply.error)
		);
		process.exit(1);
	}
	console.log(
		options.json
			? JSON.stringify(reply.standing, null, 2)
			: formatLeaderboardStanding(reply.standing)
	);
}

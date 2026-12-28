/**
 * The ranks this install has seen, so a standing can say how far the user moved
 * since their last visit. The site reports no previous rank. Kept in one small
 * file in the data directory, written only for a registered install.
 */

import { createHash } from 'crypto';
import path from 'path';
import {
	advanceStandingVisits,
	parseStandingVisits,
	standingMovement,
	type LeaderboardMovement,
	type StandingVisits,
} from '../../shared/leaderboardStanding';
import { getAppUserDataDir } from '../utils/app-user-data';
import { createJsonStoreFile } from '../utils/json-store-file';

interface VisitsStore {
	visits: StandingVisits | null;
}

const store = createJsonStoreFile<VisitsStore>({
	filePath: () => path.join(getAppUserDataDir(), 'leaderboard-standing.json'),
	empty: () => ({ visits: null }),
	parse: (value) => ({
		visits: parseStandingVisits((value as { visits?: unknown } | null)?.visits),
	}),
	logContext: 'Leaderboard',
});

/** The registration the ranks belong to, without writing the email a second time. */
function accountKey(email: string): string {
	return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);
}

/**
 * Record that `rank` was read now, and answer how it compares with the rank at
 * the end of the previous visit (null during the first visit).
 */
export function recordStandingVisit(
	email: string,
	rank: number,
	now: number = Date.now()
): Promise<LeaderboardMovement | null> {
	return store.update((current) => {
		const visits = advanceStandingVisits(current.visits, accountKey(email), rank, now);
		return { store: { visits }, result: standingMovement(visits) };
	});
}

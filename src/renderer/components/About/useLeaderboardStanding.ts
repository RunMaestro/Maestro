import { useCachedResource } from '../../hooks/utils/useCachedResource';
import {
	readLeaderboardCredentials,
	type LeaderboardStanding,
	type LeaderboardStandingResponse,
} from '../../../shared/leaderboardStanding';

export interface LeaderboardStandingState {
	/** Null for an unregistered install, while loading, and after a failed read. */
	standing: LeaderboardStanding | null;
	/** A registered install with nothing to show yet. */
	loading: boolean;
}

/**
 * The registered conductor's leaderboard standing, for About Maestro. An
 * install that has not finished registering asks for nothing: no IPC call and
 * no request to the site. The last answer is kept across About closing, so a
 * reopen draws it on the first frame and refreshes it in place.
 */
export function useLeaderboardStanding(registration: unknown): LeaderboardStandingState {
	const credentials = readLeaderboardCredentials(registration);
	const { data, loading } = useCachedResource<LeaderboardStandingResponse>(
		credentials ? `leaderboard-standing:${credentials.email}` : null,
		// async, so a host without the method (an older build behind a browser
		// client) is a failed read and not a strip that loads forever.
		async () => window.maestro.leaderboard.getStanding()
	);
	return { standing: data?.success ? data.standing : null, loading };
}

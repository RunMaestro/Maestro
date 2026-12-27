/**
 * Record one finished turn as a query event: what `stats:record-query` does for a turn whose
 * process exited here, and the peer mirror for a hosted agent's turn (`hosted-turn-end.ts`).
 */

import type { StatsDB } from './stats-db';
import type { QueryEvent } from '../../shared/stats-types';
import { getActingUser } from '../web-server/auth/acting-user';
import { resolveTurnActor } from '../web-server/auth/turn-attribution';
import { enqueueQueryEvent } from './query-events-buffer';

/** Buffer `event`, attributed to the Web Login user who sent the turn. Answers its id. */
export function recordQueryEvent(
	db: Pick<StatsDB, 'database'>,
	event: Omit<QueryEvent, 'id'>
): string {
	// A call carrying an acting user came over the bridge, and that user wins whatever the
	// payload claims.
	const acting = getActingUser();
	const username =
		!acting && event.userName
			? event.userName
			: (acting?.username ?? resolveTurnActor(event.sessionId, event.tabId)?.username);
	return enqueueQueryEvent(db.database, username ? { ...event, userName: username } : event);
}

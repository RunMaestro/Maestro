/**
 * Lifetime tokens and cost of the Claude Code and Codex conversations Maestro
 * ran, counted from their transcripts and kept in the stats DB.
 *
 * Never from `query_events`: older builds stored a resumed conversation's
 * running total as one turn's usage there, so summing the turns counts one
 * conversation many times over.
 *
 * The lifetime ledger holds every conversation on this computer and the agents
 * on others, Maestro's or not. The session origins stores name the ones Maestro
 * ran: a typed or Auto Run turn registers its conversation in the Claude store
 * (Codex too), and naming a Codex tab records it in the generic one. One whose transcript was deleted before the ledger first
 * read it is missing, and cannot be recovered.
 *
 * A count can take minutes the first time, so nothing waits on one: a reader
 * takes the stored totals and asks for a new count in the background once a day
 * has passed without one.
 */

import { getStatsDB } from './singleton';
import { isStatsCollectionEnabled, type StatsSettingsStore } from './utils';
import { getAgentSessionOriginsStore, getClaudeSessionOriginsStore } from '../stores/getters';
import type { ProviderTokenTotals } from '../../shared/leaderboardActivity';
import { captureException } from '../utils/sentry';

const RECOUNT_AFTER_MS = 24 * 60 * 60 * 1000;

let counting = false;

/** Every conversation Maestro registered, by lowercase session ID. */
function maestroSessionIds(): Set<string> {
	const projects = [
		...Object.values(getClaudeSessionOriginsStore().get('origins', {})),
		...Object.values(getAgentSessionOriginsStore().get('origins', {})).flatMap(Object.values),
	];
	return new Set(
		projects.flatMap((sessions) => Object.keys(sessions).map((id) => id.toLowerCase()))
	);
}

async function recount(): Promise<void> {
	// Loaded on demand: both pull in every provider's session storage. The
	// accessor is what counts the agents on other computers.
	const [{ getConversationTokens }] = await Promise.all([
		import('./lifetime-usage/lifetime-usage-service'),
		import('./token-usage/token-usage-accessor'),
	]);
	const providers = await getConversationTokens(maestroSessionIds());
	const db = getStatsDB();
	if (db.isReady()) db.setTranscriptTokenTotals({ countedAt: Date.now(), providers });
}

/**
 * The stored totals per provider, or null before the first count. Asks for a
 * background count when the last one is a day old.
 */
export function readTranscriptTokenTotals(
	settingsStore: StatsSettingsStore,
	now: number = Date.now()
): ProviderTokenTotals[] | null {
	const stored = getStatsDB().getTranscriptTokenTotals();
	const isStale = now - (stored?.countedAt ?? 0) > RECOUNT_AFTER_MS;
	if (!counting && isStale && isStatsCollectionEnabled(settingsStore)) {
		counting = true;
		void recount()
			.catch((error) => captureException(error, { operation: 'transcriptTokenTotals' }))
			.finally(() => {
				counting = false;
			});
	}
	return stored?.providers ?? null;
}

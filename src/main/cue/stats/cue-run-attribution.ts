/**
 * Which tokens and which provider a set of Cue runs belongs to.
 *
 * `cue_events` records neither: tokens live in the provider's own session
 * files, and the provider is a property of the Maestro agent. The dashboard
 * resolves both on every read. The engine-start prune resolves them once more,
 * just before the rows are deleted, because the provider may delete those
 * session files later and the daily rollup has to outlive them.
 */

import {
	getAgentTypesForSessions,
	getSessionTokenSummaries,
	type SessionTokenSummary,
} from './cue-token-accessor';
import type { CueStatsEventRecord } from '../cue-db';
import { attributeCueEvents, identifyCueEvent, type CueEventAttribution } from './cue-run-totals';

/** The two ids a run is attributed by. */
export interface CueRunIdentity {
	/** Maestro agent id (`cue_events.session_id`). */
	sessionId: string;
	/** Provider session the run produced, when one was recorded. */
	providerSessionId?: string | null;
}

export interface CueRunAttribution {
	/** Keyed by `sessionTokenLookupKey()`: agent id and provider session id together. */
	tokensByProvider: Map<string, SessionTokenSummary>;
	/** Provider id (`claude-code`, ...) by Maestro agent id; unknown agents are absent. */
	agentTypeBySession: Map<string, string>;
}

export type ResolveCueRunAttribution = (runs: CueRunIdentity[]) => Promise<CueRunAttribution>;

/** Token totals per provider session, for the runs that recorded one. */
export function resolveCueRunTokens(
	runs: CueRunIdentity[],
	options?: { sinceMs?: number }
): Promise<Map<string, SessionTokenSummary>> {
	const lookups: Array<{ maestroSessionId: string; providerSessionId: string }> = [];
	for (const run of runs) {
		if (!run.providerSessionId) continue;
		lookups.push({ maestroSessionId: run.sessionId, providerSessionId: run.providerSessionId });
	}
	return getSessionTokenSummaries(lookups, options);
}

export async function resolveCueRunAttribution(
	runs: CueRunIdentity[],
	options?: { sinceMs?: number }
): Promise<CueRunAttribution> {
	const tokensByProvider = await resolveCueRunTokens(runs, options);
	const agentTypeBySession = getAgentTypesForSessions(
		Array.from(new Set(runs.map((run) => run.sessionId)))
	);
	return { tokensByProvider, agentTypeBySession };
}

/**
 * The same for runs still in the history, event by event. Reads native
 * transcripts only for the events that may use one (see `identifyCueEvent()`).
 */
export async function resolveCueEventAttribution(
	events: CueStatsEventRecord[],
	options?: { sinceMs?: number }
): Promise<CueEventAttribution & Pick<CueRunAttribution, 'agentTypeBySession'>> {
	const agentTypeBySession = getAgentTypesForSessions(
		Array.from(new Set(events.map((event) => event.sessionId)))
	);
	const tokensByProvider = await resolveCueRunTokens(
		events.filter((event) => identifyCueEvent(event, agentTypeBySession).allowNative),
		options
	);
	return {
		...attributeCueEvents(events, { tokensByProvider, agentTypeBySession }),
		agentTypeBySession,
	};
}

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

/** The two ids a run is attributed by. */
export interface CueRunIdentity {
	/** Maestro agent id (`cue_events.session_id`). */
	sessionId: string;
	/** Provider session the run produced, when one was recorded. */
	providerSessionId?: string | null;
}

export interface CueRunAttribution {
	/** Keyed by provider session id. */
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

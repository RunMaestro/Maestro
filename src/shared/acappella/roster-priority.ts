/**
 * Which agents a routing turn should read first.
 *
 * Whatever routes a request reads a limited number of agents in full
 * (`VOICE_ROUTE_MAX_AGENTS`), and the roster arrives in the order the agents were
 * created. In a large fleet that hid most agents from the router, the one on
 * screen included. This puts the agents the request can be about at the front:
 * named in it, on screen, the user's default, owners of a tab it seems to
 * recall, then the rest in the order they came.
 *
 * It is an ordering, never a decision: nothing is dropped and nothing is chosen.
 */

import { normalizedEditSimilarity } from '../stringUtils';
import type { RosterAgent } from './protocol';
import { normalizeSpokenPhrase } from './speech-text';

export interface RosterPriorityHints {
	/** What was said, with the request it answers when it answers a question. */
	utterance: string;
	activeAgentSessionId?: string | null;
	defaultAgentSessionId?: string | null;
	/** Owners of the tabs the utterance seems to refer back to, best first. */
	recallAgentSessionIds?: readonly string[];
}

/** Half of a name's words said is a mention: people say the distinctive half. */
const MENTION_THRESHOLD = 0.5;

/** A recogniser's near miss on a word this long still counts as the word. */
const FUZZY_WORD_CHARS = 4;
const FUZZY_WORD_SIMILARITY = 0.75;

function wordsOf(text: string): string[] {
	return normalizeSpokenPhrase(text)
		.split(' ')
		.filter((word) => word.length > 1);
}

/**
 * How much of an agent's name is in the utterance, 0 to 1. Looks for the name in
 * a whole sentence, where `spokenNameScore()` compares a name with a name.
 */
function mentionScore(said: readonly string[], saidCompact: string, name: string): number {
	const known = wordsOf(name);
	if (known.length === 0) return 0;
	const compact = known.join('');
	// "run maestro" and "RunMaestro" are the same name to a recogniser.
	if (compact.length >= FUZZY_WORD_CHARS && saidCompact.includes(compact)) return 1;
	const found = known.filter((word) =>
		said.some(
			(spoken) =>
				spoken === word ||
				(word.length >= FUZZY_WORD_CHARS &&
					spoken.length >= FUZZY_WORD_CHARS &&
					spoken[0] === word[0] &&
					normalizedEditSimilarity(spoken, word) >= FUZZY_WORD_SIMILARITY)
		)
	);
	return found.length / known.length;
}

/** The roster with the agents this utterance can be about first. Stable otherwise. */
export function prioritizeRoster(
	roster: readonly RosterAgent[],
	hints: RosterPriorityHints
): RosterAgent[] {
	const said = wordsOf(hints.utterance);
	const saidCompact = said.join('');
	const recalled = hints.recallAgentSessionIds ?? [];

	const rankOf = (agent: RosterAgent): number => {
		const mention = mentionScore(said, saidCompact, agent.name);
		if (mention >= MENTION_THRESHOLD) return 4 + mention;
		if (agent.sessionId === hints.activeAgentSessionId) return 3;
		if (agent.sessionId === hints.defaultAgentSessionId) return 2;
		return recalled.includes(agent.sessionId) ? 1 : 0;
	};
	return roster
		.map((agent) => ({ agent, rank: rankOf(agent) }))
		.sort((a, b) => b.rank - a.rank)
		.map(({ agent }) => agent);
}

/**
 * What happened while the person was away, in a few sentences. PURE.
 *
 * Built from the chats' own times and the decision log, for one stretch of time
 * with a start and an end. Nothing is estimated: a sentence without a fact behind
 * it is not written, and with no sentence there is nothing to show.
 */

import { explainDecision } from '../../../shared/pianola/decision-explain';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { Session } from '../../types';
import { visibleAiTabs } from '../../utils/unifiedTabOrderUtils';
import { lastReply, turnAsk } from './needs';

/** Shorter than this is a pause, not an absence. */
export const AWAY_AFTER_MS = 15 * 60_000;
/** How many agents a sentence names before it counts the rest. */
const NAMED = 3;

export interface AwayChat {
	agentId: string;
	tabId: string;
	name: string;
}

export interface AwaySummary {
	/** Epoch ms: when the person left, and when they were back. */
	from: number;
	to: number;
	/** Agents that ended a turn meanwhile, newest first, one entry per agent. */
	finished: AwayChat[];
	/** Questions Pianola answered meanwhile. */
	byRules: number;
	judged: number;
	/** Agents whose last turn failed meanwhile. */
	failed: AwayChat[];
}

export function deriveAway(
	{ from, to }: { from: number; to: number },
	{
		sessions,
		decisions,
	}: {
		/** Only the agents Pianola may speak about. */
		sessions: readonly Session[];
		decisions: readonly PianolaDecisionRecord[];
	}
): AwaySummary | null {
	if (to - from < AWAY_AFTER_MS) return null;
	const within = (at: number): boolean => at > from && at <= to;
	const finished: (AwayChat & { at: number })[] = [];
	const failed: (AwayChat & { at: number })[] = [];
	for (const session of sessions) {
		for (const tab of visibleAiTabs(session.aiTabs)) {
			const last = tab.logs.at(-1);
			if (!last || !within(last.timestamp) || tab.state === 'busy') continue;
			const chat = { agentId: session.id, tabId: tab.id, name: session.name, at: last.timestamp };
			if (last.source === 'error') failed.push(chat);
			else if (lastReply(tab.logs) && turnAsk(tab.logs).kind === 'none') finished.push(chat);
		}
	}
	const outcomes = decisions
		.filter((record) => !record.dryRun && within(Date.parse(record.timestamp)))
		.map((record) => explainDecision(record).outcome);
	const count = (outcome: string): number => outcomes.filter((entry) => entry === outcome).length;
	const summary: AwaySummary = {
		from,
		to,
		finished: onePerAgent(finished),
		byRules: count('answered-by-rule'),
		judged: count('answered-by-pianola'),
		failed: onePerAgent(failed),
	};
	return awaySentences(summary).length > 0 ? summary : null;
}

function onePerAgent(chats: (AwayChat & { at: number })[]): AwayChat[] {
	const seen = new Set<string>();
	return chats
		.sort((a, b) => b.at - a.at)
		.flatMap(({ agentId, tabId, name }) => {
			if (seen.has(agentId)) return [];
			seen.add(agentId);
			return [{ agentId, tabId, name }];
		});
}

/** One sentence: the chats it names, and the words around them. */
export interface AwaySentence {
	chats: AwayChat[];
	text: string;
}

/** The names a sentence starts with, as a link each, and what they did. */
export function awaySentences(summary: AwaySummary): AwaySentence[] {
	const { finished, failed, byRules, judged } = summary;
	const about = (chats: AwayChat[], did: string): AwaySentence[] => {
		if (chats.length === 0) return [];
		const more = chats.length - NAMED;
		return [
			{
				chats: chats.slice(0, NAMED),
				text: more > 0 ? `and ${more} more ${did}` : did,
			},
		];
	};
	const answered = [
		byRules > 0 ? `${byRules} by your rules` : '',
		judged > 0 ? `${judged} from your decision profile` : '',
	].filter(Boolean);
	return [
		...about(finished, 'finished.'),
		...about(failed, 'stopped on an error.'),
		...(answered.length > 0
			? [
					{
						chats: [],
						text: `Pianola answered ${byRules + judged} ${byRules + judged === 1 ? 'question' : 'questions'}: ${answered.join(', ')}.`,
					},
				]
			: []),
	];
}

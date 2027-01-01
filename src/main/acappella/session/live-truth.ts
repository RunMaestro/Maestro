/**
 * What Maestro knows about the work it delivered, and the check that keeps the
 * live model from saying more (ADR-003).
 *
 * The model never gets to say that work was sent, started or finished. A
 * sentence that does is not spoken: Maestro says what its own record holds in
 * its place, and that record is written only by a confirmed delivery.
 *
 * The check reads English. A claim in another language is caught by the prompt
 * alone, which is a request and not a lock.
 */

import type { RosterAgent } from '../../../shared/acappella/protocol';
import { escapeRegExp } from '../../../shared/stringUtils';

export const NOTHING_SENT_LINE = 'Nothing has been sent.';
export const NOT_CHECKED_LINE = 'I have not checked that.';

interface Receipt {
	agentName: string;
	tabName: string | null;
	finished: 'no' | 'yes' | 'failed';
}

const ADVERBS =
	'(?:(?:just|already|now|also|then|successfully|currently|still|gone ahead and|went ahead and|go ahead and) )*';
const HANDING =
	'(?:sen[dt]|sending|ask(?:ed|ing)?|t(?:old|ell|elling)|pass(?:ed|ing)?|forward(?:ed|ing)?|hand(?:ed|ing)?|relay(?:ed|ing)?|rout(?:e|ed|ing)|dispatch(?:ed|ing)?|submit(?:ted|ting)?|queued?|deliver(?:ed|ing)?|notif(?:y|ied)|ping(?:ed)?|assign(?:ed|ing)?|delegat(?:e|ed|ing)|kick(?:ed|ing)? off|start(?:ed|ing)?|launch(?:ed|ing)?|trigger(?:ed|ing)?)';
const WORKING =
	'(?:started|starting|running|working|finished|finishing|done|complete|completed|fixed|fixing|handling|handled|taking care|looking into|on it|under ?way|in progress)';

/** "I sent it", "I'll ask Backend", "let me pass that on". Not "I can send" or "I haven't sent". */
const I_SENT = new RegExp(
	`\\b(?:(?:i|we|maestro)(?:'ve|'m|'re|'ll| have| has| am| are| will)? |let me )${ADVERBS}${HANDING}\\b(?! (?:you|with|by|from)\\b)`
);
/** "It's been sent", "your request is on its way". */
const WAS_SENT =
	/\b(?:it|that|this|they|request|message|task|work|job|everything)(?:'s|'re| is| are| has| have| was| were)(?: been| being)? (?:(?:just|already|now|also) )*(?:sent|delivered|passed (?:on|along|over)|forwarded|dispatched|submitted|queued|handed (?:off|over)|on (?:its|the|their) way)\b/;
/** "Sent.", "Okay, sending that to Backend." */
const OPENS_SENT =
	/^(?:(?:ok|okay|sure|done|great|alright|right|yes|got it|will do)[,.!:]? )*(?:sent|sending|passing|forwarding|delivered|dispatched|dispatching|handing|asking|telling)\b/;
const ON_IT = /(?:^|\b(?:i'm|i am|they're|it's|is|are|we're) (?:already |now )?)on it\b/;
/** "It's running", "they've started". */
const PRONOUN_WORKING = new RegExp(
	`\\b(?:it|they|he|she)(?:'s|'ve|'re| is| are| has| have) (?:been )?${ADVERBS}${WORKING}\\b`
);

type Claim = { kind: 'sent' | 'working'; agents: string[] };

export class LiveTruth {
	/** By agent id, newest last. */
	private readonly receipts = new Map<string, Receipt>();

	/** A request reached an agent. Called for a confirmed delivery and nothing else. */
	delivered(agentSessionId: string, agentName: string, tabName: string | null): void {
		this.receipts.delete(agentSessionId);
		this.receipts.set(agentSessionId, { agentName, tabName, finished: 'no' });
	}

	/** An agent ended its turn. @returns false when it had nothing of ours. */
	finished(agentSessionId: string, failed: boolean): boolean {
		const receipt = this.receipts.get(agentSessionId);
		if (!receipt || receipt.finished !== 'no') return false;
		receipt.finished = failed ? 'failed' : 'yes';
		return true;
	}

	/** The record in words, for a connection that was not there when it happened. */
	describe(): string[] {
		return [...this.receipts.keys()].map((id) => this.record({ kind: 'sent', agents: [id] }));
	}

	/** Whether a piece of an answer says something about work that only Maestro may say. */
	isClaim(piece: string, roster: readonly RosterAgent[], read: ReadonlySet<string>): boolean {
		return this.claimIn(piece, roster, read) !== null;
	}

	/**
	 * Replace every claim in the pieces of an answer with what the record holds.
	 * The rest of a sentence that began with a claim goes with it, and one line
	 * of truth is enough for one answer.
	 */
	correct(
		pieces: readonly string[],
		roster: readonly RosterAgent[],
		read: ReadonlySet<string>
	): string[] {
		const kept: string[] = [];
		let told = false;
		let insideClaim = false;
		for (const piece of pieces) {
			const ends = /[.!?]["')\]]*$/.test(piece.trim());
			const claim = this.claimIn(piece, roster, read);
			if (claim && !told) {
				kept.push(this.record(claim));
				told = true;
			} else if (!claim && !insideClaim) {
				kept.push(piece);
			}
			insideClaim = (claim !== null || insideClaim) && !ends;
		}
		return kept;
	}

	private claimIn(
		piece: string,
		roster: readonly RosterAgent[],
		read: ReadonlySet<string>
	): Claim | null {
		const line = plain(piece);
		if (line.endsWith('?')) return null;
		const said = withoutOpeningQuestion(line, roster);
		const agents = roster.filter((agent) => said.includes(plain(agent.name)));
		const ids = agents.map((agent) => agent.sessionId);
		if (I_SENT.test(said) || WAS_SENT.test(said) || OPENS_SENT.test(said) || ON_IT.test(said)) {
			return { kind: 'sent', agents: ids };
		}
		const working =
			PRONOUN_WORKING.test(said) || agents.some((agent) => saysAgentWorks(said, agent.name));
		if (!working) return null;
		// What it just read in that agent's tab is something it may describe.
		const isRead = ids.length > 0 ? ids.every((id) => read.has(id)) : read.size > 0;
		return isRead ? null : { kind: 'working', agents: ids };
	}

	/** The truth, from the record alone: about the agent named, or the last delivery. */
	private record(claim: Claim): string {
		const receipt =
			claim.agents.length > 0
				? this.receipts.get(claim.agents[0])
				: [...this.receipts.values()].at(-1);
		if (!receipt) return claim.kind === 'sent' ? NOTHING_SENT_LINE : NOT_CHECKED_LINE;
		const { agentName, tabName, finished } = receipt;
		const where = tabName ? `${agentName}, in ${tabName}` : agentName;
		const state =
			finished === 'yes'
				? 'It has finished.'
				: finished === 'failed'
					? 'It stopped with an error.'
					: 'I have not seen it finish.';
		return `The last request delivered went to ${where}. ${state}`;
	}
}

/**
 * The voice starts at the first pause, so "Should I ask Docs first," arrives without
 * its question mark. That clause claims nothing. What follows it in the piece may.
 */
function withoutOpeningQuestion(said: string, roster: readonly RosterAgent[]): string {
	const names = roster.map((agent) => escapeRegExp(plain(agent.name)));
	const subject = `(?:${['i', 'we', 'you', 'it', 'they', 'he', 'she', ...names].join('|')})`;
	const verb = '(?:should|shall|may|can|could|would|will|do|does|did|is|are|am|has|have)';
	return said.replace(
		new RegExp(
			`^(?:(?:ok|okay|sure|alright|right|yes|got it)[,.!:]? )*(?:(?:which|what|who|where|when|how|why)\\b[^,;:.!]* )?${verb} ${subject}\\b[^,;:.!]*[,;:]?`
		),
		''
	);
}

function saysAgentWorks(said: string, name: string): boolean {
	const verb = `(?: agent)?(?:'s|'ll| is| has| was| will| should)?(?: be| been)? ${ADVERBS}(?:${WORKING}|start|run|fix|handle|take care|get (?:on|to))\\b`;
	return new RegExp(`${escapeRegExp(plain(name))}${verb}`).test(said);
}

function plain(text: string): string {
	return text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}

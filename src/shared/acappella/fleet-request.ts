/**
 * One spoken request for many agents: "ask every agent with worktrees to clean
 * up the ones it is done with".
 *
 * A route decision has one target, so no Brain can carry this out: it can only
 * pick one agent and hand it the whole sentence. This module reads the sentence
 * into WHO it is for (an {@link AgentAudience}) and WHAT they are asked, with no
 * model. The Operator's executor finds those agents in the live workspace, says
 * their names, and sends only after a spoken yes.
 *
 * ## The rule that keeps it honest
 *
 * Who a request goes to is read whole or not at all. The words after "agents"
 * must be a state Maestro knows ("that have worktrees", "that are idle") or a
 * group ("in the Substrate group"). Anything else that narrows the agents
 * ("that have no worktrees", "except Backend", "on Codex") makes the sentence no
 * fleet request: dropping the words this cannot read would send the request to
 * every agent there is.
 *
 * What they are asked is the user's own words, never rewritten.
 */

import { cappedNameList, type OverviewAgent, type WorkspaceOverview } from '../workspaceOverview';
import { formatCountNoun } from '../formatters';
import { normalizedEditSimilarity } from '../stringUtils';
import { normalizeSpokenPhrase } from './speech-text';
import {
	agentIsIn,
	agentNoun,
	QUESTION_STATE_WORDS,
	type QuestionState,
} from './workspace-questions';

/** Which agents a request is for. Nothing set is every agent that is not parked. */
export interface AgentAudience {
	state?: QuestionState;
	/** A Left Bar group, as said. Matched to a real group when the request is carried out. */
	group?: string;
}

export interface FleetRequest {
	audience: AgentAudience;
	/** What each agent receives. */
	prompt: string;
}

/** One agent a request is for, as it was named to the user before the yes. */
export interface FleetMember {
	id: string;
	name: string;
}

/**
 * The most agents one spoken request may reach. Each one starts a turn of its
 * own, so past this the user is asked to narrow it.
 */
export const MAX_FLEET_AGENTS = 25;

// ---------------------------------------------------------------------------
// Reading the sentence
// ---------------------------------------------------------------------------

interface Word {
	/** As matched: lower case, no punctuation. */
	said: string;
	/** Where the word starts in the utterance, so the request keeps its own words. */
	at: number;
}

/** The words of a line, with the two-word spellings a recogniser writes joined. */
function wordsOf(utterance: string): Word[] {
	const words: Word[] = [];
	for (const hit of utterance.matchAll(/\S+/g)) {
		const said = normalizeSpokenPhrase(hit[0]);
		if (!said) continue;
		const before = words[words.length - 1];
		if (before?.said === 'work' && /^trees?$/.test(said)) before.said = 'worktrees';
		else if (before?.said === 'auto' && /^runs?$/.test(said)) before.said = 'autorun';
		else words.push({ said, at: hit.index });
	}
	return words;
}

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(' '));

/** What may come before the order or the agents, and changes neither. */
const LEAD = setOf(
	'ok okay hey so um uh now and then also please just kindly maestro conductor can could would ' +
		'will you i id we want need like lets go ahead to through over visit for with'
);
const EACH = setOf('each every all any');
const EVERYONE = setOf('everyone everybody');
const AGENT = setOf('agent agents');
const ASK = setOf('ask tell have get');
/** Words inside a description of the agents that carry nothing. */
const DESCRIBING = setOf('any some a an the open currently still their its own right now on');
const HAVE_OR_BE = setOf('have has are is');
/** What a state is a state OF: "unread tabs", "queued messages". */
const STATE_NOUNS = setOf('tab tabs message messages chat chats conversation conversations');
/** Words that go on narrowing the agents. Left over, they mean the sentence was not understood. */
const NARROWS = setOf(
	'who which whose with without in on using running having from under except but not other of or'
);
/** After "that", these describe the agents: "that arent busy". Others start the message. */
const DESCRIBES =
	/^(?:have|has|had|are|is|was|were|do|does|did|(?:are|is|have|has|do|does|did|was|were)nt)$/;
const PRONOUN = setOf('them it him her each');
/** The words that ask for something of the agents named after them: "I want every agent to ...". */
const WANTS = setOf('want need like');
/** "Have all agents finished" asks a question; "have all agents finish" gives an order. */
const FINISHED = /^(?:done|gone|been|got|\w+ed)$/;
/**
 * A message that only means something to a turn already running. Each agent gets
 * the request in a new tab, where there is nothing to stop or go on with.
 */
const ABOUT_THE_RUNNING_TURN =
	/^(?:stop|pause|halt|cancel|continue|resume|keep going|carry on)(?: (?:it|working|that|everything|what .*))?$/;
/** "The primary agent", said of each one: the agent itself, not its worktrees. */
const MAIN = setOf('primary main parent');

/** A cursor over the words. Every reader below moves it only when it matched. */
class Reader {
	private index = 0;

	constructor(private readonly words: readonly Word[]) {}

	peek(ahead = 0): string {
		return this.words[this.index + ahead]?.said ?? '';
	}

	/** Where the next word starts in the utterance, or null at the end. */
	get offset(): number | null {
		return this.words[this.index]?.at ?? null;
	}

	skip(count = 1): void {
		this.index += count;
	}

	take(set: ReadonlySet<string>): boolean {
		if (!set.has(this.peek())) return false;
		this.index++;
		return true;
	}

	/** Move past every word in the set, and say which they were. */
	takeAll(set: ReadonlySet<string>): string[] {
		const taken: string[] = [];
		while (set.has(this.peek())) {
			taken.push(this.peek());
			this.index++;
		}
		return taken;
	}

	/** Run a reader, and put the cursor back when it finds nothing. */
	attempt<T>(read: () => T | null): T | null {
		const from = this.index;
		const found = read();
		if (found === null) this.index = from;
		return found;
	}
}

/** "Unread tabs", "worktrees", "idle": the state the next words name. */
function readState(reader: Reader): QuestionState | null {
	const state = QUESTION_STATE_WORDS[reader.peek()];
	if (!state) return null;
	reader.skip();
	reader.take(STATE_NOUNS);
	return state;
}

/** "That have worktrees", "with unread tabs", "who are idle". */
function readStateClause(reader: Reader): QuestionState | null {
	return reader.attempt(() => {
		if (!reader.take(setOf('with having'))) {
			reader.take(setOf('that which who'));
			if (!reader.take(HAVE_OR_BE)) return null;
		}
		reader.takeAll(DESCRIBING);
		return readState(reader);
	});
}

/** The longest group name looked for before the word "group". */
const MAX_GROUP_WORDS = 6;

/** "In the Substrate group". */
function readGroup(reader: Reader): string | null {
	return reader.attempt(() => {
		if (!reader.take(setOf('in from'))) return null;
		reader.take(setOf('the my our'));
		const name: string[] = [];
		while (name.length < MAX_GROUP_WORDS && reader.peek() && reader.peek() !== 'group') {
			name.push(reader.peek());
			reader.skip();
		}
		if (name.length === 0 || !reader.take(setOf('group'))) return null;
		return name.join(' ');
	});
}

/** "Every idle agent in the Clients group": who the request is for. */
function readAudience(reader: Reader): AgentAudience | null {
	return reader.attempt(() => {
		const audience: AgentAudience = {};
		if (!reader.take(EVERYONE)) {
			if (!reader.take(EACH)) return null;
			reader.takeAll(setOf('one of the my our your single'));
			const state = readState(reader);
			if (state) audience.state = state;
			if (!reader.take(AGENT)) return null;
		}
		for (;;) {
			const group = audience.group ? null : readGroup(reader);
			if (group) {
				audience.group = group;
				continue;
			}
			const state = readStateClause(reader);
			if (!state) break;
			// Two states are two filters, and only one can be carried.
			if (audience.state && audience.state !== state) return null;
			audience.state = state;
		}
		// Something still narrows them that this cannot read: not a fleet request.
		if (NARROWS.has(reader.peek())) return null;
		if (reader.peek() === 'that' && DESCRIBES.test(reader.peek(1))) return null;
		return audience;
	});
}

/** "Them", "each one", "the primary agent": the agents again, after they were named. */
function readThem(reader: Reader): true | null {
	const named = reader.attempt(() => {
		if (!reader.take(setOf('the that this those these each every all'))) return null;
		reader.takeAll(MAIN);
		if (reader.take(AGENT) || reader.take(setOf('one'))) return true;
		return reader.take(setOf('of')) && reader.take(setOf('them')) ? true : null;
	});
	return named ?? (reader.take(PRONOUN) ? true : null);
}

/**
 * The request a whole sentence makes of many agents, or null when it makes none.
 *
 * Two shapes, because people say both: the order first ("ask every idle agent to
 * run the tests"), and the agents first ("go to every agent that has worktrees
 * and ask it to clean up").
 */
export function matchFleetRequest(utterance: string): FleetRequest | null {
	const reader = new Reader(wordsOf(utterance));
	const wanted = reader.takeAll(LEAD).some((word) => WANTS.has(word));

	const order = reader.peek();
	const orderFirst = reader.take(ASK);
	const audience = readAudience(reader);
	if (!audience) return null;
	if (orderFirst) {
		// "Ask all agents and groups": the list goes on past what this can read.
		if (reader.peek() === 'and') return null;
		if (order === 'have' && FINISHED.test(reader.peek())) return null;
		if (order === 'get' && reader.peek() !== 'to') return null;
	} else if (!(wanted && reader.peek() === 'to')) {
		reader.takeAll(LEAD);
		if (!reader.take(ASK)) return null;
		// "Ask to clean up" leaves the agents out. "Ask Backend" is about somebody else.
		if (!readThem(reader) && reader.peek() !== 'to') return null;
	}

	// "To run the tests" and "that we are freezing" are the message after its joiner.
	reader.take(setOf('to that'));
	const from = reader.offset;
	if (from === null) return null;
	const prompt = utterance.slice(from).trim();
	if (ABOUT_THE_RUNNING_TURN.test(normalizeSpokenPhrase(prompt))) return null;
	return { audience, prompt: prompt.charAt(0).toUpperCase() + prompt.slice(1) };
}

/** An audience as a short stable key: `all`, `idle`, `worktrees@substrate`. */
export function agentAudienceKey({ state, group }: AgentAudience): string {
	return `${state ?? 'all'}${group ? `@${group}` : ''}`;
}

// ---------------------------------------------------------------------------
// Finding the agents, and saying it
// ---------------------------------------------------------------------------

/** How alike a name said and a group's name must be for a recogniser's slip to be forgiven. */
const SAME_GROUP = 0.8;

/** The group a name said out loud means, or null when none is close. */
function resolveGroup(said: string, groups: readonly string[]): string | null {
	const ranked = groups
		.map((name) => ({ name, score: normalizedEditSimilarity(said, normalizeSpokenPhrase(name)) }))
		.sort((a, b) => b.score - a.score);
	return ranked[0] && ranked[0].score >= SAME_GROUP ? ranked[0].name : null;
}

/**
 * The agents an audience is, in the workspace as it is now, its group already
 * matched to a real one. Agents in a parked
 * group are left out unless the user named that group: parking a group is the
 * user putting those agents away.
 */
function agentsInAudience(audience: AgentAudience, overview: WorkspaceOverview): OverviewAgent[] {
	return overview.agents.filter((agent) => {
		if (audience.group) {
			if (agent.group !== audience.group) return false;
		} else if (agent.parked) return false;
		return agentIsIn(agent, audience.state);
	});
}

/** How many names are said before the rest are counted. */
const MAX_SPOKEN_AGENTS = 6;

/** What the user hears before anything is sent, or why nothing can be. */
export type FleetBriefing =
	| { kind: 'ask'; members: FleetMember[]; question: string }
	| { kind: 'refuse'; spoken: string };

/** Name the agents a request would reach and ask for a yes, or say why it reaches none. */
export function briefFleetRequest(
	audience: AgentAudience,
	overview: WorkspaceOverview
): FleetBriefing {
	const [one, many] = agentNoun(audience.state);
	const group = audience.group ? resolveGroup(audience.group, overview.groups) : undefined;
	if (group === null) {
		return { kind: 'refuse', spoken: `There is no group called ${audience.group}.` };
	}
	const place = group ? ` in the ${group} group` : '';
	const members = agentsInAudience({ ...audience, group }, overview).map(({ id, name }) => ({
		id,
		name,
	}));
	if (members.length === 0) return { kind: 'refuse', spoken: `No ${many}${place}.` };
	const count = `${formatCountNoun(members.length, one, many)}${place}`;
	if (members.length > MAX_FLEET_AGENTS) {
		return {
			kind: 'refuse',
			spoken: `That is ${count}, and I ask at most ${MAX_FLEET_AGENTS} at once. Name a group, or say which ones, like the idle agents.`,
		};
	}
	const names = cappedNameList(
		members.map((member) => member.name),
		MAX_SPOKEN_AGENTS
	);
	return { kind: 'ask', members, question: `${count}: ${names}. Say yes to ask them.` };
}

/** How sending to one agent ended. `error` is set when it did not go. */
export interface FleetDelivery {
	name: string;
	error?: string;
}

/** What became of a request, as one line: who has it, then who does not. */
export function fleetResultLine(deliveries: readonly FleetDelivery[]): string {
	const missed = deliveries.filter((delivery) => delivery.error !== undefined);
	const sent = deliveries.length - missed.length;
	const names = cappedNameList(
		missed.map((delivery) => delivery.name),
		MAX_SPOKEN_AGENTS
	);
	if (missed.length === 0) return `Asked ${formatCountNoun(sent, 'agent')}.`;
	if (sent === 0) return `I got no answer from ${names}.`;
	return `Asked ${formatCountNoun(sent, 'agent')}. I got no answer from ${names}.`;
}

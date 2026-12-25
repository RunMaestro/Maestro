/**
 * Voice routing on System One: the typed questions that decide which agent and
 * tab a spoken request is for, and the reading of their answers as a
 * `RouteDecision`.
 *
 * A Brain model reads the roster and WRITES a decision. A System One engine
 * writes nothing: it is handed the utterance as the state and picks from named
 * options, so the roster becomes the options themselves.
 *
 *   - `target` - a choice over the conductor and every running agent, keyed by
 *                the agent's own id.
 *   - `tab`    - a choice over `current`, `new`, and every tab that can be
 *                returned to, keyed by the tab's own id.
 *   - `clear`  - a yes or no: does the request make clear which agent it is for.
 *                It is the confidence when the engine reports no distribution
 *                for `target` (the local judge names one option and no more).
 *   - `app`    - a yes or no: is the request for Maestro itself to carry out.
 *                A yes is an `operate` decision, which no agent is a target of.
 *   - `follows` - a yes or no, asked when an agent has just answered: does this
 *                carry on with that answer. A yes goes back to the tab it came from,
 *                so "great, push it" needs no name.
 *
 * **Every option is keyed by a real id, never by its place in the roster.** An
 * answer is one of the keys it was offered, so an id that is not running cannot
 * come back, and a miscounted index cannot send a request to the neighbor of
 * the agent that was meant.
 *
 * What an engine cannot do is write. So the prompt the agent receives is the
 * user's own words, a new tab gets no suggested name, and the decision never
 * carries a `clarify` or a `reply`: the Conductor router still asks out loud
 * when the confidence is low, from the decision alone. A turn in which the
 * Conductor may TALK back is not asked here at all (see `system-one-brain.ts`).
 *
 * Pure, so the registry, the main process and a test build the same request
 * from the same context.
 */

import { voiceScopeAgentId } from './document-scope';
import {
	SYSTEM_ONE_MAX_CHOICE_OPTIONS,
	choice,
	noul,
	type SystemOneAnswers,
	type SystemOneJson,
	type SystemOneQuestions,
	type SystemOneTaskRequest,
	type SystemOneText,
} from '../local-models/system-one';
import type { RosterAgent, RosterTab } from './protocol';
import type { VoiceRouteContext } from './providers';
import type { RouteDecision } from './route-decision';

/**
 * How many agents are described in full to whatever routes. A hundred agents with
 * their tabs is a prompt, not context. System One is offered the rest of the fleet
 * by name and folder alone: measured on Jev with 134 agents, that found every
 * agent past the fortieth and cost no measurable time.
 */
export const VOICE_ROUTE_MAX_AGENTS = 40;
export const VOICE_ROUTE_MAX_TABS_PER_AGENT = 12;

/** How many earlier utterances a routing turn is shown. */
export const VOICE_ROUTE_RECENT_UTTERANCES = 5;

export const VOICE_ROUTE_TARGET_QUESTION_ID = 'target';
export const VOICE_ROUTE_TAB_QUESTION_ID = 'tab';
export const VOICE_ROUTE_CLEAR_QUESTION_ID = 'clear';
export const VOICE_ROUTE_APP_QUESTION_ID = 'app';
export const VOICE_ROUTE_FOLLOWS_QUESTION_ID = 'follows';

/**
 * At or above this, the request is Maestro's own. Measured on Jev with twenty-four
 * phrases: requests about the app, schedules included, scored 0.80 to 0.96, and
 * work for one agent 0.04 to 0.53 ("add a cron job to the backend" the highest).
 */
export const VOICE_ROUTE_APP_THRESHOLD = 0.62;

/**
 * At or above this, and above `app`, the request carries on with the last answer.
 * Measured on Jev: follow-ups scored 0.58 to 0.98 (a bare "why" question the
 * lowest), and fresh requests 0.02 to 0.22.
 */
export const VOICE_ROUTE_FOLLOWS_THRESHOLD = 0.5;

/** The end of the last answer shown to an engine. Its question or outcome is there. */
const LAST_REPLY_CHARS = 600;

/** The `target` option that is not an agent. The spelling `RouteTarget` uses. */
export const VOICE_ROUTE_CONDUCTOR_OPTION = 'conductor';

/** The two `tab` options that are not a tab. The spellings `RouteTabAction` uses. */
export const VOICE_ROUTE_CURRENT_TAB_OPTION = 'current';
export const VOICE_ROUTE_NEW_TAB_OPTION = 'new';

/** The most tabs a `tab` question can offer beside `current` and `new`. */
const MAX_TAB_OPTIONS = SYSTEM_ONE_MAX_CHOICE_OPTIONS - 2;

/** The most agents a `target` question can offer beside the conductor. */
const MAX_AGENT_OPTIONS = SYSTEM_ONE_MAX_CHOICE_OPTIONS - 1;

/** What a routing turn hands the question builder: what was said, and the context it was said in. */
export interface VoiceRoutingSystemOneInput {
	utterance: string;
	context: VoiceRouteContext;
}

/**
 * One tab, as a line of the roster and as an option an engine reads.
 *
 * The topic is what makes recall possible at all: a tab called "Tab 3" tells a
 * model nothing, and "auth middleware rewrite" is the phrase the user will say
 * six hours later. The state is what stops a recall from being a lie - a snoozed
 * or closed tab is a legitimate target, but only if whoever picks it knows it has
 * to be woken first.
 */
export function describeRosterTab(tab: RosterTab): string {
	const label = tab.name ?? 'untitled';
	const parts = [label];
	if (tab.topic && tab.topic !== label) parts.push(`- ${tab.topic}`);
	if (tab.state && tab.state !== 'open') parts.push(`(${tab.state})`);
	return parts.join(' ');
}

/** What the questions offer: the one reading the builder and the answer reader share. */
interface VoiceRoutingOptions {
	/**
	 * The agent the session is bound to, when it is running. The session service
	 * pins the target to it whatever is answered, so no engine is asked.
	 */
	bound: RosterAgent | null;
	/** The agents `target` offers. Empty when {@link bound} is set. */
	agents: RosterAgent[];
	/** Every tab `tab` offers, by id, with the agent it belongs to. */
	tabs: Map<string, { tab: RosterTab; agent: RosterAgent }>;
	/** The agent whose answer the user heard last, when `follows` is asked. */
	answered: { agent: RosterAgent; tabId: string; text: string } | null;
}

/** Ids an agent or a tab cannot have, because an option already means something else. */
function isReservedOption(id: string): boolean {
	return (
		id === VOICE_ROUTE_CONDUCTOR_OPTION ||
		id === VOICE_ROUTE_CURRENT_TAB_OPTION ||
		id === VOICE_ROUTE_NEW_TAB_OPTION
	);
}

function voiceRoutingOptions(context: VoiceRouteContext): VoiceRoutingOptions {
	const roster = context.roster
		.filter((agent) => agent.sessionId !== '' && !isReservedOption(agent.sessionId))
		.slice(0, MAX_AGENT_OPTIONS);
	const boundId = voiceScopeAgentId(context.scope);
	const bound = (boundId && roster.find((agent) => agent.sessionId === boundId)) || null;

	// The agent in front of the user leads, so its tabs are the last to be cut
	// when a large fleet has more tabs than one question can offer.
	const lead = bound ?? roster.find((agent) => agent.sessionId === context.activeAgentSessionId);
	const described = roster.slice(0, VOICE_ROUTE_MAX_AGENTS);
	const tabOwners = bound
		? [bound]
		: lead
			? [lead, ...described.filter((agent) => agent !== lead)]
			: described;

	const tabs: VoiceRoutingOptions['tabs'] = new Map();
	for (const agent of tabOwners) {
		for (const tab of agent.tabs.slice(0, VOICE_ROUTE_MAX_TABS_PER_AGENT)) {
			if (tabs.size >= MAX_TAB_OPTIONS) break;
			if (tab.id === '' || isReservedOption(tab.id) || tabs.has(tab.id)) continue;
			tabs.set(tab.id, { tab, agent });
		}
	}

	const front = context.frontTab;
	const reply = front?.latestReply?.trim();
	const answerer = roster.find((agent) => agent.sessionId === front?.agentSessionId);
	const answered =
		!bound && !context.document && !context.clarification && front && reply && answerer
			? { agent: answerer, tabId: front.tabId, text: reply.slice(-LAST_REPLY_CHARS) }
			: null;
	return { bound, agents: bound ? [] : roster, tabs, answered };
}

/** One agent as a `target` option: who it is, where it works, and what it has open. */
function describeAgentOption(
	agent: RosterAgent,
	context: VoiceRouteContext,
	inFull: boolean
): string {
	if (!inFull) return `${agent.name} in ${agent.cwd}.`;
	const status = agent.status ? ` ${agent.status}` : '';
	const parts = [`${agent.name} (${agent.agentType}${status}) in ${agent.cwd}.`];
	if (agent.sessionId === context.activeAgentSessionId) {
		parts.push('The user is looking at this agent.');
	}
	if (agent.recentWork) parts.push(`Recently: ${agent.recentWork}`);
	const tabs = agent.tabs.slice(0, VOICE_ROUTE_MAX_TABS_PER_AGENT).map(describeRosterTab);
	if (tabs.length > 0) parts.push(`Tabs: ${tabs.join('; ')}.`);
	return parts.join(' ');
}

/**
 * Voice routing as a System One request. The state is what was said and what
 * was said around it; the roster is the options.
 */
export function voiceRoutingSystemOneRequest(
	input: VoiceRoutingSystemOneInput
): SystemOneTaskRequest {
	const { context } = input;
	const options = voiceRoutingOptions(context);

	const state: { [key: string]: SystemOneJson } = { utterance: input.utterance.trim() };
	if (context.clarification) {
		// The answer alone is a fragment ("the API one"). The request it answers is
		// what gets routed, so both are named.
		state.answering = {
			request: context.clarification.utterance,
			question_asked: context.clarification.question,
		};
	}
	if (options.bound) state.bound_agent = options.bound.name;
	if (context.document) {
		state.document = { name: context.document.name, path: context.document.path };
	}
	const earlier = (context.recentUtterances ?? []).slice(-VOICE_ROUTE_RECENT_UTTERANCES);
	if (earlier.length > 0) state.earlier_utterances = earlier;
	if (options.answered) {
		state.assistant_just_said = {
			agent: options.answered.agent.name,
			text: options.answered.text,
		};
	}

	const request = context.clarification
		? 'the request in `answering.request`, which `utterance` answers a question about,'
		: 'the request in `utterance`';

	const questions: SystemOneQuestions = {};
	if (!options.bound) {
		const targets: Record<string, SystemOneText | null> = {
			[VOICE_ROUTE_CONDUCTOR_OPTION]:
				'Maestro itself: the request is about the app, or no agent is clearly meant.',
		};
		for (const [index, agent] of options.agents.entries()) {
			targets[agent.sessionId] = describeAgentOption(
				agent,
				context,
				index < VOICE_ROUTE_MAX_AGENTS
			);
		}
		// A choice needs two options, and a fleet of none still has a request to
		// place: with no agent running, the conductor is the only answer there is.
		if (options.agents.length > 0) {
			questions[VOICE_ROUTE_TARGET_QUESTION_ID] = choice(`Which agent is ${request} for?`, targets);
			questions[VOICE_ROUTE_CLEAR_QUESTION_ID] = noul(
				`Does ${request} make clear which agent it is for?`,
				{
					true: "It names an agent, or what it asks for fits exactly one agent's work.",
					false: 'It could be for more than one agent, or for none of them.',
				}
			);
			// A conversation about a document is about the document, whatever it says.
			if (!context.document) {
				questions[VOICE_ROUTE_APP_QUESTION_ID] = noul(
					`Is ${request} for Maestro, the app that runs the coding agents, to carry out itself?`,
					{
						true: 'It is about running the app: acting on several agents or tabs at once, reporting on what the agents are doing, creating, renaming, grouping or arranging agents and tabs, changing a setting of the app, or anything to be done later or on a schedule (a reminder, "every morning", "in twenty minutes"), whatever the work is. So is a follow-up to such a request in `earlier_utterances`.',
						false:
							'It is work for one coding agent to do now: code, files, tests, commits, or a question about a project. A request to fix or change how an app behaves or looks is this, even when it mentions agents, tabs or settings.',
					}
				);
			}
			if (options.answered) {
				questions[VOICE_ROUTE_FOLLOWS_QUESTION_ID] = noul(
					'Does `utterance` carry on the conversation in `assistant_just_said`, so it belongs with the agent that said it?',
					{
						true: 'It answers it, approves it, questions it, corrects it, or asks for the next step of the same work, and names no other agent.',
						false:
							'It starts something else: it names another agent or project, asks about the agents or tabs in general, or gives an order that has nothing to do with what was said.',
					}
				);
			}
		}
	}

	const tabs: Record<string, SystemOneText | null> = {
		[VOICE_ROUTE_CURRENT_TAB_OPTION]:
			'The tab that is already active on the agent. Choose this unless the user asks for a new tab or names an earlier conversation.',
		[VOICE_ROUTE_NEW_TAB_OPTION]:
			'A new tab: the user asks to start a new tab or a fresh conversation.',
	};
	for (const [tabId, { tab, agent }] of options.tabs) {
		tabs[tabId] = `Go back to the tab "${describeRosterTab(tab)}" on ${agent.name}.`;
	}
	questions[VOICE_ROUTE_TAB_QUESTION_ID] = choice(`Which tab should ${request} go to?`, tabs);

	return { state, questions };
}

/** A probability as a decision carries it: 0 to 1, two decimals. */
function asConfidence(value: number | undefined): number | null {
	if (typeof value !== 'number' || !Number.isFinite(value)) return null;
	return Math.min(1, Math.max(0, Math.round(value * 100) / 100));
}

/**
 * Read System One answers as a route decision, against the same options the
 * request offered. Returns `null` when an asked question has no usable answer:
 * the caller refuses the turn by name, and never guesses a target.
 *
 * The same rules `parseRouteDecision` holds a model to apply here: a target
 * that is not a running agent is the conductor, and a recall of a tab the
 * chosen agent does not own is the current tab.
 */
export function routeDecisionFromSystemOne(
	answers: SystemOneAnswers,
	input: VoiceRoutingSystemOneInput
): RouteDecision | null {
	const { context } = input;
	const options = voiceRoutingOptions(context);

	const prompt = (context.clarification?.utterance ?? input.utterance).trim();
	const app = answers[VOICE_ROUTE_APP_QUESTION_ID];
	const tab = answers[VOICE_ROUTE_TAB_QUESTION_ID];

	// "Do that every Friday" carries on too, and is still Maestro's to arrange, so
	// the surer of the two readings wins. A new tab asked for by name is honored.
	const follows = probabilityOf(answers, VOICE_ROUTE_FOLLOWS_QUESTION_ID) ?? 0;
	if (
		options.answered &&
		follows >= VOICE_ROUTE_FOLLOWS_THRESHOLD &&
		follows > (probabilityOf(answers, VOICE_ROUTE_APP_QUESTION_ID) ?? 0) &&
		!(tab?.type === 'choice' && tab.choice === VOICE_ROUTE_NEW_TAB_OPTION)
	) {
		const { agent, tabId } = options.answered;
		const listed = agent.tabs.some((candidate) => candidate.id === tabId);
		return {
			target: { sessionId: agent.sessionId },
			tabAction: listed ? 'recall' : 'current',
			...(listed ? { tabId } : {}),
			prompt,
			confidence: asConfidence(follows) ?? VOICE_ROUTE_FOLLOWS_THRESHOLD,
		};
	}

	if (
		!options.bound &&
		app?.type === 'noul' &&
		Number.isFinite(app.probability) &&
		app.probability >= VOICE_ROUTE_APP_THRESHOLD
	) {
		return {
			target: VOICE_ROUTE_CONDUCTOR_OPTION,
			tabAction: 'current',
			prompt,
			confidence: asConfidence(app.probability) ?? VOICE_ROUTE_APP_THRESHOLD,
			intent: 'operate',
		};
	}

	if (tab?.type !== 'choice') return null;

	let agent = options.bound;
	let confidence: number | null;
	if (options.bound) {
		// The agent is not in question, so the tab is all there is to be unsure of.
		confidence = asConfidence(tab.probabilities?.[tab.choice]) ?? 1;
	} else if (options.agents.length === 0) {
		confidence = 1;
	} else {
		const target = answers[VOICE_ROUTE_TARGET_QUESTION_ID];
		if (target?.type !== 'choice') return null;
		agent = options.agents.find((candidate) => candidate.sessionId === target.choice) ?? null;
		const clear = answers[VOICE_ROUTE_CLEAR_QUESTION_ID];
		confidence =
			asConfidence(target.probabilities?.[target.choice]) ??
			(clear?.type === 'noul' ? asConfidence(clear.probability) : null);
		if (confidence === null) return null;
	}

	const recalled = options.tabs.get(tab.choice);
	const recall = !!agent && recalled?.agent.sessionId === agent.sessionId;

	return {
		target: agent ? { sessionId: agent.sessionId } : VOICE_ROUTE_CONDUCTOR_OPTION,
		tabAction: tab.choice === VOICE_ROUTE_NEW_TAB_OPTION ? 'new' : recall ? 'recall' : 'current',
		...(recall ? { tabId: tab.choice } : {}),
		prompt,
		confidence,
	};
}

/** The one question the thought-end judge asks. */
export const VOICE_THOUGHT_COMPLETE_QUESTION_ID = 'complete';

/**
 * The model's second opinion on when a spoken thought ends
 * (`shared/acappella/thought-end.ts`): one yes or no, asked on the same engine
 * and under the same `voice-routing` assignment that routes the request, so no
 * engine the user did not choose ever hears the words.
 */
export function voiceThoughtEndSystemOneRequest(text: string): SystemOneTaskRequest {
	return {
		state: { utterance: text.trim() },
		questions: {
			[VOICE_THOUGHT_COMPLETE_QUESTION_ID]: noul(
				'Is this a complete request, with nothing left unsaid?',
				{
					true: 'The `utterance` asks for something whole: it could be sent as it stands.',
					false: 'The `utterance` stops partway: the speaker is still saying what they want.',
				}
			),
		},
	};
}

/** P(complete) from the judge's answers, or `null` when the question has no usable answer. */
export function thoughtCompleteProbability(answers: SystemOneAnswers): number | null {
	return probabilityOf(answers, VOICE_THOUGHT_COMPLETE_QUESTION_ID);
}

/**
 * P(yes) for one question, or `null` when it has no usable answer. Unrounded: the
 * thresholds are read against the engine's own number.
 */
function probabilityOf(answers: SystemOneAnswers, questionId: string): number | null {
	const answer = answers[questionId];
	if (answer?.type !== 'noul' || !Number.isFinite(answer.probability)) return null;
	return Math.min(1, Math.max(0, answer.probability));
}

/** The one question asked of speech an open microphone picked up. */
export const VOICE_ADDRESSED_QUESTION_ID = 'addressed';

/**
 * Below this, an open microphone overheard the room and nothing is sent. Measured
 * on Jev with synthetic phrases: requests scored 0.53 to 0.98, answers to an agent
 * 0.91 to 0.98, and household talk 0.05 to 0.38. A bare "right, right, no, totally"
 * straight after an answer scores like an answer, and is sent as one.
 */
export const VOICE_ADDRESSED_THRESHOLD = 0.45;

/** Speech an open microphone picked up, and what Maestro had just said. */
export interface VoiceAddressedInput {
	utterance: string;
	lastReply?: string | null;
}

/**
 * Whether speech was meant for Maestro. Asked on the `voice-routing` assignment's
 * engine, like the thought-end question, so no other engine hears the words.
 */
export function voiceAddressedSystemOneRequest(input: VoiceAddressedInput): SystemOneTaskRequest {
	const lastReply = input.lastReply?.trim().slice(-LAST_REPLY_CHARS);
	return {
		state: {
			utterance: input.utterance.trim(),
			...(lastReply ? { assistant_just_said: lastReply } : {}),
		},
		questions: {
			[VOICE_ADDRESSED_QUESTION_ID]: noul(
				'Was `utterance` said to a voice assistant that runs software projects, or was it overheard from people talking to each other?',
				{
					true: `It could be said to the assistant: an instruction, a question, an answer or a comment about work, software, projects or the app, however short or informal.${
						lastReply ? ' An answer to `assistant_just_said` is this, even one word.' : ''
					}`,
					false:
						'It is overheard: people in the room talking to each other about their lives, a phone call, a television, or a scrap of talk that asks for nothing.',
				}
			),
		},
	};
}

/** P(addressed) from the answers, or `null` when the question has no usable answer. */
export function addressedProbability(answers: SystemOneAnswers): number | null {
	return probabilityOf(answers, VOICE_ADDRESSED_QUESTION_ID);
}

/**
 * The Conductor router: the decision layer between a transcript and a dispatch.
 *
 * It is a DECORATOR over whichever Brain the registry resolved, not a fourth
 * Brain. The wrapped provider still does the inference - locally under a GBNF
 * grammar, or hosted under a structured-output schema - and this file owns the
 * four things that must behave identically whichever one is running:
 *
 *   1. **The context.** One assembler builds it, bounded and cached, and the
 *      recall shortlist is computed here rather than by asking a 1.7B model to
 *      read sixty tab summaries.
 *   2. **Validation.** Every decision is checked against the roster it will run
 *      on, whatever produced it. A grammar guarantees a well-formed id; only the
 *      roster knows whether it is a real one, and the user can close a tab while
 *      the model is thinking.
 *   3. **Recovery.** A rejected decision gets ONE constrained retry with the
 *      errors fed back. A second failure does not become a guess: it becomes a
 *      spoken question.
 *   4. **Honesty about confidence.** Below the threshold the router asks rather
 *      than dispatches. Sending someone's spoken instruction to the wrong
 *      repository is worse than taking two seconds to ask which one they meant.
 *
 * The decorator keeps the wrapped provider's id, label and tier, so the
 * `provider-state` event still names the engine that is really running. A router
 * that renamed itself in the HUD would be the silent-substitution failure this
 * subsystem is built to prevent, wearing a different hat.
 */

import { isDocumentScope } from '../../../shared/acappella/document-scope';
import { prioritizeRoster } from '../../../shared/acappella/roster-priority';
import type { RosterAgent, VoiceScope } from '../../../shared/acappella/protocol';
import type {
	BrainProvider,
	VoiceConverseContext,
	VoiceRouteContext,
} from '../../../shared/acappella/providers';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import { isClarification, routeTargetSessionId } from '../../../shared/acappella/route-decision';
import { isAgentModeScope } from '../../../shared/acappella/voice-mode';
import { liveDefaultVoiceAgentId } from '../../../shared/acappella/voice-settings-schema';
import { generateUUID } from '../../../shared/uuid';
import { logger } from '../../utils/logger';
import { validateRouteDecision } from './grammar';
import {
	asksForOldTab,
	requestInOwnWords,
	onlyGoesThere,
	tellsAnAgent,
	vagueMatches,
	type NamedTab,
} from './own-words';
import { getRoutingContext, type RoutingContext } from './routing-context';
import { recordRoutingTurn } from './routing-log';
import {
	narrowRosterForRecall,
	rankRecallCandidates,
	resolveRecall,
	type RecallCandidate,
} from './tab-recall';

const LOG_CONTEXT = 'ACappella';

/**
 * Below this, ask instead of dispatching.
 *
 * 0.55 rather than 0.5 because the models routing here are calibrated loosely
 * and a bare majority is not a belief. It is the one number worth tuning against
 * the routing log's hit rate, which is why the log records confidence per turn.
 */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.55;

export interface ConductorRouterOptions {
	/** The resolved Brain. Its inference, this file's rules. */
	brain: BrainProvider;
	confidenceThreshold?: number;
	/** Injected in tests; production reads the cached assembler. */
	loadContext?: (recentUtterances: string[]) => Promise<RoutingContext>;
	/** Injected in tests so the log is not a file. */
	record?: typeof recordRoutingTurn;
	now?: () => number;
}

/** The router, plus the read-only bits the HUD and the log need. */
export interface ConductorRouter extends BrainProvider {
	/** Routing-log id of the most recent turn, or null before the first one. */
	lastTurnId(): string | null;
}

export function createConductorRouter(options: ConductorRouterOptions): ConductorRouter {
	const brain = options.brain;
	const threshold = options.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
	const loadContext = options.loadContext ?? ((recent) => getRoutingContext(recent));
	const record = options.record ?? recordRoutingTurn;
	const now = options.now ?? (() => Date.now());

	let lastTurnId: string | null = null;

	const converseStream = brain.converseStream?.bind(brain);

	return {
		id: brain.id,
		label: brain.label,
		tier: brain.tier,
		lastTurnId: () => lastTurnId,

		async route(input: string, context: VoiceRouteContext): Promise<RouteDecision> {
			const startedAt = now();
			const enriched = await enrichContext(input, context, loadContext);
			const roster = enriched.context.roster;
			// With a default agent, "no agent is clearly meant" has an answer, so the
			// router stops asking the vague "which agent?" and lets the executor land
			// the request there. A question naming two real alternatives still asks.
			const defaultAgentId = liveDefaultVoiceAgentId(context.defaultAgentSessionId, roster);

			let retries = 0;
			let decision = await brain.route(input, enriched.context);
			let validation = validateRouteDecision(decision, roster);

			if (!validation.ok) {
				// One retry, with the reasons. A rejected decision is recoverable
				// information, not a dead turn: the model usually fixes an id it
				// invented when it is told which ids exist.
				retries = 1;
				logger.warn(`Route decision rejected: ${validation.errors.join('; ')}`, LOG_CONTEXT);
				decision = await brain.route(input, {
					...enriched.context,
					retryNotes: validation.errors,
				});
				validation = validateRouteDecision(decision, roster);
			}

			if (!validation.ok) {
				// Twice rejected. The conductor takes it and asks, which is the only
				// outcome that is neither a guess nor silence.
				logger.warn(`Route decision rejected twice: ${validation.errors.join('; ')}`, LOG_CONTEXT);
				decision = fallbackClarification(input, roster, enriched.candidates, defaultAgentId);
			} else {
				// Before a move can turn into a request: one that was going to an old tab
				// is about that tab, and belongs in it.
				decision = applyOldTabPolicy(decision, input, roster, context);
				decision = applyOwnWordsPolicy(decision, input, roster, context);
				decision = applyRecallPolicy(decision, roster, context);
				decision = applyVaguePolicy(decision, input, roster, context);
				decision = applyConfidencePolicy(
					decision,
					roster,
					enriched.candidates,
					threshold,
					defaultAgentId
				);
			}

			lastTurnId = record({
				id: generateUUID(),
				utterance: input,
				decision,
				brainProviderId: brain.id,
				latencyMs: now() - startedAt,
				contextChars: enriched.contextChars,
				droppedTabs: enriched.droppedTabs,
				retries,
			});

			return decision;
		},

		converse(agentText: string, context: VoiceConverseContext): Promise<string> {
			// Nothing to add: reshaping an answer for the ear is the Brain's own job
			// and has no roster, no ids, and nothing to validate.
			return brain.converse(agentText, context);
		},

		// Passed on, or every reply waits for the whole rewrite before it is spoken.
		...(converseStream ? { converseStream } : {}),
	};
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface EnrichedContext {
	context: VoiceRouteContext;
	candidates: RecallCandidate[];
	contextChars: number;
	droppedTabs: number;
}

/**
 * Replace the caller's roster with the assembled one and shortlist the recall
 * candidates.
 *
 * The assembler is authoritative because it is the only thing that knows about
 * snoozed and closed tabs, carries the per-tab topics, and enforces the size
 * cap. When it cannot be built - no store in a test, a store read that threw -
 * the caller's roster is used unchanged rather than failing the turn: routing on
 * a thinner context is a worse decision, and routing on nothing is no decision.
 */
async function enrichContext(
	input: string,
	context: VoiceRouteContext,
	loadContext: (recentUtterances: string[]) => Promise<RoutingContext>
): Promise<EnrichedContext> {
	let assembled: RoutingContext | null = null;
	try {
		assembled = await loadContext(context.recentUtterances ?? []);
	} catch (error) {
		logger.warn(`Routing context unavailable: ${(error as Error).message}`, LOG_CONTEXT);
	}

	const roster = assembled?.agents ?? context.roster;
	const activeAgentSessionId =
		context.activeAgentSessionId ?? assembled?.activeAgentSessionId ?? null;

	// Rank against the live roster BEFORE the size cap: an older named tab may
	// have been dropped from the cached context. Restore only the shortlist.
	const recallRoster = roster.map((agent) => {
		const live = context.roster.find((candidate) => candidate.sessionId === agent.sessionId);
		const known = new Set(agent.tabs.map((tab) => tab.id));
		return {
			...agent,
			tabs: [...agent.tabs, ...(live?.tabs.filter((tab) => !known.has(tab.id)) ?? [])],
		};
	});
	const candidates = rankRecallCandidates(
		`${context.clarification?.utterance ?? ''} ${input}`,
		recallRoster,
		{ activeAgentSessionId }
	);
	const restoredRoster = roster.map((agent) => ({
		...agent,
		tabs: [
			...candidates
				.filter((candidate) => candidate.agentSessionId === agent.sessionId)
				.map((candidate) => candidate.tab),
			...agent.tabs.filter((tab) => !candidates.some((candidate) => candidate.tab.id === tab.id)),
		],
	}));

	return {
		context: {
			...context,
			// Only the shortlisted prior tabs, plus everything still open: a model
			// handed sixty topic lines picks the one it saw most recently.
			// The agents this can be about come first: a Brain reads only so many, and
			// the question asked below the confidence threshold names the first two.
			roster: prioritizeRoster(narrowRosterForRecall(restoredRoster, candidates), {
				utterance: `${context.clarification?.utterance ?? ''} ${input}`,
				activeAgentSessionId,
				defaultAgentSessionId: context.defaultAgentSessionId,
				recallAgentSessionIds: candidates.map((candidate) => candidate.agentSessionId),
			}),
			activeAgentSessionId,
		},
		candidates,
		contextChars: assembled?.serializedChars ?? 0,
		droppedTabs: assembled?.droppedTabs ?? 0,
	};
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/**
 * Send what the user said, not what the model made of it.
 *
 * Left alone: a command for Maestro and a bare move, which are not requests; a
 * document, whose request has to name what in it is meant; and a talked-through
 * request, which nobody said in one sentence.
 *
 * A move sends nothing. So a line that is not plainly one is sent, to the tab the
 * model meant to go to, whatever the model calls it.
 */
function applyOwnWordsPolicy(
	decision: RouteDecision,
	utterance: string,
	roster: readonly RosterAgent[],
	context: VoiceRouteContext
): RouteDecision {
	const targetId = routeTargetSessionId(decision.target);
	const agent = roster.find((candidate) => candidate.sessionId === targetId) ?? null;
	const asked = context.clarification?.utterance;
	if (decision.intent === 'operate' || decision.intent === 'navigate') {
		const isMeant =
			decision.intent === 'operate'
				? !tellsAnAgent(utterance)
				: onlyGoesThere(asked ?? utterance, agent);
		if (!agent || isMeant) return decision;
		logger.info(`A line read as '${decision.intent}' holds a request; it is sent`, LOG_CONTEXT);
	} else if (context.conversational) return decision;
	if (isDocumentScope(context.scope)) return decision;
	const { intent: _intent, ...request } = decision;
	return {
		...request,
		prompt: requestInOwnWords(utterance, {
			agent,
			modelPrompt: decision.prompt,
			asked,
			recentUtterances: context.recentUtterances,
		}),
	};
}

/**
 * Keep new work out of an old tab.
 *
 * A tab that was snoozed or closed was put away. It comes back when the user asks
 * for it, and not because a new request shares a word with its name. An open tab
 * is another matter: picking one by its topic is what a recall is for.
 */
function applyOldTabPolicy(
	decision: RouteDecision,
	utterance: string,
	roster: readonly RosterAgent[],
	context: VoiceRouteContext
): RouteDecision {
	if (decision.tabAction !== 'recall' || decision.intent === 'navigate') return decision;
	// The user has been asked about it, and this is their answer.
	if (context.clarification) return decision;
	const targetId = routeTargetSessionId(decision.target);
	const tab = roster
		.find((agent) => agent.sessionId === targetId)
		?.tabs.find((candidate) => candidate.id === decision.tabId);
	if (!tab || (tab.state ?? 'open') === 'open' || asksForOldTab(utterance, tab)) return decision;

	logger.info('Nothing said points back to that old tab; the request gets a new one', LOG_CONTEXT);
	const { tabId: _tabId, clarify: _clarify, ...rest } = decision;
	return { ...rest, tabAction: 'new' };
}

/**
 * Ask when "the auth one" can be two things, however sure the model is.
 *
 * The confidence threshold cannot do this: the model picks one of the two and is
 * sure of it.
 */
function applyVaguePolicy(
	decision: RouteDecision,
	utterance: string,
	roster: readonly RosterAgent[],
	context: VoiceRouteContext
): RouteDecision {
	if (isClarification(decision) || context.clarification) return decision;
	if (decision.intent === 'operate') return decision;
	const { scope } = context;
	const reach = isAgentModeScope(scope)
		? roster.filter((agent) => agent.sessionId === scope.sessionId)
		: roster;
	const [first, second] = vagueMatches(utterance, reach, context.frontTab?.recent.at(-1)?.text);
	if (!first || !second) return decision;
	const label = ({ agent, tab }: NamedTab): string =>
		first.agent === second.agent ? `${tab.name}` : `${tab.name} on ${agent.name}`;
	return { ...decision, clarify: `${label(first)}, or ${label(second)}?` };
}

/**
 * Turn a recall of a closed tab into an offer.
 *
 * The executor knows how to wake a snoozed tab and how to reopen a closed one,
 * but reopening is the user's call: the alternative the router must never take
 * is quietly opening a fresh tab, because the reply then has no memory of the
 * conversation the user asked to return to and they find that out by reading it.
 */
function applyRecallPolicy(
	decision: RouteDecision,
	roster: readonly RosterAgent[],
	context: VoiceRouteContext
): RouteDecision {
	if (decision.tabAction !== 'recall' || isClarification(decision)) return decision;

	const resolution = resolveRecall(decision, roster, {
		// The user has already been asked once and this utterance is their answer.
		confirmed: Boolean(context.clarification),
	});

	if (resolution.kind === 'offer') {
		return { ...decision, clarify: resolution.question };
	}
	return decision;
}

/**
 * Ask rather than guess when the decision is not confident enough to act on.
 *
 * The question names the alternatives, because "which agent?" makes the user
 * repeat their whole sentence while "the backend agent or the API agent?" is
 * answered in two words.
 */
function applyConfidencePolicy(
	decision: RouteDecision,
	roster: readonly RosterAgent[],
	candidates: readonly RecallCandidate[],
	threshold: number,
	defaultAgentId: string | null = null
): RouteDecision {
	if (isClarification(decision) || decision.confidence >= threshold) return decision;
	// Maestro's own to carry out: there is no agent to choose between.
	if (decision.intent === 'operate') return decision;

	const question = buildDisambiguation(decision, roster, candidates, defaultAgentId);
	if (!question) return decision;
	return { ...decision, clarify: question };
}

/**
 * One spoken line offering the two most plausible targets.
 *
 * Returns null when there is nothing to disambiguate between - a single agent,
 * or a conductor-targeted utterance - because asking "the backend agent?" of
 * someone who only has one agent is worse than a low-confidence dispatch.
 *
 * Also null for an utterance with no agent evidence when the user named a
 * default agent: "which agent or tab?" is the question the default answers.
 */
function buildDisambiguation(
	decision: RouteDecision,
	roster: readonly RosterAgent[],
	candidates: readonly RecallCandidate[],
	defaultAgentId: string | null = null
): string | null {
	if (roster.length < 2) return null;

	const targetId = routeTargetSessionId(decision.target);
	if ((decision.tabAction === 'recall' || !targetId) && candidates.length >= 2) {
		const [first, second] = candidates;
		return `${tabLabel(first)} or ${tabLabel(second)}?`;
	}

	// No evidence for an agent means no meaningful pair of alternatives.
	const chosen = roster.find((agent) => agent.sessionId === targetId);
	if (!chosen) return defaultAgentId ? null : 'Which agent or tab should take that?';
	// The roster is in order of what the request can be about (`prioritizeRoster`),
	// so the first one left is the likeliest alternative, not an arbitrary agent.
	const other = roster.find((agent) => agent.sessionId !== chosen.sessionId);
	if (!other) return null;

	return `${chosen.name} or ${other.name}?`;
}

// ---------------------------------------------------------------------------
// Correction
// ---------------------------------------------------------------------------

/**
 * Phrases that mean "that went to the wrong place", rather than being a request.
 *
 * Matched on the WHOLE utterance, not as a substring: "no, not that one" is a
 * correction and "no, not that one, use the other endpoint" is a sentence about
 * endpoints. A correction is a short interjection by nature, so requiring the
 * whole utterance to be one is both the accurate rule and the safe one - a false
 * positive silently moves a prompt the user never asked to move.
 */
const CORRECTION_PHRASES = [
	'no the other one',
	'no not that one',
	'not that one',
	'the other one',
	'wrong tab',
	'wrong agent',
	'wrong one',
];

/** True when the utterance is a correction of the last dispatch and nothing else. */
export function isCorrectionUtterance(text: string): boolean {
	return CORRECTION_PHRASES.includes(normalizeCorrection(text));
}

function normalizeCorrection(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z ]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** What a correction should do, once one has been recognised. */
export type CorrectionPlan =
	/** No `tabId` means the agent's own current tab. */
	| { kind: 'move'; agentSessionId: string; tabId?: string }
	| { kind: 'ask'; question: string }
	/** This mode has nowhere to move it. Said, with nothing left open to answer. */
	| { kind: 'refuse'; line: string };

export interface CorrectionRequest {
	roster: readonly RosterAgent[];
	/** Where the request went. */
	from: { agentSessionId: string; tabId: string };
	scope: VoiceScope;
	/** The correction as it was said. */
	utterance: string;
}

/**
 * Where a correction moves the prompt.
 *
 * "The other one" means what the mode can reach: another agent in Conductor mode,
 * another open tab of the bound agent in Agent mode, and nothing in a conversation
 * that is locked to one place.
 *
 * With exactly one alternative there is nothing to ask about. With several,
 * asking is the only honest move: "the other one" does not name anything, and
 * guessing a second time after guessing wrong the first time is how a user
 * decides the feature does not work.
 */
export function planCorrection(request: CorrectionRequest): CorrectionPlan {
	const { roster, from, scope, utterance } = request;
	if (scope.kind === 'conductor') {
		const others = roster.filter((agent) => agent.sessionId !== from.agentSessionId);
		if (others.length === 0) {
			return { kind: 'ask', question: 'There is nowhere else to send that.' };
		}
		if (others.length === 1) return { kind: 'move', agentSessionId: others[0].sessionId };
		return { kind: 'ask', question: askBetween(others.map((agent) => agent.name)) };
	}

	const bound = isAgentModeScope(scope)
		? roster.find((agent) => agent.sessionId === scope.sessionId)
		: undefined;
	if (!bound) return { kind: 'refuse', line: 'This conversation stays where it is.' };
	if (normalizeCorrection(utterance) === 'wrong agent') {
		return {
			kind: 'refuse',
			line: `This conversation stays with ${bound.name}. Switch to Conductor mode for another agent.`,
		};
	}

	const tabs = bound.tabs.filter(
		(tab) => tab.id !== from.tabId && (tab.state ?? 'open') === 'open'
	);
	if (tabs.length === 0) {
		return { kind: 'refuse', line: `${bound.name} has no other tab to send that to.` };
	}
	if (tabs.length === 1) {
		return { kind: 'move', agentSessionId: bound.sessionId, tabId: tabs[0].id };
	}
	return {
		kind: 'ask',
		question: askBetween(tabs.map((tab) => tab.name || tab.topic || 'the untitled tab')),
	};
}

function askBetween(names: readonly string[]): string {
	return `${names.slice(0, 3).join(', or ')}?`;
}

function tabLabel(candidate: RecallCandidate): string {
	return candidate.tab.name ?? candidate.tab.topic ?? `the tab on ${candidate.agentName}`;
}

/**
 * The decision of last resort: a question, targeted at the conductor.
 *
 * Reached only when the model produced something unusable twice. It carries the
 * user's own words as the prompt so that, if they answer, the request is intact.
 */
function fallbackClarification(
	input: string,
	roster: readonly RosterAgent[],
	candidates: readonly RecallCandidate[],
	defaultAgentId: string | null = null
): RouteDecision {
	const unrouted: RouteDecision = {
		target: 'conductor',
		tabAction: 'current',
		prompt: input.trim(),
		confidence: 0,
	};
	const named = buildDisambiguation(unrouted, roster, candidates, defaultAgentId);
	// Nothing specific to ask and a default to send it to: the user's own words
	// go there intact, which is what naming a default asked for.
	if (!named && defaultAgentId) return unrouted;

	return {
		...unrouted,
		clarify: named
			? `I did not catch which one you meant. ${named}`
			: 'Which agent should take that?',
	};
}

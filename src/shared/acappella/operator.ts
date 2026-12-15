/**
 * The Operator: A Cappella driving Maestro's own interface.
 *
 * Conductor mode routes requests to agents. The Operator is the other half of
 * the same conversation: "go to the backend agent", "next unread", "open the
 * usage dashboard". None of those is a request for an agent, so none of them
 * may become a prompt, and none of them should wait on a model.
 *
 * Two ways in, one action shape out:
 *
 *   - {@link matchOperatorCommand} reads the short, unambiguous commands
 *     deterministically, before any Brain runs. A navigation that has to wait
 *     on a router is a navigation the user could have clicked faster.
 *   - A Brain that reads an utterance as "take me there" rather than "send
 *     this" answers with `intent: 'navigate'` on an ordinary route decision,
 *     and {@link navigationAction} turns it into the same `go-to` action. So
 *     "back to the tab about the auth bug" gets the Brain's tab recall without
 *     a prompt reaching that tab.
 *
 * The actions mirror verbs `maestro-cli` already has (`focus-agent`,
 * `tab select`, `open <surface>`) and the Next Unread shortcut, and the main
 * process performs them over the same renderer channels those use. The Operator
 * is a voice on top of the existing controls, never a second implementation.
 *
 * Pure and shared: the session service matches in main, and the matcher is
 * worth testing without a microphone.
 */

import type { RosterAgent } from './protocol';
import { isConductorTarget, type RouteDecision } from './route-decision';
import { normalizeSpokenPhrase } from './speech-text';
import { UI_SURFACES, type UiSurface } from '../uiSurfaces';

/** Which way "unread" walks the Left Bar, matching the Next / Previous Unread shortcuts. */
export type OperatorUnreadDirection = 'next' | 'previous';

export type OperatorAction =
	/** Land on an agent, optionally on one of its tabs or a fresh one. */
	| {
			kind: 'go-to';
			sessionId: string;
			/** An existing tab. Snoozed and closed tabs are woken or reopened. */
			tabId?: string;
			/** Open a fresh AI tab instead of landing on an existing one. */
			newTab?: boolean;
			/** Name for the fresh tab. */
			tabName?: string;
	  }
	/** The Next / Previous Unread Tab shortcut. */
	| { kind: 'unread'; direction: OperatorUnreadDirection }
	/** A modal or dashboard by its `maestro-cli open` name. */
	| { kind: 'open-surface'; surface: string };

export type OperatorActionKind = OperatorAction['kind'];

/** Where an action left the user, when it landed on a conversation. */
export interface OperatorLanding {
	agentSessionId: string;
	agentName: string;
	tabId: string;
	tabName?: string;
	/** How the tab was reached, in the dispatch vocabulary. */
	action: 'focused' | 'created' | 'recalled';
}

/** What performing an action did. `spoken` is the one line the Operator says back. */
export interface OperatorResult {
	ok: boolean;
	spoken: string;
	landing?: OperatorLanding;
}

// ---------------------------------------------------------------------------
// Brain decisions
// ---------------------------------------------------------------------------

/**
 * True when a Brain read the utterance as navigation to an agent.
 *
 * Requires a real agent target: "take me there" with nowhere to go is not a
 * navigation, and `parseRouteDecision` turns it into a question before it ever
 * reaches here.
 */
export function isNavigationDecision(decision: RouteDecision): boolean {
	return decision.intent === 'navigate' && !isConductorTarget(decision.target);
}

/** The `go-to` action a navigation decision describes, or null when it is not one. */
export function navigationAction(decision: RouteDecision): OperatorAction | null {
	if (!isNavigationDecision(decision) || isConductorTarget(decision.target)) return null;
	const { sessionId } = decision.target;
	if (decision.tabAction === 'recall' && decision.tabId) {
		return { kind: 'go-to', sessionId, tabId: decision.tabId };
	}
	if (decision.tabAction === 'new') {
		return {
			kind: 'go-to',
			sessionId,
			newTab: true,
			...(decision.tabName ? { tabName: decision.tabName } : {}),
		};
	}
	return { kind: 'go-to', sessionId };
}

// ---------------------------------------------------------------------------
// Deterministic commands
// ---------------------------------------------------------------------------

/** Courtesy words that change nothing about a command. */
const LEADING_FILLER =
	/^(?:(?:ok|okay|hey|so|um|uh|now|and|please|can you|could you|would you)\s+)+/;
const TRAILING_FILLER = /(?:\s+(?:please|now|thanks|thank you))+$/;

const UNREAD =
	/^(?:(?:go|jump|skip|move|take me|bring me|switch)\s+(?:to\s+)?)?(?:the\s+)?(?:(next|previous|prev|last)\s+)?unread(?:\s+(?:tab|tabs|agent|agents|one|message|messages|conversation))?$/;
const UNREAD_WHATS_NEXT = /^(?:whats|what is)\s+(?:next|waiting|unread)$/;

const GO_TO =
	/^(?:go|jump|switch|move|navigate|flip|head|hop|take me|bring me)\s+(?:over\s+|back\s+)?(?:to\s+)?(.+)$/;
const OPEN = /^(?:open|show me|show|bring up|pull up|display|launch)\s+(.+)$/;

/** Articles and type nouns a person wraps around a name. Stripped from both sides. */
const NAME_NOISE =
	/^(?:the|my|our)\s+|\s+(?:agent|agents|tab|tabs|conversation|chat|window|panel|modal|dashboard)$/g;

/**
 * A command spoken as part of a longer request is a request, not a command:
 * "go to the backend agent and tell it to run the tests" belongs to the Brain,
 * which can both navigate and send. Only a whole utterance that is nothing but
 * the command is taken here.
 */
const COMPOUND = /\b(?:and|then|tell|ask|send|say|to run|so it)\b/;

function stripNameNoise(text: string): string {
	let previous = '';
	let current = text.trim();
	while (current !== previous) {
		previous = current;
		current = current.replace(NAME_NOISE, '').trim();
	}
	return current;
}

/** The one roster agent whose name is exactly `name`, or null when none or several are. */
function uniqueAgentNamed(name: string, roster: readonly RosterAgent[]): RosterAgent | null {
	const matches = roster.filter(
		(agent) => stripNameNoise(normalizeSpokenPhrase(agent.name)) === name
	);
	return matches.length === 1 ? matches[0] : null;
}

/** The one roster tab whose name is exactly `name`, with its agent, or null. */
function uniqueTabNamed(
	name: string,
	roster: readonly RosterAgent[]
): { agent: RosterAgent; tabId: string } | null {
	const matches: Array<{ agent: RosterAgent; tabId: string }> = [];
	for (const agent of roster) {
		for (const tab of agent.tabs) {
			if (tab.name && stripNameNoise(normalizeSpokenPhrase(tab.name)) === name) {
				matches.push({ agent, tabId: tab.id });
			}
		}
	}
	return matches.length === 1 ? matches[0] : null;
}

/**
 * Surfaces a voice can open on its own: not one bound to a single agent or a
 * single group, which a spoken name cannot supply.
 */
function openableSurfaces(surfaces: readonly UiSurface[]): UiSurface[] {
	return surfaces.filter((surface) => !surface.agentClick && !surface.groupRequired);
}

function surfaceNamed(name: string, surfaces: readonly UiSurface[]): UiSurface | null {
	for (const surface of openableSurfaces(surfaces)) {
		const names = [surface.label, surface.id, ...(surface.aliases ?? [])].map((candidate) =>
			stripNameNoise(normalizeSpokenPhrase(candidate))
		);
		if (names.includes(name)) return surface;
	}
	return null;
}

/**
 * The command a whole utterance is, or null when it is anything else.
 *
 * Deliberately narrow. A false positive here is worse than a miss: a miss costs
 * one Brain round trip, while a command matched out of a real request throws
 * the request away. So only exact names count (no fuzzy agent matching), a name
 * shared by two agents or two tabs is left to the Brain, and anything that
 * reads as a compound request is never a command.
 */
export function matchOperatorCommand(
	utterance: string,
	roster: readonly RosterAgent[],
	surfaces: readonly UiSurface[] = UI_SURFACES
): OperatorAction | null {
	const text = normalizeSpokenPhrase(utterance)
		.replace(LEADING_FILLER, '')
		.replace(TRAILING_FILLER, '')
		.trim();
	if (!text) return null;

	const unread = UNREAD.exec(text);
	if (unread) {
		const word = unread[1];
		return {
			kind: 'unread',
			direction: word === 'previous' || word === 'prev' || word === 'last' ? 'previous' : 'next',
		};
	}
	if (UNREAD_WHATS_NEXT.test(text)) return { kind: 'unread', direction: 'next' };

	const goTo = GO_TO.exec(text);
	const open = goTo ? null : OPEN.exec(text);
	const rawName = goTo?.[1] ?? open?.[1];
	if (!rawName || COMPOUND.test(rawName)) return null;
	const name = stripNameNoise(rawName);
	if (!name) return null;

	// "Open settings" means the surface even when an agent is called Settings;
	// "go to settings" means the agent. The verb says which the user meant.
	const surface = surfaceNamed(name, surfaces);
	if (open && surface) return { kind: 'open-surface', surface: surface.id };

	const agent = uniqueAgentNamed(name, roster);
	if (agent) return { kind: 'go-to', sessionId: agent.sessionId };

	const tab = uniqueTabNamed(name, roster);
	if (tab) return { kind: 'go-to', sessionId: tab.agent.sessionId, tabId: tab.tabId };

	return surface ? { kind: 'open-surface', surface: surface.id } : null;
}

// ---------------------------------------------------------------------------
// What the Operator says back
// ---------------------------------------------------------------------------

/**
 * The spoken acknowledgement for a landing: the agent, then the tab when it has
 * a name. Short on purpose. The screen already moved; the voice only confirms
 * where, so the user can keep talking without looking.
 */
export function operatorLandingLine(landing: OperatorLanding): string {
	const tab = landing.tabName?.trim();
	if (landing.action === 'created') return `New tab on ${landing.agentName}.`;
	return tab ? `${landing.agentName}, ${tab}.` : `${landing.agentName}.`;
}

/** Said when Next Unread finds nothing to go to. */
export const OPERATOR_NOTHING_UNREAD = 'Nothing unread.';

/** Said when a surface opened. */
export function operatorSurfaceLine(surfaceLabel: string): string {
	return `Opening ${surfaceLabel}.`;
}

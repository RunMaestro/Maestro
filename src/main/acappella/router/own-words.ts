/**
 * What the user's own words say, for the routing rules that may not be left to a
 * model: what the agent is sent, whether an old tab was asked for, and whether
 * "the auth one" names one thing or two.
 *
 * A model chooses the target. It does not choose the words: it tidies a sentence
 * into another one, and calls a shared word a return to old work. These rules read
 * English. In another language they find nothing, and the words go as they were said.
 */

import type { RosterAgent, RosterTab } from '../../../shared/acappella/protocol';

interface Word {
	text: string;
	start: number;
	end: number;
}

function words(text: string): Word[] {
	return [...text.matchAll(/[\p{L}\p{N}](?:[\p{L}\p{N}]|\p{M})*/gu)].map((match) => ({
		text: match[0].toLowerCase(),
		start: match.index,
		end: match.index + match[0].length,
	}));
}

const setOf = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/));

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

/** Words that can stand before the name of who a request is for. */
const BEFORE_NAME = setOf(
	`hey ok okay um uh so please can could would will you go to ask tell have get let in on at over
	switch take me send give hand the open for agent tab`
);
/** Words that join the name to the request. */
const AFTER_NAME = setOf('to and that agent tab please');
/** With one of these, a name is somebody spoken to and not part of the work. */
const ADDRESSES = setOf('ask tell agent tab');
const JOINS = setOf('to and that');
/** Words of an address that no list holds, as a name the recogniser misheard. */
const UNKNOWN_IN_ADDRESS = 2;

/** "in a new tab": where the work goes, and nothing the agent can use. */
const IN_A_NEW_TAB = /[\s,]+(?:in|into|on) an? (?:new|fresh|separate) tab\s*[.!?]*$/i;

/** "the same for the API": the request itself was said a line ago. */
const LEANS_BACK = setOf('same too also');

export interface RequestContext {
	/** The agent the request goes to, or null when Maestro takes it. */
	agent: RosterAgent | null;
	/** What the model wrote. It is a hint about where the address ends, and no more. */
	modelPrompt: string;
	/** The request a question was asked about, when `utterance` is the answer to it. */
	asked?: string;
	recentUtterances?: readonly string[];
}

/**
 * The request as the user said it, with only the address taken off.
 *
 * The result is always a piece of what they said, now or, for "the same for the
 * API", in a line just before. When it is not clear where the address ends, it
 * stays on: an agent can read its own name, and cannot read words that are gone.
 */
export function requestInOwnWords(
	utterance: string,
	{ agent, modelPrompt, asked, recentUtterances = [] }: RequestContext
): string {
	// "The backend one" is the answer; the request is what was asked about. Unless the
	// model took its words from the answer, which is how a change of mind looks.
	if (asked && sharedWords(modelPrompt, asked) >= sharedWords(modelPrompt, utterance)) {
		return requestInOwnWords(asked, { agent, modelPrompt });
	}
	const said = words(utterance);
	if (said.length === 0) return modelPrompt;
	const wanted = words(modelPrompt).map((word) => word.text);

	if (said.some((word) => LEANS_BACK.has(word.text)) && wanted.length > 1) {
		for (const earlier of [...recentUtterances].reverse()) {
			const at = findRun(words(earlier), wanted);
			if (at) return earlier.slice(at.start, at.end);
		}
	}

	const end = addressEnd(utterance, said, wanted, agent);
	// "About the checkout flow" says nothing without the "ask" in front of it.
	const start = ABOUT.has(said[end]?.text ?? '') ? 0 : end;
	const request = utterance.slice(said[start]?.start ?? 0).trim();
	const place = request.replace(IN_A_NEW_TAB, '').trim();
	return withoutFillers(place || request);
}

const ABOUT = setOf('about regarding');

/** "Ask" and "tell", which say that somebody is to get words. */
const TELLS = setOf('ask tell');
/** "Tell me" is to Maestro. */
const TO_ME = setOf('me us');

/**
 * Whether the user asks for an agent to be told something. That is a request, even
 * when a model reads it as going to that agent: going there sends nothing, and the
 * question would be lost.
 */
export function tellsAnAgent(utterance: string): boolean {
	const said = words(utterance).map((word) => word.text);
	return said.some((word, at) => TELLS.has(word) && !TO_ME.has(said[at + 1] ?? ''));
}

// ---------------------------------------------------------------------------
// Going somewhere, and nothing else
// ---------------------------------------------------------------------------

/** What people put in front of what they want. */
const POLITE = setOf(
	`hey ok okay um uh so well now just please can could would will you i id want wanna need like to lets let me s d ll`
);
const POLITE_END = setOf('please thanks now');
/** A word that goes somewhere, with what has to follow it. Null: nothing has to. */
const MOVES: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
	['open', null],
	['reopen', null],
	['see', null],
	['go', setOf('to back over into there')],
	['back', setOf('to')],
	['return', setOf('to')],
	['take', setOf('me us')],
	['bring', setOf('me us up')],
	['get', setOf('me back')],
	['show', setOf('me us')],
	['switch', setOf('to over back')],
	['jump', setOf('to over back into')],
	['move', setOf('to over back')],
]);
/** More follows. */
const ADDS = setOf('and then');
/** "Show me why" is a question. "Take me to what we did" and "show me where" are not. */
const ASKS_TO_BE_SHOWN = setOf('what which how why who when whether if');
/** Words that stand around a name and say nothing by themselves. */
const AROUND_NAME = setOf('the a that this one thing stuff tab agent to in on at of my');

/**
 * Whether a line only asks to be taken somewhere, or only names a place.
 *
 * Going somewhere sends nothing, so a request read as a move is lost without a
 * sign. This therefore has to be plain to be believed: a question, a second thing
 * to do, or any doubt is no, and then the tab opens and the words go with it.
 */
export function onlyGoesThere(utterance: string, agent: RosterAgent | null): boolean {
	if (tellsAnAgent(utterance)) return false;
	const all = words(utterance);
	let end = all.length;
	while (end > 0 && POLITE_END.has(all[end - 1].text)) end--;
	const said = all.slice(0, end);
	if (said.length === 0) return false;

	const names = new Set([
		...words(agent?.name ?? '').map((word) => word.text),
		...(agent?.tabs ?? []).flatMap(nameWords),
	]);
	const saysOnlyNames =
		said.some((word) => names.has(word.text)) &&
		said.every((word) => names.has(word.text) || AROUND_NAME.has(word.text));
	if (saysOnlyNames) return true;

	let at = 0;
	while (at < said.length && POLITE.has(said[at].text)) at++;
	const first = said[at]?.text ?? '';
	const needs = MOVES.get(first);
	const next = said[at + 1]?.text ?? '';
	const moves = needs === null || (needs?.has(next) ?? false);
	if (!moves || said.some((word) => ADDS.has(word.text))) return false;
	if (first === 'show' && said.some((word) => ASKS_TO_BE_SHOWN.has(word.text))) return false;
	// "Go back to auth. What broke?" A pause with more behind it is more to do.
	return !PAUSE.test(utterance.slice(said[at].start, said[said.length - 1].start));
}

// ---------------------------------------------------------------------------
// Fillers
// ---------------------------------------------------------------------------

/** Sounds with no meaning. "er" is not one: an ER diagram is. */
const HUM = /^(?:u+m+|u+h+m*|e+rm+|e+m{2,})$/;
/** Means something, unless it stands alone between two commas. */
const ASIDE: readonly string[] = ['you', 'know'];

const PAUSE = /[,;:.!?…]/;
const COMMA = /,/;
const SENTENCE_END = /[.!?]/;
/** Words somebody quotes are not theirs to tidy. */
const QUOTES = /["`“”]/;

/**
 * The text without the sounds people make while they think. Only at a pause: "run,
 * um, the tests". Inside a sentence, or in any doubt, they stay.
 */
export function withoutFillers(text: string): string {
	if (QUOTES.test(text)) return text;
	let rest = text;
	for (let shorter = dropFiller(rest); shorter !== null; shorter = dropFiller(rest)) rest = shorter;
	return /[\p{L}\p{N}]/u.test(rest) ? rest : text;
}

/** The text less its first filler, or null when it has none. */
function dropFiller(text: string): string | null {
	const said = words(text);
	for (let at = 0; at < said.length; at++) {
		const aside = ASIDE.every((word, n) => said[at + n]?.text === word);
		const length = aside ? ASIDE.length : 1;
		const { start } = said[at];
		const last = said[at + length - 1];
		const next = said[at + length];
		const before = text.slice(said[at - 1]?.end ?? 0, start);
		const after = text.slice(last.end, next?.start ?? text.length);
		const spoken = text.slice(start, last.end);
		const isHum =
			HUM.test(said[at].text) &&
			// "UM" is a name, and "uh-huh" is an answer.
			(spoken.length < 2 || spoken !== spoken.toUpperCase() || !/[A-Z]/.test(spoken)) &&
			!before.endsWith('-') &&
			!after.startsWith('-') &&
			(at === 0 || !next || PAUSE.test(before) || PAUSE.test(after));
		const isAside = aside && at > 0 && COMMA.test(before) && (!next || COMMA.test(after));
		if (!isHum && !isAside) continue;

		const head = text.slice(0, said[at - 1]?.end ?? 0);
		const tail = text.slice(next?.start ?? text.length);
		if (at === 0) return next ? tail : null;
		// One pause is left where there were two: the stronger one.
		const keepsAfter = !next || !PAUSE.test(before) || SENTENCE_END.test(after);
		return (
			head +
			(keepsAfter ? after.replace(/^\s*,\s*$/, next ? ', ' : '') : `${before.trimEnd()} `) +
			tail
		);
	}
	return null;
}

/** How many of the first words only say who the request is for. */
function addressEnd(
	utterance: string,
	said: readonly Word[],
	wanted: readonly string[],
	agent: RosterAgent | null
): number {
	const agentName = new Set(words(agent?.name ?? '').map((word) => word.text));
	const tabNames = new Set((agent?.tabs ?? []).flatMap(nameWords));

	// Where the model's words begin, when they are the end of what was said.
	const cut = said.length - wanted.length;
	if (cut > 0 && wanted.length > 0 && wanted.every((word, at) => said[cut + at].text === word)) {
		const address = said.slice(0, cut).map((word) => word.text);
		const unknown = address.filter(
			(word) => !BEFORE_NAME.has(word) && !AFTER_NAME.has(word) && !agentName.has(word)
		);
		const isAddressed = address.some((word) => ADDRESSES.has(word) || agentName.has(word));
		if (isAddressed && unknown.length <= UNKNOWN_IN_ADDRESS) return cut;
	}

	let at = 0;
	while (at < said.length && BEFORE_NAME.has(said[at].text) && !agentName.has(said[at].text)) at++;
	const nameAt = at;
	while (at < said.length && agentName.has(said[at].text)) at++;
	const namesAgent = at > nameAt;
	// A tab is an address only when it is called one: "in the auth tab".
	if (!namesAgent) while (at < said.length && tabNames.has(said[at].text)) at++;
	if (at === nameAt || at >= said.length) return 0;

	const comma = /^\s*[,:]/.test(utterance.slice(said[at - 1].end));
	const next = said[at].text;
	const before = said.slice(0, nameAt).map((word) => word.text);
	const isAddress = namesAgent
		? comma || JOINS.has(next) || [...before, next].some((word) => ADDRESSES.has(word))
		: next === 'tab';
	if (!isAddress) return 0;
	while (at < said.length && AFTER_NAME.has(said[at].text)) at++;
	return at < said.length ? at : 0;
}

function sharedWords(a: string, b: string): number {
	const other = new Set(words(b).map((word) => word.text));
	return words(a).filter((word) => other.has(word.text)).length;
}

/** How much of a text's words another one holds, 0 to 1. */
export function shareOfWords(text: string, of: string): number {
	const count = words(text).length;
	return count === 0 ? 0 : sharedWords(text, of) / count;
}

/** Where a run of words stands in a text, or null. */
function findRun(
	text: readonly Word[],
	run: readonly string[]
): { start: number; end: number } | null {
	for (let at = 0; at + run.length <= text.length; at++) {
		if (run.every((word, n) => text[at + n].text === word)) {
			return { start: text[at].start, end: text[at + run.length - 1].end };
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Old work
// ---------------------------------------------------------------------------

/** Going back to something, whatever it is. */
const GOES_BACK = setOf('again resume continue reopen yesterday');
const GOES_BACK_PHRASE =
	/\b(?:(?:go|come|get|went) back|back (?:to|on|in)|pick(?:ed|ing)? (?:\w+ ){0,3}up|pick up|left off|last (?:time|week|night)|we (?:did|had|were|discussed|decided|talked|started|tried)|re-open)\b/i;
/** Points at old work when its name follows: "that rate limit spike", "the old auth one". */
const POINTS_AHEAD = setOf('that those old previous earlier last');
const POINTS_WITHIN = 4;

/** The words of a tab's name that tell it from another. */
function nameWords(tab: RosterTab): string[] {
	return words(tab.name ?? '')
		.map((word) => word.text)
		.filter((word) => word.length > 1);
}

/** The user says that they are going back, to anything at all. */
function goesBack(utterance: string): boolean {
	return (
		GOES_BACK_PHRASE.test(utterance) || words(utterance).some((word) => GOES_BACK.has(word.text))
	);
}

/**
 * Whether the user asked for this old tab, rather than for work that shares a
 * word with it. "Add a rate limiter" is new work, "pick up that rate limit spike"
 * is not.
 */
export function asksForOldTab(utterance: string, tab: RosterTab): boolean {
	if (goesBack(utterance)) return true;
	const said = words(utterance).map((word) => word.text);
	const name = nameWords(tab);
	if (name.length > 0 && name.every((word) => said.includes(word))) return true;
	return said.some(
		(word, at) =>
			POINTS_AHEAD.has(word) &&
			said.slice(at + 1, at + 1 + POINTS_WITHIN).some((near) => name.includes(near))
	);
}

// ---------------------------------------------------------------------------
// "The auth one"
// ---------------------------------------------------------------------------

const THE_X_ONE = /\bthe ((?:[\w-]+ ){1,3})(?:one|thing|stuff)\b/i;

/** What stands for the thing in "the auth one", or null. */
function vagueWords(utterance: string): string[] | null {
	const match = THE_X_ONE.exec(utterance);
	return match ? words(match[1]).map((word) => word.text) : null;
}

export interface NamedTab {
	agent: RosterAgent;
	tab: RosterTab;
}

/**
 * The tabs a vague "do the auth one" can mean, when it can mean more than one.
 * Empty when it names one, or none, or is not vague: going back to something
 * means the last of them, and a named agent settles it.
 *
 * @param inFront The last words of the tab in front. When they hold the same
 *   word, the user is answering them: "the auth one, or the billing one?"
 */
export function vagueMatches(
	utterance: string,
	roster: readonly RosterAgent[],
	inFront = ''
): NamedTab[] {
	const vague = vagueWords(utterance);
	if (!vague || vague.length === 0 || goesBack(utterance)) return [];
	const front = new Set(words(inFront).map((word) => word.text));
	if (vague.every((word) => front.has(word))) return [];

	const said = new Set(words(utterance).map((word) => word.text));
	const named = roster.filter((agent) => {
		const name = words(agent.name).map((word) => word.text);
		return name.length > 0 && name.every((word) => said.has(word));
	});
	const matches = (named.length > 0 ? named : roster).flatMap((agent) =>
		agent.tabs
			.filter((tab) => {
				const name = nameWords(tab);
				return vague.every((word) => name.includes(word));
			})
			.map((tab) => ({ agent, tab }))
	);
	if (matches.length < 2) return [];
	return matches.sort((a, b) => (b.tab.lastActiveAt ?? 0) - (a.tab.lastActiveAt ?? 0));
}

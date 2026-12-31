/**
 * What the user's own words say, for the routing rules that may not be left to a
 * model: what the agent is sent, whether an old tab was asked for, and whether
 * "the auth one" names one thing or two.
 *
 * A model chooses the target. It does not choose the words: it translates Farsi,
 * tidies a sentence into another one, and calls a shared word a return to old
 * work. These read English, Farsi, and Farsi in Latin letters.
 */

import type { RosterAgent, RosterTab } from '../../../shared/acappella/protocol';

interface Word {
	text: string;
	start: number;
	end: number;
}

function words(text: string): Word[] {
	return [...text.matchAll(/[\p{L}\p{N}](?:[\p{L}\p{N}]|\p{M}|\u200c)*/gu)].map((match) => ({
		text: normal(match[0]),
		start: match.index,
		end: match.index + match[0].length,
	}));
}

/** One spelling per word: Farsi is typed with two kinds of yeh and kaf, and with joiners. */
function normal(word: string): string {
	return word
		.toLowerCase()
		.replace(/\u200c|\u0654/g, '')
		.replace(/ي/g, 'ی')
		.replace(/ك/g, 'ک');
}

const setOf = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).map(normal));

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

/** Words that can stand before the name of who a request is for. */
const BEFORE_NAME = setOf(
	`hey ok okay um uh so please can could would will you go to ask tell have get let in on at over
	switch take me send give hand the open for agent tab
	به از در تو توی برو بگو بپرس ایجنت تب لطفا
	be az dar too tooye boro begoo begu bego bepors lotfan`
);
/** Words that join the name to the request. */
const AFTER_NAME = setOf(
	'to and that agent tab please که بگو بپرس تب ایجنت ke begoo begu bego bepors'
);
/** With one of these, a name is somebody spoken to and not part of the work. */
const ADDRESSES = setOf('ask tell agent tab ایجنت تب');
const JOINS = setOf('to and that که بگو بپرس ke begoo begu bego bepors');
/** Words of an address that no list holds, as a name said in another script. */
const UNKNOWN_IN_ADDRESS = 2;

/** "in a new tab": where the work goes, and nothing the agent can use. */
const IN_A_NEW_TAB =
	/[\s,]+(?:(?:in|into|on) an? (?:new|fresh|separate) tab|(?:تو|توی|در) (?:یه|یک) تب (?:جدید|تازه)|(?:too|tooye|dar) (?:ye|yek) tab(?:e)? (?:jadid|taze))\s*[.!?]*$/iu;

/** "the same for the API": the request itself was said a line ago. */
const LEANS_BACK = setOf('same too also همین همینو همینطور hamin hamino hamintor');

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

const ABOUT = setOf('about regarding درباره دربارهی راجع darbare darbareye darbareh raje rajebe');

/** "Ask" and "tell", which say that somebody is to get words. */
const TELLS = setOf('ask tell بگو بپرس begoo begu bego bepors');
/** "Tell me" is to Maestro. */
const TO_ME = setOf('me us');
const TO_ME_FARSI = setOf('بهم بهمن behem beman');

/**
 * Whether the user asks for an agent to be told something. That is a request, even
 * when a model reads it as going to that agent: going there sends nothing, and the
 * question would be lost.
 */
export function tellsAnAgent(utterance: string): boolean {
	const said = words(utterance).map((word) => word.text);
	return said.some((word, at) => {
		if (!TELLS.has(word) || TO_ME.has(said[at + 1] ?? '')) return false;
		const toMe = `${said[at - 2] ?? ''}${said[at - 1] ?? ''}`;
		return !TO_ME_FARSI.has(said[at - 1] ?? '') && !TO_ME_FARSI.has(toMe);
	});
}

// ---------------------------------------------------------------------------
// Going somewhere, and nothing else
// ---------------------------------------------------------------------------

/** What people put in front of what they want. */
const POLITE = setOf(
	`hey ok okay um uh so well now just please can could would will you i id want wanna need like to lets let me s d ll
	لطفا میشه خب lotfan mishe khob`
);
const POLITE_END = setOf('please thanks now لطفا lotfan merci mersi');
/** A word that goes somewhere, with what has to follow it. Null: nothing has to. */
const ENGLISH_MOVES: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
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
const FARSI_MOVES = setOf(
	`برگرد برگردیم برو بریم نشون نشونم سوییچ
	bargard bargardim boro berim neshoon neshoonam neshun`
);
/** Two words together: "باز" alone is "again", and "ببر" alone can be "raise it". */
const FARSI_MOVES_WITH: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	['باز', setOf('کن')],
	['baz', setOf('kon')],
	['منو', setOf('ببر')],
	['mano', setOf('bebar')],
]);
/** More follows, or something is asked. */
const ADDS = setOf('and then و بعد va baad');
const ASKS_FARSI = setOf(
	`چی چه چیه چرا چطور چطوری چجوری کی کجا کدوم کدام آیا چند
	chi che chie chera chetor chetori chejoori ki koja kodoom kodum aya chand`
);
/** "Show me why" is a question. "Take me to what we did" and "show me where" are not. */
const ASKS_TO_BE_SHOWN = setOf('what which how why who when whether if');
/** Words that stand around a name and say nothing by themselves. */
const AROUND_NAME = setOf(
	`the a that this one thing stuff tab agent to in on at of my
	اون آن این همون که مال بود رو را تب ایجنت
	oon un in hamoon hamun ke mal male bood bud ro ra`
);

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
	const needs = ENGLISH_MOVES.get(first);
	const next = said[at + 1]?.text ?? '';
	const inEnglish = needs === null || (needs?.has(next) ?? false);
	const inFarsi = said.some(
		(word, n) =>
			FARSI_MOVES.has(word.text) || FARSI_MOVES_WITH.get(word.text)?.has(said[n + 1]?.text ?? '')
	);
	if (!inEnglish && !inFarsi) return false;

	if (said.some((word) => ADDS.has(word.text) || ASKS_FARSI.has(word.text))) return false;
	if (first === 'show' && said.some((word) => ASKS_TO_BE_SHOWN.has(word.text))) return false;
	// "Go back to auth. What broke?" A pause with more behind it is more to do.
	const from = inEnglish ? said[at].start : 0;
	return !PAUSE.test(utterance.slice(from, said[said.length - 1].start));
}

// ---------------------------------------------------------------------------
// Fillers
// ---------------------------------------------------------------------------

/** Sounds with no meaning. "er" is not one: an ER diagram is. */
const HUM = /^(?:u+m+|u+h+m*|e+rm+|e+m{2,}|اوم+|ا+م{2,})$/;
/** Words that mean something, unless they stand alone between two commas. */
const ASIDES: readonly string[][] = [
	['you', 'know'],
	['می‌دونی'],
	['خب'],
	['چیز'],
	['midooni'],
	['midoni'],
	['miduni'],
	['khob'],
	['chiz'],
].map((aside) => aside.map(normal));

const PAUSE = /[,،;:.!?؟…]/;
const COMMA = /[,،]/;
const SENTENCE_END = /[.!?؟]/;
/** Words somebody quotes are not theirs to tidy. */
const QUOTES = /["`“”«»]/;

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
		const aside = ASIDES.find((phrase) => phrase.every((word, n) => said[at + n]?.text === word));
		const { start } = said[at];
		const last = said[at + (aside?.length ?? 1) - 1];
		const next = said[at + (aside?.length ?? 1)];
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
			(keepsAfter ? after.replace(/^\s*[,،]\s*$/, next ? ', ' : '') : `${before.trimEnd()} `) +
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

	const comma = /^\s*[,:،]/.test(utterance.slice(said[at - 1].end));
	const next = said[at].text;
	const before = said.slice(0, nameAt).map((word) => word.text);
	const isAddress = namesAgent
		? comma || JOINS.has(next) || [...before, next].some((word) => ADDRESSES.has(word))
		: next === 'tab' || next === 'تب' || before.at(-1) === 'تب';
	if (!isAddress) return 0;
	while (at < said.length && AFTER_NAME.has(said[at].text)) at++;
	return at < said.length ? at : 0;
}

function sharedWords(a: string, b: string): number {
	const other = new Set(words(b).map((word) => word.text));
	return words(a).filter((word) => other.has(word.text)).length;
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
const GOES_BACK = setOf(
	`again resume continue reopen yesterday
	برگرد برگردیم برگشتن دوباره ادامه دیروز قبلا
	bargard bargardim dobare dobareh edame edameh dirooz diruz ghablan`
);
const GOES_BACK_PHRASE =
	/\b(?:(?:go|come|get|went) back|back (?:to|on|in)|pick(?:ed|ing)? (?:\w+ ){0,3}up|pick up|left off|last (?:time|week|night)|we (?:did|had|were|discussed|decided|talked|started|tried)|re-open)\b/i;
/** Points at old work when its name follows: "that rate limit spike", "the old auth one". */
const POINTS_AHEAD = setOf(
	`that those old previous earlier last
	اون آن همون همان
	oon un hamoon hamun`
);
/** Farsi puts these after the name. */
const POINTS_BEHIND = setOf('قدیمی قبلی پیشین ghadimi ghabli');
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
	const near = (from: number, to: number): boolean =>
		said.slice(Math.max(0, from), to).some((word) => name.includes(word));
	return said.some(
		(word, at) =>
			(POINTS_AHEAD.has(word) && near(at + 1, at + 1 + POINTS_WITHIN)) ||
			(POINTS_BEHIND.has(word) && near(at - POINTS_WITHIN, at))
	);
}

// ---------------------------------------------------------------------------
// "The auth one"
// ---------------------------------------------------------------------------

const THE_X_ONE = /\bthe ((?:[\w-]+ ){1,3})(?:one|thing|stuff)\b/i;
const FARSI_THAT = setOf('اون آن oon un');
const FARSI_OBJECT = setOf('رو را ro ra');
const LONGEST_X = 4;

/** What stands for the thing in "the auth one" or "oon auth ro", or null. */
function vagueWords(utterance: string): string[] | null {
	const english = THE_X_ONE.exec(utterance);
	if (english) return words(english[1]).map((word) => word.text);
	const said = words(utterance).map((word) => word.text);
	const that = said.findIndex((word) => FARSI_THAT.has(word));
	if (that < 0) return null;
	const object = said.findIndex((word, at) => at > that + 1 && FARSI_OBJECT.has(word));
	if (object < 0 || object - that - 1 > LONGEST_X) return null;
	return said.slice(that + 1, object);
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

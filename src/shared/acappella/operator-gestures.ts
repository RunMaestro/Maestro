/**
 * The Operator's ear for gestures: "scroll history down ten", "go to the
 * bottom", "press refresh", "open the third entry", "show me the Anthropic
 * usage" with the Usage Dashboard up.
 *
 * A scroll is read with the grammar `maestro-cli nav scroll` reads
 * (`parseScrollWords`), so a phrase said and the same phrase typed are one
 * request. A press is only NAMED here: what is on screen is the renderer's to
 * know, so a name nothing answers to comes back as a spoken refusal, and a
 * button that stops, deletes or publishes comes back as a question.
 */

import {
	gestureAreaNamed,
	parseScrollWords,
	type GestureArea,
	type PressMode,
	type PressRequest,
} from '../interfaceGestures';
import type { NavigateIndex } from '../navigateFields';
import type { OperatorAction } from './operator';
import { spokenNumber } from './speech-text';

const SCROLL = /^(?:(?:keep|start) )?scroll(?:ing)? (.+)$/;
/** "Page down", "page up in the chat". */
const PAGE = /^page (up|down)(?: (?:in|on|of) (.+))?$/;
/** "Go to the bottom", "jump back up to the top of the chat", "bottom of history". */
const END =
	/^(?:(?:go|jump|skip|get|take me|bring me)(?: back)?(?: all the way)?(?: up| down)? to )?(?:the )?(?:very )?(top|bottom)( of .+)?$/;

/** The scroll a (normalized) sentence asks for, or null. */
export function matchScroll(text: string): OperatorAction | null {
	const page = PAGE.exec(text);
	const end = END.exec(text);
	const words = page
		? `${page[2] ?? ''} ${page[1]} one page`
		: end && (end[2] || /^\S+ .*\bto\b/.test(text))
			? `${end[1]} ${end[2] ?? ''}`
			: SCROLL.exec(text)?.[1];
	if (!words) return null;
	const scroll = parseScrollWords(words);
	return scroll.ok ? { kind: 'navigate', request: { action: 'scroll', ...scroll.words } } : null;
}

/** Verbs that only ever mean a finger on the screen. "Hit" does when what is hit is a control. */
const PRESS =
	/^(?:(?:press|click|tap)(?: on)?|hit(?=.* (?:button|tab|link|switch|toggle|icon)$)) (?:the |that |this )?(.+)$/;
/** Keys, which are typed and not pressed on screen. */
const KEY_NAME = /^(?:enter|return|escape|esc|tab|space|delete key|backspace)(?: key)?$/;
/** "Select the third entry", "open the last history entry", "expand the first row in the files panel". */
const PLACE =
	/^(press|click|tap|hit|select|choose|pick|open|show me|show|expand|collapse)(?: on)? (?:the )?(\S+) (?:(.+?) )?(?:entry|row|item|result|one)(?: (?:in|on|of|from) (.+))?$/;
const FOLD = /^(expand|unfold|collapse|fold)(?: up)? (?:the |that |this )?(.+)$/;
const PICK = /^(?:select|choose|pick) (?:the |that |this )?(.+)$/;
/**
 * "Focus the search box", "click into the name field": only with a noun for a
 * box. "Focus ON the code editor" is what an agent is told to work on.
 */
const FOCUS =
	/^(?:focus|(?:click|tap) (?:in|into)|put (?:the |my )?(?:cursor|caret|focus) in(?:to)?) (?:the |that |this )?((?!on |the |that |this ).+ (?:field|box|input|editor|dropdown))$/;
/** "... in the left panel": where to look, when the last words name a place. */
const IN_AREA = /^(.+?) (?:in|on|from) (.+)$/;

/** A control's name is a few words. More than that is a sentence for an agent. */
const MAX_NAME_WORDS = 7;
/**
 * Words that make it a sentence and not a name: how it opens ("pick a good
 * name", "press on with", "click handler", "tap targets"), or a verb inside it
 * ("the save button is broken").
 */
const NOT_A_NAME =
	/^(?:a|an|me|us|some|any|your|what|which|whether|how|one|with|through|for|handlers?|targets?|events?)\b|\b(?:is|are|was|were|should|must|needs?|when|because)\b|^(?:it|this|that|there|here)$/;
/** A noun only the screen has: "expand the src folder", not "expand the test coverage". */
const SCREEN_NOUN =
	/ (?:folder|group|section|row|entry|item|button|tab|link|switch|toggle|icon|menu)$/;
/**
 * A whole panel. The Operator has its own grammar for the panels there are, so
 * one it does not know is a control that does not exist, not a row to fold.
 */
const PANEL_NAME = /\b(?:panel|sidebar|side bar|pane|drawer|(?:left|right) bar)\b/;

function placeSaid(word: string): NavigateIndex | null {
	if (word === 'last' || word === 'bottom') return 'last';
	if (word === 'top') return 1;
	const said = spokenNumber(word);
	return said?.ordinal ? said.value : null;
}

const press = (request: Omit<PressRequest, 'action'>): OperatorAction => ({
	kind: 'press',
	request: { action: 'press', ...request },
});

/** A name, with the place it was said to be in taken off the end. */
function named(words: string, mode: PressMode): OperatorAction | null {
	const placed = IN_AREA.exec(words);
	const area = placed ? gestureAreaNamed(placed[2]) : null;
	const name = area ? placed![1] : words;
	if (name.split(' ').length > MAX_NAME_WORDS) return null;
	if (KEY_NAME.test(name) || NOT_A_NAME.test(name)) return null;
	return press({ name, ...(area ? { area } : {}), ...(mode !== 'press' ? { mode } : {}) });
}

/**
 * The press a sentence plainly asks for, or null: a pressing verb and a name,
 * or an entry by its place. Read before the catalog, because "click settings"
 * names what is on screen and "open settings" does not.
 */
export function matchPress(text: string): OperatorAction | null {
	const place = PLACE.exec(text);
	const index = place ? placeSaid(place[2]) : null;
	if (place && index !== null) {
		// "The last history entry" and "the last entry in history" both name History.
		const where = place[4] ?? place[3];
		const area: GestureArea | null = where ? gestureAreaNamed(where) : null;
		if (where && !area) return null;
		const verb = place[1];
		const mode: PressMode =
			verb === 'expand' || verb === 'collapse'
				? verb
				: /^(?:open|show)/.test(verb)
					? 'open'
					: 'press';
		return press({
			index,
			...(area ? { area } : {}),
			...(mode !== 'press' ? { mode } : {}),
		});
	}
	const field = FOCUS.exec(text)?.[1];
	if (field) return named(field, 'focus');
	// A press release is a thing to write.
	const name =
		/^press releases?\b/.test(text) && !SCREEN_NOUN.test(text) ? null : PRESS.exec(text)?.[1];
	return name ? named(name, 'press') : null;
}

/**
 * "Expand X", "collapse X", "select X", read last: the same verbs open panels,
 * surfaces and agents, and those have the first claim on them. They are also
 * things to ask an agent for ("expand the test coverage"), so the match is
 * `certain` only when the words say it is on screen: a noun only the screen
 * has, or the panel it is in.
 */
export function matchLoosePress(text: string): { action: OperatorAction; certain: boolean } | null {
	const fold = FOLD.exec(text);
	const words = fold?.[2] ?? PICK.exec(text)?.[1];
	if (!words) return null;
	const mode = !fold ? 'press' : /^(?:expand|unfold)$/.test(fold[1]) ? 'expand' : 'collapse';
	const action = named(words, mode);
	if (action?.kind !== 'press') return null;
	const { area, name = '' } = action.request;
	if (PANEL_NAME.test(name)) return null;
	return { action, certain: area !== undefined || SCREEN_NOUN.test(name) };
}

/** Said of the modal on top by name: "close the usage dashboard", "get out of settings". */
const CLOSE_NAMED =
	/^(?:close|dismiss|hide|exit|leave|get out of) (?:the |this |my )?(.+?)(?: (?:modal|dialog|window|panel|page))?$/;

/** Close the modal on top, when the words name that one and no other. */
export function matchCloseModal(
	text: string,
	modal: string | undefined,
	score: (spoken: string, name: string) => number
): OperatorAction | null {
	const said = modal ? CLOSE_NAMED.exec(text)?.[1] : undefined;
	return said && score(said, modal!) >= SEEN_TAB_SCORE ? { kind: 'dismiss' } : null;
}

const SHOW_TAB =
	/^(?:(?:show me|show|open|go to|switch to|jump to|select|see|view|display|pull up|bring up|take me to) )(?:the |my )?(.+?)$/;
const TAB_NOUN = / (?:tab|page|section|view)$/;
/** A tab must be named nearly whole: one that only resembles the words is not the one on screen. */
const SEEN_TAB_SCORE = 0.9;

/**
 * "Show me the Anthropic usage" while the modal on top has a tab called that.
 * What the user is looking at wins over an agent or a dashboard of the same name.
 */
export function matchSeenTab(
	text: string,
	tabs: readonly string[] | undefined,
	score: (spoken: string, name: string) => number
): OperatorAction | null {
	if (!tabs?.length) return null;
	const said = SHOW_TAB.exec(text)?.[1] ?? (TAB_NOUN.test(text) ? text : null);
	if (!said) return null;
	let best: { name: string; score: number } | null = null;
	for (const name of tabs) {
		const fit = Math.max(score(said, name), score(said.replace(TAB_NOUN, ''), name));
		if (fit >= SEEN_TAB_SCORE && fit > (best?.score ?? 0)) best = { name, score: fit };
	}
	if (!best) return null;
	return {
		kind: 'press',
		request: { action: 'press', name: best.name, area: 'modal' },
		seen: true,
	};
}

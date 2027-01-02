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
import { normalizeSpokenPhrase, spokenNumber } from './speech-text';
import type { AgentAudience, FleetMember } from './fleet-request';
import type { WorkspaceQuestion } from './workspace-questions';
import { UI_SURFACES, type UiSurface } from '../uiSurfaces';
import type { PressRequest } from '../interfaceGestures';
import {
	MAX_NAVIGATE_INDEX,
	type NavigateDirection,
	type NavigateIndex,
	type NavigateRequest,
	type PanelMode,
	type PanelSide,
	type RightPanelTabId,
	type UnreadFilterMode,
	type UnreadFilterScope,
} from '../interfaceNavigation';

/** Which way "unread" walks the Left Bar, matching the Next / Previous Unread shortcuts. */
export type OperatorUnreadDirection = NavigateDirection;

/** A tab the Operator can open on the agent in front. */
export type OperatorTabKind = 'ai' | 'terminal' | 'browser';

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
	/**
	 * A keyboard walk or filter, as `maestro-cli nav` runs it: Next / Previous
	 * Unread, Agent, and Tab, the unread filters, "where am I", and a scroll.
	 */
	| { kind: 'navigate'; request: NavigateRequest }
	/** A modal or dashboard by its `maestro-cli open` name, optionally on one of its tabs. */
	| { kind: 'open-surface'; surface: string; tab?: string }
	/**
	 * The Left Bar or the Right Bar opened, closed, or flipped, as `maestro-cli
	 * nav panel` does it. A `tab` turns the Right Bar to Files, History or Auto Run.
	 */
	| { kind: 'panel'; side: PanelSide; mode: PanelMode; tab?: RightPanelTabId }
	/**
	 * One command palette row, run by id as `maestro-cli nav command` runs it.
	 * This is what gives the voice everything Cmd+K lists. The label rides along
	 * for the acknowledgement and the log; the id is what runs.
	 */
	| { kind: 'run-command'; id: string; label: string }
	/** Escape: close the modal on top, as `maestro-cli nav dismiss` does. */
	| { kind: 'dismiss' }
	/** The file Fuzzy File Search ranks first for `query`, opened on the agent in front. */
	| { kind: 'open-file'; query: string }
	/**
	 * Point the browser tab in front at an address (opening one when no browser
	 * tab is in front). The address is whatever the user said: the renderer
	 * resolves it the way the address bar resolves typing.
	 */
	| { kind: 'browse'; address: string }
	/** A new tab on the agent in front. A browser tab carries its address. */
	| { kind: 'open-tab'; tab: OperatorTabKind; url?: string }
	/** Close the tab in front, as its close button does (reopen brings it back). */
	| { kind: 'close-tab' }
	/**
	 * Type into the box that has focus, or the composer of the tab in front, as
	 * `maestro-cli nav type` does. `submit` sends it ("dictate ... and send it").
	 * `dictated` marks a sentence that opened with the word "dictate", which is
	 * never a request for an agent; "type X here" can be ("type errors show up
	 * here"), so only a dictated line is typed while the session talks to an agent
	 * (`operatorPlanActs()`).
	 */
	| { kind: 'composer-input'; text: string; submit?: boolean; dictated?: true }
	/**
	 * Type into the agent's terminal: `submit` presses Enter ("run ..."), and
	 * without it the text waits at the prompt ("type ..."). The session only
	 * passes `submit` through for push-to-talk; heard without a press, a run is
	 * typed and confirmed first (see `matchTerminalRunAnswer`).
	 */
	| {
			kind: 'terminal-input';
			text: string;
			submit: boolean;
			/** A terminal already chosen (the one a confirmed run was typed into). */
			target?: OperatorTerminalTarget;
	  }
	/**
	 * Press what is on screen by its name, as `maestro-cli nav press` does. `seen`
	 * marks a name read off the screen before the sentence was planned (a tab of
	 * the modal on top), so it is a command to whoever is listening; "press the
	 * login button" said to an agent is work for the agent.
	 */
	| { kind: 'press'; request: PressRequest; seen?: true }
	/** Say which agents are working right now. */
	| { kind: 'report-working' }
	/** Answer a question about Maestro ("how many unread tabs do I have"), from `maestro-cli nav overview`. */
	| { kind: 'answer'; question: WorkspaceQuestion }
	/**
	 * Send one request to many agents ("ask every agent with worktrees to ..."),
	 * each in a new background tab, as `maestro-cli dispatch --new-tab` does. It
	 * is performed twice: without `members` it finds the agents and comes back as
	 * a question that names them, and a yes performs it with them.
	 */
	| { kind: 'ask-agents'; audience: AgentAudience; prompt: string; members?: FleetMember[] };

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

/** The terminal tab a `terminal-input` wrote to. */
export interface OperatorTerminalTarget {
	agentSessionId: string;
	tabId: string;
	tabName?: string;
}

/** What performing an action did. `spoken` is the one line the Operator says back. */
export interface OperatorResult {
	ok: boolean;
	spoken: string;
	/**
	 * The screen already shows what happened (a panel folded, a modal opened), so
	 * the line was flashed on screen and is not said aloud. The Operator speaks
	 * only what the screen does not show: a spoken "Opening Settings." holds the
	 * floor for a second the user wanted for the next command.
	 */
	quiet?: boolean;
	/**
	 * The line is what the user asked for, so it is said even when more actions
	 * follow in the same breath. An acknowledgement is not: the last step speaks.
	 */
	answer?: true;
	landing?: OperatorLanding;
	/** Set by a `terminal-input`: the tab the text went to. */
	terminal?: OperatorTerminalTarget;
	/**
	 * The action was held back because it needs a yes first (a button that stops,
	 * deletes or publishes something). `spoken` asks; this is what a yes runs.
	 */
	confirm?: OperatorAction;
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
const TRAILING_FILLER = /(?:\s+(?:please|right now|now|thanks|thank you))+$/;

const UNREAD =
	/^(?:(?:go|jump|skip|move|take me|bring me|switch|show me|show|read me|read|give me|pull up|open|whats|what is)\s+(?:to\s+)?)?(?:the\s+|my\s+)?(?:(next|first|previous|prev|last)\s+)?unread(?:\s+(tab|tabs|agent|agents|one|message|messages|conversation|thing))?$/;
/** "Unread tabs", "show unread agents": a plural with no direction names the filtered list. */
const UNREAD_LIST = /^(?:tabs|agents)$/;
const UNREAD_WHATS_NEXT = /^(?:whats|what is)\s+(?:next|waiting|unread)$/;

// Interface commands. Every one is anchored to the whole utterance, so a longer
// request that happens to contain one ("open a new tab and ask it ...") still
// goes to the Brain.

/**
 * The words of a walk to the next or previous agent or tab. A walk is read by
 * vocabulary, not by sentence shape, because people say it every way round:
 * "next tab", "go back a tab", "one tab back", "move one tab to the right",
 * "tab over", "agent up". Every word must be one of these, so "the tab to the
 * right has it" is not a walk.
 */
type StepNoun = 'agent' | 'tab';

const STEP_NOUNS: Record<string, StepNoun> = {
	agent: 'agent',
	tab: 'tab',
	conversation: 'tab',
	chat: 'tab',
};

/**
 * Which way each word walks. The Left Bar is a column, so up and down walk
 * agents; the tab strip is a row, so left and right walk tabs.
 */
const STEP_DIRECTIONS: Record<string, { direction: NavigateDirection; only?: StepNoun }> = {
	next: { direction: 'next' },
	forward: { direction: 'next' },
	over: { direction: 'next' },
	right: { direction: 'next', only: 'tab' },
	down: { direction: 'next', only: 'agent' },
	previous: { direction: 'previous' },
	prev: { direction: 'previous' },
	back: { direction: 'previous' },
	left: { direction: 'previous', only: 'tab' },
	up: { direction: 'previous', only: 'agent' },
};

/** The words a walk may be wrapped in: the motion verb, "one", "a", "to the". */
const STEP_FILLER = new Set('go jump switch move skip flip take me to the a one'.split(' '));

/** A direction said alone walks the tab strip: "next", "previous". */
const BARE_STEP = new Set(['next', 'previous', 'prev']);

/** The walk a whole (normalized) utterance is, or null. */
function matchStep(text: string): { noun: StepNoun; direction: NavigateDirection } | null {
	let noun: StepNoun | null = null;
	let direction: NavigateDirection | null = null;
	let bare = false;
	for (const word of text.split(' ')) {
		if (STEP_FILLER.has(word)) continue;
		const named = STEP_NOUNS[word];
		if (named) {
			if (noun) return null;
			noun = named;
			continue;
		}
		const step = STEP_DIRECTIONS[word];
		if (!step || (direction && direction !== step.direction)) return null;
		direction = step.direction;
		bare ||= BARE_STEP.has(word);
	}
	if (!direction) return null;
	if (!noun) return bare ? { noun: 'tab', direction } : null;
	// "Agent left" and "tab up" name a direction the noun does not walk in.
	for (const word of text.split(' ')) {
		const only = STEP_DIRECTIONS[word]?.only;
		if (only && only !== noun) return null;
	}
	return { noun, direction };
}

/** The words a place may be wrapped in: "go to", "switch back to the", "my". */
const PLACE_LEAD =
	/^(?:(?:go|jump|switch|move|skip|flip|head|hop|take me|bring me)\s+)?(?:back\s+)?(?:to\s+)?(?:the\s+|my\s+)?/;

/**
 * What a recogniser writes for "two" and "four" after a noun. Read only as these
 * whole two-word utterances, where "to" and "for" cannot be the preposition.
 */
const PLACE_HOMOPHONES: Record<string, { noun: StepNoun; index: number }> = {
	'tab to': { noun: 'tab', index: 2 },
	'tab too': { noun: 'tab', index: 2 },
	'tab for': { noun: 'tab', index: 4 },
	'agent for': { noun: 'agent', index: 4 },
};

/**
 * An agent or tab named by its place, as a whole (normalized) utterance: the
 * noun then a count ("tab two", "agent number three", "tab 3"), or a place
 * then the noun ("third agent", "the first tab", "last tab"). Every word must
 * be one of those, so "tab two is broken" is not a place.
 */
function matchPlace(text: string): { noun: StepNoun; index: NavigateIndex } | null {
	const homophone = PLACE_HOMOPHONES[text];
	if (homophone) return homophone;
	const words = text.replace(PLACE_LEAD, '').split(' ');
	let noun: StepNoun | undefined;
	let index: NavigateIndex;
	if (STEP_NOUNS[words[0]]) {
		noun = STEP_NOUNS[words[0]];
		const count = words[1] === 'number' ? words.slice(2) : words.slice(1);
		const said = count.length === 1 ? spokenNumber(count[0]) : null;
		if (!said || said.ordinal) return null;
		index = said.value;
	} else if (words.length === 2 && STEP_NOUNS[words[1]]) {
		noun = STEP_NOUNS[words[1]];
		if (words[0] === 'last') index = 'last';
		else {
			const said = spokenNumber(words[0]);
			if (!said?.ordinal) return null;
			index = said.value;
		}
	} else return null;
	if (index !== 'last' && index > MAX_NAVIGATE_INDEX) return null;
	return { noun, index };
}

const WHERE =
	/^(?:where\s+(?:am\s+i|are\s+we)|(?:which|what)\s+(?:agent|tab)\s+(?:is\s+this|am\s+i\s+(?:on|in)|is\s+(?:open|active|this))|(?:what|which)\s+(?:modal|dialog|window|dashboard|screen)\s+(?:is\s+(?:open|this|on\s+top)|am\s+i\s+(?:on|in))|what(?:\s+is|s)\s+on\s+top|what\s+am\s+i\s+looking\s+at)$/;

/**
 * A question about who is working, answered out loud. "Show running agents" is
 * not one: asking to SEE them opens the agent switcher (Cmd+O), whose first
 * section is the agents at work (see `VOICE_SURFACE_ALIASES` in
 * `operator-intent.ts`).
 */
const WORKING =
	/^(?:(?:what|which|who)(?:s|\s+is|\s+are)?\s+(?:agents?\s+)?(?:are\s+|is\s+)?(?:running|working|busy|thinking)|tell\s+me\s+(?:the\s+)?(?:running|working|busy)\s+agents|(?:is\s+)?any(?:one|thing|\s+agents?)\s+(?:running|working|busy))$/;

/** Utterances that switch an unread filter on; group 1, when present, names its scope. */
const UNREAD_FILTER_ON: readonly RegExp[] = [
	/^(?:show|filter|display|list)\s+(?:me\s+)?(?:only\s+)?(?:the\s+)?unread(?:\s+(agents?|tabs?))?(?:\s+only)?$/,
	/^(?:only\s+)?unread(?:\s+(agents?|tabs?))?\s+only$/,
	/^only\s+unread(?:\s+(agents?|tabs?))?$/,
	/^(?:filter|hide)\s+(?:by\s+|out\s+)?(?:the\s+)?read(?:\s+(agents?|tabs?))?$/,
	/^(?:turn|switch)\s+on\s+(?:the\s+)?unread(?:\s+(agents?|tabs?))?(?:\s+filters?)?$/,
	/^unread\s+(?:(agents?|tabs?)\s+)?filters?\s+on$/,
	/^unread\s+(agents|tabs)$/,
];

/** Utterances that switch an unread filter off; group 1, when present, names its scope. */
const UNREAD_FILTER_OFF: readonly RegExp[] = [
	/^show\s+(?:me\s+)?(?:all|everything)(?:\s+(?:the\s+)?(agents?|tabs?))?$/,
	/^show\s+(?:all\s+)?(?:the\s+)?read(?:\s+(agents?|tabs?))?\s+too$/,
	/^(?:clear|remove|reset|drop)\s+(?:the\s+|all\s+)?(?:unread\s+)?(?:(agents?|tabs?)\s+)?filters?$/,
	/^(?:turn|switch)\s+off\s+(?:the\s+)?unread(?:\s+(agents?|tabs?))?(?:\s+(?:filters?|only))?$/,
	/^stop\s+(?:filtering|showing\s+(?:only\s+)?unread)(?:\s+(agents?|tabs?))?$/,
	/^unread\s+(?:(agents?|tabs?)\s+)?(?:filters?\s+)?off$/,
];

const OPEN_VERB = '(?:open|create|make|start|add|launch|give\\s+me|bring\\s+up|pull\\s+up)';
/** What a person calls a tab that has not been used yet. */
const NEW_WORD = '(?:new|fresh|blank)';
const NEW_AI_TAB = new RegExp(
	`^(?:${OPEN_VERB}\\s+)?(?:a\\s+)?${NEW_WORD}\\s+(?:(?:ai|chat|agent)\\s+)?(?:tab|chat|conversation)$`
);
/** "a new terminal", or a verb and a terminal: a bare "terminal" is too thin to act on. */
const NEW_TERMINAL = new RegExp(
	`^(?:${OPEN_VERB}\\s+(?:a\\s+|the\\s+)?(?:${NEW_WORD}\\s+)?|(?:a\\s+)?${NEW_WORD}\\s+)(?:terminal|shell)(?:\\s+tab)?$`
);
const NEW_BROWSER = new RegExp(
	`^(?:${OPEN_VERB}\\s+(?:a\\s+|the\\s+)?(?:${NEW_WORD}\\s+)?|(?:a\\s+)?${NEW_WORD}\\s+)(?:web\\s+)?browser(?:\\s+tab)?$`
);
const CLOSE_TAB =
	/^(?:close|kill)\s+(?:this|the|current|that)?\s*(?:current\s+)?(?:tab|chat|conversation|browser(?:\s+tab)?)$/;

/**
 * "Run <command> in the terminal" / "type <command> in the terminal". Read from
 * the RAW utterance: normalizing would strip the flags and punctuation a shell
 * command is made of.
 */
const TERMINAL_INPUT =
	/^\s*(?:(?:ok|okay|hey|please|now)[\s,]+)*(run|execute|type|enter)\s+(.+?)\s+(?:in|into|on)\s+(?:the\s+|a\s+|my\s+)?(?:terminal|shell)(?:\s+(?:tab|please|now))*[\s.!?]*$/i;
/** A first word that makes the "command" a description: "run the tests" is a request for an agent. */
const DESCRIPTIVE_COMMAND = /^(?:the|a|an|my|our|all|some|those|these|that|this|it)\b/i;
/**
 * Programs that only run in a shell, so "run npm test" needs no "in the
 * terminal". Common English words ("make", "go") are left out: "type make sure"
 * is not a command line.
 */
const SHELL_PROGRAMS =
	'npm|npx|pnpm|yarn|bun|git|gh|cargo|pip|pip3|python|python3|pytest|docker|brew|ls|pwd|tsc';
/** A shell program and up to three arguments, said with no place: "run npm test", "type git status". */
const BARE_TERMINAL_INPUT = new RegExp(
	`^\\s*(?:(?:ok|okay|hey|please|now)[\\s,]+)*(run|execute|type|enter)\\s+((?:${SHELL_PROGRAMS})(?:\\s+\\S+){0,3})$`,
	'i'
);
/** Prose in the arguments makes the line a sentence about the program: "run git bisect to find it". */
const PROSE_ARGUMENT =
	/\b(?:the|a|an|to|for|and|then|that|it|so|with|until|when|if|again|my|our)\b/i;

/** Top-level domains a spoken address may end in. A short list keeps "go to backend" an agent. */
const TLDS = 'com|org|net|io|dev|ai|app|co|sh|gov|edu|me|so|xyz|tv|us|uk|de|ca|fm|gg|run';
const BROWSE_VERB =
	/^\s*(?:(?:ok|okay|hey|please)[\s,]+)*(open|browse\s+to|browse|go\s+to|navigate\s+to|load|visit|pull\s+up)\s+(?:the\s+)?(?:website\s+|site\s+|page\s+)?(.+?)[\s.!?]*$/i;
/** "... in a new tab": the address opens beside the page in front, never over it. */
const IN_NEW_TAB = /\s+in\s+(?:a\s+)?new\s+(?:browser\s+)?tab$/i;
const WRITTEN_HOST = new RegExp(`^((?:[a-z0-9-]+\\.)+(?:${TLDS}))(/\\S*)?$`, 'i');
const SPOKEN_HOST = new RegExp(`^([a-z0-9][a-z0-9 -]*?)\\s+(?:dot\\s+)?(${TLDS})$`);

function filterScope(word: string | undefined): UnreadFilterScope {
	if (!word) return 'both';
	return word.startsWith('agent') ? 'agents' : 'tabs';
}

function matchUnreadFilter(
	text: string
): { scope: UnreadFilterScope; mode: UnreadFilterMode } | null {
	for (const pattern of UNREAD_FILTER_ON) {
		const hit = pattern.exec(text);
		if (hit) return { scope: filterScope(hit[1]), mode: 'on' };
	}
	for (const pattern of UNREAD_FILTER_OFF) {
		const hit = pattern.exec(text);
		if (hit) return { scope: filterScope(hit[1]), mode: 'off' };
	}
	return null;
}

/**
 * The address in "open github.com" or "go to github dot com", as a URL, or
 * null. A written host ("github.com/maestro") wins; a spoken one ("github dot
 * com", or "github com" once the recogniser drops the dot) is joined back up,
 * its words run together: "run maestro dot ai" is `runmaestro.ai`.
 */
export function spokenAddress(utterance: string): string | null {
	const target = BROWSE_VERB.exec(utterance)?.[2]?.trim().replace(IN_NEW_TAB, '');
	if (!target) return null;
	const written = WRITTEN_HOST.exec(target);
	if (written) return `https://${written[1].toLowerCase()}${written[2] ?? ''}`;
	const spoken = SPOKEN_HOST.exec(normalizeSpokenPhrase(target));
	if (!spoken) return null;
	const labels = spoken[1]
		.split(/\s+dot\s+/)
		.map((label) => label.replace(/\s+/g, ''))
		.filter(Boolean);
	return labels.length > 0 ? `https://${labels.join('.')}.${spoken[2]}` : null;
}

/** The terminal command in "run <command> in the terminal", or null. */
function matchTerminalInput(utterance: string): { text: string; submit: boolean } | null {
	const placed = TERMINAL_INPUT.exec(utterance);
	const bare = placed ? null : BARE_TERMINAL_INPUT.exec(utterance.replace(/[\s.!?]+$/, ''));
	const hit = placed ?? bare;
	if (!hit) return null;
	const text = hit[2].trim();
	if (!text || DESCRIPTIVE_COMMAND.test(text)) return null;
	if (bare && PROSE_ARGUMENT.test(text)) return null;
	const verb = hit[1].toLowerCase();
	return { text, submit: verb === 'run' || verb === 'execute' };
}

/** Courtesy words before a command, as written in a RAW utterance ("OK, ..."). */
const RAW_LEAD = String.raw`^\s*(?:(?:ok|okay|hey|please|now)[\s,]+)*`;

/** "Dictate <text>": the text as said, punctuation and casing kept. */
const DICTATE = new RegExp(`${RAW_LEAD}dictate[\\s,:]+([\\s\\S]*?)\\s*$`, 'i');
/** "... and send it" after dictated text: type it, then submit. */
const DICTATE_SEND = /^([\s\S]*?)(?:^|[\s,]+)and\s+send\s+it[\s.!?]*$/i;
/** The composer named outright: "type <text> into the input" (also "write" and "enter"). */
const TYPE_INTO_COMPOSER = new RegExp(
	`${RAW_LEAD}(?:type|write|enter)\\s+([\\s\\S]+?)\\s+(?:in|into)\\s+(?:the\\s+)?(?:current\\s+)?(?:input|message\\s+box|composer|tab\\s+input)[\\s.!?]*$`,
	'i'
);
/**
 * A box named by where it is: "type <text> here", "... in the box", "... into
 * the field". Only "type" and "enter": "write the check in the field" is a
 * request for an agent far more often than words for a box.
 */
const TYPE_INTO_BOX = new RegExp(
	`${RAW_LEAD}(?:type|enter)\\s+([\\s\\S]+?)\\s+(?:here|(?:in|into)\\s+(?:the\\s+|this\\s+)?(?:current\\s+|focused\\s+)?(?:box|field|input|text\\s+(?:box|field)|search\\s+(?:box|field)))[\\s.!?]*$`,
	'i'
);

/**
 * "type" and "enter" as the first word of a NAME: "type errors", "type
 * checking", "the enter key". A sentence that opens with one is about that
 * thing, however it ends.
 */
const TYPE_NOUN_PHRASE = new RegExp(
	`${RAW_LEAD}(?:type\\s+(?:errors?|check(?:s|ing|er)?|safety|system|annotations?|definitions?|hints?|inference|mismatch(?:es)?|guards?|alias(?:es)?|casts?|parameters?|signatures?|assertions?|declarations?|imports?)|enter\\s+(?:keys?|button|keypress(?:es)?))\\b`,
	'i'
);

/**
 * Words to type into the box that has focus, or null. Read from the RAW
 * utterance, so the text keeps the punctuation a recogniser wrote.
 *
 *   - "dictate <text>" types it; "dictate <text> and send it" also submits.
 *   - "type <text> here", "... in the box", "... into the field", "... into the
 *     input" type it and never submit.
 *
 * A bare "type <text>" or "write <text>" is never this: "type check the repo"
 * and "write a test" are requests for an agent. Only the word "dictate" or a
 * named place makes a sentence words for a box. A placed sentence keeps its
 * text without the punctuation that ends the sentence, which belongs to the
 * place; "dictate <text>" keeps all of it, since its text is the end.
 */
export function matchDictation(
	utterance: string
): Extract<OperatorAction, { kind: 'composer-input' }> | null {
	const dictated = DICTATE.exec(utterance)?.[1];
	if (dictated !== undefined) {
		const send = DICTATE_SEND.exec(dictated);
		const text = (send ? send[1] : dictated).replace(/[\s,]+$/, '');
		if (!text) return null;
		return { kind: 'composer-input', text, ...(send ? { submit: true } : {}), dictated: true };
	}
	// "Type errors show up here" and "enter key does nothing in the search box"
	// are about a thing called that, not words for a box.
	if (TYPE_NOUN_PHRASE.test(utterance)) return null;
	const placed = TYPE_INTO_COMPOSER.exec(utterance) ?? TYPE_INTO_BOX.exec(utterance);
	const text = placed?.[1].replace(/[\s,]+$/, '');
	return text ? { kind: 'composer-input', text } : null;
}

/** The interface command a whole (normalized) utterance is, or null. */
function matchInterfaceCommand(text: string): OperatorAction | null {
	const place = matchPlace(text);
	if (place) return { kind: 'navigate', request: { action: place.noun, index: place.index } };
	const step = matchStep(text);
	if (step) {
		return { kind: 'navigate', request: { action: step.noun, direction: step.direction } };
	}
	const filter = matchUnreadFilter(text);
	if (filter) return { kind: 'navigate', request: { action: 'unread-filter', ...filter } };
	if (WHERE.test(text)) return { kind: 'navigate', request: { action: 'where' } };
	if (WORKING.test(text)) return { kind: 'report-working' };
	if (NEW_AI_TAB.test(text)) return { kind: 'open-tab', tab: 'ai' };
	if (NEW_TERMINAL.test(text)) return { kind: 'open-tab', tab: 'terminal' };
	if (NEW_BROWSER.test(text)) return { kind: 'open-tab', tab: 'browser' };
	if (CLOSE_TAB.test(text)) return { kind: 'close-tab' };
	return null;
}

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

export function stripNameNoise(text: string): string {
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
 * Surfaces a voice can open on its own: not one that needs a single agent or a
 * single group, which a spoken name cannot supply. One that only MAY take an
 * agent opens on all of them.
 */
function openableSurfaces(surfaces: readonly UiSurface[]): UiSurface[] {
	return surfaces.filter(
		(surface) => (!surface.agentClick || surface.agentOptional) && !surface.groupRequired
	);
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
 * What a recogniser writes for Maestro's own words, as seen in real
 * transcripts, and the word that was said. Each is narrow on purpose: "on read"
 * is "unread" only after "next" or "previous", so "left me on read" stays prose.
 */
const MISHEARD: ReadonlyArray<[RegExp, string]> = [
	[/\bnexon red\b/g, 'next unread'],
	[/\b(next|previous) on read\b/g, '$1 unread'],
	[/\bautoron\b/g, 'autorun'],
];

/**
 * An utterance as the command matchers read it: casing, punctuation and the
 * courtesy words around a command removed, and the misheard Maestro words in
 * `MISHEARD` put back. Shared with the fuzzy resolver (`operator-intent.ts`),
 * so both tiers read the same sentence.
 */
export function normalizeCommandText(utterance: string): string {
	return healMisheardCommands(normalizeSpokenPhrase(utterance))
		.replace(LEADING_FILLER, '')
		.replace(TRAILING_FILLER, '')
		.trim();
}

/** Put back the Maestro words a recogniser misheard, in normalized text (`MISHEARD`). */
export function healMisheardCommands(text: string): string {
	return MISHEARD.reduce((healed, [heard, meant]) => healed.replace(heard, meant), text);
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
	// Words for a box first: whatever they say, they are the user's words.
	const typed = matchDictation(utterance);
	if (typed) return typed;

	const text = normalizeCommandText(utterance);
	if (!text) return null;

	const unread = UNREAD.exec(text);
	const unreadList = unread && !unread[1] && UNREAD_LIST.test(unread[2] ?? '');
	if (unread && !(unreadList && matchUnreadFilter(text))) {
		const word = unread[1];
		return {
			kind: 'navigate',
			request: {
				action: 'unread',
				direction: word === 'previous' || word === 'prev' || word === 'last' ? 'previous' : 'next',
			},
		};
	}
	if (UNREAD_WHATS_NEXT.test(text)) {
		return { kind: 'navigate', request: { action: 'unread', direction: 'next' } };
	}

	const terminal = matchTerminalInput(utterance);
	if (terminal) return { kind: 'terminal-input', ...terminal };

	const command = matchInterfaceCommand(text);
	if (command) return command;

	const goTo = GO_TO.exec(text);
	const open = goTo ? null : OPEN.exec(text);
	const rawName = goTo?.[1] ?? open?.[1];
	if (!rawName) return addressAction(utterance);
	if (COMPOUND.test(rawName)) return null;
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

	if (surface) return { kind: 'open-surface', surface: surface.id };

	// Last: an address. After the names, so an agent called "notes app" is
	// still reached by "go to notes app".
	return addressAction(utterance);
}

/**
 * A spoken address, or null. The verb says where it loads: "open github.com"
 * (and anything "in a new tab") is a new browser tab beside the work in front,
 * while "go to", "navigate to", "browse to", "load" and "visit" point the
 * browser tab in front at it, opening one only when none is in front.
 */
function addressAction(utterance: string): OperatorAction | null {
	const url = spokenAddress(utterance);
	if (!url) return null;
	const hit = BROWSE_VERB.exec(utterance);
	const verb = hit?.[1]?.toLowerCase() ?? 'open';
	const newTab = verb === 'open' || verb.startsWith('pull') || IN_NEW_TAB.test(hit?.[2] ?? '');
	return newTab ? { kind: 'open-tab', tab: 'browser', url } : { kind: 'browse', address: url };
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

/** Said when a cycle has nowhere to go (one agent, one tab). */
export const OPERATOR_NOTHING_TO_MOVE_TO = 'Nothing to move to.';

/** Said when "close that" finds no modal open. */
export const OPERATOR_NOTHING_TO_CLOSE = 'Nothing is open to close.';

/** Said when an action needs the agent in front and none is open. */
export const OPERATOR_NO_AGENT = 'No agent is open.';

/** Said when an action needs the agent in front and a group chat covers it. */
export const OPERATOR_GROUP_CHAT_IN_FRONT = 'A group chat is in front, not an agent.';

/** "Nobody is working.", "Backend is working.", "Backend, Docs and Web are working." */
export function operatorWorkingLine(names: readonly string[]): string {
	if (names.length === 0) return 'Nobody is working.';
	if (names.length === 1) return `${names[0]} is working.`;
	return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are working.`;
}

/** What turning an unread filter on or off says back. */
export function operatorUnreadFilterLine(filters: { agents: boolean; tabs: boolean }): string {
	if (filters.agents && filters.tabs) return 'Unread only.';
	if (filters.agents) return 'Unread agents only.';
	if (filters.tabs) return 'Unread tabs only.';
	return 'Showing everything.';
}

// ---------------------------------------------------------------------------
// Confirming a spoken run
// ---------------------------------------------------------------------------

/**
 * "Run X in the terminal" heard on an open microphone or after the wake word
 * types X and waits: a room is not a press, and a command runs once. The user
 * runs it by saying yes or by pressing Enter in the terminal themselves.
 */
const TERMINAL_RUN_PHRASES = [
	'yes',
	'yeah',
	'yep',
	'yup',
	'sure',
	'ok',
	'okay',
	'confirm',
	'confirmed',
	'go',
	'go ahead',
	'do it',
	'run',
	'run it',
	'execute',
	'execute it',
	'send',
	'send it',
	'enter',
	'press enter',
	'hit enter',
	'yes run it',
];

const TERMINAL_CANCEL_PHRASES = [
	'no',
	'nope',
	'cancel',
	'stop',
	'dont',
	'do not',
	'dont run it',
	'do not run it',
	'never mind',
	'nevermind',
	'leave it',
	'wait',
	'hold on',
];

/** What a reply to "run it?" means: run, leave it typed, or not an answer at all. */
export type TerminalRunAnswer = 'run' | 'cancel' | null;

export function matchTerminalRunAnswer(utterance: string): TerminalRunAnswer {
	const normalized = utterance
		.toLowerCase()
		.replace(/[\u2018\u2019']/g, '')
		.replace(/[^a-z ]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/ please$/, '');
	if (TERMINAL_RUN_PHRASES.includes(normalized)) return 'run';
	if (TERMINAL_CANCEL_PHRASES.includes(normalized)) return 'cancel';
	return null;
}

/**
 * Actions that reach past the interface: they run a palette row, browse the
 * open web, open a file, or press whatever is on screen. A paired device may not trigger them, and a
 * model's guess may not run them without a spoken "yes". Mirrors the bridge's
 * `NAVIGATE_CLI_ONLY_ACTIONS` for the same actions.
 */
export const OPERATOR_REACHING_KINDS: ReadonlySet<OperatorAction['kind']> = new Set([
	'run-command',
	'browse',
	'open-file',
	'press',
]);

/**
 * Actions that type into a box on this computer: the box that has focus
 * (`maestro-cli nav type`) or a terminal. A paired device can never type by
 * voice, so the session refuses them from one by name; unlike
 * {@link OPERATOR_REACHING_KINDS} they need no spoken "yes".
 */
export const OPERATOR_TYPING_KINDS: ReadonlySet<OperatorAction['kind']> = new Set([
	'composer-input',
	'terminal-input',
]);

/**
 * Whether an action is one only this computer's own microphone may ask for:
 * it reaches past the interface, types into a box, or opens a tab on a web
 * address (a browse by another name). The ONE test the session's paired-device
 * gate asks, so a new action kind is refused or allowed in a single place.
 */
export function operatorActionNeedsThisComputer(action: OperatorAction): boolean {
	if (OPERATOR_REACHING_KINDS.has(action.kind) || OPERATOR_TYPING_KINDS.has(action.kind)) {
		return true;
	}
	return action.kind === 'open-tab' && action.url !== undefined;
}

/** Said after typing a command heard without a press. */
export function terminalRunQuestionLine(tabName: string | undefined): string {
	return `Typed in ${tabName?.trim() || 'the terminal'}. Say yes to run it, or press Enter.`;
}

/** Said when the user declines: the command stays typed for them to edit or run. */
export const TERMINAL_RUN_LEFT_TYPED = 'Left it typed.';

/**
 * The Operator's ear: what a spoken sentence asks Maestro's own interface to do.
 *
 * `matchOperatorCommand` (operator.ts) reads a sentence that is EXACTLY a
 * command. A person talking fast does not speak exactly: they say "collapse the
 * left panel", "show running agents", "go to the sketch book agent", "open the
 * memory view and then the usage dashboard". This module reads those, with no
 * model and no round trip, against everything the interface can do right now:
 *
 *   - the agents and tabs in the roster, by a name a recogniser can mangle
 *   - every openable surface (`UI_SURFACES`) and its deep-linkable tabs
 *   - every row of the command palette (`maestro-cli nav commands`), which is
 *     what makes "anything Cmd+K lists" a thing a voice can do
 *   - the side panels, a file by name, and the browser tab in front
 *   - what is on screen: a scroll, and a press of something by its name
 *     (`operator-gestures.ts`)
 *   - a question about Maestro itself, "how many unread tabs do I have"
 *     (`workspace-questions.ts`)
 *   - one request for many agents, "ask every idle agent to run the tests"
 *     (`fleet-request.ts`)
 *
 * ## The rule that keeps it honest
 *
 * A sentence is a command only when a catalog entry EXPLAINS ALL OF IT: every
 * word that carries meaning must be accounted for by the entry's own words.
 * "Collapse the left panel" is fully explained by the Left Bar. "Fix the left
 * panel collapse bug" is not ("fix" and "bug" belong to nobody), so it stays a
 * request for an agent. That one rule is the whole precision story: the
 * matching is lenient about HOW a word is said (synonyms, plurals, a letter the
 * recogniser dropped) and strict about WHETHER every word was spoken for.
 *
 * ## Four answers, and null
 *
 *   - `run`      one action, or several said in one breath ("... and then ...")
 *   - `confirm`  a command that removes, clears or sends something: say yes first
 *   - `ask`      two entries fit equally; the question names both, and the
 *                answer is matched against them (`matchOperatorChoice`)
 *   - `refuse`   the sentence is plainly about the interface and nothing fits.
 *                Said out loud, because the alternative is the worst outcome
 *                this feature has: "open the right panel" typed into an agent's
 *                chat as if it were a request.
 *   - `null`     not about the interface. The Brain routes it.
 *
 * A plan marked `tentative` is a guess from a partial fit. The session acts on
 * it only when no model is available to do better (see `runTurn`), and a "no"
 * to its question sends the sentence on as the request it may have been.
 *
 * Pure and shared: the session service plans in main, the plan is worth testing
 * without a microphone, and `maestro-cli` can explain a match with the same code.
 */

import {
	RIGHT_PANEL_TAB_LABELS,
	type NavigateRequest,
	type PaletteCommandInfo,
	type PanelMode,
	type RightPanelTabId,
} from '../interfaceNavigation';
import { DESTRUCTIVE_LABEL } from '../interfaceGestures';
import { normalizedEditSimilarity } from '../stringUtils';
import { UI_SURFACES, type UiSurface } from '../uiSurfaces';
import {
	matchDictation,
	matchOperatorCommand,
	normalizeCommandText,
	spokenAddress,
	stripNameNoise,
	type OperatorAction,
} from './operator';
import {
	matchCloseModal,
	matchLoosePress,
	matchPress,
	matchScroll,
	matchSeenTab,
} from './operator-gestures';
import { agentAudienceKey, matchFleetRequest } from './fleet-request';
import type { RosterAgent } from './protocol';
import { normalizeSpokenPhrase, spokenNumber } from './speech-text';
import { matchWorkspaceQuestion, workspaceQuestionKey } from './workspace-questions';

/** Everything a sentence can be matched against, as of now. */
export interface OperatorIntentContext {
	roster: readonly RosterAgent[];
	/** The command palette's rows. Empty until the window has answered once. */
	commands?: readonly PaletteCommandInfo[];
	surfaces?: readonly UiSurface[];
	/** The tabs of the modal on top, by name, as last read. Empty when none is open. */
	modalTabs?: readonly string[];
	/** What the modal on top is called. Absent when none is open. */
	modalName?: string;
	/**
	 * The actions of the last Operator plan that ran to the end in this voice
	 * session, for "again". Absent or empty, "again" is not a command.
	 */
	lastActions?: readonly OperatorAction[];
}

/** One thing the user can pick when two entries fit. */
export interface OperatorChoice {
	label: string;
	action: OperatorAction;
}

export type OperatorPlan =
	| { kind: 'run'; actions: OperatorAction[]; tentative?: boolean }
	| { kind: 'confirm'; action: OperatorAction; question: string; tentative?: false }
	| { kind: 'ask'; question: string; options: OperatorChoice[]; tentative?: boolean }
	| { kind: 'refuse'; spoken: string; tentative: true };

/** Said when a sentence is about the interface and nothing in it can be done. */
export const OPERATOR_NO_CONTROL = 'I do not have a control for that.';

/**
 * A plan as one word: what it will do, never what was said. The session's log
 * line and `maestro-cli voice say` both print it, so the two agree.
 */
export function describeOperatorPlan(plan: OperatorPlan): string {
	if (plan.kind === 'run') return plan.actions.map((action) => action.kind).join('+');
	return plan.kind;
}

/** One action as a short key that names its target: `panel:left:close`, `command:gitLog`. */
function operatorActionKey(action: OperatorAction): string {
	switch (action.kind) {
		case 'go-to': {
			const tab = action.tabId ? `/${action.tabId}` : '';
			const fresh = action.newTab ? `/new${action.tabName ? `:${action.tabName}` : ''}` : '';
			return `go-to:${action.sessionId}${tab}${fresh}`;
		}
		case 'navigate': {
			const request = action.request;
			switch (request.action) {
				case 'unread':
				case 'agent':
				case 'tab':
					if ('name' in request) return `nav:${request.action}:=${request.name}`;
					return `nav:${request.action}:${'index' in request ? request.index : request.direction}`;
				case 'unread-filter':
					return `nav:unread-filter:${request.scope}:${request.mode}`;
				case 'panel':
					return `nav:panel:${request.side}:${request.mode}${request.tab ? `/${request.tab}` : ''}`;
				case 'command':
					return `nav:command:${request.id}`;
				case 'file':
					return `nav:file:${request.query}`;
				case 'browse':
					return `nav:browse:${request.address}`;
				case 'scroll': {
					const amount = request.amount ? `:${request.amount.count}:${request.amount.unit}` : '';
					return `nav:scroll:${request.area ?? 'front'}:${request.direction}${amount}`;
				}
				default:
					return `nav:${request.action}`;
			}
		}
		case 'press': {
			const { area, name, index, mode } = action.request;
			const which = `${name ?? ''}${index !== undefined ? `#${index}` : ''}`;
			return `${mode ?? 'press'}:${area ? `${area}/` : ''}${which}`;
		}
		case 'open-surface':
			return `surface:${action.surface}${action.tab ? `/${action.tab}` : ''}`;
		case 'panel':
			return `panel:${action.side}:${action.mode}${action.tab ? `/${action.tab}` : ''}`;
		case 'run-command':
			return `command:${action.id}`;
		case 'open-file':
			return `file:${action.query}`;
		case 'browse':
			return `browse:${action.address}`;
		case 'open-tab':
			return `open-tab:${action.tab}${action.url ? `:${action.url}` : ''}`;
		case 'composer-input':
			return `composer:${action.submit ? 'send:' : ''}${action.text}`;
		case 'terminal-input':
			return `terminal:${action.submit ? 'run' : 'type'}:${action.text}`;
		case 'answer':
			return `answer:${workspaceQuestionKey(action.question)}`;
		case 'ask-agents':
			return `ask-agents:${agentAudienceKey(action.audience)}:${action.prompt}`;
		default:
			return action.kind;
	}
}

/**
 * A plan as a short stable key that names what it acts on, where
 * {@link describeOperatorPlan} names only the kind of each step. A phrase corpus
 * pins a spoken line to this key, so a planner change that sends the line
 * somewhere else fails by name: `panel:left:close`, `go-to:a-main/t-auth`,
 * `command:gitLog + open-tab:terminal`, `confirm command:closeAll`,
 * `ask go-to:a-1 | go-to:a-2`. A guess from a partial fit is prefixed `tentative`.
 */
export function operatorPlanKey(plan: OperatorPlan): string {
	const body =
		plan.kind === 'run'
			? plan.actions.map(operatorActionKey).join(' + ')
			: plan.kind === 'confirm'
				? `confirm ${operatorActionKey(plan.action)}`
				: plan.kind === 'ask'
					? `ask ${plan.options.map((option) => operatorActionKey(option.action)).join(' | ')}`
					: 'refuse';
	return plan.tentative ? `tentative ${body}` : body;
}

/** A sentence longer than this is a request, however it starts. */
const MAX_COMMAND_WORDS = 12;

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** Words that carry no meaning in a command. Never matched, never required. */
const STOPWORDS = new Set(
	(
		'the a an my me our your to of for in on at into onto up over out this that these those it ' +
		'its is are be please just now can could would will you i we want wanna need lets let us ' +
		'some with from by as and then current currently active here there also so um uh ok okay ' +
		'hey thanks thank kindly quickly real quick'
	).split(' ')
);

/** What a verb asks for. Polarity is the only part that can contradict a command. */
type VerbClass = 'show' | 'hide' | 'toggle' | 'go';

const VERB_CLASS: Record<string, VerbClass> = {
	open: 'show',
	show: 'show',
	view: 'show',
	display: 'show',
	launch: 'show',
	see: 'show',
	reveal: 'show',
	expand: 'show',
	bring: 'show',
	pull: 'show',
	give: 'show',
	pop: 'show',
	unhide: 'show',
	close: 'hide',
	hide: 'hide',
	collapse: 'hide',
	dismiss: 'hide',
	shut: 'hide',
	minimize: 'hide',
	fold: 'hide',
	toggle: 'toggle',
	flip: 'toggle',
	go: 'go',
	goto: 'go',
	jump: 'go',
	switch: 'go',
	move: 'go',
	navigate: 'go',
	head: 'go',
	hop: 'go',
	take: 'go',
	focus: 'go',
	select: 'go',
};

/**
 * Different words for one thing, keyed by the stemmed form. The left side is
 * what a person says; the right side is the word the interface uses.
 */
const SYNONYMS: Record<string, string> = {
	panel: 'bar',
	sidebar: 'bar',
	pane: 'bar',
	drawer: 'bar',
	conversation: 'chat',
	thread: 'chat',
	shell: 'terminal',
	preference: 'setting',
	pref: 'setting',
	option: 'setting',
	config: 'setting',
	configuration: 'setting',
	document: 'doc',
	hotkey: 'shortcut',
	keybinding: 'shortcut',
	alert: 'notification',
	create: 'new',
	make: 'new',
	add: 'new',
	spawn: 'new',
	find: 'search',
	lookup: 'search',
	prev: 'previous',
	delete: 'remove',
	reload: 'refresh',
	stat: 'usage',
	statistic: 'usage',
	cost: 'usage',
	spend: 'usage',
	repo: 'repository',
	// What recognisers write for names this app uses.
	queue: 'cue',
	capella: 'acappella',
	cappella: 'acappella',
	acapella: 'acappella',
};

/**
 * Plural nouns whose stem is a verb the catalog also uses, keyed by the word as
 * said. "Snoozes" (the Snoozed Tabs list) must not stem to "snooze" (Snooze
 * Tab), or "snooze it" opens the list instead of snoozing the tab.
 */
const NOUN_FORMS: Record<string, string> = {
	snoozes: 'snoozed',
};

/** Words too common across the catalog to prove a partial fit on their own. */
const GENERIC_TOKENS = new Set(
	'tab agent file new all bar mode group chat window session other usage setting'.split(' ')
);

/** Nouns that make a sentence plainly about the interface, for the refusal. */
const INTERFACE_NOUNS = new Set(
	'bar tab window modal dashboard palette menu switcher filter viewer dialog popup tooltip'.split(
		' '
	)
);

/**
 * Spoken names for surfaces, beyond the CLI aliases in `UI_SURFACES`. Kept here
 * because they are things a person says, not things a person types after
 * `maestro-cli open`.
 */
export const VOICE_SURFACE_ALIASES: Record<string, readonly string[]> = {
	'agent-switcher': [
		'agents',
		'running agents',
		'working agents',
		'busy agents',
		'all agents',
		'agent list',
		'switch agent',
		'switch agents',
	],
	'quick-actions': ['command palette', 'command menu', 'commands', 'actions'],
	cue: ['automations', 'automation'],
	'memory-viewer': ['memory', 'memories', 'memory view', 'agent memory'],
	'process-monitor': ['processes', 'system processes', 'running processes'],
	'usage-dashboard': ['usage', 'usage stats', 'costs', 'token usage'],
	logs: ['logs', 'system logs', 'system log', 'log viewer', 'session log', 'session logs'],
	shortcuts: ['shortcuts', 'keyboard shortcuts', 'hot keys'],
	'queue-browser': ['queue', 'message queue'],
	'notification-center': ['notifications'],
	'snoozed-tabs': ['snoozed tabs', 'snoozes'],
	'draft-messages': ['drafts'],
};

/**
 * Spoken names for command palette rows whose label is not what a person says.
 * Matched by label, so a renamed row loses its alias instead of gaining a wrong
 * one. Earlier entries win a tie.
 */
const VOICE_COMMAND_ALIASES: ReadonlyArray<{ label: RegExp; phrases: readonly string[] }> = [
	{ label: /^View in Document Graph$/i, phrases: ['graph', 'graph view', 'document graph'] },
	{
		label: /^Open Last Document Graph$/i,
		phrases: ['graph', 'graph view', 'document graph', 'last graph'],
	},
	{
		label: /^Fuzzy File Search$/i,
		phrases: ['file search', 'search files', 'file', 'file finder'],
	},
	{ label: /^Tab Switcher$/i, phrases: ['tabs', 'all tabs', 'tab list', 'switch tab'] },
	{ label: /^Git: View Diff$/i, phrases: ['diff', 'git diff', 'changes'] },
	{ label: /^Git: View Log$/i, phrases: ['git log', 'commit history', 'commit log'] },
	{
		label: /^Reopen Closed Tab$/i,
		phrases: [
			'reopen tab',
			'reopen last tab',
			'undo close tab',
			'restore tab',
			'restore closed tab',
		],
	},
	// The row names the session; a person stars, bookmarks and marks what is in front.
	{ label: /^(?:Un)?star Session$/i, phrases: ['star tab', 'unstar tab'] },
	{ label: /^Mark as Unread$/i, phrases: ['mark tab unread'] },
	{ label: /^(?:Un)?bookmark: /i, phrases: ['bookmark agent', 'unbookmark agent'] },
	{ label: /^Navigate Back$/i, phrases: ['back'] },
	{ label: /^Navigate Forward$/i, phrases: ['forward'] },
	{ label: /^Switch AI\/Shell Mode$/i, phrases: ['terminal mode', 'shell mode', 'ai mode'] },
	{ label: /^Change Theme$/i, phrases: ['themes', 'theme picker'] },
	{ label: /^Toggle Read-Only Mode$/i, phrases: ['read only', 'plan mode'] },
];

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** A plural or inflected word as its base form. Deliberately crude: both sides pass through it. */
function stem(word: string): string {
	if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
	if (word.length > 4 && /(?:ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
	if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
		return word.slice(0, -1);
	}
	return word;
}

function canonical(word: string): string {
	const base = NOUN_FORMS[word] ?? stem(word);
	return SYNONYMS[base] ?? base;
}

interface Tokens {
	/** The first verb's class, or null for a bare noun phrase. */
	verb: VerbClass | null;
	/**
	 * Whether the sentence OPENS with that verb. "Collapse the left panel" is an
	 * order; "fix the left panel collapse bug" only contains the word.
	 */
	verbFirst: boolean;
	/** Every meaning-bearing word, canonical and deduplicated, verbs removed. */
	content: string[];
	/**
	 * The word the sentence opens with, canonical, once a courtesy lead ("ok",
	 * "please") is past. "Is it unread?" opens with "is", not with "unread".
	 */
	opens: string | null;
}

/** Words said before a sentence starts, which do not make it open with something else. */
const COURTESY_LEADS = new Set('ok okay hey please now just so um uh and then'.split(' '));

/** Read normalized text into a verb class and the words that must be explained. */
function tokenize(text: string): Tokens {
	let verb: VerbClass | null = null;
	let verbFirst = false;
	let opens: string | null = null;
	const content: string[] = [];
	for (const word of text.split(' ')) {
		if (word && opens === null && !COURTESY_LEADS.has(word)) opens = canonical(word);
		if (!word || STOPWORDS.has(word)) continue;
		const verbClass = VERB_CLASS[word];
		if (verbClass) {
			if (!verb) verbFirst = content.length === 0;
			verb ??= verbClass;
			continue;
		}
		const token = canonical(word);
		if (!STOPWORDS.has(token) && !content.includes(token)) content.push(token);
	}
	return { verb, verbFirst, content, opens };
}

/** Whether a spoken word is the catalog's word, allowing for what a recogniser does to it. */
function sameWord(spoken: string, known: string): boolean {
	if (spoken === known) return true;
	if (spoken.length < 5 || known.length < 5) return false;
	return normalizedEditSimilarity(spoken, known) >= 0.8;
}

// ---------------------------------------------------------------------------
// The catalog: surfaces and palette commands
// ---------------------------------------------------------------------------

interface Candidate {
	label: string;
	action: OperatorAction;
	verb: VerbClass | null;
	content: string[];
	/** Lower wins a tie: a surface before an aliased command before a plain one. */
	rank: number;
	destructive: boolean;
	/** The phrase word for word as said, for a sentence that stops partway into it. */
	words: string[];
	/** The word the phrase opens with, as {@link Tokens.opens} reads a sentence's. */
	opens: string | null;
}

function candidate(
	phrase: string,
	label: string,
	action: OperatorAction,
	rank: number,
	destructive = false
): Candidate | null {
	const said = normalizeSpokenPhrase(phrase);
	const tokens = tokenize(said);
	if (tokens.content.length === 0) return null;
	return {
		label,
		action,
		verb: tokens.verb,
		content: tokens.content,
		rank,
		destructive,
		words: spokenWords(said),
		opens: tokens.opens,
	};
}

/** A phrase's words as a sentence says them: normalized, in order, nothing dropped. */
function spokenWords(phrase: string): string[] {
	return normalizeSpokenPhrase(phrase).split(' ').filter(Boolean);
}

function surfaceCandidates(surfaces: readonly UiSurface[]): Candidate[] {
	const out: Candidate[] = [];
	for (const surface of surfaces) {
		// One group's surface needs a name a sentence cannot carry. One agent's
		// does not: the executor opens it on the agent in front, as its hotkey does.
		if (surface.groupRequired) continue;
		const names = [
			surface.label,
			surface.id,
			...(surface.aliases ?? []),
			...(VOICE_SURFACE_ALIASES[surface.id] ?? []),
		];
		for (const name of names) {
			const entry = candidate(
				name,
				surface.label,
				{ kind: 'open-surface', surface: surface.id },
				0
			);
			if (entry) out.push(entry);
			for (const tab of surface.tabs ?? []) {
				const deep = candidate(
					`${name} ${tab.label}`,
					`${surface.label}, ${tab.label}`,
					{ kind: 'open-surface', surface: surface.id, tab: tab.id },
					0
				);
				// A tab label that is only a verb ("Display") adds no word, and would
				// tie with the surface itself on every bare "settings".
				if (deep && (!entry || deep.content.length > entry.content.length)) out.push(deep);
			}
		}
	}
	return out;
}

/**
 * Palette rows a voice does not run: a jump to an agent or a starred tab is
 * the roster's job (it knows snoozed and closed tabs), and three rows only
 * make sense inside the open palette, which they turn into a text field.
 */
function isVoiceCommand(command: PaletteCommandInfo): boolean {
	if (/^(?:jump-|starred-|groupchat-)/.test(command.id)) return false;
	return !['rename', 'moveToGroup', 'back', 'rename-current-window'].includes(command.id);
}

function commandCandidates(commands: readonly PaletteCommandInfo[]): Candidate[] {
	const out: Candidate[] = [];
	for (const command of commands) {
		if (!isVoiceCommand(command)) continue;
		const action: OperatorAction = { kind: 'run-command', id: command.id, label: command.label };
		// A voice confirms these first: a recogniser that turned "close the tab"
		// into "close all tabs" must not get to act on it.
		const destructive = DESTRUCTIVE_LABEL.test(command.label);
		const plain = candidate(command.label, command.label, action, 2, destructive);
		if (plain) out.push(plain);
		for (const keyword of command.keywords ?? []) {
			const extra = candidate(keyword, command.label, action, 2, destructive);
			if (extra) out.push(extra);
		}
		VOICE_COMMAND_ALIASES.forEach((alias, index) => {
			if (!alias.label.test(command.label)) return;
			for (const phrase of alias.phrases) {
				// The index keeps the alias table's order as the tie-break.
				const spoken = candidate(phrase, command.label, action, 1 + index / 100, destructive);
				if (spoken) out.push(spoken);
			}
		});
	}
	return out;
}

/** Built once per catalog identity: the session plans on every fragment it hears. */
const surfaceCache = new WeakMap<readonly UiSurface[], Candidate[]>();
const commandCache = new WeakMap<readonly PaletteCommandInfo[], Candidate[]>();

/** The surfaces by every name they answer to, with their deep-linkable tabs. */
function surfaceCatalog(context: OperatorIntentContext): Candidate[] {
	const surfaces = context.surfaces ?? UI_SURFACES;
	let entries = surfaceCache.get(surfaces);
	if (!entries) {
		entries = surfaceCandidates(surfaces);
		surfaceCache.set(surfaces, entries);
	}
	return entries;
}

function catalog(context: OperatorIntentContext): Candidate[] {
	const fromSurfaces = surfaceCatalog(context);
	const commands = context.commands;
	if (!commands || commands.length === 0) return fromSurfaces;
	let fromCommands = commandCache.get(commands);
	if (!fromCommands) {
		fromCommands = commandCandidates(commands);
		commandCache.set(commands, fromCommands);
	}
	return [...fromSurfaces, ...fromCommands];
}

interface Fit {
	candidate: Candidate;
	/** Share of the sentence's words the entry explains. 1 is the rule. */
	said: number;
	/** Share of the entry's own words the sentence named. */
	named: number;
	/** Share of the explained words that matched to the letter, not by resemblance. */
	exact: number;
	/**
	 * The sentence opens with the entry's own first word ("remove ...", "snooze
	 * ..."). The OPENING words of both, not their first meaning-bearing ones: "Is
	 * it unread?" does not open with Unread Only's word, and "Right on" does not
	 * open with Toggle Right Panel's.
	 */
	leads: boolean;
}

/** A verb that contradicts the entry: "show" against a Hide row, "close" against a noun. */
function verbConflicts(spoken: VerbClass | null, entry: VerbClass | null): boolean {
	if (spoken === 'toggle') return false;
	if (spoken === 'hide') return entry !== 'hide' && entry !== 'toggle';
	return entry === 'hide';
}

function fit(tokens: Tokens, entry: Candidate): Fit | null {
	if (verbConflicts(tokens.verb, entry.verb)) return null;
	const used = new Set<number>();
	let explained = 0;
	let exact = 0;
	for (const word of tokens.content) {
		// The same word first, so a near-miss never takes the slot an exact one fits.
		let at = entry.content.findIndex((known, index) => !used.has(index) && known === word);
		if (at >= 0) exact++;
		else {
			at = entry.content.findIndex((known, index) => !used.has(index) && sameWord(word, known));
		}
		if (at < 0) continue;
		used.add(at);
		explained++;
	}
	if (explained === 0) return null;
	return {
		candidate: entry,
		said: explained / tokens.content.length,
		named: used.size / entry.content.length,
		exact: exact / explained,
		leads: tokens.opens !== null && tokens.opens === entry.opens,
	};
}

/**
 * Best first: the fullest explanation, then the words said to the letter (so
 * "snooze this tab" is Snooze Tab and not the Snoozed Tabs list), then the most
 * specific entry, then rank.
 */
function compareFits(a: Fit, b: Fit): number {
	return (
		b.said - a.said ||
		b.exact - a.exact ||
		b.named - a.named ||
		a.candidate.rank - b.candidate.rank ||
		a.candidate.content.length - b.candidate.content.length
	);
}

function actionKey(action: OperatorAction): string {
	return JSON.stringify(action);
}

/** Every entry that fits at all, best first, one per action. */
function rankFits(tokens: Tokens, entries: readonly Candidate[]): Fit[] {
	const best = new Map<string, Fit>();
	for (const entry of entries) {
		const result = fit(tokens, entry);
		if (!result) continue;
		const key = actionKey(entry.action);
		const held = best.get(key);
		if (!held || compareFits(result, held) < 0) best.set(key, result);
	}
	return [...best.values()].sort(compareFits);
}

// ---------------------------------------------------------------------------
// Names: agents and tabs
// ---------------------------------------------------------------------------

/** A name as letters only, so "run maestro" and "RunMaestro" are the same string. */
function compact(text: string): string {
	return normalizeSpokenPhrase(text).replace(/\s+/g, '');
}

/** A name's words, without the dates and counters a person does not say. */
function nameWords(name: string): string[] {
	return normalizeSpokenPhrase(name)
		.split(' ')
		.filter((word) => word && !/^\d+$/.test(word) && word !== 'dot')
		.map(canonical);
}

/**
 * How well a spoken name fits a real one, 0 to 1.
 *
 * Three readings, best wins: the two are the same string once spacing is
 * removed (a recogniser splits and joins words at will); every spoken word is
 * one of the name's words (people say the distinctive half of a long name);
 * or the spoken name is a long enough run of the real one.
 */
export function spokenNameScore(spoken: string, name: string): number {
	const spokenCompact = compact(spoken);
	const nameCompact = compact(name);
	if (!spokenCompact || !nameCompact) return 0;
	if (spokenCompact === nameCompact) return 1;

	const whole = normalizedEditSimilarity(spokenCompact, nameCompact);
	let score = whole >= 0.85 ? whole : 0;

	const said = nameWords(spoken);
	const known = nameWords(name);
	if (said.length > 0 && known.length > 0) {
		const used = new Set<number>();
		const all = said.every((word) => {
			const at = known.findIndex(
				(candidateWord, index) =>
					!used.has(index) &&
					(candidateWord === word ||
						(word.length >= 4 &&
							candidateWord.length >= 4 &&
							normalizedEditSimilarity(word, candidateWord) >= 0.75))
			);
			if (at < 0) return false;
			used.add(at);
			return true;
		});
		// Never 1: an exact name must still outrank the name it is half of.
		if (all) score = Math.max(score, 0.4 + 0.55 * (used.size / known.length));
	}

	if (spokenCompact.length >= 4 && nameCompact.includes(spokenCompact)) {
		score = Math.max(score, 0.35 + 0.55 * (spokenCompact.length / nameCompact.length));
	}
	return Math.min(score, 0.99);
}

interface NamedTarget {
	label: string;
	action: OperatorAction;
	score: number;
}

/** Agents first, then their named tabs, each scored against the spoken name. */
function namedTargets(spoken: string, roster: readonly RosterAgent[]): NamedTarget[] {
	const out: NamedTarget[] = [];
	for (const agent of roster) {
		const score = spokenNameScore(spoken, stripNameNoise(normalizeSpokenPhrase(agent.name)));
		if (score > 0) {
			out.push({
				label: agent.name,
				action: { kind: 'go-to', sessionId: agent.sessionId },
				score,
			});
		}
		for (const tab of agent.tabs) {
			if (!tab.name) continue;
			const tabScore = spokenNameScore(spoken, stripNameNoise(normalizeSpokenPhrase(tab.name)));
			// A tab is the weaker reading of a name an agent also answers to.
			if (tabScore > 0) {
				out.push({
					label: `${tab.name} on ${agent.name}`,
					action: { kind: 'go-to', sessionId: agent.sessionId, tabId: tab.id },
					score: tabScore - 0.02,
				});
			}
		}
	}
	return out.sort((a, b) => b.score - a.score);
}

/** Scores this close are the same answer: asking beats guessing between them. */
const NAME_TIE = 0.06;

function planNamed(
	spoken: string,
	roster: readonly RosterAgent[],
	threshold: number
): OperatorPlan | null {
	const targets = namedTargets(spoken, roster).filter((target) => target.score >= threshold);
	if (targets.length === 0) return null;
	const [first, second] = targets;
	if (second && first.score - second.score < NAME_TIE) {
		return askBetween([first, second]);
	}
	return { kind: 'run', actions: [first.action] };
}

// ---------------------------------------------------------------------------
// First-class controls: panels, files, the browser
// ---------------------------------------------------------------------------

const SHOW_WORDS = 'open|show|expand|reveal|unhide|display|bring up|pull up|bring back|pop open';
const HIDE_WORDS = 'close|hide|collapse|dismiss|shut|fold|minimize|get rid of|put away';
const TOGGLE_WORDS = 'toggle|flip';
const PANEL_NOUN = '(?:bar|panel|sidebar|side bar|pane|side|drawer)';
const LEFT_PANEL = `(?:left ${PANEL_NOUN}|sidebar|side bar|agents? (?:list|panel|bar))`;
const RIGHT_PANEL = `right ${PANEL_NOUN}`;
/** A panel noun in the plural means both of them: "collapse the panels". */
const PANELS = '(?:panels|sidebars|side bars|panes|drawers)';
const BOTH_PANELS = `(?:(?:both|all|the two) (?:the )?(?:${PANEL_NOUN}s|bars|sides|${PANELS})|${PANELS})`;

const PANEL_COMMAND = new RegExp(
	`^(?:(show me|${SHOW_WORDS})|(${HIDE_WORDS})|(${TOGGLE_WORDS}))? ?(?:the |my )?(?:(${LEFT_PANEL})|(${RIGHT_PANEL})|(${BOTH_PANELS}))$`
);

/**
 * Zen mode is both panels folded away, which is all the screen given to the
 * work. Entering it (or naming it alone) closes both; leaving it opens both.
 */
const ZEN_MODE =
	/^(?:(enter|go into|turn on|switch to|start)|(exit|leave|turn off|stop|end|get out of))? ?zen mode$/;

/** What a person calls each Right Bar tab. */
const RIGHT_TAB_WORDS: ReadonlyArray<[RegExp, RightPanelTabId]> = [
	[/^(?:files?|file (?:tree|explorer|browser|list)|explorer)$/, 'files'],
	[/^(?:history|agent history|work history)$/, 'history'],
	[/^(?:auto ?run|autorun|auto ?run (?:docs?|documents?)|playbooks?)$/, 'autorun'],
];

const RIGHT_TAB_COMMAND = new RegExp(
	`^(?:(show me|${SHOW_WORDS}|go to|jump to|switch to|take me to|go)|(${HIDE_WORDS}))? ?(?:the |my )?(.+?)(?: tab| ${PANEL_NOUN})?(?: (?:in|on) the ${RIGHT_PANEL})?$`
);

function rightTabNamed(words: string): RightPanelTabId | null {
	for (const [pattern, tab] of RIGHT_TAB_WORDS) if (pattern.test(words)) return tab;
	return null;
}

/** "Collapse the left panel", "open the right panel", "show history", "hide both panels". */
function matchPanels(text: string): OperatorAction[] | null {
	const zen = ZEN_MODE.exec(text);
	if (zen) {
		const mode: PanelMode = zen[2] ? 'open' : 'close';
		return [
			{ kind: 'panel', side: 'left', mode },
			{ kind: 'panel', side: 'right', mode },
		];
	}
	const panel = PANEL_COMMAND.exec(text);
	if (panel) {
		const mode: PanelMode = panel[1] ? 'open' : panel[2] ? 'close' : 'toggle';
		if (panel[4]) return [{ kind: 'panel', side: 'left', mode }];
		if (panel[5]) return [{ kind: 'panel', side: 'right', mode }];
		return [
			{ kind: 'panel', side: 'left', mode },
			{ kind: 'panel', side: 'right', mode },
		];
	}
	const tabbed = RIGHT_TAB_COMMAND.exec(text);
	const tab = tabbed ? rightTabNamed(tabbed[3]) : null;
	if (!tabbed || !tab) return null;
	// Hiding "the history panel" hides the bar it lives in.
	if (tabbed[2]) return [{ kind: 'panel', side: 'right', mode: 'close' }];
	return [{ kind: 'panel', side: 'right', mode: 'open', tab }];
}

/** Whether a panel action is one a bare noun produced: too thin to act on by itself. */
const BARE_PANEL_TAB = /^(?:files?|history|explorer|playbooks?)$/;

const FILE_BY_NAME =
	/^\s*(?:(?:ok|okay|hey|please)[\s,]+)*(?:open|show|show me|view|pull up|bring up|find|go to|edit)\s+(?:the\s+|a\s+)?file\s+(called\s+|named\s+)?(.+?)[\s.!?]*$/i;
const FILE_BY_EXTENSION =
	/^\s*(?:(?:ok|okay|hey|please)[\s,]+)*(?:open|show|show me|view|pull up|bring up|edit)\s+(?:the\s+)?((?:[\w-]+\s+)*?[\w-]+(?:\s+dot\s+|\.)[a-z0-9]{1,5})[\s.!?]*$/i;
/** Files a project names with no extension, so "open the readme" is a file and not a request. */
const KNOWN_FILES = 'readme|changelog|license|licence|contributing|makefile|dockerfile';
const FILE_KNOWN = new RegExp(
	`^\\s*(?:(?:ok|okay|hey|please)[\\s,]+)*(?:open|show|show me|view|pull up|bring up|edit)\\s+(?:the\\s+)?(${KNOWN_FILES})(?:\\s+file)?[\\s.!?]*$`,
	'i'
);
/**
 * What follows "the file" never starts a clause unless it is called that:
 * "find the file where we register shortcuts" describes a file for an agent to
 * find, while "open the file called what is new dot md" names one.
 */
const FILE_CLAUSE = /^(?:where|which|that|who|whose|when|how|why|what|with)\b/i;

/** "Open the file read me dot md" / "open package.json": the query Fuzzy File Search takes. */
function matchFile(utterance: string): OperatorAction | null {
	// An address is a browser's, whatever verb opened it: "open github dot com".
	if (spokenAddress(utterance)) return null;
	const byName = FILE_BY_NAME.exec(utterance);
	if (byName && !byName[1] && FILE_CLAUSE.test(byName[2])) return null;
	const named =
		byName?.[2] ??
		FILE_BY_EXTENSION.exec(utterance)?.[1] ??
		FILE_KNOWN.exec(utterance)?.[1]?.toLowerCase();
	if (!named) return null;
	const query = named
		.replace(/\s+dot\s+/gi, '.')
		.replace(/\s+(?:slash)\s+/gi, '/')
		.trim();
	return query ? { kind: 'open-file', query } : null;
}

const BROWSER_NAVIGATE =
	/^\s*(?:(?:ok|okay|hey|please)[\s,]+)*(?:(?:navigate|point|send|take|change)\s+(?:that|this|the|my)?\s*(?:browser\s+tab|web\s+page|browser|page|tab)\s+to|(?:in|on)\s+(?:that|this|the|my)\s+(?:browser\s+tab|browser)\s*,?\s*(?:go|navigate|browse)\s+to|browse\s+to)\s+(.+?)[\s.!?]*$/i;
const WEB_SEARCH =
	/^\s*(?:(?:ok|okay|hey|please)[\s,]+)*(?:search\s+(?:the\s+)?(?:web|internet|google)\s+for|google|look\s+up\s+online|web\s+search(?:\s+for)?)\s+(.+?)[\s.!?]*$/i;

/** "Navigate that browser tab to hacker news", "google rust lifetimes". */
function matchBrowser(utterance: string): OperatorAction | null {
	const search = WEB_SEARCH.exec(utterance)?.[1];
	if (search) {
		return {
			kind: 'browse',
			address: `https://www.google.com/search?q=${encodeURIComponent(search.trim())}`,
		};
	}
	const target = BROWSER_NAVIGATE.exec(utterance)?.[1];
	if (!target) return null;
	// A sayable address ("github dot com") is joined up; anything else goes to
	// the address bar as said, which searches for it.
	return { kind: 'browse', address: spokenAddress(`go to ${target}`) ?? target.trim() };
}

/**
 * "Close that", "dismiss", "escape", "close the dialog": Escape on the modal on
 * top. "Close this tab" is not one (the strict grammar reads it first).
 */
const DISMISS_OBJECT =
	'(?:it|that|this|here|(?:the |this |that )?(?:modal|dialog|popup|pop up|window|overlay|palette|menu|dashboard|viewer|screen|view))';
const DISMISS = new RegExp(
	`^(?:(?:close|dismiss|hide|exit|leave|cancel|escape|get rid of|get out of|back out(?: of)?)(?: ${DISMISS_OBJECT})?|forget (?:it|that|about it)|never ?mind|press escape|hit escape)$`
);

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

function describeChoice(action: OperatorAction, fallback: string): string {
	if (action.kind === 'panel') {
		if (action.tab) return RIGHT_PANEL_TAB_LABELS[action.tab];
		return action.side === 'left' ? 'Left Bar' : 'Right Bar';
	}
	return fallback;
}

function askBetween(
	options: ReadonlyArray<{ label: string; action: OperatorAction }>,
	tentative = false
): OperatorPlan {
	const choices = options.slice(0, 2).map((option) => ({
		label: describeChoice(option.action, option.label),
		action: option.action,
	}));
	const question =
		choices.length === 1
			? `Did you mean ${choices[0].label}?`
			: `${choices[0].label}, or ${choices[1].label}?`;
	return { kind: 'ask', question, options: choices, ...(tentative ? { tentative: true } : {}) };
}

function runOrConfirm(entry: Candidate): OperatorPlan {
	if (entry.destructive) {
		return {
			kind: 'confirm',
			action: entry.action,
			question: `${entry.label}. Say yes to confirm.`,
		};
	}
	return { kind: 'run', actions: [entry.action] };
}

/** The words that join two steps said in one breath. */
const STEP_JOIN = /\b(?:and|then)\b/;
const STEP_SPLIT = /\s*[,;]?\s+(?:and\s+then|then|and)\s+/i;

/** The spoken name in "go to X" / "open X", and which verb carried it. */
const GO_TO_NAME =
	/^(?:go|jump|switch|move|navigate|flip|head|hop|take me|bring me|focus|select)\s+(?:over\s+|back\s+)?(?:to\s+|on\s+)?(.+)$/;
const OPEN_NAME = /^(?:open|show me|show|bring up|pull up|display|launch|view)\s+(.+)$/;

/** Fits this complete are an answer. Below it, the sentence had a word nobody claimed. */
const FULLY_SAID = 0.999;
/** An entry must have at least this share of its own words named, or it is a coincidence. */
const MIN_NAMED = 0.5;

/** Two fits that tie on every measure: neither is the better answer. */
function sameStanding(a: Fit, b: Fit): boolean {
	return (
		Math.abs(a.said - b.said) < 0.001 &&
		Math.abs(a.exact - b.exact) < 0.001 &&
		Math.abs(a.named - b.named) < 0.001 &&
		Math.floor(a.candidate.rank) === Math.floor(b.candidate.rank) &&
		// An alias table entry outranks the next by its position, on purpose.
		(a.candidate.rank < 1 || a.candidate.rank >= 2 || a.candidate.rank === b.candidate.rank)
	);
}

interface CatalogPlan {
	plan: OperatorPlan;
	/** The sentence named the entry whole, word for word. */
	whole: boolean;
}

function planFromCatalog(tokens: Tokens, context: OperatorIntentContext): CatalogPlan | null {
	const fits = rankFits(tokens, catalog(context));
	const complete = fits.filter(
		(entry) =>
			entry.said >= FULLY_SAID &&
			// A bare noun phrase has no verb to lean on, so it must name the entry
			// whole, unless it opens with the entry's own verb ("remove this agent").
			entry.named >= (tokens.verb || entry.leads ? MIN_NAMED : FULLY_SAID)
	);
	if (complete.length === 0) return null;
	const [first, second] = complete;
	const whole = first.named >= FULLY_SAID && first.exact >= FULLY_SAID;
	if (second && sameStanding(first, second)) {
		return { plan: askBetween([first.candidate, second.candidate]), whole };
	}
	return { plan: runOrConfirm(first.candidate), whole };
}

/**
 * Words that make a sentence a request for somebody, whatever else is in it:
 * "open a tab and tell it to...", "ask backend to show the logs".
 */
const REQUEST_WORDS = /\b(?:tell|ask|send|say|have (?:it|him|her|them)|so (?:it|that)|to run)\b/;

/** The surface a catalog entry opens, or null when it does something else. */
function surfaceOf(entry: Candidate): string | null {
	return entry.action.kind === 'open-surface' ? entry.action.surface : null;
}

/**
 * Whether the sentence's words name an openable surface whole, whatever its
 * verb, that can be the one on top. A modal known to be another surface rules
 * it out: "close settings" must not close the Usage Dashboard. A title that is
 * no surface's label rules out nothing.
 */
function namesSurfaceOnTop(tokens: Tokens, context: OperatorIntentContext): boolean {
	const anyVerb: Tokens = { ...tokens, verb: 'toggle' };
	const named = rankFits(anyVerb, catalog(context))
		.filter((entry) => entry.said >= FULLY_SAID && entry.named >= FULLY_SAID)
		.map((entry) => surfaceOf(entry.candidate))
		.filter((id) => id !== null);
	if (named.length === 0) return false;
	const title = context.modalName ? compact(context.modalName) : null;
	const onTop = surfaceCatalog(context)
		.filter((entry) => compact(entry.label) === title)
		.map(surfaceOf);
	return onTop.length === 0 || onTop.some((id) => named.includes(id!));
}

/** A sentence that opens like an order and is a question: "show me how many ...", "give me a count of ...". */
const ASKS_FOR_AN_ANSWER =
	/^(?:show|give)\s+(?:me\s+)?(?:(?:how|what|which|who|when|why|where)\b|(?:the\s+|a\s+)?(?:number|count|total)\b)/;

/** A partial fit must explain at least this share of the sentence to be offered. */
const MIN_TENTATIVE_SAID = 0.6;

/** A partial fit, offered as a question: used only when no model can do better. */
function planTentative(
	text: string,
	tokens: Tokens,
	context: OperatorIntentContext
): OperatorPlan | null {
	// Only an order is guessed at: a sentence that merely contains a control's
	// words ("fix the left panel collapse bug") is somebody's request.
	if (!tokens.verb || !tokens.verbFirst) return null;
	if (tokens.content.length === 0 || tokens.content.length > 5) return null;
	if (REQUEST_WORDS.test(text)) return null;
	const partial = rankFits(tokens, catalog(context)).filter((entry) => {
		if (entry.said < MIN_TENTATIVE_SAID || entry.named < MIN_NAMED) return false;
		// The shared word must be one that points somewhere: "tab" fits fifty rows.
		return tokens.content.some(
			(word) =>
				!GENERIC_TOKENS.has(word) && entry.candidate.content.some((known) => sameWord(word, known))
		);
	});
	if (partial.length > 0) {
		return askBetween(
			partial.slice(0, 2).map((entry) => entry.candidate),
			true
		);
	}
	// "Show me how many ..." asks for an answer, not for a control. One that no
	// question above could read goes to whoever can answer it, never to "no control".
	if (ASKS_FOR_AN_ANSWER.test(text)) return null;
	if (tokens.content.some((word) => INTERFACE_NOUNS.has(word))) {
		return { kind: 'refuse', spoken: OPERATOR_NO_CONTROL, tentative: true };
	}
	return null;
}

/** One sentence that is one command, or null. */
function planSingle(utterance: string, context: OperatorIntentContext): OperatorPlan | null {
	// Words for a box are words, whatever they say: a step "dictate see you
	// twice" types "see you twice" rather than reading a count.
	const typed = matchDictation(utterance);
	if (typed) return { kind: 'run', actions: [typed] };
	// "Next tab twice": a count is explained only by a walk, so it is read first,
	// and a count on anything else leaves the sentence unexplained.
	const counted = splitCount(normalizeCommandText(utterance));
	if (counted) return planRepeated(counted.command, counted.times, context);

	const text = normalizeCommandText(utterance);
	const seen =
		matchSeenTab(text, context.modalTabs, spokenNameScore) ??
		matchCloseModal(text, context.modalName, spokenNameScore);
	if (seen) return { kind: 'run', actions: [seen] };

	const exact = matchOperatorCommand(utterance, context.roster, context.surfaces ?? UI_SURFACES);
	if (exact) return { kind: 'run', actions: [exact] };

	if (!text || text.split(' ').length > MAX_COMMAND_WORDS) return null;

	const question = matchWorkspaceQuestion(text, context.roster);
	if (question) return { kind: 'run', actions: [{ kind: 'answer', question }] };

	const scroll = matchScroll(text);
	if (scroll) return { kind: 'run', actions: [scroll] };

	const panels = matchPanels(text);
	// A lone "history" could be the start of a sentence; with a verb it is a command.
	if (panels && !BARE_PANEL_TAB.test(text)) return { kind: 'run', actions: panels };

	if (DISMISS.test(text)) return { kind: 'run', actions: [{ kind: 'dismiss' }] };

	const browser = matchBrowser(utterance);
	if (browser) return { kind: 'run', actions: [browser] };
	const file = matchFile(utterance);
	if (file) return { kind: 'run', actions: [file] };

	// Joined by "and" or "then", a sentence is steps. Read loosely as ONE command
	// it loses its second verb: "close that and open the right panel" has every
	// word of Toggle Right Panel in it. The caller splits it and plans each step.
	if (STEP_JOIN.test(text)) return null;

	const pressed = matchPress(text);
	if (pressed) return { kind: 'run', actions: [pressed] };

	const tokens = tokenize(text);
	if (tokens.content.length === 0) return null;

	// "Go to X" is a place before it is a command; "open X" is the reverse. A
	// control named whole still beats a name that only resembles what was said:
	// "go back" is Navigate Back, not the Backend agent.
	const fromCatalog = planFromCatalog(tokens, context);
	const goName = GO_TO_NAME.exec(text)?.[1];
	if (goName) {
		const named = planNamed(stripNameNoise(goName), context.roster, fromCatalog?.whole ? 0.9 : 0.5);
		if (named) return named;
	}
	if (fromCatalog) return fromCatalog.plan;

	// "Close settings": a surface has no close command of its own, and the one
	// being named is the one on top, so closing it is Escape.
	if (tokens.verb === 'hide' && tokens.verbFirst && namesSurfaceOnTop(tokens, context)) {
		return { kind: 'run', actions: [{ kind: 'dismiss' }] };
	}

	const loose = matchLoosePress(text);
	if (loose) {
		return {
			kind: 'run',
			actions: [loose.action],
			...(loose.certain ? {} : { tentative: true }),
		};
	}

	const openName = goName ? null : OPEN_NAME.exec(text)?.[1];
	if (openName) {
		const named = planNamed(stripNameNoise(openName), context.roster, 0.6);
		if (named) return named;
	}
	// A name said alone must be the whole name: a stray word is not a jump.
	if (!tokens.verb) {
		const named = planNamed(stripNameNoise(text), context.roster, 0.9);
		if (named) return named;
	}
	return planTentative(text, tokens, context);
}

/** "A and then B": the pieces, when the sentence has that shape. */
function splitCompound(utterance: string): string[] {
	return utterance
		.split(STEP_SPLIT)
		.map((part) => part.trim())
		.filter(Boolean);
}

/** The most steps one breath may carry. More than this is a script, not a command. */
const MAX_COMPOUND_STEPS = 4;

/**
 * The most actions one plan may run, counts included. Each step's count is
 * capped on its own ({@link MAX_OPERATOR_REPEAT}); without a cap on the whole,
 * four steps of "five times" each is twenty walks on one sentence.
 */
export const MAX_PLAN_ACTIONS = 8;

/**
 * What a sentence asks the interface to do, or null when it asks nothing of it.
 *
 * The whole sentence is read as one command first, so "run git add . and git
 * commit in the terminal" stays one terminal command. Only when that fails is
 * it read as steps joined by "and" / "then", and only when EVERY step is a
 * command with a certain answer: "go to backend and tell it to run the tests"
 * has a step that is a request, so the whole sentence goes to the Brain, which
 * can both navigate and send.
 *
 * Before all that, a line of several sentences ("Next tab. Next tab.") is
 * steps when every sentence is a certain command on its own. A line with a
 * sentence that is not ("Never mind, I'll do it myself") is read whole.
 */
export function planOperatorIntent(
	utterance: string,
	context: OperatorIntentContext
): OperatorPlan | null {
	// Words for a box are read whole, before any split: "dictate looks good, and
	// send it" is one line to type, never "looks good" then a "send it" step.
	const typed = matchDictation(utterance);
	if (typed) return { kind: 'run', actions: [typed] };

	// Read whole for the same reason: its commas and "and"s belong to the request,
	// and it may be far longer than a command.
	const fleet = matchFleetRequest(utterance);
	if (fleet) return { kind: 'run', actions: [{ kind: 'ask-agents', ...fleet }] };

	// "Again" is a command only when what it repeats is known and safe to repeat.
	if (AGAIN.test(normalizeCommandText(utterance))) return planAgain(context.lastActions);

	// Rapid commands arrive as sentences, not joined by "and": "Next tab. Next
	// tab." Each sentence must be a certain command, or the line is read whole.
	const sentences = splitSentences(utterance);
	if (sentences.length >= 2) {
		const actions = certainSteps(sentences, (sentence) => planBreath(sentence, context));
		if (actions) return { kind: 'run', actions };
		// One walk said more times than a breath carries steps is a count, not a
		// script. Read whole, its repeated words collapse into a different command.
		const said = sentences.map(normalizeCommandText);
		if (said.every((sentence) => sentence === said[0])) {
			return planRepeated(said[0], sentences.length, context);
		}
	}
	return planBreath(utterance, context);
}

// ---------------------------------------------------------------------------
// Repeats: "next tab twice", "again"
// ---------------------------------------------------------------------------

/** The most times one count repeats a walk. "Next tab ten times" walks five. */
export const MAX_OPERATOR_REPEAT = 5;

/** A spoken count: "once", "twice", "three times", "5 times". */
const COUNT = '(?:(once)|(twice)|(\\S+)\\s+times?)';

/** A count said after a command: "next tab twice". */
const COUNT_SUFFIX = new RegExp(`^(.+?)\\s+${COUNT}$`);

/** A count said on its own: "twice", "three times". */
const COUNT_ALONE = new RegExp(`^${COUNT}$`);

/**
 * The times a count's three groups say ("once", "twice", or a number before
 * "times"), or null when the number is not a cardinal: "three times", never
 * "third times".
 */
function countTimes(
	once: string | undefined,
	twice: string | undefined,
	number: string | undefined
): number | null {
	if (once) return 1;
	if (twice) return 2;
	const said = number ? spokenNumber(number) : null;
	return said && !said.ordinal ? said.value : null;
}

/** A sentence split into its command and the count after it, or null when it ends in no count. */
function splitCount(text: string): { command: string; times: number } | null {
	const hit = COUNT_SUFFIX.exec(text);
	if (!hit) return null;
	const times = countTimes(hit[2], hit[3], hit[4]);
	return times === null ? null : { command: hit[1], times };
}

/** The times an utterance says when it is a count and nothing else ("twice" is 2), or null. */
export function spokenCount(utterance: string): number | null {
	const hit = COUNT_ALONE.exec(normalizeCommandText(utterance));
	return hit ? countTimes(hit[1], hit[2], hit[3]) : null;
}

/**
 * Whether an action means the same thing said twice in a row: a walk moves on
 * again, a place is landed on again, a toggle flips back. Anything that
 * creates, closes, sends or types does something new each time, so it is never
 * repeated on a word.
 */
export function isRepeatSafeAction(action: OperatorAction): boolean {
	if (action.kind === 'panel') return action.mode === 'toggle';
	if (action.kind !== 'navigate') return false;
	const kind = action.request.action;
	return kind === 'agent' || kind === 'tab' || kind === 'unread' || kind === 'scroll';
}

/** Whether an action walks the agents, the tabs or the unread list, or scrolls: the only actions a count fits. */
export function isWalkAction(action: OperatorAction): boolean {
	return action.kind === 'navigate' && isRepeatSafeAction(action);
}

/**
 * "Twice" or "three times" said on its own, just after a walk that already ran
 * once: the walk the times still owed. The walk that ran counts toward the same
 * cap a count said in one breath has, so "next tab ... ten times" walks five in
 * all, as "next tab ten times" does.
 *
 * Null when the words are not a count of two or more (a "once" owes nothing),
 * or the action is not a walk. Only the caller knows whether the walk was just
 * said: this reads the words.
 */
export function planCountTopUp(utterance: string, walk: OperatorAction): OperatorPlan | null {
	if (!isWalkAction(walk)) return null;
	const times = spokenCount(utterance);
	if (times === null || times < 2) return null;
	return {
		kind: 'run',
		actions: Array.from({ length: Math.min(times, MAX_OPERATOR_REPEAT) - 1 }, () => walk),
	};
}

/** `command` run `times` times, when it is one certain walk; null otherwise. */
function planRepeated(
	command: string,
	times: number,
	context: OperatorIntentContext
): OperatorPlan | null {
	const plan = planSingle(command, context);
	if (plan?.kind !== 'run' || plan.tentative || plan.actions.length !== 1) return null;
	const [action] = plan.actions;
	if (!isWalkAction(action)) return null;
	return {
		kind: 'run',
		actions: Array.from({ length: Math.min(times, MAX_OPERATOR_REPEAT) }, () => action),
	};
}

/**
 * "Again" and the ways it is said. "Say that again" and "repeat that" are not:
 * they ask for speech. Nor is "run it again", which asks an agent to rerun its
 * own work far more often than it asks the interface to walk once more.
 */
const AGAIN =
	/^(?:again|do\s+(?:that|it)\s+again|(?:that|it)\s+again|once\s+more|same\s+again|one\s+more\s+time)$/;

/** The last plan's actions again, or null when there is none or any of it is unsafe to repeat. */
function planAgain(lastActions: readonly OperatorAction[] | undefined): OperatorPlan | null {
	if (!lastActions?.length || !lastActions.every(isRepeatSafeAction)) return null;
	return { kind: 'run', actions: [...lastActions] };
}

/**
 * The actions of steps said in one line, or null when there are too many or
 * any step is not a certain command. A step that is not makes the line a
 * request with a command in it, and that is the Brain's: it can both move and
 * send.
 */
function certainSteps(
	steps: readonly string[],
	planStep: (step: string) => OperatorPlan | null
): OperatorAction[] | null {
	if (steps.length > MAX_COMPOUND_STEPS) return null;
	const actions: OperatorAction[] = [];
	for (const step of steps) {
		const plan = planStep(step);
		if (plan?.kind !== 'run' || plan.tentative) return null;
		actions.push(...plan.actions);
	}
	// Clamped, not refused: a refusal would hand a line of pure commands to an
	// agent as a prompt.
	return actions.slice(0, MAX_PLAN_ACTIONS);
}

/** Sentence and clause breaks a recogniser writes between commands said one after another. */
const SENTENCE_BREAK = /[.,;!?]+\s+/;

/** The sentences of a line. A dot inside a word ("package.json") is not a break. */
function splitSentences(utterance: string): string[] {
	return utterance
		.split(SENTENCE_BREAK)
		.map((part) => part.trim())
		.filter((part) => normalizeCommandText(part).length > 0);
}

/** One breath: one command, or steps joined by "and" / "then". */
function planBreath(utterance: string, context: OperatorIntentContext): OperatorPlan | null {
	const single = planSingle(utterance, context);
	if (single && !single.tentative) return single;

	const steps = splitCompound(utterance);
	if (steps.length < 2) return single;
	const actions = certainSteps(steps, (step) => planSingle(step, context));
	return actions ? { kind: 'run', actions } : null;
}

// ---------------------------------------------------------------------------
// The early look: a command that may end the moment it is said
// ---------------------------------------------------------------------------

/** The `maestro-cli nav` requests that only move what is on screen. */
const INSTANT_NAVIGATIONS: ReadonlySet<NavigateRequest['action']> = new Set<
	NavigateRequest['action']
>(['where', 'unread', 'agent', 'tab', 'unread-filter', 'scroll']);

/**
 * Whether one action may run the moment its sentence ends: it only changes what
 * is on screen (a walk, a place, a filter, a panel, a surface, Escape, the
 * spoken list of who is working). Running a palette row, opening or closing a
 * tab, reaching a file or the web, and typing all wait for the sentence to end.
 */
function isInstantAction(action: OperatorAction): boolean {
	switch (action.kind) {
		case 'navigate':
			return INSTANT_NAVIGATIONS.has(action.request.action);
		case 'go-to':
			return !action.newTab;
		case 'panel':
		case 'open-surface':
		case 'dismiss':
		case 'report-working':
			return true;
		case 'press':
			// A tab already read off the screen is a place. Any other name may be
			// half said, and the button it stops at may be the wrong one.
			return action.seen === true;
		case 'run-command':
		case 'open-file':
		case 'browse':
		case 'open-tab':
		case 'close-tab':
		case 'composer-input':
		case 'terminal-input':
		case 'answer':
		case 'ask-agents':
			// A question may go on: "how many tabs ... are unread". So may a request.
			return false;
		default: {
			// A new action kind is decided here before it builds.
			const undecided: never = action;
			void undecided;
			return false;
		}
	}
}

/**
 * Whether a plan may run the moment its sentence ends: a certain `run` whose
 * every action only changes what is on screen. A question, a confirmation, a
 * refusal and a guess all wait.
 */
export function isInstantPlan(plan: OperatorPlan | null): boolean {
	return (
		plan?.kind === 'run' &&
		!plan.tentative &&
		plan.actions.length > 0 &&
		plan.actions.every(isInstantAction)
	);
}

/**
 * Last words that leave a sentence open wherever they fall: a step joiner, an
 * article, and the particle a phrasal verb leaves waiting for its object ("get
 * rid of", "switch to").
 */
const OPEN_ENDINGS: ReadonlySet<string> = new Set(['and', 'then', 'the', 'a', 'an', 'of', 'to']);

/** Verbs that leave a sentence open with nothing after them: the catalog's, and Escape's ("exit"). */
const OPEN_VERBS: ReadonlySet<string> = new Set([
	...Object.keys(VERB_CLASS),
	'exit',
	'leave',
	'cancel',
	'scroll',
	'press',
	'click',
	'tap',
]);

/** Whether a sentence's last word leaves it open: "next tab and", "go to the", "close". */
function endsOpen(said: readonly string[]): boolean {
	const last = said[said.length - 1];
	if (OPEN_ENDINGS.has(last)) return true;
	if (!OPEN_VERBS.has(last)) return false;
	// "The memory view" ends on a noun that is also a verb. The word is a verb
	// only with nothing meaningful before it in its clause: "close", "and hide".
	const before = said[said.length - 2];
	return before === undefined || STOPWORDS.has(before);
}

/**
 * One more word that makes a strict-grammar command another one: a walk's noun
 * ("next" is the next tab, "next agent" is not), the unread walk ("next
 * unread"), the words that make that walk a filter ("unread tabs", "show unread
 * only"), and the noun that makes Escape a close ("close that tab").
 */
const GROWTH_WORDS = ['agent', 'tab', 'unread', 'agents', 'tabs', 'only'];

/**
 * Whether a plan runs, confirms or offers a palette row. A longer sentence that
 * would is not counted as growth, for the reason palette rows are not growth
 * names (see {@link growthNames}): read loosely, "next tab tab" is Next Unread /
 * Draft Tab, and nobody says that.
 */
function reachesPaletteRow(plan: OperatorPlan): boolean {
	const actions =
		plan.kind === 'run'
			? plan.actions
			: plan.kind === 'confirm'
				? [plan.action]
				: plan.kind === 'ask'
					? plan.options.map((option) => option.action)
					: [];
	return actions.some((action) => action.kind === 'run-command');
}

/**
 * Whether a plan answers a question about Maestro. A longer sentence that would
 * is not counted as growth: the only whole command that opens like a question is
 * "who is working", and the word that would make it another one ("who is working
 * tabs") is a word nobody adds.
 */
function answersQuestion(plan: OperatorPlan): boolean {
	return plan.kind === 'run' && plan.actions.some((action) => action.kind === 'answer');
}

/**
 * Every name a sentence can stop partway into: each agent and named tab, and
 * each surface by every name it answers to, with its deep-linkable tabs.
 *
 * Palette rows are left out. Their labels are screen text, and the only ones
 * that run on from a command that may end early are the palette's copies of a
 * walk the grammar already runs ("Next Unread / Draft Tab" after "next
 * unread"); counting them would hold that walk on every pause.
 */
function growthNames(context: OperatorIntentContext): string[][] {
	const names: string[][] = [];
	for (const agent of context.roster) {
		names.push(spokenWords(agent.name));
		for (const tab of agent.tabs) if (tab.name) names.push(spokenWords(tab.name));
	}
	for (const entry of surfaceCatalog(context)) names.push(entry.words);
	return names;
}

/**
 * The words of `name` still to come when `said` stops partway into it: the
 * longest tail of what was said that opens the name, and what follows it. Null
 * when the sentence does not stop inside the name.
 */
function unsaidRest(said: readonly string[], name: readonly string[]): string[] | null {
	for (let overlap = Math.min(said.length, name.length - 1); overlap > 0; overlap--) {
		const tail = said.slice(said.length - overlap);
		if (tail.every((word, index) => canonical(word) === canonical(name[index]))) {
			return name.slice(overlap);
		}
	}
	return null;
}

/** {@link commandCouldGrow}, with the plan of the words as heard already made. */
function couldGrow(
	utterance: string,
	plan: OperatorPlan | null,
	context: OperatorIntentContext
): boolean {
	const said = normalizeCommandText(utterance).split(' ').filter(Boolean);
	if (said.length === 0 || endsOpen(said)) return true;
	const key = plan ? operatorPlanKey(plan) : null;
	// Grown from the line as heard, so a sentence break the recogniser wrote
	// ("Next tab. Next") still splits it the way the planner reads it.
	const base = utterance.trim().replace(/[\s.,;:!?]+$/, '');
	const tried = new Set<string>();
	const grows = (rest: readonly string[]): boolean => {
		const longer = `${base} ${rest.join(' ')}`;
		if (tried.has(longer)) return false;
		tried.add(longer);
		const grown = planOperatorIntent(longer, context);
		return (
			grown !== null &&
			!grown.tentative &&
			!reachesPaletteRow(grown) &&
			!answersQuestion(grown) &&
			operatorPlanKey(grown) !== key
		);
	};
	if (GROWTH_WORDS.some((word) => grows([word]))) return true;
	return growthNames(context).some((name) => {
		const rest = unsaidRest(said, name);
		return rest !== null && grows(rest);
	});
}

/**
 * Whether the words heard so far could be the start of a longer, different
 * command. True when the last word leaves the sentence open ("next tab and",
 * "close", "go to the"), or when the sentence plans differently with one more
 * word of the strict grammar ("next" then "agent") or with the rest of a name
 * it stops inside: with agents "Backend" and "Backend API", "go to backend"
 * could grow, and so could "open settings" (into "settings shortcuts").
 *
 * A count is never one of those words. "Next tab" then "twice" is a walk and
 * its top-up ({@link planCountTopUp}), not a sentence still growing.
 */
export function commandCouldGrow(utterance: string, context: OperatorIntentContext): boolean {
	return couldGrow(utterance, planOperatorIntent(utterance, context), context);
}

/**
 * The plan of a sentence that may end the moment its speaker pauses, or null.
 *
 * The voice session's early look asks this of the recogniser's peek at an
 * utterance still being spoken: a plan here ends the utterance at a short
 * pause instead of the detector's endpoint silence. So it is a plan only when
 * the words are already a whole command that is safe to run at once
 * ({@link isInstantPlan}) and that nothing said next could turn into a
 * different one ({@link commandCouldGrow}).
 */
export function instantCommandPlan(
	utterance: string,
	context: OperatorIntentContext
): OperatorPlan | null {
	const plan = planOperatorIntent(utterance, context);
	if (!isInstantPlan(plan) || couldGrow(utterance, plan, context)) return null;
	return plan;
}

// ---------------------------------------------------------------------------
// Answering a question the Operator asked
// ---------------------------------------------------------------------------

const FIRST_CHOICE = /^(?:the )?(?:first|former|1st)(?: one)?$|^(?:number )?one$/;
const SECOND_CHOICE =
	/^(?:the )?(?:second|latter|2nd|other|last)(?: one)?$|^(?:number )?two$|^the other$/;

/**
 * Which option an answer picks: its index, or null when the answer is about
 * something else. "Yes" picks the only option; it never picks between two.
 */
export function matchOperatorChoice(
	utterance: string,
	options: readonly OperatorChoice[],
	saidYes: boolean
): number | null {
	if (options.length === 0) return null;
	if (saidYes) return options.length === 1 ? 0 : null;
	const text = normalizeCommandText(utterance);
	if (!text) return null;
	if (FIRST_CHOICE.test(text)) return 0;
	if (SECOND_CHOICE.test(text)) return options.length > 1 ? 1 : null;
	const scored = options
		.map((option, index) => ({ index, score: spokenNameScore(stripNameNoise(text), option.label) }))
		.filter((entry) => entry.score >= 0.5)
		.sort((a, b) => b.score - a.score);
	if (scored.length === 0) return null;
	if (scored[1] && scored[0].score - scored[1].score < NAME_TIE) return null;
	return scored[0].index;
}

// ---------------------------------------------------------------------------
// What a Brain is told it can run
// ---------------------------------------------------------------------------

/**
 * The catalog entries nearest a sentence, by label, for a Brain's prompt.
 *
 * A model asked to "operate" needs to know what exists, and three hundred rows
 * would drown the roster. These are the few that share a word with what was
 * said, so its answer is a name this module then resolves exactly.
 */
export function nearestOperatorCommands(
	utterance: string,
	context: OperatorIntentContext,
	limit = 12
): string[] {
	const tokens = tokenize(normalizeCommandText(utterance));
	if (tokens.content.length === 0) return [];
	const labels: string[] = [];
	// Neither the verb nor a missing one may rule an entry out here: the model
	// is choosing, and it should see "Hide Throughput Gauge" for "show the gauge".
	const anyVerb: Tokens = { ...tokens, verb: 'toggle', verbFirst: true };
	for (const entry of rankFits(anyVerb, catalog(context))) {
		if (!labels.includes(entry.candidate.label)) labels.push(entry.candidate.label);
		if (labels.length >= limit) break;
	}
	return labels;
}

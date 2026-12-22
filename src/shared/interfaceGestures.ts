/**
 * The gestures of the `navigate_command` message: what a hand on the trackpad
 * does, where the rest of the message is what a hand on the keyboard does.
 *
 *   - `scroll`  move one scrollable part of the window, by entries, pages or
 *               pixels, or to its top or bottom
 *   - `press`   press something that is on screen, by the name it shows (an
 *               entry, a tab inside a modal, a button), or expand or collapse it
 *   - `look`    a read: where each part is scrolled to, and what can be pressed
 *
 * `maestro-cli nav scroll|press|look|stream` and the voice Operator both send
 * these, and both read a spoken or typed scroll with the one grammar here
 * ({@link parseScrollWords}), so "scroll history down 10" means the same thing
 * said and typed. The renderer answers in `services/interfaceGestures.ts`.
 *
 * Every scroll answers with a {@link ScrollReport} MEASURED after the move: a
 * caller must be able to say "already at the bottom" instead of claiming a
 * scroll that did not happen.
 */

import { spokenNumber } from './acappella/speech-text';
import {
	boundedText,
	NAVIGATE_INDEX_ERROR,
	oneOf,
	parseNavigateIndex,
	type NavigateIndex,
} from './navigateFields';

/**
 * The parts of the window a gesture can name. `right` is the Right Bar on
 * whatever tab it shows; `files`, `history` and `autorun` turn it to that tab
 * first. `modal` is the dialog on top.
 */
export const GESTURE_AREAS = [
	'left',
	'main',
	'right',
	'files',
	'history',
	'autorun',
	'tabs',
	'modal',
] as const;
export type GestureArea = (typeof GESTURE_AREAS)[number];

export const GESTURE_AREA_LABELS: Record<GestureArea, string> = {
	left: 'Left Bar',
	main: 'Main window',
	right: 'Right Bar',
	files: 'Files',
	history: 'History',
	autorun: 'Auto Run',
	tabs: 'Tab strip',
	modal: 'Modal',
};

export const SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right', 'top', 'bottom'] as const;
export type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];

export const SCROLL_UNITS = ['entry', 'page', 'pixel'] as const;
export type ScrollUnit = (typeof SCROLL_UNITS)[number];

/** How far. `page` takes a fraction: half a page is 0.5, "a bit" is {@link A_BIT}. */
export interface ScrollAmount {
	unit: ScrollUnit;
	count: number;
}

/** "A bit": a quarter of what is on screen, so the eye keeps its place. */
export const A_BIT = 0.25;

/** The furthest one gesture goes in each unit. Past these, `top` and `bottom` are what is meant. */
const MAX_SCROLL_COUNT: Record<ScrollUnit, number> = { entry: 1000, page: 100, pixel: 1_000_000 };

export interface ScrollRequest {
	action: 'scroll';
	/** Absent: the modal on top when one is open, else the main window. */
	area?: GestureArea;
	direction: ScrollDirection;
	/** Absent: one page. Never with `top` or `bottom`. */
	amount?: ScrollAmount;
}

/**
 * What a press asks for. `press` is one click. `open` also opens what one click
 * only selects (a file row). `expand` and `collapse` press only when the thing
 * is not in that state already. `focus` looks among the fields only, and puts
 * the caret in one for `nav type`.
 */
export const PRESS_MODES = ['press', 'open', 'expand', 'collapse', 'focus'] as const;
export type PressMode = (typeof PRESS_MODES)[number];

export interface PressRequest {
	action: 'press';
	/** The name on screen. Absent: `index` counts the entries of the area. */
	name?: string;
	/** Which one, when several answer to the name (or which entry, with no name). */
	index?: NavigateIndex;
	area?: GestureArea;
	mode?: PressMode;
	/** Press a button {@link guardedPress} holds back. */
	confirm?: true;
}

export interface LookRequest {
	action: 'look';
	area?: GestureArea;
}

export type GestureRequest = ScrollRequest | PressRequest | LookRequest;

export const GESTURE_ACTIONS = ['scroll', 'press', 'look'] as const;

/** Longest name a press may look for. */
const MAX_PRESS_NAME_CHARS = 300;

/** Where one part of the window is scrolled to, measured after any move. */
export interface ScrollReport {
	area: GestureArea;
	/** What was scrolled, in words: "History", "Usage Dashboard". */
	label: string;
	axis: 'vertical' | 'horizontal';
	/** Pixels, or lines in a terminal. */
	unit: 'pixel' | 'line';
	position: number;
	/** The furthest `position` goes. 0 when everything already fits. */
	max: number;
	/** 0 at the top, 100 at the bottom. */
	percent: number;
	/** At the top (the left end, on a sideways scroll). Both ends are true when nothing overflows. */
	atTop: boolean;
	atBottom: boolean;
	/** How far this gesture moved it, signed: down and right are positive. 0 is no move. */
	movedBy?: number;
	/** Entries moved past, when the gesture counted entries. */
	entriesMoved?: number;
	/** The first entry in view, when the area is a list of them. */
	firstVisible?: string;
	/** The modal drawn over this area, when the user cannot see the move. */
	coveredBy?: string;
}

export const SCREEN_TARGET_KINDS = [
	'button',
	'tab',
	'entry',
	'link',
	'toggle',
	'menu-item',
	'field',
	'option',
] as const;
export type ScreenTargetKind = (typeof SCREEN_TARGET_KINDS)[number];

/** One thing on screen a press can name. */
export interface ScreenTarget {
	name: string;
	kind: ScreenTargetKind;
	area: GestureArea;
	selected?: boolean;
	expanded?: boolean;
	disabled?: boolean;
	/** A press needs `confirm` (see {@link guardedPress}). */
	guarded?: boolean;
	/** A field that has the caret. */
	focused?: boolean;
	/** What a dropdown is set to, and what it can be set to. Never what a text field holds. */
	value?: string;
	options?: string[];
	/** The heading it is under, when the modal has another of the same name. */
	under?: string;
	/** Scrolled out of view inside the modal. A press scrolls to it first. */
	offScreen?: boolean;
}

/** What `look` answers with. */
export interface ScreenReport {
	/** The modal on top, by title, when one is open. */
	modal?: string;
	scrolls: ScrollReport[];
	targets: ScreenTarget[];
}

/** Why a gesture was refused, for a caller that acts on it. */
export const GESTURE_REFUSALS = ['needs-confirm', 'not-found', 'ambiguous', 'disabled'] as const;
export type GestureRefusal = (typeof GESTURE_REFUSALS)[number];

type Parsed<T> = { ok: true; request: T } | { ok: false; error: string };

/** Validate a `scroll`, `press` or `look` message. Called by `parseNavigateRequest`. */
export function parseGestureRequest(
	action: (typeof GESTURE_ACTIONS)[number],
	message: Record<string, unknown>
): Parsed<GestureRequest> {
	const { area } = message;
	if (area !== undefined && !oneOf(GESTURE_AREAS, area)) {
		return { ok: false, error: `Area must be one of: ${GESTURE_AREAS.join(', ')}` };
	}
	const where = area !== undefined ? { area } : {};
	if (action === 'look') return { ok: true, request: { action, ...where } };
	return action === 'scroll' ? parseScroll(message, where) : parsePress(message, where);
}

function parseScroll(
	message: Record<string, unknown>,
	where: { area?: GestureArea }
): Parsed<ScrollRequest> {
	const direction = message.direction ?? 'down';
	if (!oneOf(SCROLL_DIRECTIONS, direction)) {
		return { ok: false, error: `Direction must be one of: ${SCROLL_DIRECTIONS.join(', ')}` };
	}
	const raw = message.amount;
	if (raw === undefined) return { ok: true, request: { action: 'scroll', ...where, direction } };
	if (direction === 'top' || direction === 'bottom') {
		return { ok: false, error: `A scroll to the ${direction} takes no amount` };
	}
	const { unit, count } = (raw ?? {}) as Record<string, unknown>;
	if (!oneOf(SCROLL_UNITS, unit)) {
		return { ok: false, error: `Amount unit must be one of: ${SCROLL_UNITS.join(', ')}` };
	}
	if (typeof count !== 'number' || !(count > 0) || count > MAX_SCROLL_COUNT[unit]) {
		return { ok: false, error: `Amount must be more than 0 and at most ${MAX_SCROLL_COUNT[unit]}` };
	}
	if (unit === 'entry' && !Number.isInteger(count)) {
		return { ok: false, error: 'A count of entries must be a whole number' };
	}
	return {
		ok: true,
		request: { action: 'scroll', ...where, direction, amount: { unit, count } },
	};
}

function parsePress(
	message: Record<string, unknown>,
	where: { area?: GestureArea }
): Parsed<PressRequest> {
	const name = boundedText(message.name, MAX_PRESS_NAME_CHARS);
	if (message.name !== undefined && !name) {
		return { ok: false, error: `A name takes 1 to ${MAX_PRESS_NAME_CHARS} characters` };
	}
	const index = message.index === undefined ? undefined : parseNavigateIndex(message.index);
	if (index === null) return { ok: false, error: NAVIGATE_INDEX_ERROR };
	if (!name && index === undefined) {
		return { ok: false, error: 'Name what to press, or give the number of the entry' };
	}
	const mode = message.mode ?? 'press';
	if (!oneOf(PRESS_MODES, mode)) {
		return { ok: false, error: `Press mode must be one of: ${PRESS_MODES.join(', ')}` };
	}
	if (message.confirm !== undefined && typeof message.confirm !== 'boolean') {
		return { ok: false, error: 'confirm must be true or false' };
	}
	return {
		ok: true,
		request: {
			action: 'press',
			...(name ? { name } : {}),
			...(index !== undefined ? { index } : {}),
			...where,
			...(mode !== 'press' ? { mode } : {}),
			...(message.confirm === true ? { confirm: true } : {}),
		},
	};
}

// ---------------------------------------------------------------------------
// The words of a scroll
// ---------------------------------------------------------------------------

/** What each area is called. First match wins, so the longer names come first. */
const AREA_WORDS: ReadonlyArray<[RegExp, GestureArea]> = [
	[/\btab (?:strip|bar|row)\b|\btabs\b/, 'tabs'],
	[/\bauto ?run(?: (?:panel|tab|docs?|documents?))?\b|\bautorun\b|\bplaybooks?\b/, 'autorun'],
	[/\b(?:agent |work )?history(?: (?:panel|tab|list))?\b/, 'history'],
	[/\bfiles?(?: (?:tree|list|explorer|browser|panel|tab))\b|\bfiles\b|\bexplorer\b/, 'files'],
	[/\b(?:modal|dialog|popup|pop up|dashboard)\b/, 'modal'],
	[
		/\bleft (?:hand )?(?:panel|bar|side ?bar|side|pane|drawer)\b|\bside ?bar\b|\bagents?(?: (?:list|panel))\b|\bagents\b/,
		'left',
	],
	[/\bright (?:hand )?(?:panel|bar|side ?bar|side|pane|drawer)\b/, 'right'],
	[
		/\b(?:main|middle|cent(?:er|re))(?: (?:panel|window|pane|area))?\b|\bfile preview\b|\b(?:chat|conversation|transcript|terminal|shell|preview|file|document|browser|web ?page)(?: (?:tab|window|panel))?\b/,
		'main',
	],
];

/** A counted noun that says which list is meant: "scroll down 3 messages". */
const ENTRY_NOUN_AREAS: Record<string, GestureArea> = {
	tab: 'tabs',
	file: 'files',
	agent: 'left',
	message: 'main',
};

/** Round numbers past the twelve `spokenNumber` knows, and the vague ones people count with. */
const COUNT_WORDS: Record<string, number> = {
	couple: 2,
	few: 3,
	fifteen: 15,
	twenty: 20,
	thirty: 30,
	forty: 40,
	fifty: 50,
	hundred: 100,
};

/** Words that say nothing about a scroll. */
const SCROLL_FILLER =
	/\b(?:the|a|an|my|this|that|by|to|of|in|on|all|way|very|more|just|back|please)\b/g;

function countSaid(word: string | undefined): number | null {
	if (!word) return null;
	if (/^\d+(?:\.\d+)?$/.test(word)) return Number(word);
	const said = spokenNumber(word);
	if (said && !said.ordinal) return said.value;
	return COUNT_WORDS[word] ?? null;
}

/** Fields of a {@link ScrollRequest}, as words named them. */
export type ScrollWords = Pick<ScrollRequest, 'area' | 'direction' | 'amount'>;

/**
 * Read the words of a scroll: `history down 10`, `the chat up half a page`,
 * `down 300px`, `tabs right 3`, `to the bottom of the left panel`. In any
 * order, because that is how people say it. Every word must be spoken for: one
 * nobody claims is an error that names it, which is what keeps a sentence that
 * merely starts with "scroll" from being run as one.
 */
export function parseScrollWords(
	input: string
): { ok: true; words: ScrollWords } | { ok: false; error: string } {
	let text = ` ${input.toLowerCase()} `
		.replace(/[^a-z0-9. ]+/g, ' ')
		.replace(/(\d)([a-z])/g, '$1 $2')
		.replace(/\.(?!\d)/g, ' ')
		// "All the way down" is a place, not a distance.
		.replace(/\ball the way (?:to the )?(up|top)\b/, ' top ')
		.replace(/\ball the way (?:to the )?(down|bottom)\b/, ' bottom ')
		.replace(SCROLL_FILLER, ' ')
		.replace(/\s+/g, ' ');
	/** Take the first match out of the text, so no word is read twice. */
	const take = (pattern: RegExp): RegExpExecArray | null => {
		const hit = pattern.exec(text);
		if (hit) text = `${text.slice(0, hit.index)} ${text.slice(hit.index + hit[0].length)}`;
		return hit;
	};

	let amount: ScrollAmount | undefined;
	let countedArea: GestureArea | undefined;
	const number = '(\\d+(?:\\.\\d+)?|[a-z]+)';
	const pixels = take(/\b(\d+(?:\.\d+)?) (?:px|pixels?)\b/);
	if (pixels) amount = { unit: 'pixel', count: Number(pixels[1]) };
	else if (take(/\bhalf(?: (?:page|screen))?\b/)) amount = { unit: 'page', count: 0.5 };
	else if (take(/\b(?:bit|little(?: bit)?|slightly|tad|smidge)\b/)) {
		amount = { unit: 'page', count: A_BIT };
	} else {
		const counted = new RegExp(
			`\\b${number} (pages?|screens?|entry|entries|rows?|items?|lines?|messages?|agents?|files?|tabs?)\\b`
		).exec(text);
		const count = countSaid(counted?.[1]);
		if (counted && count !== null) {
			text = text.replace(counted[0], ' ');
			const noun = counted[2].replace(/s$/, '');
			amount = { unit: noun === 'page' || noun === 'screen' ? 'page' : 'entry', count };
			countedArea = ENTRY_NOUN_AREAS[noun];
		} else if (take(/\b(?:page|screen)\b/)) amount = { unit: 'page', count: 1 };
		else {
			const bare = text.split(' ').find((word) => countSaid(word) !== null);
			if (bare) {
				text = text.replace(` ${bare} `, ' ');
				amount = { unit: 'entry', count: countSaid(bare)! };
			}
		}
	}

	let area: GestureArea | undefined;
	for (const [pattern, named] of AREA_WORDS) {
		if (take(pattern)) {
			area = named;
			break;
		}
	}
	const vertical = take(/\b(up|upwards?|down|downwards?|top|start|beginning|bottom|end)\b/)?.[1];
	// "left down" scrolls the Left Bar; "tabs left" scrolls the strip that way.
	if (vertical && !area) {
		const side = take(/\b(left|right)\b/)?.[1];
		if (side) area = side as 'left' | 'right';
	}
	let direction: ScrollDirection;
	if (vertical) {
		direction = vertical.startsWith('up')
			? 'up'
			: vertical.startsWith('down')
				? 'down'
				: vertical === 'bottom' || vertical === 'end'
					? 'bottom'
					: 'top';
	} else direction = (take(/\b(left|right)\b/)?.[1] as 'left' | 'right' | undefined) ?? 'down';

	const unread = text.trim().replace(/\s+/g, ' ');
	if (unread) return { ok: false, error: `Not part of a scroll: "${unread}"` };
	area ??= countedArea;
	return {
		ok: true,
		words: { ...(area ? { area } : {}), direction, ...(amount ? { amount } : {}) },
	};
}

/** The area a word or two names ("history", "the left panel"), or null. */
export function gestureAreaNamed(words: string): GestureArea | null {
	const text = words
		.toLowerCase()
		.replace(/[^a-z0-9 ]+/g, ' ')
		.replace(SCROLL_FILLER, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!text) return null;
	if (oneOf(GESTURE_AREAS, text)) return text;
	for (const [pattern, area] of AREA_WORDS) {
		if (pattern.exec(text)?.[0] === text) return area;
	}
	return null;
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

/**
 * Labels that remove, clear, reset or send something. The voice confirms a
 * command palette row that has one, and a press of a button that has one waits
 * for `confirm`.
 */
export const DESTRUCTIVE_LABEL =
	/\b(?:remove|delete|clear|close all|close other|close tabs|reset|revert|push|pull|kill|quit|break apart|unlink|end voice|send all|import|export|publish|chaos|re-?auth\w*|curtains)\b/i;

/**
 * What a BUTTON may also say when it stops, throws away, approves or puts out
 * something. Wider than {@link DESTRUCTIVE_LABEL}: a palette row is named by
 * its whole label, while a button found by a word on it can be the wrong one.
 */
const GUARDED_BUTTON =
	/\b(?:stop|abort|interrupt|cancel (?:run|task|turn|all)|end (?:run|session|turn)|terminate|force|discard|overwrite|erase|wipe|uninstall|restart|relaunch|sign out|log ?out|revoke|unpair|disconnect|merge|commit|deploy|release|send|submit|post|share|go live|live mode|remote control|tunnel|allow|approve|accept|grant|trust|run|execute|install|update now|buy|pay)\b/i;

/** A button that only answers a question. What it does is in the question. */
const BARE_ANSWER = /^(?:ok|okay|yes|confirm|continue|proceed|apply|do it|got it|i understand)$/i;

/** Kinds a guard applies to: a tab or an entry called "Delete old logs" only opens. */
const GUARDED_KINDS: ReadonlySet<ScreenTargetKind> = new Set([
	'button',
	'toggle',
	'menu-item',
	'option',
]);

/**
 * Whether pressing this needs a yes. `names` is every name the control has (its
 * text, its tooltip). `question` is the dialog it sits in, read only when the
 * button itself says no more than "OK".
 */
export function guardedPress(
	kind: ScreenTargetKind,
	names: readonly string[],
	question = ''
): boolean {
	if (!GUARDED_KINDS.has(kind)) return false;
	// "Auto Run" is the name of a panel, not an order to run something.
	const risky = (text: string) =>
		!/^auto run$/i.test(text.trim()) && (DESTRUCTIVE_LABEL.test(text) || GUARDED_BUTTON.test(text));
	if (names.some(risky)) return true;
	return names.some((name) => BARE_ANSWER.test(name.trim())) && risky(question);
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const finite = (value: unknown): number =>
	typeof value === 'number' && Number.isFinite(value) ? value : 0;

export function normalizeScrollReport(raw: unknown): ScrollReport | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	if (!oneOf(GESTURE_AREAS, r.area)) return undefined;
	return {
		area: r.area,
		label: typeof r.label === 'string' ? r.label : GESTURE_AREA_LABELS[r.area],
		axis: r.axis === 'horizontal' ? 'horizontal' : 'vertical',
		unit: r.unit === 'line' ? 'line' : 'pixel',
		position: finite(r.position),
		max: finite(r.max),
		percent: finite(r.percent),
		atTop: r.atTop === true,
		atBottom: r.atBottom === true,
		...(typeof r.movedBy === 'number' ? { movedBy: finite(r.movedBy) } : {}),
		...(typeof r.entriesMoved === 'number' ? { entriesMoved: finite(r.entriesMoved) } : {}),
		...(typeof r.firstVisible === 'string' ? { firstVisible: r.firstVisible } : {}),
		...(typeof r.coveredBy === 'string' ? { coveredBy: r.coveredBy } : {}),
	};
}

export function normalizeScreenTarget(raw: unknown): ScreenTarget | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.name !== 'string') return undefined;
	if (!oneOf(SCREEN_TARGET_KINDS, r.kind) || !oneOf(GESTURE_AREAS, r.area)) return undefined;
	return {
		name: r.name,
		kind: r.kind,
		area: r.area,
		...(typeof r.selected === 'boolean' ? { selected: r.selected } : {}),
		...(typeof r.expanded === 'boolean' ? { expanded: r.expanded } : {}),
		...(r.disabled === true ? { disabled: true } : {}),
		...(r.guarded === true ? { guarded: true } : {}),
		...(typeof r.focused === 'boolean' ? { focused: r.focused } : {}),
		...(typeof r.value === 'string' ? { value: r.value } : {}),
		...(Array.isArray(r.options)
			? { options: r.options.filter((entry): entry is string => typeof entry === 'string') }
			: {}),
		...(typeof r.under === 'string' ? { under: r.under } : {}),
		...(r.offScreen === true ? { offScreen: true } : {}),
	};
}

export function normalizeScreenReport(raw: unknown): ScreenReport | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	const list = <T>(value: unknown, read: (entry: unknown) => T | undefined): T[] =>
		Array.isArray(value)
			? value.map(read).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
			: [];
	return {
		...(typeof r.modal === 'string' ? { modal: r.modal } : {}),
		scrolls: list(r.scrolls, normalizeScrollReport),
		targets: list(r.targets, normalizeScreenTarget),
	};
}

/** Where a part is scrolled to: "at the top", "at the bottom", "40% down". */
export function describeScrollPlace(report: ScrollReport): string {
	const [start, end, along] =
		report.axis === 'horizontal' ? ['left end', 'right end', 'across'] : ['top', 'bottom', 'down'];
	if (report.atTop && report.atBottom) return 'all of it is on screen';
	if (report.atTop) return `at the ${start}`;
	if (report.atBottom) return `at the ${end}`;
	return `${report.percent}% ${along}`;
}

/** What a scroll did: "History moved, 40% down", "History did not move, at the bottom". */
export function describeScroll(report: ScrollReport | undefined): string {
	if (!report) return 'Nothing scrolled';
	const covered = report.coveredBy ? ` (behind ${report.coveredBy})` : '';
	return `${report.label} ${report.movedBy ? 'moved' : 'did not move'}, ${describeScrollPlace(report)}${covered}`;
}

/** What a press did: "Pressed Refresh", "Expanded src", "Tokens was already selected". */
export function describePress(
	target: ScreenTarget | undefined,
	mode: PressMode | undefined,
	moved: boolean
): string {
	if (!target) return 'Pressed it';
	const folds = mode === 'expand' || mode === 'collapse';
	if (!moved) {
		const state = folds
			? target.expanded
				? 'expanded'
				: 'collapsed'
			: target.kind === 'field'
				? 'focused'
				: 'selected';
		return `${target.name} was already ${state}`;
	}
	if (folds) return `${target.expanded ? 'Expanded' : 'Collapsed'} ${target.name}`;
	if (target.kind === 'field') return `Focused ${target.name}`;
	if (target.kind === 'option') return `Chose ${target.name}`;
	if (mode === 'open') return `Opened ${target.name}`;
	return `Pressed ${target.name}`;
}

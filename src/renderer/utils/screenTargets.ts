/**
 * What on screen a press can name: every control, tab and entry that shows, the
 * names it answers to, and which one a spoken or typed name means.
 *
 * Names come from what the user reads (the text, the tooltip, the accessible
 * name), so "press Refresh" needs no selector and works on a control nobody
 * registered.
 */

import { spokenNameScore } from '../../shared/acappella/operator-intent';
import { normalizeSpokenPhrase } from '../../shared/acappella/speech-text';
import { truncateAtWordBoundary } from '../../shared/formatters';
import {
	guardedPress,
	type GestureArea,
	type ScreenTarget,
	type ScreenTargetKind,
} from '../../shared/interfaceGestures';
import { areaOf, intersect, isShown, modalTitle, type Box } from './gestureSurfaces';

/** An entry of a list: pressing it selects or opens it. */
const ENTRY =
	'[data-nav-key], [data-file-index], [data-history-entry], [role="option"], [role="treeitem"]';

/** First match wins, so a tab that is also a button is a tab. */
const KINDS: ReadonlyArray<[string, ScreenTargetKind]> = [
	['[role="tab"]', 'tab'],
	[ENTRY, 'entry'],
	[
		'[role="switch"], [role="checkbox"], [role="radio"], input[type="checkbox"], input[type="radio"]',
		'toggle',
	],
	['[role^="menuitem"]', 'menu-item'],
	['a[href], [role="link"]', 'link'],
	[
		'button, [role="button"], summary, input[type="submit"], input[type="button"], [aria-expanded]',
		'button',
	],
];
const PRESSABLE = KINDS.map(([selector]) => selector).join(', ');

export interface FoundTarget extends ScreenTarget {
	element: HTMLElement;
	/** Everything it answers to: its text, its accessible name, its tooltip. */
	names: string[];
}

/** Longest name an answer carries; a history entry is a paragraph. */
const MAX_NAME_CHARS = 100;

/** An element's words as they read, with a space wherever two pieces meet. */
function readableText(element: Element): string {
	const words: string[] = [];
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) =>
			node.parentElement?.closest('[aria-hidden="true"], style, script')
				? NodeFilter.FILTER_REJECT
				: NodeFilter.FILTER_ACCEPT,
	});
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		words.push(node.nodeValue ?? '');
	}
	return words.join(' ').replace(/\s+/g, ' ').trim();
}

/** A tooltip without the shortcut it ends in: "Close tab (⌘W)" is "Close tab". */
const withoutShortcut = (title: string): string => title.replace(/\s*\([^()]{1,24}\)\s*$/, '');

function namesOf(element: HTMLElement): string[] {
	const labelledBy = element.getAttribute('aria-labelledby');
	// A tab chip holds its shortcut digit and its close button too.
	const label = element.matches('[data-tab-id]') ? element.querySelector('[data-tab-label]') : null;
	const field = element instanceof HTMLInputElement ? element.labels?.[0] : null;
	const names = [
		label ? readableText(label) : readableText(element),
		field ? readableText(field) : '',
		element.getAttribute('aria-label') ?? '',
		labelledBy ? (document.getElementById(labelledBy)?.textContent ?? '') : '',
		withoutShortcut(element.getAttribute('title') ?? ''),
		element instanceof HTMLInputElement && /^(?:submit|button)$/.test(element.type)
			? element.value
			: '',
	];
	return [...new Set(names.map((name) => name.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

const flag = (value: string | null): boolean | undefined =>
	value === null ? undefined : value === 'true' || value === 'page';

function selectedState(element: HTMLElement): boolean | undefined {
	if (element instanceof HTMLInputElement && /^(?:checkbox|radio)$/.test(element.type)) {
		return element.checked;
	}
	for (const name of ['aria-selected', 'aria-checked', 'aria-pressed', 'aria-current']) {
		const state = flag(element.getAttribute(name));
		if (state !== undefined) return state;
	}
	return undefined;
}

function expandedState(element: HTMLElement): boolean | undefined {
	if (element.tagName === 'SUMMARY') {
		return (element.parentElement as HTMLDetailsElement | null)?.open ?? undefined;
	}
	return flag(element.getAttribute('aria-expanded'));
}

/** The state of a control right now: read before a press, and again after it. */
export function readTargetState(
	element: HTMLElement
): Pick<ScreenTarget, 'selected' | 'expanded' | 'disabled'> {
	const selected = selectedState(element);
	const expanded = expandedState(element);
	const disabled =
		(element as HTMLButtonElement).disabled === true ||
		element.getAttribute('aria-disabled') === 'true';
	return {
		...(selected !== undefined ? { selected } : {}),
		...(expanded !== undefined ? { expanded } : {}),
		...(disabled ? { disabled: true } : {}),
	};
}

/** The part of an element that shows, once every ancestor that clips has cut it. */
function shownBox(element: HTMLElement, clips: Map<Element, Box | null>): Box {
	let box: Box = intersect(element.getBoundingClientRect(), {
		left: 0,
		top: 0,
		right: window.innerWidth,
		bottom: window.innerHeight,
	});
	for (let parent = element.parentElement; parent; parent = parent.parentElement) {
		let clip = clips.get(parent);
		if (clip === undefined) {
			const { overflowX, overflowY } = getComputedStyle(parent);
			const cuts = parent !== document.body && (overflowX !== 'visible' || overflowY !== 'visible');
			clip = cuts ? parent.getBoundingClientRect() : null;
			clips.set(parent, clip);
		}
		if (clip) box = intersect(box, clip);
	}
	return box;
}

/** A sliver of a row is not a row the user can read. */
const MIN_SHOWN_PX = 4;

/** Every pressable thing that shows inside `roots`, in the order it reads. */
export function findTargets(
	roots: readonly HTMLElement[],
	modal: HTMLElement | null
): FoundTarget[] {
	const clips = new Map<Element, Box | null>();
	const seen = new Set<HTMLElement>();
	const targets: FoundTarget[] = [];
	for (const root of roots) {
		for (const element of root.querySelectorAll<HTMLElement>(PRESSABLE)) {
			if (seen.has(element)) continue;
			seen.add(element);
			if (element.closest('[aria-hidden="true"]') || !isShown(element)) continue;
			const box = shownBox(element, clips);
			if (box.right - box.left < MIN_SHOWN_PX || box.bottom - box.top < MIN_SHOWN_PX) continue;
			const names = namesOf(element);
			if (names.length === 0) continue;
			const kind = KINDS.find(([selector]) => element.matches(selector))![1];
			const state = readTargetState(element);
			const dialog = element.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
			targets.push({
				element,
				names,
				name: truncateAtWordBoundary(names[0], MAX_NAME_CHARS),
				kind,
				area: areaOf(element, modal),
				...state,
				...(guardedPress(kind, names, dialog ? modalTitle(dialog) : '') ? { guarded: true } : {}),
			});
		}
	}
	return targets;
}

/** Only the fields that cross the wire. */
export function toScreenTarget(target: FoundTarget): ScreenTarget {
	const { element: _element, names: _names, ...rest } = target;
	return rest;
}

// ---------------------------------------------------------------------------
// Which one a name means
// ---------------------------------------------------------------------------

/** The noun a person puts after a name, and the kind it says: "the Tokens tab". */
const KIND_NOUNS: ReadonlyArray<[RegExp, ScreenTargetKind]> = [
	[/ (?:tab|page|section)$/i, 'tab'],
	[/ (?:entry|row|item|agent|file|folder|group)$/i, 'entry'],
	[/ (?:switch|toggle|check ?box)$/i, 'toggle'],
	[/ link$/i, 'link'],
	[/ (?:button|icon)$/i, 'button'],
];

/** An entry is a paragraph, so a few of its words name it. A button is not. */
const MIN_SCORE: Record<ScreenTargetKind, number> = {
	entry: 0.4,
	tab: 0.5,
	button: 0.5,
	link: 0.5,
	toggle: 0.5,
	'menu-item': 0.5,
};

/** Scores this close are the same answer: asking beats guessing between them. */
const TIE = 0.02;

const numbersIn = (text: string): number[] => (text.match(/\d+/g) ?? []).map(Number);

/**
 * How well a name fits a target. `spokenNameScore` drops numbers, since nobody
 * says the date in an agent's name; but a number that WAS said is what tells
 * file 4 from file 5, so a target without it does not fit at all.
 */
function scoreName(said: string, target: FoundTarget): number {
	const numbers = numbersIn(said);
	return Math.max(
		...target.names.map((name) => {
			const known = numbersIn(name);
			return numbers.every((number) => known.includes(number)) ? spokenNameScore(said, name) : 0;
		})
	);
}

export type TargetMatch =
	| { kind: 'one'; target: FoundTarget }
	| { kind: 'many'; targets: FoundTarget[] }
	| { kind: 'none'; nearest: string[] };

/** Rank targets against a name, best first, dropping what only wraps a better match. */
function rank(name: string, targets: readonly FoundTarget[]) {
	const scored = targets
		.map((target) => ({ target, score: scoreName(name, target) }))
		.filter(({ target, score }) => score >= MIN_SCORE[target.kind])
		.sort((a, b) => b.score - a.score);
	// A row and the button inside it both read "Backend": one press, not a choice.
	return scored.filter(
		({ target, score }) =>
			!scored.some(
				(other) =>
					other.target !== target &&
					Math.abs(other.score - score) <= TIE &&
					other.target.element.contains(target.element)
			)
	);
}

/**
 * The target a name means. The whole name first; then, when it ends in a noun
 * for the kind of thing ("the Tokens tab"), the rest of it among that kind.
 */
export function matchTarget(name: string, targets: readonly FoundTarget[]): TargetMatch {
	const said = normalizeSpokenPhrase(name);
	let hits = rank(said, targets);
	if ((hits[0]?.score ?? 0) < 0.99) {
		for (const [noun, kind] of KIND_NOUNS) {
			if (!noun.test(said)) continue;
			const ofKind = targets.filter((target) => target.kind === kind);
			const narrowed = rank(said.replace(noun, ''), ofKind);
			if ((narrowed[0]?.score ?? 0) > (hits[0]?.score ?? 0)) hits = narrowed;
		}
	}
	if (hits.length === 0) return { kind: 'none', nearest: nearestNames(said, targets) };
	const tied = hits.filter((hit) => hits[0].score - hit.score <= TIE);
	if (tied.length === 1) return { kind: 'one', target: tied[0].target };
	// Ties come back in reading order, so "the second one" is the second one.
	const order = new Map(targets.map((target, index) => [target, index]));
	return {
		kind: 'many',
		targets: tied.map((hit) => hit.target).sort((a, b) => order.get(a)! - order.get(b)!),
	};
}

/** The names closest to one nothing answered to, for the refusal. */
function nearestNames(said: string, targets: readonly FoundTarget[], limit = 5): string[] {
	const words = said.split(' ').filter((word) => word.length > 2);
	const shares = (target: FoundTarget): boolean => {
		const text = normalizeSpokenPhrase(target.names.join(' '));
		return words.some((word) => text.includes(word));
	};
	return [...new Set(targets.filter(shares).map((target) => target.name))].slice(0, limit);
}

/** The entries among some targets: what a bare number counts. */
export function entriesOf(targets: readonly FoundTarget[], area?: GestureArea): FoundTarget[] {
	return targets.filter(
		(target) =>
			target.kind === (area === 'tabs' ? 'tab' : 'entry') && (!area || inArea(target, area))
	);
}

/** Whether a target is in an area, with the Right Bar holding all three of its tabs. */
function inArea(target: FoundTarget, area: GestureArea): boolean {
	return (
		target.area === area ||
		(area === 'right' && ['files', 'history', 'autorun'].includes(target.area))
	);
}

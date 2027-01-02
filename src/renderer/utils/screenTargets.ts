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
import { normalizedEditSimilarity } from '../../shared/stringUtils';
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

/** The kinds of `<input>` that are pressed rather than typed in. */
const NOT_TYPED_IN = ['checkbox', 'radio', 'submit', 'button', 'reset', 'hidden', 'file', 'image'];
/** A box to type in, or a dropdown. A terminal takes keys, and is not one. */
const FIELD = [
	`input${NOT_TYPED_IN.map((type) => `:not([type="${type}"])`).join('')}`,
	'textarea:not(.xterm-helper-textarea)',
	'select',
	'[contenteditable="true"]',
].join(', ');

const TOGGLE =
	'[role="switch"], [role="checkbox"], [role="radio"], input[type="checkbox"], input[type="radio"]';

/** First match wins, so a tab that is also a button is a tab. */
const KINDS: ReadonlyArray<[string, ScreenTargetKind]> = [
	['[role="tab"]', 'tab'],
	[FIELD, 'field'],
	[ENTRY, 'entry'],
	[TOGGLE, 'toggle'],
	['[role^="menuitem"]', 'menu-item'],
	['a[href], [role="link"]', 'link'],
	[
		'button, [role="button"], summary, input[type="submit"], input[type="button"], [aria-expanded]',
		'button',
	],
];
const CONTROL = KINDS.map(([selector]) => selector).join(', ');
/** A row made clickable without saying so to anyone but the mouse. */
const CLICKABLE = '[class~="cursor-pointer"]';

export interface FoundTarget extends ScreenTarget {
	element: HTMLElement;
	/** The choice of a dropdown this is. `element` is the dropdown. */
	choice?: HTMLOptionElement;
	/** Everything it answers to: its text, its accessible name, its tooltip. */
	names: string[];
}

/** Longest name an answer carries; a history entry is a paragraph. */
const MAX_NAME_CHARS = 100;

/** An element's words as they read, with a space wherever two pieces meet. */
function readableText(element: Element): string {
	const words: string[] = [];
	const hidden: string[] = [];
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) =>
			node.parentElement?.closest('[aria-hidden="true"], style, script')
				? NodeFilter.FILTER_REJECT
				: NodeFilter.FILTER_ACCEPT,
	});
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		// A label often holds a long and a short form, and hides the one that does not fit.
		const drawn = node.parentElement?.checkVisibility?.({ checkVisibilityCSS: true }) ?? true;
		(drawn ? words : hidden).push(node.nodeValue ?? '');
	}
	const read = (parts: string[]) => parts.join(' ').replace(/\s+/g, ' ').trim();
	return read(words) || read(hidden);
}

/** A tooltip without the shortcut it ends in: "Close tab (⌘W)" is "Close tab". */
const withoutShortcut = (title: string): string => title.replace(/\s*\([^()]{1,24}\)\s*$/, '');

/** The nearest label or heading before an element, as the eye finds it, or nothing. */
function headingBefore(field: HTMLElement): string {
	let parent = field.parentElement;
	for (let up = 0; parent && up < 4; up++, parent = parent.parentElement) {
		const before = [
			...parent.querySelectorAll<HTMLElement>(
				'label, legend, h1, h2, h3, h4, [class~="font-medium"], [class~="font-bold"], [class~="uppercase"]'
			),
		].filter(
			(element) =>
				!element.contains(field) &&
				!element.closest(CONTROL) &&
				!!(element.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING)
		);
		const words = before.length > 0 ? readableText(before[before.length - 1]) : '';
		if (words) return words;
		if (parent.matches('[role="dialog"], [data-modal-id]')) break;
	}
	return '';
}

/** What to call a field that carries no name of its own. One with nothing beside it is still a field. */
const wordsBeside = (field: HTMLElement): string =>
	headingBefore(field) || (field.tagName === 'SELECT' ? 'Dropdown' : 'Text field');

/** A placeholder that shows an example value (a path, an address) and so names nothing. */
const EXAMPLE_VALUE = /[/\\:@]\S|^\W|^\d/;

/** A box to look something up in, whatever word it uses for that. */
const LOOKS_UP = /^(?:filter|find|type (?:a command|to (?:search|filter|find)))\b/i;

/** What a field is called: never what is typed in it, which may be a password. */
function fieldNames(field: HTMLElement): string[] {
	const labelledBy = field.getAttribute('aria-labelledby');
	const labels = (field as HTMLInputElement).labels;
	const names = [
		field.getAttribute('aria-label'),
		labelledBy ? document.getElementById(labelledBy)?.textContent : null,
		...[...(labels ?? [])].map((label) =>
			label.contains(field) ? withoutText(label, field) : readableText(label)
		),
		field.getAttribute('placeholder') ?? field.getAttribute('aria-placeholder'),
		field.getAttribute('title'),
	].filter((name): name is string => !!name?.trim());
	if (names.some((name) => LOOKS_UP.test(name))) names.push('Search');
	if (names.length > 0 && !EXAMPLE_VALUE.test(names[0])) return names;
	return [wordsBeside(field), ...names];
}

/** A label's words without those of the field it wraps (a dropdown's every choice). */
const withoutText = (label: HTMLElement, field: HTMLElement): string =>
	readableText(label).replace(readableText(field), ' ').trim();

export function namesOf(element: HTMLElement): string[] {
	if (element.matches(FIELD)) return tidy(fieldNames(element));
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
	return tidy(names);
}

function tidy(names: readonly string[]): string[] {
	return [...new Set(names.map((name) => name.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

const choiceText = (choice: HTMLOptionElement | undefined): string =>
	(choice?.label || choice?.text || '').replace(/\s+/g, ' ').trim();
/** Past this a dropdown's list is not worth carrying (every model of every provider). */
const MAX_OPTIONS = 60;

/** Whether the caret is in a field. Focus sits inside a rich editor, not on it. */
export const hasCaret = (field: HTMLElement): boolean => field.contains(document.activeElement);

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
): Pick<ScreenTarget, 'selected' | 'expanded' | 'disabled' | 'focused' | 'value' | 'options'> {
	const selected = selectedState(element);
	const expanded = expandedState(element);
	const disabled =
		(element as HTMLButtonElement).disabled === true ||
		element.getAttribute('aria-disabled') === 'true';
	return {
		...(selected !== undefined ? { selected } : {}),
		...(expanded !== undefined ? { expanded } : {}),
		...(disabled ? { disabled: true } : {}),
		...(element.matches(FIELD) ? { focused: hasCaret(element) } : {}),
		...(element instanceof HTMLSelectElement
			? {
					value: choiceText(element.selectedOptions[0]),
					options: [...element.options].slice(0, MAX_OPTIONS).map(choiceText),
				}
			: {}),
	};
}

/** What an ancestor does to the part of its content that does not fit. */
interface Clip {
	box: Box;
	/** It scrolls there, so what it cuts off can be brought into view. */
	scrolls: boolean;
}

const hasSize = (box: Box): boolean =>
	box.right - box.left >= MIN_SHOWN_PX && box.bottom - box.top >= MIN_SHOWN_PX;

/** A sliver of a row is not a row the user can read. */
const MIN_SHOWN_PX = 4;

function clipOf(parent: Element): Clip | null {
	const { overflowX, overflowY } = getComputedStyle(parent);
	if (parent === document.body || (overflowX === 'visible' && overflowY === 'visible')) return null;
	const moves = (overflow: string) => overflow === 'auto' || overflow === 'scroll';
	return {
		box: parent.getBoundingClientRect(),
		scrolls:
			(moves(overflowY) && parent.scrollHeight > parent.clientHeight) ||
			(moves(overflowX) && parent.scrollWidth > parent.clientWidth),
	};
}

/**
 * Whether an element shows, once every ancestor that clips has cut it; or would
 * show after a scroll; or neither (the inside of a folded section).
 */
function visibilityOf(
	element: HTMLElement,
	clips: Map<Element, Clip | null>
): 'shown' | 'off' | null {
	let box: Box = element.getBoundingClientRect();
	let off = false;
	if (!hasSize(box)) return null;
	for (let parent = element.parentElement; parent; parent = parent.parentElement) {
		let clip = clips.get(parent);
		if (clip === undefined) {
			clip = clipOf(parent);
			clips.set(parent, clip);
		}
		if (!clip) continue;
		const cut = intersect(box, clip.box);
		if (hasSize(cut)) box = cut;
		else if (clip.scrolls && hasSize(clip.box)) {
			off = true;
			box = clip.box;
		} else return null;
	}
	const screen = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
	if (!hasSize(intersect(box, screen))) return null;
	return off ? 'off' : 'shown';
}

/** Whether an element shows right now, once every ancestor that clips has cut it. */
export const isInView = (element: HTMLElement): boolean =>
	visibilityOf(element, new Map()) === 'shown';

/** What kind of thing an element is, or null for one that only looks clickable. */
function kindOf(element: HTMLElement): ScreenTargetKind | null {
	const kind = KINDS.find(([selector]) => element.matches(selector))?.[1];
	// A row that is one big button around its own switch is that switch, once. One
	// that folds is a section with switches in it.
	if (
		kind === 'button' &&
		!element.hasAttribute('aria-expanded') &&
		element.querySelector(TOGGLE)
	) {
		return null;
	}
	if (kind) return kind;
	// The outermost clickable is the row. What wraps a real entry, or sits in a
	// control, is part of that one.
	const part =
		element.tagName === 'LABEL' ||
		element.parentElement?.closest(`${CONTROL}, ${CLICKABLE}`) ||
		element.querySelector(ENTRY);
	return part ? null : 'entry';
}

/**
 * Every pressable thing inside `roots`, in the order it reads. Outside a modal
 * only what shows; inside one also what a scroll would bring into view
 * (`offScreen`), since a form is one thing however long it is.
 */
export function findTargets(
	roots: readonly HTMLElement[],
	modal: HTMLElement | null
): FoundTarget[] {
	const clips = new Map<Element, Clip | null>();
	const seen = new Set<HTMLElement>();
	const targets: FoundTarget[] = [];
	for (const root of roots) {
		const selector = modal && modal.contains(root) ? `${CONTROL}, ${CLICKABLE}` : CONTROL;
		for (const element of root.querySelectorAll<HTMLElement>(selector)) {
			if (seen.has(element)) continue;
			seen.add(element);
			if (element.closest('[aria-hidden="true"]') || !isShown(element)) continue;
			const kind = kindOf(element);
			if (!kind) continue;
			const visibility = visibilityOf(element, clips);
			if (!visibility || (visibility === 'off' && !modal?.contains(element))) continue;
			const names = namesOf(element);
			if (names.length === 0) continue;
			const dialog = element.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
			targets.push({
				element,
				names,
				name: truncateAtWordBoundary(names[0], MAX_NAME_CHARS),
				kind,
				area: areaOf(element, modal),
				...readTargetState(element),
				...(guardedPress(kind, names, dialog ? modalTitle(dialog) : '') ? { guarded: true } : {}),
				...(visibility === 'off' ? { offScreen: true } : {}),
			});
		}
	}
	if (modal) nameApart(targets);
	return targets;
}

/**
 * Two switches in one form may both be called "Off". Each then also answers to
 * its name with its heading, which is what the refusal offers.
 */
function nameApart(targets: readonly FoundTarget[]): void {
	const byName = new Map<string, FoundTarget[]>();
	for (const target of targets) {
		const key = target.name.toLowerCase();
		byName.set(key, [...(byName.get(key) ?? []), target]);
	}
	for (const alike of byName.values()) {
		if (alike.length < 2) continue;
		for (const target of alike) {
			const heading = headingBefore(target.element);
			if (!heading || heading === target.name) continue;
			target.under = truncateAtWordBoundary(heading, MAX_NAME_CHARS);
			target.names.push(`${target.under} ${target.name}`, `${target.name} ${target.under}`);
		}
	}
}

/** What tells a target from its namesakes: "Off", or "Refresh Files panel: Off". */
export const fullName = ({ under, name }: Pick<ScreenTarget, 'under' | 'name'>): string =>
	under ? `${under}: ${name}` : name;

/** The choices of the dropdowns among some targets, each a thing to press by its own name. */
export function choicesOf(targets: readonly FoundTarget[]): FoundTarget[] {
	return targets.flatMap(({ element, area, name: field, offScreen, disabled }) => {
		if (!(element instanceof HTMLSelectElement)) return [];
		return [...element.options].flatMap((choice): FoundTarget[] => {
			const name = choiceText(choice);
			if (!name) return [];
			return [
				{
					element,
					choice,
					name,
					names: [name, `${field} ${name}`],
					kind: 'option',
					area,
					selected: choice.selected,
					...(disabled || choice.disabled ? { disabled: true } : {}),
					...(guardedPress('option', [name]) ? { guarded: true } : {}),
					...(offScreen ? { offScreen } : {}),
				},
			];
		});
	});
}

/** Only the fields that cross the wire. */
export function toScreenTarget(target: FoundTarget): ScreenTarget {
	const { element: _element, names: _names, choice: _choice, ...rest } = target;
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
	[/ (?:field|box|input|dropdown|picker|editor)$/i, 'field'],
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
	field: 0.5,
	option: 0.5,
};

/** Scores this close are the same answer: asking beats guessing between them. */
const TIE = 0.02;

/** Spelled alike enough to offer as what was meant. */
const LOOKS_ALIKE = 0.45;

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
	const said = normalizeSpokenPhrase(name).replace(/^(?:the|my) (?=.)/, '');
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
	const equal = hits.filter((hit) => hits[0].score - hit.score <= TIE);
	// Of two that fit as well, the one the user can see is the one they mean.
	const inView = equal.filter((hit) => !hit.target.offScreen);
	const tied = inView.length > 0 ? inView : equal;
	if (tied.length === 1) return { kind: 'one', target: tied[0].target };
	// Ties come back in reading order, so "the second one" is the second one.
	const order = new Map(targets.map((target, index) => [target, index]));
	return {
		kind: 'many',
		targets: tied.map((hit) => hit.target).sort((a, b) => order.get(a)! - order.get(b)!),
	};
}

/** The names closest to one nothing answered to, for the refusal: those that share a word, then those spelled alike. */
function nearestNames(said: string, targets: readonly FoundTarget[], limit = 5): string[] {
	const words = said.split(' ').filter((word) => word.length > 2);
	const closeness = (target: FoundTarget): number =>
		Math.max(
			...target.names.map((name) => {
				const text = normalizeSpokenPhrase(name).slice(0, MAX_NAME_CHARS);
				const shared = words.some((word) => text.includes(word)) ? 1 : 0;
				return shared + normalizedEditSimilarity(said, text);
			})
		);
	const ranked = targets
		.map((target) => ({ name: target.name, closeness: closeness(target) }))
		.filter((entry) => entry.closeness >= LOOKS_ALIKE)
		.sort((a, b) => b.closeness - a.closeness);
	return [...new Set(ranked.map((entry) => entry.name))].slice(0, limit);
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

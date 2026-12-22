/**
 * Where a gesture lands: the parts of the window by name, the modal on top, and
 * the scroller inside each.
 *
 * The scroller is found the way a wheel finds one, by overflow, rather than by
 * a list of selectors: a new panel or modal scrolls by voice and by script the
 * day it ships.
 */

import { GESTURE_AREA_LABELS, type GestureArea } from '../../shared/interfaceGestures';
import { ownScrollDriver, type ScrollAxis } from './scrollDrivers';

const MODAL = '[role="dialog"], [role="alertdialog"]';
/** A card that is named and never took the dialog role. */
const MODAL_CARD = '[data-modal-id], [data-modal-resize-key]';

const AREA_SELECTORS: Record<Exclude<GestureArea, 'modal'>, string> = {
	left: '[data-panel="left"]',
	main: '[data-gesture-area="main"]',
	right: '[data-panel="right"]',
	files: '[data-tour="files-panel"]',
	history: '[data-tour="history-panel"]',
	autorun: '[data-tour="autorun-panel"]',
	tabs: '[data-tour="tab-bar"]',
};

/** Parts of the main window that are not its content. */
const NOT_MAIN_CONTENT = '[data-tour="tab-bar"], [data-tour="input-area"]';

/** Whether a modal is still fading in. Behind another window it gets no frames, and stays there. */
function isEntering(element: Element): boolean {
	const modal = element.closest(MODAL);
	return !!modal?.getAnimations?.().some((animation) => animation.playState === 'running');
}

/** Whether an element is drawn at all. Says nothing about what covers it. */
export function isShown(element: Element): boolean {
	if (typeof element.checkVisibility !== 'function') return true;
	return (
		element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
		(element.checkVisibility({ checkVisibilityCSS: true }) && isEntering(element))
	);
}

export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

const boxArea = (box: Box): number =>
	Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);

export function intersect(a: Box, b: Box): Box {
	return {
		left: Math.max(a.left, b.left),
		top: Math.max(a.top, b.top),
		right: Math.min(a.right, b.right),
		bottom: Math.min(a.bottom, b.bottom),
	};
}

const hasArea = (element: Element): boolean => boxArea(element.getBoundingClientRect()) > 0;

/** Whether an element is what a pointer at the middle of `box` would touch. */
function isOnTop(element: Element, box: Box): boolean {
	const hit = document.elementFromPoint?.((box.left + box.right) / 2, (box.top + box.bottom) / 2);
	return !!hit && element.contains(hit);
}

/** The modal a card belongs to: `Modal` puts the dialog role on the layer around its card. */
const isModalRoot = (element: HTMLElement): boolean =>
	element.matches(MODAL) || !element.parentElement?.closest(MODAL);

/** Whether `a` is drawn over `b`: what a pointer where the two overlap would touch first. */
function isAbove(a: HTMLElement, b: HTMLElement): boolean {
	if (a.contains(b)) return false;
	if (b.contains(a)) return true;
	const box = intersect(a.getBoundingClientRect(), b.getBoundingClientRect());
	const stack =
		boxArea(box) > 0
			? (document.elementsFromPoint?.((box.left + box.right) / 2, (box.top + box.bottom) / 2) ?? [])
			: [];
	for (const element of stack) {
		if (a.contains(element)) return true;
		if (b.contains(element)) return false;
	}
	return !!(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/**
 * Every open modal, the one on top first. A floating one (it leaves the rest of
 * the window live) comes after the ones that take the window over.
 */
export function openModals(): HTMLElement[] {
	const isFloating = (element: HTMLElement) => !!element.closest('[data-floating]');
	const ordered: HTMLElement[] = [];
	for (const element of document.querySelectorAll<HTMLElement>(`${MODAL}, ${MODAL_CARD}`)) {
		if (!isModalRoot(element) || element.closest('[aria-hidden="true"]')) continue;
		if (!isShown(element) || !hasArea(element)) continue;
		const floats = isFloating(element);
		const at = ordered.findIndex((other) =>
			floats === isFloating(other) ? isAbove(element, other) : !floats
		);
		ordered.splice(at === -1 ? ordered.length : at, 0, element);
	}
	return ordered;
}

/**
 * The modal on top, or null. A floating one counts only when `floating` asks for
 * it: a scroll that names nothing means what the user is working in, not the
 * card parked beside it.
 */
export function topModal(options: { floating?: boolean } = {}): HTMLElement | null {
	return (
		openModals().find((element) => options.floating || !element.closest('[data-floating]')) ?? null
	);
}

/** What a modal's card is called in the DOM, which the surface registry knows it by. */
export function modalId(modal: HTMLElement): string | undefined {
	const named = (element: HTMLElement) => element.dataset.modalId ?? element.dataset.modalResizeKey;
	const own = named(modal);
	if (own) return own;
	// The card inside the dialog, and not the card of another dialog inside it.
	const card = [...modal.querySelectorAll<HTMLElement>(MODAL_CARD)].find(
		(element) => element.closest(MODAL) === modal
	);
	return card && named(card);
}

/** A modal's title: its accessible name, else its first heading. */
export function modalTitle(modal: HTMLElement): string {
	const labelledBy = modal.getAttribute('aria-labelledby');
	const title =
		modal.getAttribute('aria-label') ??
		(labelledBy ? document.getElementById(labelledBy)?.textContent : null) ??
		modal.querySelector('h1, h2, h3')?.textContent;
	return title?.replace(/\s+/g, ' ').trim() || GESTURE_AREA_LABELS.modal;
}

/** The element an area is drawn in, or null when it is not on screen. */
export function areaRoot(area: GestureArea): HTMLElement | null {
	if (area === 'modal') return topModal() ?? topModal({ floating: true });
	return (
		[...document.querySelectorAll<HTMLElement>(AREA_SELECTORS[area])].find(
			(element) => isShown(element) && hasArea(element)
		) ?? null
	);
}

/** The area an element is in, by the most exact name. */
export function areaOf(element: Element, modal: HTMLElement | null): GestureArea {
	if (modal?.contains(element)) return 'modal';
	for (const area of ['files', 'history', 'autorun', 'right', 'left', 'tabs'] as const) {
		if (element.closest(AREA_SELECTORS[area])) return area;
	}
	return 'main';
}

/** What an area is called in an answer: a modal by its title. */
export function areaLabel(area: GestureArea, root: HTMLElement | null): string {
	return area === 'modal' && root ? modalTitle(root) : GESTURE_AREA_LABELS[area];
}

/** Overflow under this is a rounding error or a stray margin, not a list. */
const REAL_OVERFLOW_PX = 48;

interface Candidate {
	element: HTMLElement;
	/** 2: really scrolls. 1: barely does. 0: would, if it held more. */
	rank: number;
	score: number;
}

/**
 * The scroller a wheel over the middle of `root` would move: of those that
 * overflow, the one that shows the most. When nothing overflows, the largest
 * that could, so the answer is "all of it is on screen" and not "nothing here".
 *
 * Walked outside in and stopped at the first real scroller of each branch, so
 * a long transcript costs its container and never its rows.
 */
export function findScroller(root: HTMLElement, axis: ScrollAxis): HTMLElement | null {
	const isMain = root.matches(AREA_SELECTORS.main);
	// Tiled: the pane that has focus. Terminals and browsers are drawn over their
	// pane and not inside it, so a pane is a place here, not a parent.
	const pane = isMain
		? root.querySelector<HTMLElement>('[data-pane-leaf-id][data-pane-focused]')
		: null;
	const frame = intersect(
		root.getBoundingClientRect(),
		(pane && hasArea(pane) ? pane : root).getBoundingClientRect()
	);
	const vertical = axis === 'vertical';
	const found: Candidate[] = [];
	const consider = (element: HTMLElement, rank: number): void => {
		const box = intersect(element.getBoundingClientRect(), frame);
		const area = boxArea(box);
		// What is drawn on top wins over what is only mounted under it.
		if (area > 0) found.push({ element, rank, score: area * (isOnTop(element, box) ? 1000 : 1) });
	};

	const queue: HTMLElement[] = [root];
	for (let at = 0; at < queue.length; at++) {
		const element = queue[at];
		if (element !== root && isMain && element.matches(NOT_MAIN_CONTENT)) continue;
		if (!isShown(element)) continue;
		if (ownScrollDriver(element)) {
			consider(element, 2);
			continue;
		}
		if (element.childElementCount === 0) continue;
		const style = getComputedStyle(element);
		const flow = vertical ? style.overflowY : style.overflowX;
		if (flow === 'auto' || flow === 'scroll') {
			const overflow = vertical
				? element.scrollHeight - element.clientHeight
				: element.scrollWidth - element.clientWidth;
			const rank = overflow >= REAL_OVERFLOW_PX ? 2 : overflow > 1 ? 1 : 0;
			consider(element, rank);
			if (rank === 2) continue;
		}
		for (const child of element.children) if (child instanceof HTMLElement) queue.push(child);
	}
	found.sort((a, b) => b.rank - a.rank || b.score - a.score);
	return found[0]?.element ?? null;
}

// ---------------------------------------------------------------------------
// Entries: the rows a count is counted in
// ---------------------------------------------------------------------------

/** Rows by the marker each list already puts on them, the virtualized ones first. */
const ROW_MARKERS: ReadonlyArray<{ selector: string; index?: 'index' | 'fileIndex' }> = [
	{ selector: '[data-file-index]', index: 'fileIndex' },
	{ selector: '[data-index]', index: 'index' },
	{ selector: '[data-nav-key]' },
	{ selector: '[data-log-index]' },
	{ selector: '[data-tab-id]' },
];

/** Rows of a plain list. Not in the main window, where a list is prose in a document. */
const PLAIN_ROWS = ['[role="option"]', '[role="row"]', 'tbody > tr', 'li'];

export interface ListRow {
	element: HTMLElement;
	/** Its place in the whole list, not only among the rows drawn now. */
	index: number;
}

export interface ListRows {
	rows: ListRow[];
	/** Only the rows near the view exist: a far one has to be scrolled to. */
	virtual: boolean;
}

/** The entries of a scroller, or null when what it shows is not a list. */
export function readRows(scroller: HTMLElement, area: GestureArea): ListRows | null {
	const markers = [
		...ROW_MARKERS,
		...(area === 'main' ? [] : PLAIN_ROWS.map((selector) => ({ selector, index: undefined }))),
	];
	for (const { selector, index } of markers) {
		const elements = [...scroller.querySelectorAll<HTMLElement>(selector)].filter((element) => {
			const outer = element.parentElement?.closest(selector);
			return !(outer && scroller.contains(outer)) && hasArea(element);
		});
		if (elements.length === 0) continue;
		const rows = elements.map((element, order) => ({
			element,
			index: index ? Number(element.dataset[index]) : order,
		}));
		if (rows.some((row) => !Number.isInteger(row.index))) continue;
		return { rows: rows.sort((a, b) => a.index - b.index), virtual: index !== undefined };
	}
	return null;
}

/** How far a row's leading edge is past the scroller's own, in pixels. */
export function rowOffset(row: ListRow, scroller: HTMLElement, axis: ScrollAxis): number {
	const a = row.element.getBoundingClientRect();
	const b = scroller.getBoundingClientRect();
	return axis === 'vertical' ? a.top - b.top : a.left - b.left;
}

/** The first row that shows at all, or null. */
export function firstRowInView(
	list: ListRows,
	scroller: HTMLElement,
	axis: ScrollAxis
): ListRow | null {
	const edge = scroller.getBoundingClientRect();
	return (
		list.rows.find((row) => {
			const box = row.element.getBoundingClientRect();
			// A pixel of slack: a row scrolled exactly past still shares its edge.
			return axis === 'vertical' ? box.bottom > edge.top + 1 : box.right > edge.left + 1;
		}) ?? null
	);
}

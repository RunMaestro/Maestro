/**
 * Answers the gestures of `navigate_command` (`maestro-cli nav scroll`, `press`,
 * `look`, `stream`, and the voice Operator): scroll a part of the window, press
 * what is on screen by name, and say what is there.
 *
 * Nothing here is a second way to do a thing. A scroll moves the scroller a
 * wheel would, a press clicks the control a hand would, and both are then read
 * back: `moved` is measured, never assumed. `interfaceNavigation.ts` opens a
 * shut panel first and wraps the answer.
 */

import {
	type GestureArea,
	type LookRequest,
	type PressRequest,
	type ScreenReport,
	type ScrollReport,
	type ScrollRequest,
} from '../../shared/interfaceGestures';
import type { NavigateResult } from '../../shared/interfaceNavigation';
import { truncateAtWordBoundary } from '../../shared/formatters';
import {
	areaLabel,
	areaRoot,
	findScroller,
	firstRowInView,
	modalTitle,
	readRows,
	rowOffset,
	topModal,
	type ListRow,
} from '../utils/gestureSurfaces';
import {
	nextTurn,
	scrollDriverFor,
	type ScrollAxis,
	type ScrollDriver,
	type ScrollMetrics,
} from '../utils/scrollDrivers';
import {
	choicesOf,
	entriesOf,
	findTargets,
	fullName,
	hasCaret,
	isInView,
	matchTarget,
	readTargetState,
	toScreenTarget,
	type FoundTarget,
} from '../utils/screenTargets';

/** What a gesture adds to the ordinary navigation answer, or why it was refused. */
export type GestureOutcome =
	| ({ ok: true } & Pick<NavigateResult, 'moved' | 'scroll' | 'pressed' | 'screen'>)
	| ({ ok: false; error: string } & Pick<NavigateResult, 'code' | 'candidates'>);

/** A page keeps a tenth of the last one on screen, as a page key does. */
const PAGE_SHARE = 0.9;

/** The longest a panel that was just opened may take to draw. */
const PANEL_MOUNT_MS = 1500;
/** The longest a list that was just mounted may take to fill. */
const LIST_FILL_MS = 600;
const POLL_MS = 16;

/** Wait for something to be there, looking at once and then every frame or so. */
export async function waitFor<T>(read: () => T | null, timeoutMs: number): Promise<T | null> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== null || performance.now() >= deadline) return value;
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
}

/** The area a gesture means: the one it names, else the modal on top, else the main window. */
function targetArea(area: GestureArea | undefined): GestureArea {
	return area ?? (topModal() ? 'modal' : 'main');
}

const notOnScreen = (area: GestureArea): GestureOutcome => ({
	ok: false,
	code: 'not-found',
	error: area === 'modal' ? 'No modal is open' : `The ${areaLabel(area, null)} is not on screen`,
});

/** Looks in a row a list must hold still for: longer when it is empty, since rows may be on their way. */
const STILL_LOOKS = { filled: 4, empty: 20 };

/**
 * Wait for a list that was just mounted to hold still. It fills, puts back the
 * place it was left at, and measures its rows, each of which moves its end: a
 * scroll sent in between stops at an end that is not one.
 */
async function listSettled(scroller: HTMLElement): Promise<void> {
	let last = '';
	let still = 0;
	await waitFor(() => {
		const { scrollHeight, scrollTop, clientHeight } = scroller;
		const now = `${scrollHeight}:${scrollTop}`;
		still = now === last ? still + 1 : 0;
		last = now;
		const enough = scrollHeight > clientHeight ? STILL_LOOKS.filled : STILL_LOOKS.empty;
		return still >= enough ? true : null;
	}, LIST_FILL_MS);
}

// ---------------------------------------------------------------------------
// Scroll
// ---------------------------------------------------------------------------

interface Surface {
	area: GestureArea;
	root: HTMLElement;
	scroller: HTMLElement;
	driver: ScrollDriver;
	axis: ScrollAxis;
}

/** Half a unit of slack: a fractional layout rests a hair short of its end. */
const EDGE_SLACK = 1;

function report(surface: Surface, now: ScrollMetrics): ScrollReport {
	const { area, root, scroller, driver, axis } = surface;
	const covering = area === 'modal' ? null : topModal();
	const rows = driver.unit === 'pixel' ? readRows(scroller, area) : null;
	const first = rows ? firstRowInView(rows, scroller, axis) : null;
	const name = first ? first.element.innerText || first.element.textContent || '' : '';
	return {
		area,
		label: areaLabel(area, root),
		axis,
		unit: driver.unit,
		// A fractional layout can rest half a pixel past its own end.
		position: Math.min(Math.round(now.position), Math.round(now.max)),
		max: Math.round(now.max),
		percent: now.max > 0 ? Math.min(100, Math.round((now.position / now.max) * 100)) : 0,
		atTop: now.position <= EDGE_SLACK,
		atBottom: now.position >= now.max - EDGE_SLACK,
		...(name.trim()
			? { firstVisible: truncateAtWordBoundary(name.replace(/\s+/g, ' ').trim(), 100) }
			: {}),
		...(covering && !covering.contains(root) && !root.contains(covering)
			? { coveredBy: modalTitle(covering) }
			: {}),
	};
}

function openSurface(area: GestureArea, axis: ScrollAxis): Surface | null {
	const root = areaRoot(area);
	const scroller = root ? findScroller(root, axis) : null;
	if (!root || !scroller) return null;
	return { area, root, scroller, driver: scrollDriverFor(scroller), axis };
}

const clamp = (value: number, max: number): number => Math.min(max, Math.max(0, value));

/**
 * Move by whole entries, landing with one flush against the top.
 *
 * A virtualized list holds only the rows near the view, and guesses the height
 * of the rest, so a far entry is reached in jumps: guess, let the list draw,
 * look again. A list that pages itself in grows at its end, so an end that has
 * moved is not the end.
 *
 * @returns how many entries went by, or null when the content is not a list.
 */
async function scrollByEntries(surface: Surface, step: number): Promise<number | null> {
	const { scroller, area, axis, driver } = surface;
	const rowsNow = () => readRows(scroller, area);
	const start = rowsNow();
	const from = start && firstRowInView(start, scroller, axis);
	if (!from) return null;

	let target = Math.max(0, from.index + step);
	for (let tries = 0; tries < 16; tries++) {
		const list = rowsNow();
		if (!list) break;
		const now = await driver.read(axis);
		let row = list.rows.find((candidate) => candidate.index === target);
		if (!row && !list.virtual) {
			// Every row there is, is here: past the last one means the last one.
			row = list.rows.at(-1)!;
			target = row.index;
		}
		const next = row
			? now.position + rowOffset(row, scroller, axis)
			: now.position + farOffset(list.rows, target, scroller, axis);
		const to = clamp(next, now.max);
		if (Math.abs(to - now.position) < EDGE_SLACK) {
			// Flush already, or up against an end. Give an end one chance to grow.
			if (row && Math.abs(next - to) < EDGE_SLACK) break;
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
			if ((await driver.read(axis)).max <= now.max) break;
			continue;
		}
		await driver.scrollTo(axis, to);
	}
	const end = rowsNow();
	const at = end && firstRowInView(end, scroller, axis);
	return at ? Math.abs(at.index - from.index) : 0;
}

/** Roughly how far a row that is not drawn is, from the average of those that are. */
function farOffset(
	rows: readonly ListRow[],
	target: number,
	scroller: HTMLElement,
	axis: ScrollAxis
): number {
	const [first, last] = [rows[0], rows.at(-1)!];
	const near = target < first.index ? first : last;
	const span = rowOffset(last, scroller, axis) - rowOffset(first, scroller, axis);
	const box = near.element.getBoundingClientRect();
	const size =
		last.index > first.index
			? span / (last.index - first.index)
			: axis === 'vertical'
				? box.height
				: box.width;
	return rowOffset(near, scroller, axis) + (target - near.index) * size;
}

/** The axis and the way along it: the tab strip is a row, so down it is right. */
function headingOf(request: ScrollRequest, area: GestureArea): { axis: ScrollAxis; sign: 1 | -1 } {
	const { direction } = request;
	const sideways = area === 'tabs' || direction === 'left' || direction === 'right';
	return {
		axis: sideways ? 'horizontal' : 'vertical',
		sign: direction === 'up' || direction === 'left' || direction === 'top' ? -1 : 1,
	};
}

/**
 * Scroll one part of the window and measure where it is.
 *
 * @param opened The part was shut and has just been opened, so it may still be
 *   mounting: wait for it, and for its list to fill, before moving it.
 */
export async function runScroll(request: ScrollRequest, opened: boolean): Promise<GestureOutcome> {
	const area = targetArea(request.area);
	const { axis, sign } = headingOf(request, area);
	const surface = await waitFor(() => openSurface(area, axis), opened ? PANEL_MOUNT_MS : 0);
	if (!surface) {
		return areaRoot(area)
			? { ok: false, error: `Nothing in the ${areaLabel(area, areaRoot(area))} scrolls` }
			: notOnScreen(area);
	}
	const { driver, scroller } = surface;
	if (opened) await listSettled(scroller);

	const before = await driver.read(axis);
	const { direction, amount } = request;
	let entries: number | null = null;
	if (direction === 'top' || direction === 'bottom') {
		await scrollToEnd(driver, axis, direction);
	} else if (amount?.unit === 'entry' && driver.unit === 'pixel') {
		entries = await scrollByEntries(surface, sign * amount.count);
		if (entries === null) {
			await driver.scrollTo(
				axis,
				clamp(before.position + sign * amount.count * driver.line, before.max)
			);
		}
	} else {
		const { unit, count } = amount ?? { unit: 'page', count: 1 };
		const size =
			unit === 'page' ? before.page * PAGE_SHARE : unit === 'pixel' ? driver.pixel : driver.line;
		await driver.scrollTo(axis, clamp(before.position + sign * count * size, before.max));
	}

	const after = await driver.read(axis);
	const movedBy = Math.round(after.position - before.position);
	return {
		ok: true,
		moved: movedBy !== 0,
		scroll: {
			...report(surface, after),
			movedBy,
			...(entries !== null ? { entriesMoved: entries } : {}),
		},
	};
}

/** Go to an end, and again while a list that draws as it goes keeps moving the end away. */
async function scrollToEnd(
	driver: ScrollDriver,
	axis: ScrollAxis,
	end: 'top' | 'bottom'
): Promise<void> {
	for (let tries = 0; tries < 8; tries++) {
		const { position, max } = await driver.read(axis);
		const to = end === 'top' ? 0 : max;
		if (tries > 0 && Math.abs(to - position) <= EDGE_SLACK) return;
		await driver.scrollTo(axis, to);
	}
}

// ---------------------------------------------------------------------------
// Press
// ---------------------------------------------------------------------------

/** What is on screen to press: one area, or the modal and any menu over it, or everything. */
function pressRoots(area: GestureArea | undefined, modal: HTMLElement | null): HTMLElement[] {
	if (area) {
		const root = areaRoot(area);
		return root ? [root] : [];
	}
	if (!modal) return [document.body];
	const menus = [...document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"]')];
	return [modal, ...menus.filter((menu) => !modal.contains(menu))];
}

/**
 * The things that fold, each also by the name of the row it folds: the button
 * itself is an arrow with "Show individual runs" for a tooltip.
 */
function foldingTargets(targets: readonly FoundTarget[]): FoundTarget[] {
	return targets
		.filter((target) => target.expanded !== undefined)
		.map((target) => {
			const row = targets.find(
				(other) =>
					other !== target && other.kind === 'entry' && other.element.contains(target.element)
			);
			return row ? { ...target, name: row.name, names: [...target.names, ...row.names] } : target;
		});
}

/** The longest a pressed control may take to show its new state. */
const STATE_CHANGE_MS = 400;

function refuse(
	error: string,
	code: NonNullable<NavigateResult['code']>,
	candidates: string[] = []
): GestureOutcome {
	return { ok: false, error, code, ...(candidates.length > 0 ? { candidates } : {}) };
}

/** Find the one thing a press means, or say why there is not exactly one. */
function pickTarget(
	request: PressRequest,
	targets: readonly FoundTarget[]
): { target: FoundTarget } | { refusal: GestureOutcome } {
	const { name, index } = request;
	const at = (list: readonly FoundTarget[]) =>
		index === undefined ? undefined : list.at(index === 'last' ? -1 : index - 1);
	if (!name) {
		const fields = request.mode === 'focus';
		const entries = fields ? targets : entriesOf(targets, request.area);
		const [one, many] = fields ? ['field is', 'fields are'] : ['entry is', 'entries are'];
		const target = at(entries);
		if (target) return { target };
		return {
			refusal: refuse(
				entries.length === 0
					? `No ${many} on screen there`
					: `Only ${entries.length} ${entries.length === 1 ? one : many} on screen`,
				'not-found'
			),
		};
	}
	let match = matchTarget(name, targets);
	// "Last 30 days" names a choice of a dropdown only when no control is called that.
	if (match.kind === 'none' && request.mode !== 'focus') {
		const choice = matchTarget(name, choicesOf(targets));
		if (choice.kind !== 'none') match = choice;
	}
	if (match.kind === 'none') {
		return { refusal: refuse(`Nothing on screen is called "${name}"`, 'not-found', match.nearest) };
	}
	if (match.kind === 'one' && (index === undefined || index === 1 || index === 'last')) {
		return { target: match.target };
	}
	const several = match.kind === 'many' ? match.targets : [match.target];
	const target = at(several);
	if (target) return { target };
	return {
		refusal:
			index === undefined
				? refuse(
						`${several.length} things on screen are called "${name}": say which by its heading, number or area`,
						'ambiguous',
						several.map(fullName)
					)
				: refuse(`Only ${several.length} on screen called "${name}"`, 'not-found'),
	};
}

/** Press what a name means, the way a click does, and read the state it left. */
export async function runPress(request: PressRequest, opened: boolean): Promise<GestureOutcome> {
	const mode = request.mode ?? 'press';
	const folds = mode === 'expand' || mode === 'collapse';
	const look = () => {
		const modal = topModal() ?? (request.area === 'modal' ? areaRoot('modal') : null);
		const targets = findTargets(pressRoots(request.area, modal), modal);
		if (mode === 'focus') return targets.filter((target) => target.kind === 'field');
		return folds ? foldingTargets(targets) : targets;
	};
	if (
		request.area &&
		!(await waitFor(() => areaRoot(request.area!), opened ? PANEL_MOUNT_MS : 0))
	) {
		return notOnScreen(request.area);
	}
	const picked =
		(await waitFor(
			() => {
				const found = pickTarget(request, look());
				return 'target' in found ? found : null;
			},
			opened ? PANEL_MOUNT_MS : 0
		)) ?? pickTarget(request, look());
	if ('refusal' in picked) return picked.refusal;

	const { target } = picked;
	const { element } = target;
	if (target.offScreen) {
		// Bring it into view first, so nothing is pressed that the user cannot see.
		element.scrollIntoView({ block: 'center', inline: 'nearest' });
		await nextTurn();
		if (!isInView(element)) {
			return refuse(`${target.name} cannot be scrolled into view`, 'not-found', [target.name]);
		}
		delete target.offScreen;
	}
	if (target.disabled) return refuse(`${target.name} is disabled right now`, 'disabled');
	const wanted = mode === 'expand';
	if (folds && target.expanded === wanted) {
		return { ok: true, moved: false, pressed: toScreenTarget(target) };
	}
	if (!folds && (target.kind === 'tab' || target.kind === 'option') && target.selected) {
		return { ok: true, moved: false, pressed: toScreenTarget(target) };
	}
	// Folding only shows and hides, whatever the thing being folded is called.
	if (target.guarded && !folds && !request.confirm) {
		return refuse(`"${target.name}" needs a yes before it is pressed`, 'needs-confirm', [
			target.name,
		]);
	}

	if (target.kind === 'field') return focusField(target);
	if (target.choice) return choose(target, target.choice);

	element.click();
	// One click selects a file; the second one opens it, as it does by hand.
	if (mode === 'open' && element.matches('[data-file-index]') && target.expanded === undefined) {
		element.dispatchEvent(
			new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })
		);
	}
	await nextTurn();

	const changed = () => {
		const now = readTargetState(element);
		return now.expanded !== target.expanded || now.selected !== target.selected ? now : null;
	};
	const stateful =
		folds ||
		target.kind === 'tab' ||
		target.kind === 'toggle' ||
		(target.kind === 'entry' && target.selected === false);
	const state = stateful ? await waitFor(changed, STATE_CHANGE_MS) : readTargetState(element);
	if (folds && state?.expanded !== wanted && element.isConnected) {
		return { ok: false, error: `Pressed ${target.name}, but it did not ${mode}` };
	}
	const pressed = { ...toScreenTarget(target), ...(state ?? {}) };
	if (folds) pressed.expanded = wanted;
	return { ok: true, moved: true, pressed };
}

/** Put the caret in a field, for `nav type`. */
async function focusField(target: FoundTarget): Promise<GestureOutcome> {
	const { element } = target;
	const had = hasCaret(element);
	if (!had) {
		element.focus();
		await nextTurn();
	}
	if (!hasCaret(element)) return { ok: false, error: `${target.name} did not take the caret` };
	return {
		ok: true,
		moved: !had,
		pressed: { ...toScreenTarget(target), ...readTargetState(element) },
	};
}

/** Set a dropdown the way picking from its list does. Its owner may refuse, so it is read back. */
async function choose(target: FoundTarget, choice: HTMLOptionElement): Promise<GestureOutcome> {
	const dropdown = target.element as HTMLSelectElement;
	const { value } = choice;
	dropdown.value = value;
	dropdown.dispatchEvent(new Event('change', { bubbles: true }));
	await nextTurn();
	if (dropdown.isConnected && dropdown.value !== value) {
		return { ok: false, error: `Chose ${target.name}, but the dropdown went back` };
	}
	return { ok: true, moved: true, pressed: { ...toScreenTarget(target), selected: true } };
}

// ---------------------------------------------------------------------------
// Look
// ---------------------------------------------------------------------------

/** The most things one answer names. A long list is on screen; this is not a copy of it. */
const MAX_LOOK_TARGETS = 200;

/** What is on screen: where each part is scrolled to, and what a press can name. */
export async function runLook(request: LookRequest, opened: boolean): Promise<GestureOutcome> {
	const modal = topModal() ?? (request.area === 'modal' ? areaRoot('modal') : null);
	if (
		request.area &&
		!(await waitFor(() => areaRoot(request.area!), opened ? PANEL_MOUNT_MS : 0))
	) {
		return notOnScreen(request.area);
	}
	const areas: GestureArea[] = request.area
		? [request.area]
		: modal
			? ['modal']
			: ['left', 'tabs', 'main', 'right'];
	const scrolls: ScrollReport[] = [];
	for (const area of areas) {
		const surface = openSurface(area, area === 'tabs' ? 'horizontal' : 'vertical');
		if (surface) scrolls.push(report(surface, await surface.driver.read(surface.axis)));
	}
	const screen: ScreenReport = {
		...(modal ? { modal: modalTitle(modal) } : {}),
		scrolls,
		targets: findTargets(pressRoots(request.area, modal), modal)
			// What shows first, in case the list has to be cut.
			.sort((a, b) => Number(a.offScreen ?? false) - Number(b.offScreen ?? false))
			.slice(0, MAX_LOOK_TARGETS)
			.map(toScreenTarget),
	};
	return { ok: true, moved: false, screen };
}

/**
 * Which modals are open, read from the window: the surface each one is, the
 * tabs of the one on top, and what is under it. A read, and nothing else.
 */

import type { ModalRef, ModalReport, ModalTab } from '../../shared/modalReport';
import { uiSurfaceForModalId, type UiSurface, type UiSurfaceTab } from '../../shared/uiSurfaces';
import { useModalStore } from '../stores/modalStore';
import { isShown, modalId, modalTitle, openModals } from './gestureSurfaces';
import { namesOf } from './screenTargets';

function surfaceOf(modal: HTMLElement): UiSurface | undefined {
	const id = modalId(modal);
	// One dialog, two surfaces: New Agent opened to add a hosted agent.
	if (
		id === 'new-agent' &&
		useModalStore.getState().getData('newInstance')?.presetSource === 'host'
	) {
		return uiSurfaceForModalId('add-hosted-agent');
	}
	return id ? uiSurfaceForModalId(id) : undefined;
}

function refOf(modal: HTMLElement, surface = surfaceOf(modal)): ModalRef {
	return {
		surface: surface?.id ?? null,
		label: surface?.label ?? modalTitle(modal),
		...(modal.closest('[data-floating]') ? { floating: true } : {}),
	};
}

/** The tab strips of a modal, outermost first. A tab scrolled out of its strip still counts. */
function tabStrips(modal: HTMLElement): HTMLElement[][] {
	const strips = new Map<Element, HTMLElement[]>();
	for (const tab of modal.querySelectorAll<HTMLElement>('[role="tab"]')) {
		if (tab.closest('[aria-hidden="true"]') || !isShown(tab)) continue;
		const strip = tab.closest('[role="tablist"]') ?? tab.parentElement ?? modal;
		strips.set(strip, [...(strips.get(strip) ?? []), tab]);
	}
	return [...strips.values()];
}

/**
 * A tab under the name the registry gives it, so a badge ("Safety 3") is not
 * part of what it is called.
 */
function describeTab(tab: HTMLElement, known: readonly UiSurfaceTab[]): ModalTab | null {
	const names = namesOf(tab);
	const registered =
		known.find((entry) => entry.id === tab.dataset.tabId) ??
		known.find((entry) => names.includes(entry.label)) ??
		known.find((entry) => names.some((name) => name.startsWith(`${entry.label} `))) ??
		known.find((entry) => names.includes(`${entry.label}s`));
	// "Themes" on screen is "Theme" in the registry: the id is known, the words are the screen's.
	const label =
		registered && names[0].startsWith(`${registered.label} `) ? registered.label : names[0];
	if (!label) return null;
	return {
		...(registered ? { id: registered.id } : {}),
		label,
		...(tab.getAttribute('aria-selected') === 'true' ? { selected: true } : {}),
	};
}

const describeTabs = (tabs: readonly HTMLElement[], known: readonly UiSurfaceTab[]): ModalTab[] =>
	tabs.map((tab) => describeTab(tab, known)).filter((tab): tab is ModalTab => tab !== null);

/** The modal on top and everything under it, or null when none is open. */
export function readOpenModal(): ModalReport | null {
	const [top, ...rest] = openModals();
	if (!top) return null;
	const surface = surfaceOf(top);
	const [strip = [], inner = []] = tabStrips(top);
	const tabs = describeTabs(strip, surface?.tabs ?? []);
	const tab = tabs.find((entry) => entry.selected) ?? null;
	const subTabs = describeTabs(
		inner,
		surface?.tabs?.find((entry) => entry.id === tab?.id)?.subTabs ?? []
	);
	return {
		...refOf(top, surface),
		tab,
		tabs,
		...(subTabs.length > 0 ? { subTabs } : {}),
		under: rest.map((modal) => refOf(modal)),
	};
}

/** What was open before an action, to tell afterwards whether it opened or closed something. */
export interface ModalMark {
	drawn: readonly HTMLElement[];
	asked: string;
}

/** The modals the store was asked for. One that was just asked for may still be loading. */
const askedFor = (): string =>
	[...useModalStore.getState().modals]
		.filter(([, entry]) => entry.open)
		.map(([id]) => id)
		.join();

export const markModals = (): ModalMark => ({ drawn: openModals(), asked: askedFor() });

/** Whether the store was asked to open or close a modal since `mark`. */
export const modalsAskedSince = (mark: ModalMark): boolean => askedFor() !== mark.asked;

/** Whether the modals drawn are different ones since `mark`. */
export function modalsDrawnSince(mark: ModalMark): boolean {
	const now = openModals();
	return now.length !== mark.drawn.length || now.some((modal, at) => modal !== mark.drawn[at]);
}

/** Whether a modal was drawn over the ones at `mark` and none of those went: a "Close it?" confirm. */
export function modalRaisedSince(mark: ModalMark): boolean {
	const now = openModals();
	return now.length > mark.drawn.length && mark.drawn.every((modal) => now.includes(modal));
}

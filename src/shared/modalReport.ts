/**
 * Which modal is on top, what it is called, the tabs it offers, and what is
 * under it: the part of every `navigate_command` answer that a caller needs
 * before it says "Director's Notes is open".
 *
 * Read from what is drawn (`renderer/utils/openModals.ts`), not from the store
 * that asked for it: a modal that was asked for and never drew is not open.
 */

/** One modal: the `UiSurface` it is, or null for a dialog nobody can open by name. */
export interface ModalRef {
	surface: string | null;
	label: string;
	/** Popped out beside the window, which stays live under it. */
	floating?: true;
}

export interface ModalTab {
	/** The `--tab` id `maestro-cli open` takes, when the surface registers one. */
	id?: string;
	label: string;
	selected?: true;
}

export interface ModalReport extends ModalRef {
	/** The tab showing, or null when the modal has none. */
	tab: ModalTab | null;
	tabs: ModalTab[];
	/** The tabs inside the tab showing (Settings > Models), when there are any. */
	subTabs?: ModalTab[];
	/** Every other open modal, from the one just under this to the lowest. */
	under: ModalRef[];
}

function normalizeRef(raw: unknown): ModalRef | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.label !== 'string') return undefined;
	return {
		surface: typeof r.surface === 'string' ? r.surface : null,
		label: r.label,
		...(r.floating === true ? { floating: true } : {}),
	};
}

function normalizeTab(raw: unknown): ModalTab | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.label !== 'string') return undefined;
	return {
		...(typeof r.id === 'string' ? { id: r.id } : {}),
		label: r.label,
		...(r.selected === true ? { selected: true } : {}),
	};
}

const listOf = <T>(raw: unknown, read: (entry: unknown) => T | undefined): T[] =>
	Array.isArray(raw)
		? raw.map(read).filter((entry): entry is Awaited<T> => entry !== undefined)
		: [];

/** Null is an answer (nothing is open). Undefined is a desktop too old to say. */
export function normalizeModalReport(raw: unknown): ModalReport | null | undefined {
	if (raw === null) return null;
	const ref = normalizeRef(raw);
	if (!ref) return undefined;
	const r = raw as Record<string, unknown>;
	const subTabs = listOf(r.subTabs, normalizeTab);
	return {
		...ref,
		tab: normalizeTab(r.tab) ?? null,
		tabs: listOf(r.tabs, normalizeTab),
		...(subTabs.length > 0 ? { subTabs } : {}),
		under: listOf(r.under, normalizeRef),
	};
}

/** "Usage Dashboard is on top, on Tokens. Under it: Settings", or "No modal is open". */
export function describeModal(modal: ModalReport | null): string {
	if (!modal) return 'No modal is open';
	const tab = modal.tab ? `, on ${modal.tab.label}` : '';
	const under =
		modal.under.length > 0 ? `. Under it: ${modal.under.map((ref) => ref.label).join(', ')}` : '';
	return `${modal.label} is on top${tab}${under}`;
}

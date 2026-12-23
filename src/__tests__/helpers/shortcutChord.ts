/**
 * Finding a chord drawn by `ShortcutKeys`.
 *
 * Each key is its own cap, so `getByText(formatShortcutKeys(keys))` can never
 * match: no single element holds the whole chord as text. These look for the
 * outer <kbd> instead, formatting each key the way the component does so the
 * lookup holds on every platform.
 */

import { formatKey } from '../../renderer/utils/shortcutFormatter';

/** What a drawn chord reads as, e.g. `Ctrl Shift K`. */
export function chordText(keys: readonly string[]): string {
	return keys.map((key) => formatKey(key)).join(' ');
}

export function queryChord(
	keys: readonly string[],
	root: ParentNode = document
): HTMLElement | null {
	const text = chordText(keys);
	return (
		Array.from(root.querySelectorAll<HTMLElement>('kbd')).find(
			(el) => el.querySelector('kbd') && el.textContent === text
		) ?? null
	);
}

export function getChord(keys: readonly string[], root: ParentNode = document): HTMLElement {
	const found = queryChord(keys, root);
	if (!found) throw new Error(`No chord drawn for "${chordText(keys)}"`);
	return found;
}

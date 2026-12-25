/**
 * Field checks the `navigate_command` parsers share: a word out of a fixed
 * list, bounded text, and a place in a list. Apart from both contracts
 * (`interfaceNavigation.ts`, `interfaceGestures.ts`) so neither imports the
 * other's values.
 */

/**
 * A place in a list by position: 1-based (the first agent is 1), or `'last'`.
 * Counted on the list the keyboard walks, so "tab three" lands where Cmd+3 does.
 */
export type NavigateIndex = number | 'last';

/** The highest position an index may name. */
export const MAX_NAVIGATE_INDEX = 99;

export function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (values as readonly string[]).includes(value);
}

/** A trimmed, non-empty string no longer than `max`, or null. */
export function boundedText(value: unknown, max: number): string | null {
	if (typeof value !== 'string') return null;
	const text = value.trim();
	return text.length > 0 && text.length <= max ? text : null;
}

/** A whole number from 1 to {@link MAX_NAVIGATE_INDEX}, or `'last'`; null for anything else. */
export function parseNavigateIndex(value: unknown): NavigateIndex | null {
	if (value === 'last') return 'last';
	if (typeof value !== 'number' || !Number.isInteger(value)) return null;
	return value >= 1 && value <= MAX_NAVIGATE_INDEX ? value : null;
}

/**
 * The one entry `ref` names: its exact id, then its name in any case, then the
 * start of its id. The rules of `focus-agent --tab`, so a name opens the same
 * thing from either verb. Two entries that fit are refused, never guessed at.
 */
export function matchByIdOrName<T extends { id: string; name: string }>(
	entries: readonly T[],
	ref: string,
	noun: string
): { ok: true; entry: T } | { ok: false; error: string } {
	const wanted = ref.trim();
	const exact = entries.find((entry) => entry.id === wanted);
	if (exact) return { ok: true, entry: exact };
	const name = wanted.toLowerCase();
	const named = entries.filter((entry) => entry.name.trim().toLowerCase() === name);
	const matches =
		named.length > 0 ? named : wanted ? entries.filter((entry) => entry.id.startsWith(wanted)) : [];
	if (matches.length === 1) return { ok: true, entry: matches[0] };
	return {
		ok: false,
		error:
			matches.length > 1
				? `Ambiguous ${noun} "${wanted}" (${matches.length} matches: ${matches.map((entry) => entry.id).join(', ')})`
				: `There is no ${noun} "${wanted}"`,
	};
}

/** What to say when an index is not one {@link parseNavigateIndex} takes. */
export const NAVIGATE_INDEX_ERROR = `Index must be a whole number from 1 to ${MAX_NAVIGATE_INDEX}, or last`;

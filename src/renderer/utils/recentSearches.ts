/**
 * The last few queries the user ran in Search, newest first, for the Recent
 * searches list Search shows before anything is typed. Kept per device in
 * localStorage, like Search's other remembered choices: a list of what someone
 * looked for is not a setting to sync.
 */
import { safeStorageGet, safeStorageSet } from './safeLocalStorage';

export const RECENT_SEARCHES_KEY = 'maestro:recall:recentSearches';
export const RECENT_SEARCHES_MAX = 5;

/** What is stored, or an empty list when nothing readable is. */
export function readRecentSearches(): string[] {
	const raw = safeStorageGet(RECENT_SEARCHES_KEY);
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
			.slice(0, RECENT_SEARCHES_MAX);
	} catch {
		// Not ours or damaged: start a new list.
		return [];
	}
}

/** Put a query at the top. The same words in another case replace the older entry. */
export function rememberSearch(query: string): string[] {
	const trimmed = query.trim();
	const current = readRecentSearches();
	if (!trimmed) return current;
	const next = [trimmed, ...current.filter((q) => q.toLowerCase() !== trimmed.toLowerCase())].slice(
		0,
		RECENT_SEARCHES_MAX
	);
	safeStorageSet(RECENT_SEARCHES_KEY, JSON.stringify(next));
	return next;
}

export function clearRecentSearches(): void {
	safeStorageSet(RECENT_SEARCHES_KEY, '[]');
}

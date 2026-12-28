/** The recent-search list: order, repeats, the cap, and damaged storage. */
import { beforeEach, describe, expect, it } from 'vitest';
import {
	RECENT_SEARCHES_KEY,
	RECENT_SEARCHES_MAX,
	clearRecentSearches,
	readRecentSearches,
	rememberSearch,
} from '../../../renderer/utils/recentSearches';

describe('recentSearches', () => {
	beforeEach(() => localStorage.clear());

	it('keeps the newest first, moves a repeat to the top in any case, and caps the list', () => {
		for (const q of ['one', 'two', ' One ']) rememberSearch(q);
		expect(readRecentSearches()).toEqual(['One', 'two']);
		for (let i = 0; i < RECENT_SEARCHES_MAX; i++) rememberSearch(`q${i}`);
		expect(readRecentSearches()).toHaveLength(RECENT_SEARCHES_MAX);
		expect(readRecentSearches()[0]).toBe(`q${RECENT_SEARCHES_MAX - 1}`);
		clearRecentSearches();
		expect(readRecentSearches()).toEqual([]);
	});

	it('ignores a blank query and damaged storage', () => {
		rememberSearch('   ');
		expect(readRecentSearches()).toEqual([]);
		localStorage.setItem(RECENT_SEARCHES_KEY, '{not json');
		expect(readRecentSearches()).toEqual([]);
		localStorage.setItem(RECENT_SEARCHES_KEY, '["ok", 4, ""]');
		expect(readRecentSearches()).toEqual(['ok']);
	});
});

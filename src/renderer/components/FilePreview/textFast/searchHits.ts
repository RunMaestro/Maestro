import { pageIndexAtOffset } from './pagination';
import type { TextPage } from './types';
import type { SearchHit } from '../search/types';
import { scanTextMatches, type ScanTextMatchesOptions } from '../search/queryMatch';

/**
 * Locate every occurrence of `query` in `content` and tag each with the page
 * it falls inside. Empty query returns [].
 */
export type TextSearchHit = SearchHit;

export type FindTextHitsOptions = ScanTextMatchesOptions;

export function findTextHits(
	content: string,
	query: string,
	pages: TextPage[],
	options: FindTextHitsOptions = {}
): TextSearchHit[] {
	return scanTextMatches(content, query, options, (start, length) => {
		const blockIndex = pageIndexAtOffset(pages, start);
		const pageStart = pages[blockIndex]?.sourceStart ?? 0;
		return {
			sourceOffset: start,
			length,
			blockIndex,
			offsetWithinBlock: Math.max(0, start - pageStart),
		};
	});
}

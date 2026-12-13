/**
 * Pure search engine for the Giant tier preview.
 *
 * Giant tier has no logical "block" boundary - the whole doc is one stream -
 * so every hit reports `blockIndex: 0` and `offsetWithinBlock === sourceOffset`.
 */

import type { SearchHit } from '../search/types';
import { scanTextMatches, type ScanTextMatchesOptions } from '../search/queryMatch';

export type FindAllInDocOptions = ScanTextMatchesOptions;

/**
 * Locate every non-overlapping occurrence of `query` in `docText`.
 * Empty query or invalid regex returns [].
 */
export function findAllInDoc(
	docText: string,
	query: string,
	options: FindAllInDocOptions = {}
): SearchHit[] {
	return scanTextMatches(docText, query, options, (start, length) => ({
		sourceOffset: start,
		length,
		blockIndex: 0,
		offsetWithinBlock: start,
	}));
}

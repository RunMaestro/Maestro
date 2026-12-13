/**
 * Pure search-matching for the Fast tier markdown preview.
 *
 * Searches the source string via `scanTextMatches` and tags each hit with the
 * virtualized block it falls inside.
 */

import type { SearchHit } from '../search/types';
import { scanTextMatches } from '../search/queryMatch';

export type { SearchHit };

export interface BlockRange {
	/** Inclusive start offset within the source string. */
	start: number;
	/** Exclusive end offset within the source string. */
	end: number;
}

export interface FindHitsOptions {
	caseSensitive?: boolean;
}

/**
 * Locate every occurrence of `query` in `content` and tag each with the block
 * it falls inside. Empty query returns []. Matches that span block boundaries
 * are tagged with the block they START in.
 */
export function findHits(
	content: string,
	query: string,
	blockRanges: BlockRange[],
	options: FindHitsOptions = {}
): SearchHit[] {
	return scanTextMatches(
		content,
		query,
		{ caseSensitive: options.caseSensitive },
		(start, length) => {
			const blockIndex = blockIndexAtOffset(blockRanges, start);
			const blockStart = blockRanges[blockIndex]?.start ?? 0;
			return {
				sourceOffset: start,
				length,
				blockIndex,
				offsetWithinBlock: Math.max(0, start - blockStart),
			};
		}
	);
}

/**
 * Binary-search `blockRanges` for the block containing the given source offset.
 * Returns the index of the first block whose range covers `offset`, or the
 * index of the last block when the offset is past the end.
 */
export function blockIndexAtOffset(blockRanges: BlockRange[], offset: number): number {
	if (blockRanges.length === 0) return 0;
	let lo = 0;
	let hi = blockRanges.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const range = blockRanges[mid];
		if (offset < range.start) {
			hi = mid - 1;
		} else if (offset >= range.end) {
			lo = mid + 1;
		} else {
			return mid;
		}
	}
	if (lo >= blockRanges.length) return blockRanges.length - 1;
	if (hi < 0) return 0;
	return lo;
}

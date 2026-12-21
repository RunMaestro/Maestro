/**
 * DOM text matching + CSS Custom Highlight for the Find bar.
 * Shared by AI TerminalOutput and group chat so count/nav/highlight stay in sync.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
	clearNamedHighlight,
	collectTextMatchRanges,
	setNamedHighlight,
	supportsNamedHighlights,
} from '../../utils/textHighlight';
import { rectScrollFractions } from '../../utils/searchScrollMarkers';

const HIGHLIGHT_ALL = 'terminal-search-all';
const HIGHLIGHT_CURRENT = 'terminal-search-current';

/**
 * Open every closed `<details>` that hides the range, the way the browser's
 * own find does. The text walker counts text in a collapsed body, but that
 * text is not painted: it gets no highlight and measures 0 px, so the scroll
 * skips it and the find bar reports a match the user cannot see. Called for
 * every hit when the scan runs, and again for the current hit on navigation.
 * A match in a `<summary>` is visible already, so its `<details>` stays closed.
 */
export function revealCollapsedAncestors(range: Range): void {
	let child: Node | null = range.startContainer;
	let node: Node | null = child.parentNode;
	while (node) {
		if (
			node instanceof HTMLDetailsElement &&
			!node.open &&
			!(child instanceof HTMLElement && child.tagName === 'SUMMARY')
		) {
			node.open = true;
		}
		child = node;
		node = node.parentNode;
	}
}

export interface UseOutputSearchMatchingOptions {
	containerRef: React.RefObject<HTMLElement | null>;
	outputSearchOpen: boolean;
	outputSearchRegex: boolean;
	debouncedSearchQuery: string;
	/**
	 * Any value that changes when the searchable DOM may have changed
	 * (log count, message count, progressive window start, etc.).
	 */
	contentRevision: unknown;
	/**
	 * Rendered entry id a cross-tab jump landed on. When set, the "current"
	 * match becomes the hit inside that row. Optional - group chat omits this.
	 */
	pendingJumpMatchIdRef?: React.MutableRefObject<string | null>;
	/** Attribute used to locate a jumped-to row (AI: data-log-id). */
	jumpIdAttribute?: string;
}

export function useOutputSearchMatching({
	containerRef,
	outputSearchOpen,
	outputSearchRegex,
	debouncedSearchQuery,
	contentRevision,
	pendingJumpMatchIdRef,
	jumpIdAttribute = 'data-log-id',
}: UseOutputSearchMatchingOptions) {
	const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
	const [totalMatches, setTotalMatches] = useState(0);
	const [regexError, setRegexError] = useState<string | null>(null);
	const matchRangesRef = useRef<Range[]>([]);
	// Bumped on every scan, so the scrollbar markers re-measure even when a new
	// query happens to find the same number of hits.
	const [matchesRevision, setMatchesRevision] = useState(0);
	// Bumped by goToMatch, so picking the hit that is already current scrolls
	// back to it (the user may have scrolled away since).
	const [jumpNonce, setJumpNonce] = useState(0);

	useEffect(() => {
		const query = debouncedSearchQuery.trim();
		const clearHighlights = () => {
			clearNamedHighlight(HIGHLIGHT_ALL);
			clearNamedHighlight(HIGHLIGHT_CURRENT);
		};
		if (!outputSearchOpen || !query) {
			clearHighlights();
			matchRangesRef.current = [];
			setTotalMatches(0);
			setCurrentMatchIndex(0);
			setRegexError(null);
			if (pendingJumpMatchIdRef) pendingJumpMatchIdRef.current = null;
			return;
		}

		const container = containerRef.current;
		if (!container) return;

		let regex: RegExp;
		try {
			if (outputSearchRegex) {
				regex = new RegExp(query, 'gi');
			} else {
				const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				regex = new RegExp(escaped, 'gi');
			}
			setRegexError(null);
		} catch (err) {
			setRegexError(err instanceof Error ? err.message : 'Invalid regex');
			clearHighlights();
			matchRangesRef.current = [];
			setTotalMatches(0);
			return;
		}

		const ranges = collectTextMatchRanges(container, regex);

		// Expand every collapsed section that holds a hit, so all of them paint
		// and highlight at once. Opening a <details> leaves its text nodes in
		// place, so the ranges above stay valid.
		for (const range of ranges) revealCollapsedAncestors(range);

		matchRangesRef.current = ranges;
		setMatchesRevision((r) => r + 1);
		setTotalMatches(ranges.length);
		setCurrentMatchIndex((prev) => (ranges.length === 0 ? 0 : Math.min(prev, ranges.length - 1)));

		const jumpTargetId = pendingJumpMatchIdRef?.current;
		if (jumpTargetId) {
			const idx = ranges.findIndex((r) => {
				const el = (
					r.startContainer.nodeType === Node.ELEMENT_NODE
						? (r.startContainer as Element)
						: r.startContainer.parentElement
				)?.closest(`[${jumpIdAttribute}]`);
				return el?.getAttribute(jumpIdAttribute) === jumpTargetId;
			});
			if (idx >= 0) {
				pendingJumpMatchIdRef.current = null;
				setCurrentMatchIndex(idx);
			}
		}

		if (!supportsNamedHighlights() || ranges.length === 0) {
			clearHighlights();
			return;
		}
		setNamedHighlight(HIGHLIGHT_ALL, ranges);

		return clearHighlights;
	}, [
		debouncedSearchQuery,
		outputSearchRegex,
		outputSearchOpen,
		contentRevision,
		containerRef,
		pendingJumpMatchIdRef,
		jumpIdAttribute,
	]);

	useEffect(() => {
		const ranges = matchRangesRef.current;
		// The scan already expanded every hit, but the user may have collapsed a
		// section since; reopen it so stepping to the match shows it. Runs before
		// the highlight check: an unpainted match is invisible either way.
		if (currentMatchIndex >= 0 && currentMatchIndex < ranges.length) {
			revealCollapsedAncestors(ranges[currentMatchIndex]);
		}
		if (!supportsNamedHighlights()) return;
		if (ranges.length === 0 || currentMatchIndex < 0 || currentMatchIndex >= ranges.length) {
			clearNamedHighlight(HIGHLIGHT_CURRENT);
			return;
		}
		const current = ranges[currentMatchIndex];
		setNamedHighlight(HIGHLIGHT_CURRENT, [current]);

		const scrollParent = containerRef.current;
		const rect = current.getBoundingClientRect();
		if (scrollParent && rect.height > 0) {
			const parentRect = scrollParent.getBoundingClientRect();
			const offset = rect.top - parentRect.top + scrollParent.scrollTop;
			const targetScroll = offset - scrollParent.clientHeight / 2 + rect.height / 2;
			scrollParent.scrollTo({ top: Math.max(0, targetScroll), behavior: 'smooth' });
		}
	}, [currentMatchIndex, totalMatches, containerRef, jumpNonce]);

	const goToNextMatch = useCallback(() => {
		setCurrentMatchIndex((i) => {
			if (totalMatches === 0) return 0;
			return (i + 1) % totalMatches;
		});
	}, [totalMatches]);

	const goToPrevMatch = useCallback(() => {
		setCurrentMatchIndex((i) => {
			if (totalMatches === 0) return 0;
			return (i - 1 + totalMatches) % totalMatches;
		});
	}, [totalMatches]);

	const goToMatch = useCallback((index: number) => {
		setCurrentMatchIndex(index);
		setJumpNonce((n) => n + 1);
	}, []);

	/** Each hit's place along the scroller, for `<SearchScrollMarkers measure>`. */
	const measureMatchPositions = useCallback(
		(scroller: HTMLElement) => rectScrollFractions(matchRangesRef.current, scroller),
		[]
	);

	return {
		currentMatchIndex,
		totalMatches,
		regexError,
		goToNextMatch,
		goToPrevMatch,
		goToMatch,
		matchesRevision,
		measureMatchPositions,
	};
}

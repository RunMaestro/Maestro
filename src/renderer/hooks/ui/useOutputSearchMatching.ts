/**
 * DOM text matching + CSS Custom Highlight for the Find bar.
 * Shared by AI TerminalOutput, group chat and the Recall preview so
 * count/nav/highlight/scrollbar markers stay in sync.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { compileSearchRegex } from '../../components/FilePreview/search/queryMatch';
import {
	clearNamedHighlight,
	collectTextMatchRanges,
	setNamedHighlight,
	supportsNamedHighlights,
} from '../../utils/textHighlight';
import { rectScrollFractions } from '../../utils/searchScrollMarkers';
import { contrastForegroundOn } from '../../../shared/colorContrast';
import type { Theme } from '../../types';

/** `::highlight()` names for every hit and the current hit. */
export interface OutputSearchHighlightNames {
	all: string;
	current: string;
}

/** The chat Find bar's names; TerminalOutput and group chat style these. */
export const OUTPUT_SEARCH_HIGHLIGHTS: OutputSearchHighlightNames = {
	all: 'terminal-search-all',
	current: 'terminal-search-current',
};

/**
 * The CSS that paints Find hits: every hit in the warning color, the current
 * one in the accent. One rule set, so every surface marks hits the same way.
 */
export function outputSearchHighlightCss(
	theme: Theme,
	names: OutputSearchHighlightNames = OUTPUT_SEARCH_HIGHLIGHTS
): string {
	return (
		`::highlight(${names.all}) { background-color: ${theme.colors.warning}; color: ${contrastForegroundOn(theme.colors.warning, theme.colors)}; }\n` +
		`::highlight(${names.current}) { background-color: ${theme.colors.accent}; color: #fff; }`
	);
}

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
	/** Exact case match when true; case-insensitive by default. */
	caseSensitive?: boolean;
	/**
	 * Highlight names. A surface that can sit over the chat (a modal) passes its
	 * own, so closing it never wipes the Find bar's marks underneath.
	 */
	highlightNames?: OutputSearchHighlightNames;
	/**
	 * Rescan when the DOM under the container changes on its own. Code blocks and
	 * diagrams finish rendering after the first paint and replace their text
	 * nodes, which empties the ranges made before. Off by default: the chat
	 * passes `contentRevision` for every change it makes.
	 */
	rescanOnMutation?: boolean;
	/** Stop the scan after this many hits (the rest stay unmarked). */
	maxMatches?: number;
}

export function useOutputSearchMatching({
	containerRef,
	outputSearchOpen,
	outputSearchRegex,
	debouncedSearchQuery,
	contentRevision,
	pendingJumpMatchIdRef,
	jumpIdAttribute = 'data-log-id',
	caseSensitive = false,
	highlightNames = OUTPUT_SEARCH_HIGHLIGHTS,
	rescanOnMutation = false,
	maxMatches,
}: UseOutputSearchMatchingOptions) {
	const { all: highlightAll, current: highlightCurrent } = highlightNames;
	const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
	const [totalMatches, setTotalMatches] = useState(0);
	const [regexError, setRegexError] = useState<string | null>(null);
	const matchRangesRef = useRef<Range[]>([]);
	// The current hit as of the last render, so a rescan can repaint it without
	// waiting for the navigation effect (which also scrolls).
	const currentMatchIndexRef = useRef(currentMatchIndex);
	currentMatchIndexRef.current = currentMatchIndex;
	// Bumped on every scan, so the scrollbar markers re-measure even when a new
	// query happens to find the same number of hits.
	const [matchesRevision, setMatchesRevision] = useState(0);
	// Bumped by goToMatch, so picking the hit that is already current scrolls
	// back to it (the user may have scrolled away since).
	const [jumpNonce, setJumpNonce] = useState(0);
	// Bumped when the DOM under the container changed on its own (rescanOnMutation).
	const [domRevision, setDomRevision] = useState(0);

	useEffect(() => {
		if (!rescanOnMutation || !outputSearchOpen) return;
		const container = containerRef.current;
		if (!container) return;
		let frame = 0;
		// Highlights and `<details open>` are not childList or text changes, so a
		// scan never wakes this observer up again.
		const observer = new MutationObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => setDomRevision((r) => r + 1));
		});
		observer.observe(container, { childList: true, subtree: true, characterData: true });
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
		};
	}, [rescanOnMutation, outputSearchOpen, containerRef, contentRevision]);

	useEffect(() => {
		const query = debouncedSearchQuery.trim();
		const clearHighlights = () => {
			clearNamedHighlight(highlightAll);
			clearNamedHighlight(highlightCurrent);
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

		const { regex, error } = compileSearchRegex(query, {
			regex: outputSearchRegex,
			caseSensitive,
		});
		if (!regex) {
			setRegexError(error ?? 'Invalid regex');
			clearHighlights();
			matchRangesRef.current = [];
			setTotalMatches(0);
			return;
		}
		setRegexError(null);

		const ranges = collectTextMatchRanges(container, regex, maxMatches);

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
		setNamedHighlight(highlightAll, ranges);
		// The cleanup of the previous scan cleared the current mark too. Repaint it
		// on the new ranges; the navigation effect only runs (and scrolls) when the
		// index or the count moves.
		const current = ranges[Math.min(currentMatchIndexRef.current, ranges.length - 1)];
		if (current) setNamedHighlight(highlightCurrent, [current]);

		return clearHighlights;
	}, [
		debouncedSearchQuery,
		outputSearchRegex,
		caseSensitive,
		maxMatches,
		outputSearchOpen,
		contentRevision,
		domRevision,
		containerRef,
		pendingJumpMatchIdRef,
		jumpIdAttribute,
		highlightAll,
		highlightCurrent,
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
			clearNamedHighlight(highlightCurrent);
			return;
		}
		const current = ranges[currentMatchIndex];
		setNamedHighlight(highlightCurrent, [current]);

		const scrollParent = containerRef.current;
		const rect = current.getBoundingClientRect();
		if (scrollParent && rect.height > 0) {
			const parentRect = scrollParent.getBoundingClientRect();
			const offset = rect.top - parentRect.top + scrollParent.scrollTop;
			const targetScroll = offset - scrollParent.clientHeight / 2 + rect.height / 2;
			scrollParent.scrollTo({ top: Math.max(0, targetScroll), behavior: 'smooth' });
		}
	}, [currentMatchIndex, totalMatches, containerRef, jumpNonce, highlightCurrent]);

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

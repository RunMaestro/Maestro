import { useState, useRef, useEffect, useCallback, useMemo, RefObject } from 'react';
import type {
	SearchHit,
	FilePreviewSearchAdapter,
} from '../../components/FilePreview/search/types';
import type { MarkdownEditorHandle } from '../../components/FilePreview/markdownEditor';
import {
	type SearchKind,
	SEARCH_KIND_CYCLE,
	buildReplacements,
	compileSearchRegex,
	escapeRegExp,
	findMatchRanges,
	parseLineQuery,
} from '../../components/FilePreview/search/queryMatch';
import { domScrollToLine } from '../../components/FilePreview/lineSync';
import { offsetLineFractions, rectScrollFractions } from '../../utils/searchScrollMarkers';

/** Maximum search query length to prevent expensive regex operations */
const MAX_SEARCH_QUERY_LENGTH = 200;

// Re-export so existing consumers that import the adapter type from this hook
// keep working. New code should import from
// `components/FilePreview/search/types` directly.
export type { SearchHit, FilePreviewSearchAdapter };

// ─── DOM walk + CSS Highlight helpers (used by count/navigate effects) ───────
//
// Kept module-private and pure(-ish) so they can be exercised end-to-end via
// hook tests without leaking to other components. Both Highlight registrations
// use stable names (`search-results` / `search-current`) so prose CSS can style
// them per-tier (see `markdownFast/proseStyles.ts`, `textFast/proseStyles.ts`).

/**
 * Class names whose subtree the search walker MUST skip - these are
 * preview-chrome containers (line-number gutters, etc.) that aren't user
 * content. Highlighting "42" against a line-number "42" would be a false
 * positive both visually and (in the Rich tier fallback) numerically.
 */
const SEARCH_EXCLUDED_CLASSES = ['text-fast-gutter', 'cm-gutters'];

function isInsideExcludedContainer(node: Node): boolean {
	let el = node.parentElement;
	while (el) {
		for (const cls of SEARCH_EXCLUDED_CLASSES) {
			if (el.classList.contains(cls)) return true;
		}
		el = el.parentElement;
	}
	return false;
}

// `pattern` is a ready-to-compile regex source (literal queries are pre-escaped
// by the caller, regex-mode queries are passed through verbatim and validated
// before reaching here).
function walkContainerForRanges(container: HTMLElement, pattern: string): Range[] {
	if (!pattern) return [];
	const ranges: Range[] = [];
	const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
		acceptNode(node) {
			return isInsideExcludedContainer(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
		},
	});
	let textNode: Node | null;
	while ((textNode = walker.nextNode())) {
		const text = (textNode as Text).textContent || '';
		if (!text) continue;
		const re = new RegExp(pattern, 'gi');
		let match: RegExpExecArray | null;
		while ((match = re.exec(text)) !== null) {
			const range = document.createRange();
			range.setStart(textNode, match.index);
			range.setEnd(textNode, match.index + match[0].length);
			ranges.push(range);
			// Guard against zero-length matches infinite-looping.
			if (match.index === re.lastIndex) re.lastIndex++;
		}
	}
	return ranges;
}

function hasHighlightApi(): boolean {
	// Guarded against CSS itself being undefined - happens in jsdom tests that
	// tear down globals between cases and means the React cleanup pass can
	// fire after teardown.
	return typeof CSS !== 'undefined' && 'highlights' in CSS;
}

function applyAllHighlight(ranges: Range[]): void {
	if (!hasHighlightApi()) return;
	if (ranges.length > 0) {
		(CSS as any).highlights.set('search-results', new (window as any).Highlight(...ranges));
	} else {
		(CSS as any).highlights.delete('search-results');
	}
}

function applyCurrentHighlight(range: Range | null): void {
	if (!hasHighlightApi()) return;
	if (range) {
		(CSS as any).highlights.set('search-current', new (window as any).Highlight(range));
	} else {
		(CSS as any).highlights.delete('search-current');
	}
}

function clearTextHighlights(): void {
	if (!hasHighlightApi()) return;
	(CSS as any).highlights.delete('search-results');
	(CSS as any).highlights.delete('search-current');
}

/**
 * Centre `range` inside `scrollParent`. A Range has no `scrollIntoView`, so the
 * offset is computed from its rect the same way the navigate effect does it for
 * the markdown tier.
 *
 * jsdom's Range has no `getBoundingClientRect`; the guard keeps tests from
 * crashing and costs nothing in a real browser.
 */
function scrollRangeIntoView(range: Range | null, scrollParent: HTMLElement | null): void {
	if (!range || !scrollParent) return;
	if (typeof range.getBoundingClientRect !== 'function') return;
	const rect = range.getBoundingClientRect();
	if (!rect) return;
	const parentRect = scrollParent.getBoundingClientRect();
	const offsetInParent = rect.top - parentRect.top + scrollParent.scrollTop;
	const scrollTop = offsetInParent - scrollParent.clientHeight / 2 + rect.height / 2;
	scrollParent.scrollTo({ top: Math.max(0, scrollTop), behavior: 'smooth' });
}

export interface UseFilePreviewSearchParams {
	codeContainerRef: RefObject<HTMLDivElement | null>;
	markdownContainerRef: RefObject<HTMLDivElement | null>;
	contentRef: RefObject<HTMLDivElement | null>;
	/** Imperative handle for the CM6-based edit editor. Drives match decorations and selection. */
	editorRef: RefObject<MarkdownEditorHandle | null>;
	isMarkdown: boolean;
	/** Readable-text previews (plain prose files like .txt) share the markdown search path. */
	isReadableText?: boolean;
	isImage: boolean;
	isCsv: boolean;
	isJsonl: boolean;
	isJson: boolean;
	isEditableText: boolean;
	markdownEditMode: boolean;
	editContent: string;
	fileContent: string | undefined;
	/** When in 'jq' mode, skip DOM-based highlighting (jq filtering is handled externally) */
	searchMode: 'text' | 'jq';
	/**
	 * Whether the active view shows line numbers (code/text/edit tiers). Gates
	 * whether the 'regex'/'line' search kinds are usable; markdown/CSV/jq views
	 * fall back to plain 'text' search regardless of the chip state.
	 */
	supportsLineSearch?: boolean;
	/** Length of actually displayed content (may differ from fileContent when truncated) */
	displayedContentLength?: number;
	initialSearchQuery?: string;
	onSearchQueryChange?: (query: string) => void;
	/** Optional pluggable search source for tiers where DOM walking undercounts (Fast tier). */
	searchAdapter?: FilePreviewSearchAdapter;
}

export interface UseFilePreviewSearchReturn {
	searchQuery: string;
	setSearchQuery: (query: string) => void;
	searchOpen: boolean;
	setSearchOpen: (open: boolean) => void;
	currentMatchIndex: number;
	totalMatches: number;
	goToNextMatch: () => void;
	goToPrevMatch: () => void;
	searchInputRef: RefObject<HTMLInputElement>;
	/** Update match count from external source (e.g. CsvTableRenderer) */
	setMatchCount: (count: number) => void;
	/** Active search kind: literal text, regex, or jump-to-line. */
	searchKind: SearchKind;
	/** Set the search kind directly (e.g. reset to 'text' on close). */
	setSearchKind: (kind: SearchKind) => void;
	/** Advance to the next search kind (text → regex → line → text). */
	cycleSearchKind: () => void;
	/** Message for an invalid regex pattern in 'regex' mode, else null. */
	regexError: string | null;
	/**
	 * True when the bar can replace: the CM6 editor is open, the kind is text
	 * or regex, and the query compiles. Line mode and every read-only view
	 * have nothing to replace.
	 */
	canReplace: boolean;
	/**
	 * Replace the current match. In regex mode `$1`-style references expand.
	 * The next match becomes current and is revealed. Returns false when there
	 * was nothing to replace.
	 */
	replaceCurrent: (replacement: string) => boolean;
	/** Replace every match in one undoable edit. Returns how many it replaced. */
	replaceAll: (replacement: string) => number;
	/** Make the hit at `index` current and reveal it (a scrollbar tick click). */
	goToMatch: (index: number) => void;
	/** Changes whenever the hits are recomputed; `<SearchScrollMarkers revision>`. */
	matchesRevision: number;
	/** The element whose scrollbar the active view's hits sit on (it differs per tier). */
	markerScrollRef: RefObject<HTMLElement | null>;
	/** Each hit's place along `markerScrollRef`, for `<SearchScrollMarkers measure>`. */
	measureMatchPositions: (scroller: HTMLElement) => readonly number[];
}

export function useFilePreviewSearch({
	codeContainerRef,
	markdownContainerRef,
	contentRef,
	editorRef,
	isMarkdown,
	isReadableText = false,
	isImage,
	isCsv,
	isJsonl,
	isJson,
	isEditableText,
	markdownEditMode,
	editContent,
	fileContent,
	searchMode,
	supportsLineSearch = false,
	displayedContentLength,
	initialSearchQuery,
	onSearchQueryChange,
	searchAdapter,
}: UseFilePreviewSearchParams): UseFilePreviewSearchReturn {
	// Search state - use initialSearchQuery if provided, and notify parent of changes
	const [internalSearchQuery, setInternalSearchQuery] = useState(
		(initialSearchQuery ?? '').slice(0, MAX_SEARCH_QUERY_LENGTH)
	);
	// Wrapper to update state and notify parent
	const setSearchQuery = useCallback(
		(query: string) => {
			const capped =
				query.length > MAX_SEARCH_QUERY_LENGTH ? query.slice(0, MAX_SEARCH_QUERY_LENGTH) : query;
			setInternalSearchQuery(capped);
			onSearchQueryChange?.(capped);
		},
		[onSearchQueryChange]
	);
	// Expose the current search query value
	const searchQuery = internalSearchQuery;
	// If initialSearchQuery is provided and non-empty, auto-open search
	const [searchOpen, setSearchOpen] = useState(Boolean(initialSearchQuery));
	const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
	const [totalMatches, setTotalMatches] = useState(0);
	// Search kind toggled by the chip left of the input. Only meaningful for
	// line-numbered views; collapses to plain 'text' elsewhere.
	const [searchKind, setSearchKindState] = useState<SearchKind>('text');

	const setSearchKind = useCallback((kind: SearchKind) => {
		setSearchKindState(kind);
	}, []);

	const cycleSearchKind = useCallback(() => {
		setSearchKindState((prev) => {
			const i = SEARCH_KIND_CYCLE.indexOf(prev);
			return SEARCH_KIND_CYCLE[(i + 1) % SEARCH_KIND_CYCLE.length];
		});
	}, []);

	// When the view can't support regex/line search (markdown, CSV, jq), force
	// the kind back to plain text so the effects below behave consistently.
	const effectiveKind: SearchKind = supportsLineSearch ? searchKind : 'text';
	const isLineMode = effectiveKind === 'line';
	const useRegex = effectiveKind === 'regex';

	// Reset the chip to plain text whenever the bar closes; a fresh open should
	// never inherit a stale regex/line mode.
	useEffect(() => {
		if (!searchOpen) setSearchKindState('text');
	}, [searchOpen]);

	// Snap back to text when the view stops supporting line search (e.g. toggling
	// from the code editor to a rendered markdown preview while the bar is open).
	useEffect(() => {
		if (!supportsLineSearch && searchKind !== 'text') setSearchKindState('text');
	}, [supportsLineSearch, searchKind]);

	// Final regex source fed to every tier. Literal queries are escaped; regex
	// queries pass through once validated. Null when empty or (in regex mode)
	// the pattern can't compile, which effects treat as "no matches".
	const searchPattern = useMemo<string | null>(() => {
		if (!searchQuery || isLineMode) return null;
		if (!useRegex) return escapeRegExp(searchQuery);
		return compileSearchRegex(searchQuery, { regex: true }).regex ? searchQuery : null;
	}, [searchQuery, useRegex, isLineMode]);

	const regexError = useMemo<string | null>(() => {
		if (!useRegex || !searchQuery) return null;
		return compileSearchRegex(searchQuery, { regex: true }).error;
	}, [useRegex, searchQuery]);

	// Ranges for the syntax-highlighted code tier, painted via the CSS Custom
	// Highlight API. Kept separate from `rangesRef` (markdown / readable-text /
	// adapter tier) because the two effects own different containers and the
	// navigation callbacks below must know which tier produced the matches.
	const codeRangesRef = useRef<Range[]>([]);
	const searchInputRef = useRef<HTMLInputElement>(null);
	// Set by replaceCurrent so the edit-mode effect reveals the match that slid
	// into the current slot once the edited document comes back as editContent.
	const revealAfterReplaceRef = useRef(false);
	const prevSearchQueryRef = useRef<string>('');
	const prevMatchIndexRef = useRef<number>(0);
	// Set by goToMatch so the edit-mode effect reveals the chosen hit even when
	// it is already the current one (the user scrolled away and clicked its tick).
	const revealRequestedRef = useRef(false);
	// Bumped by goToMatch so the effects that scroll re-run for the same index.
	const [navNonce, setNavNonce] = useState(0);
	// Bumped wherever a tier recomputes its hits, so the scrollbar markers
	// re-measure after the refs below hold the new hits.
	const [matchesRevision, setMatchesRevision] = useState(0);
	const bumpMatchesRevision = useCallback(() => setMatchesRevision((r) => r + 1), []);
	// CM6 edit-mode hits, kept for the scrollbar markers.
	const editMatchesRef = useRef<{ from: number; to: number }[]>([]);

	// Keep search input focused when search is open
	useEffect(() => {
		if (searchOpen && searchInputRef.current) {
			searchInputRef.current.focus();
		}
	}, [searchOpen, searchQuery]);

	// In jq mode, text-based highlighting is disabled - jq filtering is handled by JsonlViewer
	const isJqMode = searchMode === 'jq';

	// Highlight search matches in syntax-highlighted code
	useEffect(() => {
		if (
			isLineMode ||
			!searchPattern ||
			!searchQuery.trim() ||
			!codeContainerRef.current ||
			isMarkdown ||
			isReadableText ||
			isImage ||
			isCsv ||
			isJsonl ||
			(isJson && isJqMode) ||
			// Fast tier provides its own adapter - defer counting + scroll to
			// the markdown/readable-text CSS-Highlight effect below, which has
			// been widened to handle code Fast tier when an adapter is present.
			searchAdapter
		) {
			setTotalMatches(0);
			setCurrentMatchIndex(-1);
			codeRangesRef.current = [];
			return;
		}

		const container = codeContainerRef.current;

		// Ranges, not `<mark>` wrappers. This container is React-rendered (the
		// syntax highlighter's token tree), so splicing elements into it means
		// mutating nodes React still believes it owns. The next render that
		// unmounts one of those tokens asks React to remove a child that now
		// sits under an injected wrapper, and Chromium throws
		// `NotFoundError: Failed to execute 'removeChild' on 'Node'`, taking the
		// whole app down through the error boundary. The CSS Custom Highlight
		// API paints the same result from the side: no DOM is touched, so React
		// and the browser never disagree about the tree.
		const ranges = walkContainerForRanges(container, searchPattern);

		codeRangesRef.current = ranges;
		bumpMatchesRevision();
		setTotalMatches(ranges.length);
		setCurrentMatchIndex(ranges.length > 0 ? 0 : -1);

		applyAllHighlight(ranges);
		if (ranges.length > 0) {
			applyCurrentHighlight(ranges[0]);
			scrollRangeIntoView(ranges[0], contentRef.current);
		}

		return () => {
			clearTextHighlights();
			codeRangesRef.current = [];
		};
	}, [
		searchQuery,
		searchPattern,
		isLineMode,
		fileContent,
		displayedContentLength,
		isMarkdown,
		isReadableText,
		isImage,
		isCsv,
		isJsonl,
		isJson,
		isJqMode,
		contentRef,
		// The early-return guard reads `searchAdapter` to defer to the Fast/Giant
		// tier's own search; include it in deps so flipping the tier chip
		// re-runs the effect with the fresh adapter state.
		searchAdapter,
		bumpMatchesRevision,
	]);

	// Search matches in markdown / readable-text / Fast-tier preview.
	//
	// Why two effects (count + navigate):
	//   The earlier single-effect implementation listed `currentMatchIndex` in
	//   its deps. That made every prev/next button press re-run `findHits` AND
	//   re-walk the DOM - under heavy virtualization the resulting hit count
	//   could flicker between renders ("wobble"). Splitting into:
	//     1. countEffect - runs ONCE per query/content/adapter/mode change.
	//        Calls findHits, walks DOM, sets totalMatches, resets currentMatchIndex.
	//     2. navigateEffect - runs ONLY when currentMatchIndex or totalMatches
	//        changes. Reads precomputed hits / ranges from refs and dispatches
	//        scroll + current-highlight swap. NEVER calls findHits.
	//   …guarantees count stability across navigation while still updating
	//   highlights as virtuoso mounts new blocks (the navigate effect re-walks
	//   the DOM cheaply inside a rAF to refresh visible-range highlights).

	const hitsRef = useRef<SearchHit[] | null>(null);
	const rangesRef = useRef<Range[]>([]);

	useEffect(() => {
		const adapterActive = Boolean(searchAdapter);
		const isTextLike = isMarkdown || isReadableText || adapterActive;
		if (
			!isTextLike ||
			markdownEditMode ||
			isLineMode ||
			!searchPattern ||
			!searchQuery.trim() ||
			!markdownContainerRef.current
		) {
			if (isTextLike && !markdownEditMode) {
				setTotalMatches(0);
				setCurrentMatchIndex(-1);
				hitsRef.current = null;
				rangesRef.current = [];
				codeRangesRef.current = [];
				clearTextHighlights();
			}
			return;
		}

		const container = markdownContainerRef.current;

		// Adapter is the authoritative source for Fast/Giant tiers. Called
		// exactly once per query change (the whole point of splitting effects).
		// Runs regardless of CSS Highlight API support so the count + navigate
		// path stays correct even on the rare browser that lacks the API; the
		// applyAllHighlight/applyCurrentHighlight helpers below are no-ops in
		// that case.
		const adapterHits = searchAdapter
			? searchAdapter.findHits(searchQuery, { regex: useRegex })
			: null;
		const ranges = walkContainerForRanges(container, searchPattern);
		hitsRef.current = adapterHits;
		rangesRef.current = ranges;
		bumpMatchesRevision();

		const totalCount = adapterHits ? adapterHits.length : ranges.length;
		setTotalMatches(totalCount);
		// New count → always reset to first match (or -1 when empty). This is
		// what the navigate effect will scroll to on its next run.
		setCurrentMatchIndex(totalCount > 0 ? 0 : -1);

		// Paint the all-matches highlight immediately. The current-match
		// highlight is owned by the navigate effect.
		applyAllHighlight(ranges);

		return () => {
			clearTextHighlights();
		};
	}, [
		searchQuery,
		searchPattern,
		isLineMode,
		useRegex,
		fileContent,
		isMarkdown,
		isReadableText,
		markdownEditMode,
		searchAdapter,
		markdownContainerRef,
		bumpMatchesRevision,
	]);

	// Navigate effect: react to currentMatchIndex / totalMatches changes
	// (count change clears + repaints; nav swaps the current highlight). Never
	// re-runs findHits - that's the count effect's job.
	useEffect(() => {
		const adapterActive = Boolean(searchAdapter);
		const isTextLike = isMarkdown || isReadableText || adapterActive;
		if (
			!isTextLike ||
			markdownEditMode ||
			!markdownContainerRef.current ||
			currentMatchIndex < 0 ||
			totalMatches === 0
		) {
			return;
		}

		const container = markdownContainerRef.current;
		const hits = hitsRef.current;
		const pattern = searchPattern ?? '';

		if (hits && searchAdapter) {
			// Out-of-range guard. When a new query reduces the hit count, the
			// count effect dispatches setCurrentMatchIndex(0) AND updates
			// hitsRef in the same effect-pass. But React fires both effects of
			// the SAME render before committing the new state, so this navigate
			// effect can read the previous render's currentMatchIndex (e.g. 51)
			// while hitsRef already holds the new shorter array (e.g. 5 hits).
			// `hits[51]` is undefined → scrollToMatch would crash with
			// "Cannot read properties of undefined (reading 'blockIndex')".
			// Clamp and skip when out of range; the next render committed by
			// the count effect's setState will re-fire navigate at the correct
			// index.
			const safeIdx = Math.min(currentMatchIndex, hits.length - 1);
			if (safeIdx < 0 || !hits[safeIdx]) return;
			// Fast/Giant: tell the tier to scroll its virtualizer. After the
			// next paint, re-walk the DOM (cheap - only mounted text nodes) and
			// refresh both Highlight registrations so the user sees up-to-date
			// highlights in the newly-mounted block.
			searchAdapter.scrollToMatch(hits[safeIdx]);
			const raf = requestAnimationFrame(() => {
				if (!markdownContainerRef.current) return;
				const ranges = walkContainerForRanges(markdownContainerRef.current, pattern);
				rangesRef.current = ranges;
				applyAllHighlight(ranges);
				// First visible range after scrollToMatch is the most likely
				// match-of-interest; precise word-level current highlighting is
				// B2/B3's job (tier scroll-to-offset helpers).
				applyCurrentHighlight(ranges[0] ?? null);
			});
			return () => cancelAnimationFrame(raf);
		}

		// Rich tier: ranges array has every DOM match (no virtualization). Swap
		// the current-highlight to ranges[currentMatchIndex] and scroll.
		const ranges = rangesRef.current;
		const targetRange = ranges[Math.min(currentMatchIndex, ranges.length - 1)] ?? null;
		applyCurrentHighlight(targetRange);
		// jsdom's Range lacks getBoundingClientRect - guard the scroll path so
		// tests don't crash. Real browsers always have it.
		if (targetRange && typeof targetRange.getBoundingClientRect === 'function') {
			const rect = targetRange.getBoundingClientRect();
			const scrollParent = contentRef.current;
			if (scrollParent && rect) {
				const scrollContainerRect = scrollParent.getBoundingClientRect();
				const matchOffsetInScrollContainer =
					rect.top - scrollContainerRect.top + scrollParent.scrollTop;
				const scrollTop =
					matchOffsetInScrollContainer - scrollParent.clientHeight / 2 + rect.height / 2;
				scrollParent.scrollTo({ top: Math.max(0, scrollTop), behavior: 'smooth' });
			}
		} else if (!hasHighlightApi() && ranges.length === 0) {
			// Old-browser fallback path (count from raw string, no DOM ranges):
			// walk the DOM for the Nth match and scroll its parent into view.
			const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
			const searchRegex = new RegExp(pattern, 'gi');
			let matchCount = 0;
			let textNode: Node | null;
			while ((textNode = walker.nextNode())) {
				const text = (textNode as Text).textContent || '';
				const nodeMatches = text.match(searchRegex);
				if (nodeMatches) {
					for (let i = 0; i < nodeMatches.length; i++) {
						if (matchCount === currentMatchIndex) {
							const parentElement = (textNode as Text).parentElement;
							parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
							return;
						}
						matchCount++;
					}
				}
			}
		}
	}, [
		currentMatchIndex,
		totalMatches,
		isMarkdown,
		isReadableText,
		markdownEditMode,
		searchAdapter,
		searchQuery,
		searchPattern,
		markdownContainerRef,
		contentRef,
		navNonce,
	]);

	// Handle search in edit mode - count matches, push CM6 decorations, and
	// reveal the active match. Counting and decoration painting are owned
	// here; the CodeMirror editor renders the highlight via its decoration
	// pipeline (no DOM walking, no CSS Custom Highlight overlay).
	useEffect(() => {
		const editor = editorRef.current;
		const clearEditDecos = () => {
			editor?.setSearchMatches([], -1);
		};

		if (
			!isEditableText ||
			!markdownEditMode ||
			isLineMode ||
			!searchPattern ||
			!searchQuery.trim() ||
			!editor
		) {
			if (isEditableText && markdownEditMode) {
				setTotalMatches(0);
				setCurrentMatchIndex(-1);
				clearEditDecos();
			}
			return;
		}

		const matches = findMatchRanges(editContent, searchPattern);
		editMatchesRef.current = matches;
		bumpMatchesRevision();

		setTotalMatches(matches.length);
		if (matches.length === 0) {
			setCurrentMatchIndex(-1);
			clearEditDecos();
			// Nothing left to reveal (the Replace took the last match).
			revealAfterReplaceRef.current = false;
			return;
		}

		// Initialize from -1 when new matches appear, or clamp if index exceeds count
		const validIndex = currentMatchIndex < 0 ? 0 : Math.min(currentMatchIndex, matches.length - 1);
		if (validIndex !== currentMatchIndex) {
			setCurrentMatchIndex(validIndex);
			return;
		}

		// Push the match decorations into the editor - paints all matches and
		// emphasizes the active one. Re-runs on every dep change so typing into
		// the query updates highlights in real time.
		editor.setSearchMatches(matches, validIndex);

		// Reveal the active match only when navigating (Enter / Shift+Enter).
		// We detect navigation by an unchanged query with a changed index - that
		// way typing doesn't yank scroll position or focus.
		const isNavigating =
			prevSearchQueryRef.current === searchQuery && prevMatchIndexRef.current !== currentMatchIndex;
		prevSearchQueryRef.current = searchQuery;
		prevMatchIndexRef.current = currentMatchIndex;
		// A Replace keeps the index where it was, which now names the NEXT match;
		// reveal it the same way Enter would.
		const revealAfterReplace = revealAfterReplaceRef.current;
		revealAfterReplaceRef.current = false;
		const revealRequested = revealRequestedRef.current;
		revealRequestedRef.current = false;

		if (isNavigating || revealAfterReplace || revealRequested) {
			const currentMatch = matches[validIndex];
			if (currentMatch) {
				editor.setSelection(currentMatch.from, currentMatch.to, true);
				// Return focus to the search input so the user can keep typing /
				// navigating without the caret jumping into the editor. After a
				// Replace, focus stays in the replace field instead.
				if (!revealAfterReplace) searchInputRef.current?.focus();
			}
		}

		return () => {
			clearEditDecos();
		};
	}, [
		searchQuery,
		searchPattern,
		isLineMode,
		currentMatchIndex,
		isEditableText,
		markdownEditMode,
		editContent,
		editorRef,
		navNonce,
		bumpMatchesRevision,
	]);

	// Line-number search: parse the query as a 1-based line and jump the active
	// tier's viewport there. Lives in its own effect so typing a number scrolls
	// live (no Enter needed) and so the text-match effects above can early-return
	// in line mode without entangling their highlight bookkeeping.
	useEffect(() => {
		if (!isLineMode) return;
		const line = parseLineQuery(searchQuery);
		if (line == null) return;

		// Edit mode (CM6): select + reveal the line.
		if (isEditableText && markdownEditMode && editorRef.current) {
			editorRef.current.scrollToLine(line, { select: true });
			return;
		}

		// Fast / Giant tiers expose a line-aware scroll on the adapter.
		if (searchAdapter?.scrollToLine) {
			searchAdapter.scrollToLine(line);
			return;
		}

		// Rich tier renders the full source (with a line-number gutter) as DOM.
		const codeContainer = codeContainerRef.current;
		if (!codeContainer) return;
		const gutter = codeContainer.querySelectorAll<HTMLElement>(
			'.react-syntax-highlighter-line-number'
		);
		const target = gutter[line - 1];
		if (target) {
			target.scrollIntoView({ behavior: 'smooth', block: 'center' });
			return;
		}
		// Fallback for renderers without numbered gutter spans: map the line to a
		// text offset and scroll its row to the top.
		if (contentRef.current && fileContent) {
			domScrollToLine(contentRef.current, codeContainer, fileContent, line);
		}
	}, [
		isLineMode,
		searchQuery,
		isEditableText,
		markdownEditMode,
		editorRef,
		searchAdapter,
		codeContainerRef,
		contentRef,
		fileContent,
	]);

	// Make one hit current and reveal it. Every way of moving between hits
	// (Enter, Shift+Enter, the arrows, a scrollbar tick) ends here.
	const goToMatch = useCallback(
		(index: number) => {
			if (totalMatches === 0 || index < 0 || index >= totalMatches) return;
			setCurrentMatchIndex(index);
			// Re-runs the scrolling effects even when `index` is already current.
			revealRequestedRef.current = true;
			setNavNonce((n) => n + 1);

			// Code tier: move the current-match highlight. No "reset the previous
			// one" step is needed - `search-results` still covers every match
			// underneath, so replacing `search-current` is the whole swap.
			const ranges = codeRangesRef.current;
			if (ranges.length > 0) {
				const target = ranges[index] ?? null;
				applyCurrentHighlight(target);
				scrollRangeIntoView(target, contentRef.current);
			}
			// The other tiers reveal from their effects (navigate / edit mode).
		},
		[totalMatches, contentRef]
	);

	// Navigate to next search match (wrap around)
	const goToNextMatch = useCallback(() => {
		if (totalMatches === 0) return;
		goToMatch((currentMatchIndex + 1) % totalMatches);
	}, [totalMatches, currentMatchIndex, goToMatch]);

	// Navigate to previous search match; treat -1 as "before first" → go to last
	const goToPrevMatch = useCallback(() => {
		if (totalMatches === 0) return;
		const base = currentMatchIndex < 0 ? totalMatches : currentMatchIndex;
		goToMatch((base - 1 + totalMatches) % totalMatches);
	}, [totalMatches, currentMatchIndex, goToMatch]);

	const setMatchCount = useCallback((count: number) => {
		setTotalMatches(count);
		setCurrentMatchIndex(count > 0 ? 0 : -1);
	}, []);

	// Replace reads the editor's live text through the same pattern the match
	// decorations use, so what gets replaced is exactly what is highlighted.
	const canReplace =
		isEditableText && markdownEditMode && !isLineMode && searchMode === 'text' && !!searchPattern;

	const replaceCurrent = useCallback(
		(replacement: string): boolean => {
			const editor = editorRef.current;
			if (!canReplace || !searchPattern || !editor || currentMatchIndex < 0) return false;
			const edits = buildReplacements(editContent, searchPattern, replacement, {
				regex: useRegex,
				onlyIndex: currentMatchIndex,
			});
			if (edits.length === 0) return false;
			revealAfterReplaceRef.current = true;
			editor.replaceRanges(edits);
			return true;
		},
		[canReplace, searchPattern, editorRef, currentMatchIndex, editContent, useRegex]
	);

	const replaceAll = useCallback(
		(replacement: string): number => {
			const editor = editorRef.current;
			if (!canReplace || !searchPattern || !editor) return 0;
			const edits = buildReplacements(editContent, searchPattern, replacement, {
				regex: useRegex,
			});
			if (edits.length > 0) editor.replaceRanges(edits);
			return edits.length;
		},
		[canReplace, searchPattern, editorRef, editContent, useRegex]
	);

	// The scroller differs per view: the CM6 editor in edit mode, the tier's own
	// virtualizer for Fast/Giant, the preview column otherwise. Resolved after
	// each recount, since a tier mounts its scroller before it reports hits.
	const [markerScroller, setMarkerScroller] = useState<HTMLElement | null>(null);
	useEffect(() => {
		if (!searchOpen) return;
		const next =
			isEditableText && markdownEditMode
				? (editorRef.current?.getScrollEl() ?? null)
				: searchAdapter
					? (searchAdapter.getScrollElement?.() ?? contentRef.current)
					: contentRef.current;
		setMarkerScroller(next);
	}, [
		searchOpen,
		matchesRevision,
		isEditableText,
		markdownEditMode,
		searchAdapter,
		editorRef,
		contentRef,
	]);
	const markerScrollRef = useMemo(() => ({ current: markerScroller }), [markerScroller]);

	const measureMatchPositions = useCallback(
		(scroller: HTMLElement): readonly number[] => {
			if (isEditableText && markdownEditMode) {
				const editor = editorRef.current;
				return editor
					? editor.getScrollFractions(editMatchesRef.current.map((match) => match.from))
					: [];
			}
			if (codeRangesRef.current.length > 0) {
				return rectScrollFractions(codeRangesRef.current, scroller);
			}
			const hits = hitsRef.current;
			if (hits && searchAdapter) {
				return (
					searchAdapter.hitScrollFractions?.(hits) ??
					offsetLineFractions(
						fileContent ?? '',
						hits.map((hit) => hit.sourceOffset)
					)
				);
			}
			return rectScrollFractions(rangesRef.current, scroller);
		},
		[isEditableText, markdownEditMode, editorRef, searchAdapter, fileContent]
	);

	return {
		searchQuery,
		setSearchQuery,
		searchOpen,
		setSearchOpen,
		currentMatchIndex,
		totalMatches,
		goToNextMatch,
		goToPrevMatch,
		searchInputRef,
		setMatchCount,
		searchKind: effectiveKind,
		setSearchKind,
		cycleSearchKind,
		regexError,
		canReplace,
		replaceCurrent,
		replaceAll,
		goToMatch,
		matchesRevision,
		markerScrollRef,
		measureMatchPositions,
	};
}

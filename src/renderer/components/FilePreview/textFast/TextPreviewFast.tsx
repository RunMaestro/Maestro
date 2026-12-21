import {
	forwardRef,
	memo,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from 'react';
import { useVirtualizer, type Rect, type Virtualizer } from '@tanstack/react-virtual';
import { paginate, DEFAULT_LINES_PER_PAGE } from './pagination';
import {
	createLazyShikiObserver,
	HIGHLIGHTED_ATTR,
	HIGHLIGHTED_THEME_ATTR,
	type LazyShikiObserverHandle,
} from '../shared/lazyShikiObserver';
import { findTextHits } from './searchHits';
import { buildRangeAtOffset, scrollRangeIntoView } from '../search/scrollToOffset';
import { offsetLineIndices } from '../../../utils/searchScrollMarkers';
import { FLOATING_CONTROLS_CLEARANCE_PX } from '../shared/floatingControls';
import {
	TEXT_PAGE_CLASS,
	TEXT_PAGE_GUTTER_CLASS,
	TEXT_PAGE_CONTENT_CLASS,
	TEXT_BASE_FONT_PX,
	TEXT_LINE_HEIGHT,
	generateTextProseCss,
} from './proseStyles';
import type { TextPage, TextPreviewFastHandle, TextPreviewFastProps } from './types';

/** Threshold above which parse is deferred to a macrotask so the first frame
 * can paint a skeleton rather than blocking input. */
const SYNC_PARSE_BYTES = 64 * 1024;

/** Approximate per-page rendered height in CSS pixels. Each page is
 * `DEFAULT_LINES_PER_PAGE` lines * base font * line-height, times the reader's
 * font zoom. Fixed-size virtualization means we don't need real measurement,
 * but it does mean this must track the font size the stylesheet paints. */
export function pageHeightFor(fontScale: number, baseFontPx: number): number {
	return Math.ceil(DEFAULT_LINES_PER_PAGE * baseFontPx * fontScale * TEXT_LINE_HEIGHT);
}

/** Per-line height in CSS pixels for a fixed-height virtualized page. */
export function lineHeightForPage(pageHeightPx: number): number {
	return pageHeightPx / DEFAULT_LINES_PER_PAGE;
}

/** Initial viewport height assumption used before ResizeObserver delivers the
 * real box size so page 0 (+ overscan) paints on frame 1 without a forced
 * synchronous layout read inside useLayoutEffect. */
const INITIAL_VIEWPORT_RECT: Rect = { width: 0, height: 800 };

/**
 * Custom element-rect observer for fixed-height vertical virtualization.
 * Avoids TanStack Virtual's synchronous `offsetWidth`/`offsetHeight` read
 * inside `useLayoutEffect` on mount (which forces layout immediately after
 * React commits the `<style>` and container DOM), coalesces `ResizeObserver`
 * deliveries into a single rAF, and ignores width-only resizes that cannot
 * change the visible vertical page range.
 */
function observeTextFastRect(
	instance: Virtualizer<HTMLDivElement, Element>,
	cb: (rect: Rect) => void
): (() => void) | undefined {
	const element = instance.scrollElement;
	if (!element) return;
	const targetWindow = instance.targetWindow;
	if (!targetWindow) return;

	let lastHeight = -1;
	const notifyIfChanged = (width: number, height: number) => {
		const roundedHeight = Math.round(height);
		if (roundedHeight === lastHeight) return;
		lastHeight = roundedHeight;
		cb({ width: Math.round(width), height: roundedHeight });
	};

	if (typeof targetWindow.ResizeObserver !== 'function') {
		notifyIfChanged(element.offsetWidth, element.offsetHeight);
		return () => {};
	}

	let rafId: number | null = null;
	let pendingWidth = 0;
	let pendingHeight = 0;
	const observer = new targetWindow.ResizeObserver((entries) => {
		const entry = entries[0];
		if (entry?.borderBoxSize?.[0]) {
			pendingWidth = entry.borderBoxSize[0].inlineSize;
			pendingHeight = entry.borderBoxSize[0].blockSize;
		} else if (entry?.contentRect) {
			pendingWidth = entry.contentRect.width;
			pendingHeight = entry.contentRect.height;
		} else {
			pendingWidth = element.offsetWidth;
			pendingHeight = element.offsetHeight;
		}
		if (Math.round(pendingHeight) === lastHeight) return;
		if (rafId !== null) return;
		rafId = targetWindow.requestAnimationFrame(() => {
			rafId = null;
			notifyIfChanged(pendingWidth, pendingHeight);
		});
	});
	observer.observe(element, { box: 'border-box' });

	return () => {
		if (rafId !== null) {
			targetWindow.cancelAnimationFrame(rafId);
			rafId = null;
		}
		observer.disconnect();
	};
}

/**
 * Custom vertical scroll-offset observer. `TextPreviewFast` never consumes
 * `virtualizer.isScrolling`, so reporting `isScrolling = false` avoids the
 * two extra start/end scroll re-renders and debounce timers on scrolls that
 * stay within the same virtual page range.
 */
function observeTextFastOffset(
	instance: Virtualizer<HTMLDivElement, Element>,
	cb: (offset: number, isScrolling: boolean) => void
): (() => void) | undefined {
	const element = instance.scrollElement;
	if (!element) return;
	let lastOffset = element.scrollTop;
	const onScroll = () => {
		const next = element.scrollTop;
		if (next === lastOffset) return;
		lastOffset = next;
		cb(next, false);
	};
	element.addEventListener('scroll', onScroll, { passive: true });
	return () => {
		element.removeEventListener('scroll', onScroll);
	};
}

/** Pixels of overscan above/below the viewport - TanStack Virtual unit is
 * items, not pixels. With ~1280px-tall pages, 1 item ≈ a full page; 1 is
 * usually enough to hide the next-page mount flash. */
const OVERSCAN_PAGES = 1;

/** A language is treated as "code" (Shiki-eligible) when it isn't plain text
 * or markdown. We mirror the existing language detection used by
 * `getLanguageFromFilename`, so this stays in sync with file-type routing. */
function isCodeLanguage(language: string): boolean {
	return language !== 'text' && language !== 'markdown';
}

function escapeHtmlForPre(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function buildPageGutter(startLine: number, endLine: number): string {
	const numbers: string[] = [];
	for (let n = startLine; n < endLine; n++) {
		numbers.push(String(n + 1));
	}
	return numbers.join('\n');
}

interface TextPageRowProps {
	page: TextPage;
	itemIndex: number;
	itemStart: number;
	pageHeightPx: number;
	isCode: boolean;
	language: string;
}

const TextPageRow = memo(function TextPageRow({
	page,
	itemIndex,
	itemStart,
	pageHeightPx,
	isCode,
	language,
}: TextPageRowProps) {
	const gutter = useMemo(
		() => buildPageGutter(page.startLine, page.endLine),
		[page.startLine, page.endLine]
	);
	const text = useMemo(() => page.lines.join('\n'), [page.lines]);
	const codeHtml = useMemo(
		() => (isCode ? { __html: escapeHtmlForPre(text) } : null),
		[isCode, text]
	);

	return (
		<div
			data-virtual-page={itemIndex}
			data-source-line={page.startLine + 1}
			data-source-line-end={page.endLine}
			data-lines-per-page={DEFAULT_LINES_PER_PAGE}
			className={TEXT_PAGE_CLASS}
			style={{
				position: 'absolute',
				top: 0,
				left: 0,
				width: '100%',
				transform: `translateY(${itemStart}px)`,
				height: `${pageHeightPx}px`,
				contain: 'layout style',
			}}
		>
			<div className={TEXT_PAGE_GUTTER_CLASS}>{gutter}</div>
			{isCode && codeHtml ? (
				// Code pages render with a `language-X` class so the lazy Shiki
				// observer upgrades the inner HTML on intersection. Until then,
				// the escaped raw text is what the user sees.
				<div className={TEXT_PAGE_CONTENT_CLASS}>
					<pre>
						<code className={`language-${language}`} dangerouslySetInnerHTML={codeHtml} />
					</pre>
				</div>
			) : (
				<div className={TEXT_PAGE_CONTENT_CLASS}>{text}</div>
			)}
		</div>
	);
});

/**
 * Fast tier preview for plain text and code files. Virtualizes the document
 * into 80-line pages via TanStack Virtual; lazy Shiki upgrades visible code
 * pages from plain text to highlighted output on intersection.
 *
 * Thin React shell - all non-React concerns live in sibling modules
 * (pagination, codeHighlighter, searchHits, proseStyles).
 */
export const TextPreviewFast = forwardRef<TextPreviewFastHandle, TextPreviewFastProps>(
	function TextPreviewFast(
		{
			content,
			language,
			theme,
			containerRef,
			filePath: _filePath,
			fontScale = 1,
			baseFontPx = TEXT_BASE_FONT_PX,
		},
		ref
	) {
		const isCode = isCodeLanguage(language);
		const scrollRef = useRef<HTMLDivElement | null>(null);
		const [pages, setPages] = useState<TextPage[]>(() =>
			content.length < SYNC_PARSE_BYTES ? paginate(content) : []
		);
		const parsedContentRef = useRef<string | null>(
			content.length < SYNC_PARSE_BYTES ? content : null
		);

		// Page height follows the zoom. Mirrored into a ref so the (deliberately
		// stable) imperative handle's line <-> pixel math reads the current value
		// instead of the one captured when the handle was built.
		// MUST use the same base size the stylesheet paints with. Fixed-size
		// virtualization trusts this number, so a stylesheet at 16px and a
		// virtualizer still assuming 13px drift apart by three pixels a line and
		// the scrollbar stops matching the content.
		const pageHeightPx = pageHeightFor(fontScale, baseFontPx);
		const pageHeightRef = useRef(pageHeightPx);
		pageHeightRef.current = pageHeightPx;

		// Keep refs to the latest values so the imperative handle's closures
		// (which we want stable across renders) can read fresh data.
		const pagesRef = useRef<TextPage[]>([]);
		pagesRef.current = pages;
		const contentRef = useRef(content);
		contentRef.current = content;

		// Parse pipeline. Defer large parses so the first frame paints a skeleton
		// rather than blocking input. Smaller files already parsed synchronously in
		// useState above, avoiding a skeleton -> content double layout on mount.
		useEffect(() => {
			if (parsedContentRef.current === content) return;
			let cancelled = false;
			if (content.length < SYNC_PARSE_BYTES) {
				const parsed = paginate(content);
				parsedContentRef.current = content;
				setPages(parsed);
				return () => {
					cancelled = true;
				};
			}

			parsedContentRef.current = null;
			setPages((prev) => (prev.length === 0 ? prev : []));
			const handle = setTimeout(() => {
				if (cancelled) return;
				const parsed = paginate(content);
				if (!cancelled) {
					parsedContentRef.current = content;
					setPages(parsed);
				}
			}, 0);
			return () => {
				cancelled = true;
				clearTimeout(handle);
			};
		}, [content]);

		const getScrollElement = useCallback(() => scrollRef.current, []);
		const estimateSize = useCallback(() => pageHeightPx, [pageHeightPx]);
		const virtualizer = useVirtualizer({
			count: pages.length,
			getScrollElement,
			estimateSize,
			overscan: OVERSCAN_PAGES,
			// Lets the last page scroll clear of the pane's floating controls.
			paddingEnd: FLOATING_CONTROLS_CLEARANCE_PX,
			initialRect: INITIAL_VIEWPORT_RECT,
			observeElementRect: observeTextFastRect,
			observeElementOffset: observeTextFastOffset,
			useFlushSync: false,
		});

		// Zoom change -> re-run the size estimate. Fixed-size virtualization caches
		// measurements, so without this the pages keep their pre-zoom offsets and
		// the text overlaps the page below it. Skip initial mount so we don't force
		// a redundant virtualizer notification before any zoom has changed.
		const prevPageHeightRef = useRef(pageHeightPx);
		useEffect(() => {
			if (prevPageHeightRef.current === pageHeightPx) return;
			prevPageHeightRef.current = pageHeightPx;
			virtualizer.measure();
		}, [pageHeightPx, virtualizer]);

		// Lazy Shiki for code pages only. Plain-text Fast tier never loads Shiki.
		// Recreate the observer on theme-mode changes and clear stale highlight
		// markers so visible pages re-highlight cleanly with the new theme instead
		// of keeping old theme colors.
		const highlighterRef = useRef<LazyShikiObserverHandle | null>(null);
		useEffect(() => {
			if (!isCode || pages.length === 0) {
				highlighterRef.current?.disconnect();
				highlighterRef.current = null;
				return;
			}
			const root = scrollRef.current;
			if (!root) return;
			// Clear any previous-theme markers so currently mounted pages re-observe.
			for (const el of root.querySelectorAll<HTMLElement>(`code[${HIGHLIGHTED_ATTR}]`)) {
				el.removeAttribute(HIGHLIGHTED_ATTR);
				el.removeAttribute(HIGHLIGHTED_THEME_ATTR);
			}
			const highlighter = createLazyShikiObserver({
				theme,
				componentName: 'textFast/codeHighlighter',
			});
			highlighterRef.current = highlighter;
			return () => {
				highlighter.disconnect();
				if (highlighterRef.current === highlighter) {
					highlighterRef.current = null;
				}
			};
		}, [theme.mode, pages, isCode, language]);

		const totalSize = virtualizer.getTotalSize();
		const virtualItems = virtualizer.getVirtualItems();
		const virtualRangeKey =
			virtualItems.length > 0
				? `${virtualItems[0].index}:${virtualItems[virtualItems.length - 1].index}`
				: '';

		// Observe currently mounted virtual pages on initial mount, file/theme
		// switch, and as the user scrolls through the file.
		useEffect(() => {
			if (!isCode || !virtualRangeKey) return;
			const root = scrollRef.current;
			const highlighter = highlighterRef.current;
			if (!root || !highlighter) return;
			highlighter.observe(root);
		}, [isCode, virtualRangeKey, pages, theme.mode, language]);

		useImperativeHandle(
			ref,
			() => ({
				getPageCount: () => pagesRef.current.length,
				findInContent: (query: string, options) =>
					findTextHits(contentRef.current, query, pagesRef.current, options),
				scrollToMatch: (hit) => {
					// Defensive: same-render race between the count effect's
					// setCurrentMatchIndex(0) and the navigate effect's dispatch
					// can pass undefined when a new query shrinks the hits array.
					if (!hit) return;
					const idx = hit.blockIndex;
					if (idx < 0 || idx >= pagesRef.current.length) return;
					virtualizer.scrollToIndex(idx, { align: 'center' });
					// Post-scroll precision: walk text nodes inside the matched
					// page's content element (skipping the line-number gutter) so
					// the matched word - not just the page top - comes into view.
					requestAnimationFrame(() => {
						const root = scrollRef.current;
						if (!root) return;
						const targetPage = root.querySelector<HTMLElement>(`[data-virtual-page="${idx}"]`);
						if (!targetPage) return;
						const contentEl = targetPage.querySelector<HTMLElement>(`.${TEXT_PAGE_CONTENT_CLASS}`);
						if (!contentEl) return;
						const range = buildRangeAtOffset(contentEl, hit.offsetWithinBlock, hit.length);
						scrollRangeIntoView(range);
					});
				},
				getScrollElement: () => scrollRef.current,
				// Same constant line height as getTopLine below, so a tick sits
				// exactly where its line scrolls to, mounted page or not.
				hitScrollFractions: (hits) => {
					const root = scrollRef.current;
					if (!root || !(root.scrollHeight > 0)) return [];
					const lineHeight = pageHeightRef.current / DEFAULT_LINES_PER_PAGE;
					const { lines } = offsetLineIndices(
						contentRef.current,
						hits.map((hit) => hit.sourceOffset)
					);
					return lines.map((line) => Math.min(1, (line * lineHeight) / root.scrollHeight));
				},
				// Fixed-size virtualization (every page is one page-height tall,
				// holding up to DEFAULT_LINES_PER_PAGE lines) makes the line ⇄ pixel
				// mapping a constant multiply - no per-line measurement needed.
				getTopLine: () => {
					const root = scrollRef.current;
					if (!root) return 1;
					const lineHeight = lineHeightForPage(pageHeightRef.current);
					const pageList = pagesRef.current;
					const total = pageList.length ? pageList[pageList.length - 1].endLine : 1;
					const line = Math.floor(root.scrollTop / lineHeight) + 1;
					return Math.min(Math.max(1, line), Math.max(1, total));
				},
				scrollToLine: (line: number) => {
					const root = scrollRef.current;
					if (!root) return;
					const lineHeight = lineHeightForPage(pageHeightRef.current);
					root.scrollTop = Math.max(0, (line - 1) * lineHeight);
				},
			}),
			[virtualizer]
		);

		// Bridge the scroll container to the parent's containerRef so the
		// existing search hook + scroll-to-boundary code can target it.
		const setContainer = useCallback(
			(el: HTMLDivElement | null) => {
				scrollRef.current = el;
				if (containerRef) containerRef.current = el;
			},
			[containerRef]
		);

		const proseCss = useMemo(
			() => generateTextProseCss(theme, fontScale, baseFontPx),
			[theme, fontScale, baseFontPx]
		);

		return (
			<div
				ref={setContainer}
				className="file-preview-content text-fast-root"
				data-testid="text-fast-root"
				style={{ height: '100%', overflow: 'auto', position: 'relative' }}
			>
				<style>{proseCss}</style>
				{pages.length === 0 ? (
					<div
						data-testid="text-fast-skeleton"
						style={{ padding: '24px', color: theme.colors.textDim, fontSize: '0.8125rem' }}
					>
						Parsing large file…
					</div>
				) : (
					<div style={{ height: `${totalSize}px`, width: '100%', position: 'relative' }}>
						{virtualItems.map((item) => {
							const page = pages[item.index];
							return (
								<TextPageRow
									key={page.id}
									page={page}
									itemIndex={item.index}
									itemStart={item.start}
									pageHeightPx={pageHeightPx}
									isCode={isCode}
									language={language}
								/>
							);
						})}
					</div>
				)}
			</div>
		);
	}
);

export default TextPreviewFast;

import React, {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { buildBlocks } from './pipeline';
import { sanitizeBlock } from './sanitize';
import { resolveLinkAction } from './linkRouter';
import { openMaestroLink } from '../../../utils/openMaestroLink';
import { createLazyShikiObserver } from '../shared/lazyShikiObserver';
import { safeDecodeURIComponent } from '../../../../shared/stringUtils';
import { createMermaidRenderer } from './mermaidRenderer';
import { findHits } from './searchHits';
import { buildRangeAtOffset, scrollRangeIntoView } from '../search/scrollToOffset';
import { offsetLineFractions } from '../../../utils/searchScrollMarkers';
import { FAST_BLOCK_CLASS, generateProseCss } from './proseStyles';
import { ACTIVE_HEADING_FOLD_PX } from '../shared/headings';
import { FLOATING_CONTROLS_CLEARANCE_PX } from '../shared/floatingControls';
import type { MarkdownBlock, MarkdownPreviewFastHandle, MarkdownPreviewFastProps } from './types';

/**
 * Trailing space after the last block so it scrolls clear of the pane's
 * floating controls. Module-level so Virtuoso gets a stable component.
 */
function FloatingControlsClearance() {
	return <div aria-hidden style={{ height: FLOATING_CONTROLS_CLEARANCE_PX }} />;
}

const VIRTUOSO_COMPONENTS = { Footer: FloatingControlsClearance };

/**
 * Threshold above which parsing is deferred to a microtask so the first frame
 * can paint a "Parsing…" skeleton instead of blocking input. Below this size
 * the parse completes synchronously and the document appears instantly.
 */
const SYNC_PARSE_BYTES = 64 * 1024;

/** Frames a heading jump keeps correcting its landing (~160 ms). */
const HEADING_NUDGE_FRAMES = 10;

/** Pixels above/below the viewport to keep mounted as a render buffer. */
const VIRTUOSO_OVERSCAN_PX = 600;

/**
 * Fast tier markdown preview: virtualized, sanitized HTML rendering of
 * markdown documents too large for the Rich tier's full React render.
 *
 * This component is intentionally a thin shell. All non-React concerns live
 * in sibling modules (pipeline, sanitize, linkRouter, proseStyles) and are
 * separately testable.
 */
export const MarkdownPreviewFast = forwardRef<MarkdownPreviewFastHandle, MarkdownPreviewFastProps>(
	function MarkdownPreviewFast(
		{
			content,
			theme,
			markdownContainerRef,
			fileTreeIndices,
			cwd,
			homeDir,
			projectRoot,
			onFileClick,
			onExternalLinkClick,
			fenceRenderers,
		},
		ref
	) {
		const virtuosoRef = useRef<VirtuosoHandle>(null);
		// Virtuoso's own scroller, which carries the scrollbar the find ticks sit on.
		const scrollerRef = useRef<HTMLElement | null>(null);
		const containerRef = useRef<HTMLDivElement | null>(null);
		const [blocks, setBlocks] = useState<MarkdownBlock[]>([]);
		const blocksRef = useRef<MarkdownBlock[]>([]);
		blocksRef.current = blocks;

		// Imperative handle exposed to the parent FilePreview. Drives TOC scroll
		// and Cmd+F search navigation in the Fast tier. Stable across renders
		// thanks to the refs (blocksRef, contentRef) it closes over.
		const contentRef = useRef(content);
		contentRef.current = content;
		const headingNudgeRef = useRef(0);
		const scrollToHeading = useCallback((slug: string): boolean => {
			const index = blocksRef.current.findIndex((b) => b.headingSlug === slug);
			// No virtualizer yet: the parse landed but its blocks have not mounted.
			if (index === -1 || !virtuosoRef.current) return false;
			virtuosoRef.current.scrollToIndex({ index, align: 'start', behavior: 'auto' });
			// Virtuoso measures blocks without their margins, so it lands short by
			// the margins of every mounted block above. Close the gap on the real
			// element once it mounts, for as many frames as the list needs to settle.
			cancelAnimationFrame(headingNudgeRef.current);
			let framesLeft = HEADING_NUDGE_FRAMES;
			const nudge = () => {
				const scroller = scrollerRef.current;
				const block = scroller?.querySelector(`[data-block-index="${index}"]`);
				if (scroller && block) {
					scroller.scrollTop +=
						block.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
				}
				if (--framesLeft > 0) headingNudgeRef.current = requestAnimationFrame(nudge);
			};
			headingNudgeRef.current = requestAnimationFrame(nudge);
			return true;
		}, []);
		useEffect(() => () => cancelAnimationFrame(headingNudgeRef.current), []);
		useImperativeHandle(
			ref,
			() => ({
				scrollToHeading,
				getActiveHeadingSlug: () => {
					const root = containerRef.current;
					if (!root) return null;
					// Only the blocks around the viewport are mounted, and the
					// overscan mounts some above it, so the block at the top of the
					// view is the HIGHEST-indexed mounted block still above the fold.
					const fold = root.getBoundingClientRect().top + ACTIVE_HEADING_FOLD_PX;
					let topIndex = -1;
					const mounted = root.querySelectorAll<HTMLElement>(
						`.${FAST_BLOCK_CLASS}[data-block-index]`
					);
					mounted.forEach((el) => {
						if (el.getBoundingClientRect().top > fold) return;
						const index = Number(el.getAttribute('data-block-index'));
						if (Number.isFinite(index) && index > topIndex) topIndex = index;
					});
					if (topIndex < 0) return null;
					// Walk back to the heading that opened this block.
					for (let i = topIndex; i >= 0; i--) {
						const slug = blocksRef.current[i]?.headingSlug;
						if (slug) return slug;
					}
					return null;
				},
				findInContent: (query: string) => {
					const blockRanges = blocksRef.current
						.filter(
							(b): b is typeof b & { sourceStart: number; sourceEnd: number } =>
								b.sourceStart !== undefined && b.sourceEnd !== undefined
						)
						.map((b) => ({ start: b.sourceStart, end: b.sourceEnd }));
					return findHits(contentRef.current, query, blockRanges);
				},
				scrollToMatch: (hit) => {
					// Defensive: an out-of-range index in useFilePreviewSearch can
					// occasionally pass undefined here during the same-render race
					// between count-effect setState and navigate-effect dispatch.
					if (!hit || hit.blockIndex < 0 || hit.blockIndex >= blocksRef.current.length) {
						return;
					}
					virtuosoRef.current?.scrollToIndex({
						index: hit.blockIndex,
						align: 'center',
						behavior: 'auto',
					});
					// After the virtualizer mounts the target block, walk the block's
					// text nodes to find the exact match offset and nudge it into
					// view. Virtuoso updates the DOM in a layout-effect; rAF runs
					// after that paint cycle, so the block is mounted by the time
					// we query for it.
					requestAnimationFrame(() => {
						const root = containerRef.current;
						if (!root) return;
						const blockEls = root.querySelectorAll<HTMLElement>(`.${FAST_BLOCK_CLASS}`);
						// Virtuoso renders only the visible window. The block at the
						// matched index is the one we just scrolled to; it should now
						// be present. If not (rare race), bail - the block-level
						// scroll already landed the user close enough.
						const targetBlock = Array.from(blockEls).find(
							(el) => el.getAttribute('data-block-index') === String(hit.blockIndex)
						);
						if (!targetBlock) return;
						const range = buildRangeAtOffset(targetBlock, hit.offsetWithinBlock, hit.length);
						scrollRangeIntoView(range);
					});
				},
				getScrollElement: () => scrollerRef.current,
				// Blocks off screen are unmeasured, so a block's pixel offset is
				// unknown until it mounts; the source line share is the steadier
				// estimate of where a hit sits in the whole document.
				hitScrollFractions: (hits) =>
					offsetLineFractions(
						contentRef.current,
						hits.map((hit) => hit.sourceOffset)
					),
			}),
			[scrollToHeading]
		);

		// File-link config bundled once so the parse effect's dependency list
		// stays stable across renders (caller already memoizes fileTreeIndices).
		const fileLinksOptions = useMemo(
			() => ({
				indices: fileTreeIndices ?? undefined,
				cwd,
				homeDir,
				projectRoot,
			}),
			[fileTreeIndices, cwd, homeDir, projectRoot]
		);

		// Fence languages that render as React items (Dataview), as a set the
		// pipeline matches against each top-level fence's first info word.
		const reactFenceLanguages = useMemo(
			() => (fenceRenderers ? new Set(Object.keys(fenceRenderers)) : undefined),
			[fenceRenderers]
		);

		// Parse pipeline. Defers large parses so the first frame paints a skeleton
		// rather than blocking input.
		useEffect(() => {
			let cancelled = false;
			const buildOptions = { fileLinks: fileLinksOptions, reactFenceLanguages };

			if (content.length < SYNC_PARSE_BYTES) {
				const parsed = buildBlocks(content, buildOptions);
				if (!cancelled) setBlocks(parsed);
				return () => {
					cancelled = true;
				};
			}

			setBlocks([]);
			const handle = setTimeout(() => {
				if (cancelled) return;
				const parsed = buildBlocks(content, buildOptions);
				if (!cancelled) setBlocks(parsed);
			}, 0);

			return () => {
				cancelled = true;
				clearTimeout(handle);
			};
		}, [content, fileLinksOptions, reactFenceLanguages]);

		// Sanitize lazily per-block so blocks the user never scrolls to don't pay
		// the cost. `data-block-index` lets the imperative scrollToMatch helper
		// locate the matched block in the (sparse) Virtuoso-rendered DOM.
		// A tagged fence renders through its React component instead, inside the
		// same wrapper, so scroll-to-match and the TOC still find it. Its data
		// (the note, the agent) arrives through context, not props, and its result
		// is cached outside the item, so Virtuoso's unmount and remount repaints it
		// at once.
		const renderBlock = useCallback(
			(index: number, block: MarkdownBlock) => {
				const FenceRenderer =
					block.fence &&
					fenceRenderers &&
					Object.prototype.hasOwnProperty.call(fenceRenderers, block.fence.language)
						? fenceRenderers[block.fence.language]
						: undefined;
				if (block.fence && FenceRenderer) {
					return (
						<div className={FAST_BLOCK_CLASS} data-block-index={index}>
							<FenceRenderer code={block.fence.content} theme={theme} />
						</div>
					);
				}
				return (
					<div
						className={FAST_BLOCK_CLASS}
						data-block-index={index}
						dangerouslySetInnerHTML={{ __html: sanitizeBlock(block.html) }}
					/>
				);
			},
			[fenceRenderers, theme]
		);

		// Single delegated click handler at the scroll container. React listeners
		// do not reach into innerHTML, so all markdown links route through here.
		const onClick = useCallback(
			(event: React.MouseEvent<HTMLDivElement>) => {
				const anchor = (event.target as HTMLElement).closest('a') as HTMLAnchorElement | null;
				if (!anchor) return;

				const action = resolveLinkAction(
					{
						href: anchor.getAttribute('href') ?? '',
						dataMaestroFile: anchor.getAttribute('data-maestro-file'),
						dataMaestroHeading: anchor.getAttribute('data-maestro-heading'),
					},
					{
						metaKey: event.metaKey,
						ctrlKey: event.ctrlKey,
						button: event.button,
					}
				);

				switch (action.kind) {
					case 'maestro-file':
						event.preventDefault();
						onFileClick?.(action.path, {
							openInNewTab: action.openInNewTab,
							...(action.heading ? { heading: action.heading } : {}),
						});
						return;
					case 'maestro-deep-link':
						event.preventDefault();
						openMaestroLink(action.href);
						return;
					case 'external':
						event.preventDefault();
						onExternalLinkClick?.(action.href, { ctrlKey: action.openInNewTab });
						return;
					case 'anchor':
						// The target block is usually not mounted, so the browser's own
						// hash navigation cannot find it.
						event.preventDefault();
						scrollToHeading(safeDecodeURIComponent(action.hash.slice(1)));
						return;
					case 'none':
						return;
				}
			},
			[onFileClick, onExternalLinkClick, scrollToHeading]
		);

		// Bridge our scroll container to the parent's markdownContainerRef so the
		// existing search and scroll-to-boundary hooks keep working without
		// modification.
		const setContainer = useCallback(
			(el: HTMLDivElement | null) => {
				containerRef.current = el;
				if (markdownContainerRef) {
					markdownContainerRef.current = el;
				}
			},
			[markdownContainerRef]
		);

		const proseCss = useMemo(() => generateProseCss(theme), [theme]);

		// Lazy code-block syntax highlighter: observes the scroll container and
		// fires Shiki on each code block as it scrolls into view. Disconnects on
		// unmount so we don't leak the IntersectionObserver or the Shiki bundle.
		useEffect(() => {
			const root = containerRef.current;
			if (!root) return;
			const highlighter = createLazyShikiObserver({
				theme,
				componentName: 'markdownFast/codeHighlighter',
			});
			const mermaid = createMermaidRenderer({ theme });
			highlighter.observe(root);
			mermaid.observe(root);
			// Re-observe after the next paint - new Virtuoso items may have
			// mounted in the layout pass that just finished.
			const rafId = requestAnimationFrame(() => {
				highlighter.observe(root);
				mermaid.observe(root);
			});
			return () => {
				cancelAnimationFrame(rafId);
				highlighter.disconnect();
				mermaid.disconnect();
			};
		}, [theme, blocks]);

		return (
			<div
				ref={setContainer}
				className="file-preview-content"
				style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
				onClick={onClick}
			>
				<style>{proseCss}</style>
				{blocks.length === 0 ? (
					<div
						data-testid="markdown-fast-skeleton"
						style={{ padding: '24px', color: theme.colors.textDim, fontSize: '0.8125rem' }}
					>
						Parsing large markdown…
					</div>
				) : (
					<Virtuoso
						ref={virtuosoRef}
						scrollerRef={(el) => {
							scrollerRef.current = el instanceof HTMLElement ? el : null;
						}}
						data={blocks}
						itemContent={renderBlock}
						components={VIRTUOSO_COMPONENTS}
						style={{ flex: 1, padding: '0 24px' }}
						increaseViewportBy={{ top: VIRTUOSO_OVERSCAN_PX, bottom: VIRTUOSO_OVERSCAN_PX }}
					/>
				)}
			</div>
		);
	}
);

export default MarkdownPreviewFast;

/**
 * useFilterScrollMarkers - scrollbar ticks for a filter field that washes its
 * hits in a markdown document (preview `<mark>`s, or CM6 decorations in edit).
 *
 * A find bar owns a current hit and moves between hits; a filter field does
 * not, so it had no way to show how many hits there are or reach one off
 * screen. This hook gives it the same `<SearchScrollMarkers>` every find bar
 * draws: a tick per hit, and a click on a tick scrolls to that hit (selecting
 * it in the editor) and marks it as the one the user picked.
 *
 * Spread the result into the component, or render nothing when it is null:
 *
 * ```tsx
 * const markers = useFilterScrollMarkers({ query, content, mode, editorRef, previewScrollRef });
 * {markers && <SearchScrollMarkers {...markers} matchColor={...} currentColor={...} />}
 * ```
 */

import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import type { MarkdownEditorHandle } from '../../components/FilePreview/markdownEditor';
import type { SearchScrollMarkersProps } from '../../components/ui/SearchScrollMarkers';
import { searchMatchRanges } from '../../utils/highlightMatches';
import { markScrollFractions, searchMatchMarkSelector } from '../../utils/searchScrollMarkers';

export interface UseFilterScrollMarkersOptions {
	/** The trimmed filter text. Empty means no markers. */
	query: string;
	/** The document the hits are found in. */
	content: string;
	/** Which surface is showing the document. */
	mode: 'edit' | 'preview';
	editorRef: RefObject<MarkdownEditorHandle | null>;
	/** The pane that scrolls the rendered preview. */
	previewScrollRef: RefObject<HTMLElement | null>;
	/** Off while the document is not the thing on screen (a comparison view). */
	enabled?: boolean;
}

export type FilterScrollMarkerProps = Omit<SearchScrollMarkersProps, 'matchColor' | 'currentColor'>;

export function useFilterScrollMarkers({
	query,
	content,
	mode,
	editorRef,
	previewScrollRef,
	enabled = true,
}: UseFilterScrollMarkersOptions): FilterScrollMarkerProps | null {
	const active = enabled && query.length > 0;
	const ranges = useMemo(
		() => (active ? searchMatchRanges(content, query) : []),
		[active, content, query]
	);
	// The hit the user last clicked a tick for. A filter has no current hit of
	// its own, so this is only ever set by a click, and a new query clears it.
	const [pickedIndex, setPickedIndex] = useState(-1);
	useEffect(() => setPickedIndex(-1), [query, mode]);

	// The editor's scroller exists only once CM6 has mounted, after this render.
	const [scroller, setScroller] = useState<HTMLElement | null>(null);
	useEffect(() => {
		if (!active) return;
		setScroller(
			mode === 'edit' ? (editorRef.current?.getScrollEl() ?? null) : previewScrollRef.current
		);
	}, [active, mode, ranges, editorRef, previewScrollRef]);
	const scrollRef = useMemo(() => ({ current: scroller }), [scroller]);

	const measure = useCallback(
		(el: HTMLElement): readonly number[] =>
			mode === 'edit'
				? (editorRef.current?.getScrollFractions(ranges.map((range) => range.from)) ?? [])
				: markScrollFractions(el, el),
		[mode, editorRef, ranges]
	);

	const onSelect = useCallback(
		(index: number) => {
			setPickedIndex(index);
			if (mode === 'edit') {
				const range = ranges[index];
				if (range) editorRef.current?.setSelection(range.from, range.to, true);
				return;
			}
			previewScrollRef.current
				?.querySelector<HTMLElement>(searchMatchMarkSelector(index))
				?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		},
		[mode, ranges, editorRef, previewScrollRef]
	);

	return useMemo(
		() =>
			!active || ranges.length === 0
				? null
				: {
						scrollRef,
						matchCount: ranges.length,
						currentIndex: pickedIndex,
						revision: ranges,
						measure,
						onSelect,
					},
		[active, ranges, scrollRef, pickedIndex, measure, onSelect]
	);
}

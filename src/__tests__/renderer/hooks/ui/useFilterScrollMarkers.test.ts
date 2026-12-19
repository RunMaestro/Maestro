/**
 * Tests for useFilterScrollMarkers - scrollbar ticks for a filter field that
 * washes its hits in a markdown document (Memory viewer, Maestro Prompts).
 */
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useFilterScrollMarkers } from '../../../../renderer/hooks/ui/useFilterScrollMarkers';
import type { MarkdownEditorHandle } from '../../../../renderer/components/FilePreview/markdownEditor';

// Refs and the editor's scroller are stable in a real component. Build them
// once per test, outside the renderHook callback: a fresh ref object or a fresh
// scroller on every render makes the hook's scroller effect set new state each
// render, which loops until the worker runs out of heap.
function makeEditor(): MarkdownEditorHandle {
	const scrollEl = document.createElement('div');
	return {
		getScrollEl: vi.fn(() => scrollEl),
		getScrollFractions: vi.fn((positions: readonly number[]) => positions.map((p) => p / 100)),
		setSelection: vi.fn(),
	} as unknown as MarkdownEditorHandle;
}

describe('useFilterScrollMarkers', () => {
	it('returns null without a query, so nothing is drawn', () => {
		const { result } = renderHook(() =>
			useFilterScrollMarkers({
				query: '',
				content: 'alpha beta',
				mode: 'edit',
				editorRef: { current: makeEditor() },
				previewScrollRef: { current: null },
			})
		);
		expect(result.current).toBeNull();
	});

	it('returns null when disabled (a comparison view shows other text)', () => {
		const { result } = renderHook(() =>
			useFilterScrollMarkers({
				query: 'alpha',
				content: 'alpha beta',
				mode: 'edit',
				editorRef: { current: makeEditor() },
				previewScrollRef: { current: null },
				enabled: false,
			})
		);
		expect(result.current).toBeNull();
	});

	it('counts the hits, places them through the editor, and selects a clicked one', () => {
		const editor = makeEditor();
		const editorRef = { current: editor };
		const previewScrollRef = { current: null };
		const { result } = renderHook(() =>
			useFilterScrollMarkers({
				query: 'alpha',
				content: 'alpha beta alpha',
				mode: 'edit',
				editorRef,
				previewScrollRef,
			})
		);
		const markers = result.current!;
		expect(markers.matchCount).toBe(2);
		expect(markers.currentIndex).toBe(-1);
		expect(markers.measure(document.createElement('div'))).toEqual([0, 0.11]);

		act(() => markers.onSelect(1));
		expect(editor.setSelection).toHaveBeenCalledWith(11, 16, true);
		// A filter has no current hit of its own; the clicked one becomes it.
		expect(result.current!.currentIndex).toBe(1);
	});

	it('scrolls the preview to the clicked mark', () => {
		const pane = document.createElement('div');
		const mark = document.createElement('mark');
		mark.className = 'search-match';
		mark.dataset.matchIndex = '0';
		mark.scrollIntoView = vi.fn();
		pane.appendChild(mark);
		const editorRef = { current: null };
		const previewScrollRef = { current: pane };
		const { result } = renderHook(() =>
			useFilterScrollMarkers({
				query: 'alpha',
				content: 'alpha',
				mode: 'preview',
				editorRef,
				previewScrollRef,
			})
		);
		act(() => result.current!.onSelect(0));
		expect(mark.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
	});
});

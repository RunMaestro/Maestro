/**
 * Tests for useFilterScrollMarkers - scrollbar ticks for a filter field that
 * washes its hits in a markdown document (Memory viewer, Maestro Prompts).
 */
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useFilterScrollMarkers } from '../../../../renderer/hooks/ui/useFilterScrollMarkers';
import type { MarkdownEditorHandle } from '../../../../renderer/components/FilePreview/markdownEditor';

function makeEditor(): MarkdownEditorHandle {
	return {
		getScrollEl: vi.fn(() => document.createElement('div')),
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
		const { result } = renderHook(() =>
			useFilterScrollMarkers({
				query: 'alpha',
				content: 'alpha beta alpha',
				mode: 'edit',
				editorRef: { current: editor },
				previewScrollRef: { current: null },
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
		const { result } = renderHook(() =>
			useFilterScrollMarkers({
				query: 'alpha',
				content: 'alpha',
				mode: 'preview',
				editorRef: { current: null },
				previewScrollRef: { current: pane },
			})
		);
		act(() => result.current!.onSelect(0));
		expect(mark.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
	});
});

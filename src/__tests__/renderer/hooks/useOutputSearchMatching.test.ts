/**
 * Tests for useOutputSearchMatching - DOM text scan + match navigation.
 */

import { describe, it, expect } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { useOutputSearchMatching } from '../../../renderer/hooks/ui/useOutputSearchMatching';

function mountContainer(html: string): HTMLDivElement {
	const el = document.createElement('div');
	el.innerHTML = html;
	document.body.appendChild(el);
	return el;
}

describe('useOutputSearchMatching', () => {
	it('counts plain-text matches in the container and advances with goToNextMatch', async () => {
		const container = mountContainer('<p>alpha beta alpha</p>');
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: 'alpha',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(2);
		});
		expect(result.current.currentMatchIndex).toBe(0);

		act(() => {
			result.current.goToNextMatch();
		});
		expect(result.current.currentMatchIndex).toBe(1);

		act(() => {
			result.current.goToNextMatch();
		});
		expect(result.current.currentMatchIndex).toBe(0);

		unmount();
		container.remove();
	});

	it('reports zero matches and clears when the query is empty', async () => {
		const container = mountContainer('<p>hello world</p>');
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: '   ',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(0);
		});
		expect(result.current.regexError).toBeNull();

		unmount();
		container.remove();
	});

	it('rescans when contentRevision changes after the DOM text updates', async () => {
		const container = mountContainer('<p>alpha</p>');
		const { result, rerender, unmount } = renderHook(
			({ contentRevision }: { contentRevision: number }) => {
				const containerRef = useRef<HTMLElement | null>(container);
				return useOutputSearchMatching({
					containerRef,
					outputSearchOpen: true,
					outputSearchRegex: false,
					debouncedSearchQuery: 'alpha',
					contentRevision,
				});
			},
			{ initialProps: { contentRevision: 1 } }
		);

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(1);
		});

		container.innerHTML = '<p>alpha alpha</p>';
		rerender({ contentRevision: 2 });

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(2);
		});

		unmount();
		container.remove();
	});

	it('sets regexError and reports zero matches for an invalid regex', async () => {
		const container = mountContainer('<p>alpha</p>');
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: true,
				debouncedSearchQuery: '[',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.regexError).toBeTruthy();
		});
		expect(result.current.totalMatches).toBe(0);

		unmount();
		container.remove();
	});

	it('opens the collapsed <details> that hides the current match', async () => {
		const container = mountContainer(
			'<details id="outer"><summary>Orchestrator</summary>' +
				'<details id="inner"><summary>more</summary><p>the proposal</p></details>' +
				'</details>'
		);
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: 'proposal',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(1);
		});
		await waitFor(() => {
			expect((container.querySelector('#outer') as HTMLDetailsElement).open).toBe(true);
		});
		expect((container.querySelector('#inner') as HTMLDetailsElement).open).toBe(true);

		unmount();
		container.remove();
	});

	it('expands every collapsed <details> holding a hit, not only the current one', async () => {
		const container = mountContainer(
			'<details id="a"><summary>one</summary><p>proposal</p></details>' +
				'<details id="b"><summary>two</summary><p>proposal</p></details>' +
				'<details id="c"><summary>three</summary><p>nothing here</p></details>'
		);
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: 'proposal',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(2);
		});
		expect(result.current.currentMatchIndex).toBe(0);
		expect((container.querySelector('#a') as HTMLDetailsElement).open).toBe(true);
		expect((container.querySelector('#b') as HTMLDetailsElement).open).toBe(true);
		expect((container.querySelector('#c') as HTMLDetailsElement).open).toBe(false);

		unmount();
		container.remove();
	});

	it('leaves a <details> closed when the match is in its summary', async () => {
		const container = mountContainer(
			'<details id="d"><summary>proposal</summary><p>body</p></details>'
		);
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: 'proposal',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(1);
		});
		expect((container.querySelector('#d') as HTMLDetailsElement).open).toBe(false);

		unmount();
		container.remove();
	});

	it('selects the match inside the jumped-to row', async () => {
		const container = mountContainer(
			'<div data-log-id="a">alpha</div><div data-log-id="b">alpha</div>'
		);
		const jumpRef = { current: 'b' as string | null };
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: 'alpha',
				contentRevision: 1,
				pendingJumpMatchIdRef: jumpRef,
				jumpIdAttribute: 'data-log-id',
			});
		});

		await waitFor(() => {
			expect(result.current.currentMatchIndex).toBe(1);
		});
		expect(jumpRef.current).toBeNull();

		unmount();
		container.remove();
	});
});

describe('useOutputSearchMatching scrollbar markers', () => {
	it('goToMatch makes any hit current, and the hits report one position each', async () => {
		const container = mountContainer('<p>alpha beta alpha gamma alpha</p>');
		Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 1000 });
		const { result, unmount } = renderHook(() => {
			const containerRef = useRef<HTMLElement | null>(container);
			return useOutputSearchMatching({
				containerRef,
				outputSearchOpen: true,
				outputSearchRegex: false,
				debouncedSearchQuery: 'alpha',
				contentRevision: 1,
			});
		});

		await waitFor(() => {
			expect(result.current.totalMatches).toBe(3);
		});
		const revisionAfterScan = result.current.matchesRevision;
		expect(revisionAfterScan).toBeGreaterThan(0);
		// jsdom has no layout and no Range.getBoundingClientRect: give every range a box.
		const original = Range.prototype.getBoundingClientRect;
		Range.prototype.getBoundingClientRect = () => ({ top: 100, height: 10 }) as DOMRect;
		try {
			expect(result.current.measureMatchPositions(container)).toHaveLength(3);
		} finally {
			Range.prototype.getBoundingClientRect = original;
		}

		act(() => {
			result.current.goToMatch(2);
		});
		expect(result.current.currentMatchIndex).toBe(2);

		// Picking the current hit again is allowed (it re-reveals it) and keeps the index.
		act(() => {
			result.current.goToMatch(2);
		});
		expect(result.current.currentMatchIndex).toBe(2);
		// Navigation moves no hit, so the markers are not re-measured.
		expect(result.current.matchesRevision).toBe(revisionAfterScan);

		unmount();
		container.remove();
	});
});

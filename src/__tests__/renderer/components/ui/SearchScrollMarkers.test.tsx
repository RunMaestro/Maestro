/**
 * Tests for SearchScrollMarkers - find hits drawn as ticks on a scroller's
 * scrollbar. jsdom has no layout, so the scroller's geometry and the ruler's
 * positioned ancestor are stubbed; the placement math itself is covered in
 * utils/searchScrollMarkers.test.ts.
 */

import type { RefObject } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	SearchScrollMarkers,
	type SearchScrollMarkersProps,
} from '../../../../renderer/components/ui/SearchScrollMarkers';

const rect = (top: number, left: number, width: number, height: number) =>
	({ top, left, width, height, right: left + width, bottom: top + height }) as DOMRect;

/** A 400px-tall, 300px-wide scroller with a 10px scrollbar, at (20, 0) in its positioned parent. */
function makeScroller(scrollHeight: number, clientHeight = 400): HTMLElement {
	const el = document.createElement('div');
	Object.defineProperties(el, {
		scrollHeight: { configurable: true, value: scrollHeight },
		clientHeight: { configurable: true, value: clientHeight },
		clientWidth: { configurable: true, value: 290 },
		offsetWidth: { configurable: true, value: 300 },
	});
	el.getBoundingClientRect = () => rect(20, 0, 300, clientHeight);
	parent.appendChild(el);
	return el;
}

let parent: HTMLElement;

beforeEach(() => {
	parent = document.createElement('div');
	parent.getBoundingClientRect = () => rect(0, 0, 300, 500);
	document.body.appendChild(parent);
	// jsdom never resolves offsetParent; the ruler positions against this one.
	vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(parent);
});

afterEach(() => {
	vi.restoreAllMocks();
	parent.remove();
});

function renderMarkers(
	scroller: HTMLElement,
	props: Partial<SearchScrollMarkersProps> = {}
): {
	onSelect: ReturnType<typeof vi.fn>;
	rerender: (next: Partial<SearchScrollMarkersProps>) => void;
} {
	const scrollRef = { current: scroller } as RefObject<HTMLElement | null>;
	const onSelect = vi.fn();
	const base: SearchScrollMarkersProps = {
		scrollRef,
		matchCount: 3,
		currentIndex: 1,
		measure: () => [0, 0.5, 1],
		onSelect,
		matchColor: '#ffcc00',
		currentColor: '#9146ff',
		...props,
	};
	const view = render(<SearchScrollMarkers {...base} />);
	return {
		onSelect,
		rerender: (next) => view.rerender(<SearchScrollMarkers {...base} {...next} />),
	};
}

describe('SearchScrollMarkers', () => {
	it('lays the ruler over the scroller scrollbar', () => {
		renderMarkers(makeScroller(2000));
		const ruler = screen.getByTestId('search-scroll-markers');
		expect(ruler.style.visibility).toBe('visible');
		expect(ruler.style.top).toBe('20px');
		expect(ruler.style.left).toBe('290px');
		expect(ruler.style.width).toBe('10px');
		expect(ruler.style.height).toBe('400px');
	});

	it('draws a tick per hit with a 1-based tooltip, and the current hit on top', () => {
		renderMarkers(makeScroller(2000));
		const ticks = screen.getAllByTestId('search-scroll-marker');
		expect(ticks.map((t) => t.getAttribute('title'))).toEqual([
			'Match 1 of 3',
			'Match 2 of 3',
			'Match 3 of 3',
		]);
		expect(screen.getByTestId('search-scroll-marker-current')).toBeTruthy();
	});

	it('folds hits too close to draw apart into one tick that names the run', () => {
		renderMarkers(makeScroller(2000), { measure: () => [0.5, 0.501, 0.502] });
		const ticks = screen.getAllByTestId('search-scroll-marker');
		expect(ticks).toHaveLength(1);
		expect(ticks[0].getAttribute('title')).toBe('Matches 1-3 of 3');
	});

	it('selects the first hit of a clicked tick, keeping focus in the find field', () => {
		const input = document.createElement('input');
		document.body.appendChild(input);
		input.focus();
		const { onSelect } = renderMarkers(makeScroller(2000));
		const tick = screen.getAllByTestId('search-scroll-marker')[2];
		const notPrevented = fireEvent.mouseDown(tick);
		fireEvent.click(tick);
		expect(notPrevented).toBe(false);
		expect(onSelect).toHaveBeenCalledWith(2);
		expect(document.activeElement).toBe(input);
		input.remove();
	});

	it('draws nothing when the content fits (no scrollbar to mark)', () => {
		renderMarkers(makeScroller(400));
		expect(screen.getByTestId('search-scroll-markers').style.visibility).toBe('hidden');
		expect(screen.queryAllByTestId('search-scroll-marker')).toHaveLength(0);
	});

	it('measures again only when the hits change, not on every render', () => {
		const measure = vi.fn(() => [0.2]);
		const { rerender } = renderMarkers(makeScroller(2000), {
			matchCount: 1,
			currentIndex: 0,
			measure,
			revision: 1,
		});
		const calls = measure.mock.calls.length;
		expect(calls).toBeGreaterThan(0);
		rerender({ matchCount: 1, currentIndex: 0, measure, revision: 1, matchColor: '#000000' });
		expect(measure).toHaveBeenCalledTimes(calls);
		rerender({ matchCount: 1, currentIndex: 0, measure, revision: 2 });
		expect(measure.mock.calls.length).toBeGreaterThan(calls);
	});

	it('takes overflow and width from the caller for a scroller it cannot measure', () => {
		// A browser tab's <webview>: the host box never overflows, the guest does.
		renderMarkers(makeScroller(400), { contentOverflows: true, rulerWidth: 15 });
		const ruler = screen.getByTestId('search-scroll-markers');
		expect(ruler.style.visibility).toBe('visible');
		expect(ruler.style.width).toBe('15px');
		expect(screen.getAllByTestId('search-scroll-marker')).toHaveLength(3);
	});

	it('is hidden from assistive tech (it repeats the find bar counter)', () => {
		renderMarkers(makeScroller(2000));
		expect(screen.getByTestId('search-scroll-markers').getAttribute('aria-hidden')).toBe('true');
	});
});

import { act, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useScrollMeasure } from '../../../../renderer/hooks/ui/useScrollMeasure';

function Harness({
	element,
	measure,
}: {
	element: HTMLElement;
	measure: (element: HTMLElement) => void;
}): JSX.Element {
	const ref = useRef<HTMLElement | null>(element);
	useScrollMeasure(ref, measure);
	return <div data-testid="host" />;
}

const scrollers: HTMLElement[] = [];

function makeScroller(childCount = 0): HTMLDivElement {
	const element = document.createElement('div');
	for (let i = 0; i < childCount; i++) element.appendChild(document.createElement('span'));
	document.body.appendChild(element);
	scrollers.push(element);
	return element;
}

/**
 * A ResizeObserver that records what it was asked to watch and reports only
 * when the test says so. The shared setup's mock reports on a timer, which
 * cannot show WHICH elements a hook observes.
 */
function stubResizeObserver(): { observed: Set<Element>; report: () => void } {
	const observed = new Set<Element>();
	let callback: ResizeObserverCallback | null = null;
	class RecordingResizeObserver {
		constructor(next: ResizeObserverCallback) {
			callback = next;
		}
		observe(target: Element): void {
			observed.add(target);
		}
		unobserve(target: Element): void {
			observed.delete(target);
		}
		disconnect(): void {
			observed.clear();
		}
	}
	vi.stubGlobal('ResizeObserver', RecordingResizeObserver);
	return {
		observed,
		report: () => act(() => callback?.([], {} as ResizeObserver)),
	};
}

describe('useScrollMeasure', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		scrollers.splice(0).forEach((scroller) => scroller.remove());
	});

	it('measures the element once it is mounted', () => {
		stubResizeObserver();
		const element = makeScroller();
		const measure = vi.fn();

		render(<Harness element={element} measure={measure} />);

		expect(measure).toHaveBeenCalledWith(element);
	});

	it('coalesces a burst of scroll events into one measurement per frame', () => {
		// A measurement reads `scrollWidth`/`clientWidth`, so one per event forces a
		// synchronous layout for every event in a flick.
		stubResizeObserver();
		const element = makeScroller();
		const measure = vi.fn();
		render(<Harness element={element} measure={measure} />);
		measure.mockClear();

		const frames: FrameRequestCallback[] = [];
		vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		for (let i = 0; i < 10; i++) element.dispatchEvent(new Event('scroll'));

		expect(frames).toHaveLength(1);
		expect(measure).not.toHaveBeenCalled();

		act(() => frames.splice(0).forEach((callback) => callback(0)));
		expect(measure).toHaveBeenCalledTimes(1);

		// The frame has run, so the next scroll schedules a new one.
		element.dispatchEvent(new Event('scroll'));
		expect(frames).toHaveLength(1);
	});

	it('measures again when the container or one of its children is resized', () => {
		// A renamed tab changes `scrollWidth` without a scroll or a resize of the
		// strip itself, so the children have to be watched too.
		const { observed, report } = stubResizeObserver();
		const element = makeScroller(2);
		const measure = vi.fn();
		render(<Harness element={element} measure={measure} />);

		expect(observed).toEqual(new Set([element, ...Array.from(element.children)]));

		measure.mockClear();
		report();
		expect(measure).toHaveBeenCalledTimes(1);
	});

	it('starts watching a child that arrives later', async () => {
		const { observed } = stubResizeObserver();
		const element = makeScroller(1);
		render(<Harness element={element} measure={vi.fn()} />);

		const late = document.createElement('span');
		element.appendChild(late);

		await waitFor(() => expect(observed.has(late)).toBe(true));
	});

	it('calls the newest measure, so a caller can pass an inline closure', () => {
		stubResizeObserver();
		const element = makeScroller();
		const first = vi.fn();
		const second = vi.fn();
		const { rerender } = render(<Harness element={element} measure={first} />);
		rerender(<Harness element={element} measure={second} />);
		first.mockClear();

		const frames: FrameRequestCallback[] = [];
		vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		element.dispatchEvent(new Event('scroll'));
		act(() => frames.splice(0).forEach((callback) => callback(0)));

		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledWith(element);
	});

	it('stops watching when it unmounts', () => {
		const { observed } = stubResizeObserver();
		const element = makeScroller(2);
		const { unmount } = render(<Harness element={element} measure={vi.fn()} />);
		expect(observed.size).toBe(3);

		unmount();

		expect(observed.size).toBe(0);
	});
});

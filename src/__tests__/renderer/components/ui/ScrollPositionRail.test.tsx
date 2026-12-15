import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	computeScrollRail,
	ScrollPositionRail,
} from '../../../../renderer/components/ui/ScrollPositionRail';

describe('computeScrollRail', () => {
	it('draws nothing when the content fits', () => {
		expect(computeScrollRail({ scroll: 0, viewport: 900, content: 900 })).toBeNull();
		expect(computeScrollRail({ scroll: 0, viewport: 900, content: 600 })).toBeNull();
	});

	it('ignores a sub-pixel overflow, which is layout rounding and not hidden content', () => {
		expect(computeScrollRail({ scroll: 0, viewport: 900, content: 900.4 })).toBeNull();
	});

	it('sizes the rail to the visible share of the content', () => {
		// Half of the content shows, so the rail is half of the track.
		expect(computeScrollRail({ scroll: 0, viewport: 900, content: 1800 })).toEqual({
			start: 0,
			size: 450,
			end: 450,
		});
	});

	it('moves the rail with the scroll position and parks it on the far edge at the end', () => {
		expect(computeScrollRail({ scroll: 450, viewport: 900, content: 1800 })).toEqual({
			start: 225,
			size: 450,
			end: 225,
		});
		expect(computeScrollRail({ scroll: 900, viewport: 900, content: 1800 })).toEqual({
			start: 450,
			size: 450,
			end: 0,
		});
	});

	it('keeps the rail between the pinned controls, where items can actually be seen', () => {
		// 100px pinned on each side leaves an 800px track over 1600px of content.
		const axis = { viewport: 1000, content: 1800, insetStart: 100, insetEnd: 100 };

		expect(computeScrollRail({ ...axis, scroll: 0 })).toEqual({ start: 100, size: 400, end: 500 });
		expect(computeScrollRail({ ...axis, scroll: 800 })).toEqual({
			start: 500,
			size: 400,
			end: 100,
		});
	});

	it('never shrinks the rail below a visible length, however long the strip is', () => {
		const rail = computeScrollRail({ scroll: 0, viewport: 900, content: 900_000 });

		expect(rail?.size).toBe(24);
	});

	it('clamps a scroll offset outside the scrollable range', () => {
		const axis = { viewport: 900, content: 1800 };

		expect(computeScrollRail({ ...axis, scroll: -50 })?.start).toBe(0);
		expect(computeScrollRail({ ...axis, scroll: 5000 })?.end).toBe(0);
	});

	it('draws nothing when pinned controls leave no track', () => {
		expect(
			computeScrollRail({ scroll: 0, viewport: 100, content: 900, insetStart: 60, insetEnd: 40 })
		).toBeNull();
	});

	it('draws nothing for a container that has not been measured', () => {
		expect(computeScrollRail({ scroll: NaN, viewport: NaN, content: NaN })).toBeNull();
	});
});

const strips: HTMLElement[] = [];

/**
 * jsdom has no layout engine: `scrollWidth`/`clientWidth` read 0 and its
 * `scrollLeft` setter is inert on an attached element. Back them with plain
 * fields so the assertions describe the rail, not jsdom's scroll model.
 */
function makeStrip(metrics: { clientWidth: number; scrollWidth: number }): HTMLDivElement {
	const element = document.createElement('div');
	let scrollLeft = 0;
	Object.defineProperty(element, 'clientWidth', { value: metrics.clientWidth, configurable: true });
	Object.defineProperty(element, 'scrollWidth', { value: metrics.scrollWidth, configurable: true });
	Object.defineProperty(element, 'scrollLeft', {
		configurable: true,
		get: () => scrollLeft,
		set: (next: number) => {
			scrollLeft = next;
		},
	});
	document.body.appendChild(element);
	strips.push(element);
	return element;
}

/** A pinned control of a known width (the shared setup reports 1000 for every element). */
function makePinned(width: number): HTMLDivElement {
	const element = document.createElement('div');
	Object.defineProperty(element, 'offsetWidth', { value: width, configurable: true });
	return element;
}

/** Hold animation frames until the test runs them, so a scroll's measurement is deterministic. */
function captureFrames(): () => void {
	const frames: FrameRequestCallback[] = [];
	vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
		frames.push(callback);
		return frames.length;
	});
	return () => act(() => frames.splice(0).forEach((callback) => callback(0)));
}

/** Let the shared ResizeObserver mock deliver its deferred first report. */
async function settleObservers(): Promise<void> {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

function scrollTo(strip: HTMLDivElement, left: number): void {
	strip.scrollLeft = left;
	strip.dispatchEvent(new Event('scroll'));
}

const getRail = (container: HTMLElement) =>
	container.querySelector<HTMLElement>('[data-scroll-rail]');

describe('ScrollPositionRail', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		strips.splice(0).forEach((strip) => strip.remove());
	});

	it('draws the rail across the visible share of an overflowing strip', async () => {
		const strip = makeStrip({ clientWidth: 1000, scrollWidth: 1800 });
		const { container } = render(
			<ScrollPositionRail
				scrollRef={{ current: strip }}
				insetStartRef={{ current: makePinned(100) }}
				insetEndRef={{ current: makePinned(100) }}
				color="#9146ff"
			/>
		);
		await settleObservers();

		const rail = getRail(container);
		expect(rail).toHaveAttribute('data-scroll-rail', 'shown');
		expect(rail).toHaveStyle({ width: '400px', transform: 'translateX(-500px)' });
	});

	it('follows the strip as it scrolls', async () => {
		const strip = makeStrip({ clientWidth: 1000, scrollWidth: 1800 });
		const { container } = render(
			<ScrollPositionRail
				scrollRef={{ current: strip }}
				insetStartRef={{ current: makePinned(100) }}
				insetEndRef={{ current: makePinned(100) }}
				color="#9146ff"
			/>
		);
		await settleObservers();
		const runFrames = captureFrames();

		scrollTo(strip, 800);
		runFrames();

		// Scrolled to the end: the rail rests against the trailing pinned control.
		expect(getRail(container)).toHaveStyle({ transform: 'translateX(-100px)' });
	});

	it('renders no rail for a strip that fits', async () => {
		const strip = makeStrip({ clientWidth: 1000, scrollWidth: 1000 });
		const { container } = render(
			<ScrollPositionRail scrollRef={{ current: strip }} color="#9146ff" />
		);
		await settleObservers();

		expect(getRail(container)).toBeNull();
	});

	it('fades the rail out in place once the strip stops overflowing', async () => {
		const strip = makeStrip({ clientWidth: 1000, scrollWidth: 2000 });
		const { container } = render(
			<ScrollPositionRail scrollRef={{ current: strip }} color="#9146ff" />
		);
		await settleObservers();
		expect(getRail(container)).toHaveStyle({ width: '500px' });
		const runFrames = captureFrames();

		// A tab closed and the rest now fit.
		Object.defineProperty(strip, 'scrollWidth', { value: 1000, configurable: true });
		scrollTo(strip, 0);
		runFrames();

		const rail = getRail(container);
		expect(rail).toHaveAttribute('data-scroll-rail', 'hidden');
		// The last geometry is kept, so the rail fades where it stood.
		expect(rail).toHaveStyle({ width: '500px', opacity: '0' });
	});

	it('stays out of the way of pointers and assistive tech', () => {
		const strip = makeStrip({ clientWidth: 1000, scrollWidth: 2000 });
		const { container } = render(
			<ScrollPositionRail scrollRef={{ current: strip }} color="#9146ff" className="-ml-0.5" />
		);

		const anchor = container.querySelector('[data-scroll-rail-anchor]');
		expect(anchor).toHaveAttribute('aria-hidden', 'true');
		expect(anchor).toHaveClass('pointer-events-none', '-ml-0.5');
	});
});

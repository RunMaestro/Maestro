/**
 * useScrollMeasure - re-measure a scroll container every time its geometry can
 * have changed.
 *
 * Anything that draws from a scroller's `scrollLeft` / `scrollWidth` /
 * `clientWidth` (an edge fade, an arrow button, a position rail) goes stale from
 * three directions, and a bare scroll listener only covers the first:
 *
 * - **It scrolled.** Coalesced to one measurement per frame. A scroll event
 *   fires far faster than the screen repaints, and a measurement reads
 *   `scrollWidth`/`clientWidth`, so measuring per event forces a synchronous
 *   layout for every event in a flick - work the user pays for as stutter.
 * - **Its box was resized.** The window, a side panel, or a modal changed width.
 * - **Its content changed size.** A child was added, removed, or grew (a tab
 *   opened, closed, or was renamed). `scrollWidth` moves and no event of the
 *   scroller's own says so, so the direct children are observed too.
 *
 * `measure` may be an inline closure; the newest one is always the one called.
 * Returns the element once it is mounted, for callers that also need to attach
 * listeners to it.
 *
 * ```tsx
 * const ref = useRef<HTMLDivElement>(null);
 * const [overflows, setOverflows] = useState(false);
 * useScrollMeasure(ref, (el) => setOverflows(el.scrollWidth > el.clientWidth));
 * ```
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useEventListener } from '../utils/useEventListener';
import { useStableCallback } from '../utils/useStableCallback';

export function useScrollMeasure(
	ref: RefObject<HTMLElement | null>,
	measure: (element: HTMLElement) => void,
	/** Re-resolve the ref and re-measure when this changes. */
	resetKey?: unknown
): HTMLElement | null {
	// `useEventListener` takes the element itself, not a ref, and a ref filling in
	// does not re-render. Mirroring it into state gives the listeners a real
	// target on the render after mount, instead of subscribing to null forever.
	const [element, setElement] = useState<HTMLElement | null>(null);
	useEffect(() => {
		setElement(ref.current);
	}, [ref, resetKey]);

	const runMeasure = useStableCallback(measure);

	const measureFrameRef = useRef<number | null>(null);
	const scheduleMeasure = useCallback(() => {
		if (!element || measureFrameRef.current !== null) return;
		measureFrameRef.current = requestAnimationFrame(() => {
			measureFrameRef.current = null;
			runMeasure(element);
		});
	}, [element, runMeasure]);

	useEffect(
		() => () => {
			if (measureFrameRef.current !== null) cancelAnimationFrame(measureFrameRef.current);
		},
		[]
	);

	useEventListener('scroll', scheduleMeasure, { target: element, passive: true });

	useEffect(() => {
		if (!element) return;
		runMeasure(element);

		// jsdom has no layout engine and no ResizeObserver by default; skip the
		// observers rather than throwing so component tests render without a polyfill.
		if (typeof ResizeObserver === 'undefined') return;

		// An observer reports after layout and before paint, so measuring inside
		// its callback costs no extra layout and lands in the same frame.
		const sizes = new ResizeObserver(() => runMeasure(element));
		const observeBoxes = () => {
			sizes.disconnect();
			sizes.observe(element);
			for (const child of Array.from(element.children)) sizes.observe(child);
		};
		observeBoxes();

		// A child that arrives later is not observed until it is asked for, and
		// observing it also reports it once, which is the re-measure its arrival needs.
		const children =
			typeof MutationObserver === 'undefined' ? null : new MutationObserver(observeBoxes);
		children?.observe(element, { childList: true });

		return () => {
			sizes.disconnect();
			children?.disconnect();
		};
	}, [element, runMeasure, resetKey]);

	return element;
}

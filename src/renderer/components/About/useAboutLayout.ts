import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { ABOUT_COMPACT_LAYOUT, planAboutLayout, type AboutLayout } from './aboutLayout';

interface AboutLayoutControl {
	layout: AboutLayout;
	/** The user's own open or close of the timeline; it wins over the fitted answer until About closes. */
	toggleTimeline: () => void;
}

/**
 * Fits About Maestro's layout to its window: measures the scrolling body and the
 * stack under the hall, and asks `planAboutLayout` what the spare height buys.
 *
 * A measurement is only good with the layout it was taken under, so both are
 * read together, straight from the DOM, after a commit and when either element
 * resizes; the size is never held in state on its own. Nothing whose height the
 * plan changes may animate, or a measurement would catch it half way.
 */
export function useAboutLayout(
	bodyRef: RefObject<HTMLElement | null>,
	stackRef: RefObject<HTMLElement | null>,
	timelineHeight: number
): AboutLayoutControl {
	const [fitted, setFitted] = useState<AboutLayout>(ABOUT_COMPACT_LAYOUT);
	const [timelineChoice, setTimelineChoice] = useState<boolean | null>(null);

	const timelineOpen = timelineChoice ?? fitted.timelineOpen;
	const layout = useMemo<AboutLayout>(
		() => ({ medallion: fitted.medallion, timelineOpen }),
		[fitted.medallion, timelineOpen]
	);

	// The layout the DOM shows right now, for a resize that lands between renders.
	const shown = useRef(layout);

	const refit = useCallback(() => {
		const body = bodyRef.current;
		const stack = stackRef.current;
		if (!body || !stack) return;
		const next = planAboutLayout({
			bodyHeight: body.clientHeight,
			stackHeight: stack.offsetHeight,
			current: shown.current,
			timelineHeight,
		});
		setFitted((prev) =>
			prev.medallion === next.medallion && prev.timelineOpen === next.timelineOpen ? prev : next
		);
	}, [bodyRef, stackRef, timelineHeight]);

	useLayoutEffect(() => {
		shown.current = layout;
		refit();
	}, [layout, refit]);

	useEffect(() => {
		const body = bodyRef.current;
		const stack = stackRef.current;
		// jsdom has no ResizeObserver; the compact layout stands there.
		if (!body || !stack || typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(refit);
		observer.observe(body);
		observer.observe(stack);
		return () => observer.disconnect();
	}, [bodyRef, stackRef, refit]);

	const toggleTimeline = useCallback(() => setTimelineChoice(!timelineOpen), [timelineOpen]);

	return { layout, toggleTimeline };
}

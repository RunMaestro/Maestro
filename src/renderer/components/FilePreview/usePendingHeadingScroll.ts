/**
 * usePendingHeadingScroll - land a freshly opened document on the heading its
 * link named (`[[Note#Heading]]`, `Note.md#heading`, `open-file --heading`).
 *
 * The request arrives with the file, before there is anything to scroll to: the
 * Fast and Giant tiers load lazily and a large document parses on a later tick.
 * So this retries until the heading exists, then holds the view on it while
 * images and fonts above it settle. It stops the moment the user takes over.
 */

import { useEffect, useRef, type RefObject } from 'react';
import { useStableCallback } from '../../hooks/utils/useStableCallback';

/** How long to wait for the heading to render. Past this it is not in the document. */
export const HEADING_LAND_TIMEOUT_MS = 5000;

/** How long to hold the heading in place while late content above it changes height. */
export const HEADING_SETTLE_MS = 2000;

const USER_INPUT_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

export interface PendingHeadingScrollOptions {
	/** Slug to land on. Undefined means nothing is pending. */
	heading: string | undefined;
	path: string | undefined;
	/** False for a file with no headings to scroll to; the request is dropped. */
	isMarkdown: boolean;
	/** Scroll the active view to the slug. Returns false while it cannot. */
	scrollToHeading: (slug: string) => boolean;
	/** Pane that receives the user's input. */
	paneRef: RefObject<HTMLElement>;
	/** Rendered document, watched for late height changes. */
	documentRef: RefObject<HTMLElement>;
	/** The request is spent: clear it, or it fires again on the next mount. */
	onConsumed?: () => void;
}

export function usePendingHeadingScroll({
	heading,
	path,
	isMarkdown,
	scrollToHeading,
	paneRef,
	documentRef,
	onConsumed,
}: PendingHeadingScrollOptions): void {
	const scroll = useStableCallback(scrollToHeading);
	const consume = useStableCallback(() => onConsumed?.());
	// Stops the jump in progress. Held in a ref, not returned as the effect's
	// cleanup: landing clears `heading`, and the settling must outlive that.
	const stopRef = useRef<(() => void) | null>(null);

	// A jump belongs to one document. One that has not landed yet stays pending,
	// so the file still opens at its heading when the user comes back to it.
	useEffect(
		() => () => {
			stopRef.current?.();
			stopRef.current = null;
		},
		[path]
	);

	useEffect(() => {
		if (!heading || !path) return;
		stopRef.current?.();
		stopRef.current = null;
		if (!isMarkdown) {
			consume();
			return;
		}

		const pane = paneRef.current;
		let landed = false;
		let stopped = false;
		let frame = 0;
		let timer = 0;
		let observer: ResizeObserver | undefined;

		const stop = () => {
			stopped = true;
			cancelAnimationFrame(frame);
			window.clearTimeout(timer);
			observer?.disconnect();
			for (const type of USER_INPUT_EVENTS) pane?.removeEventListener(type, giveUp);
		};
		const giveUp = () => {
			stop();
			if (!landed) consume();
		};
		const attempt = () => {
			if (stopped) return;
			if (!scroll(heading)) {
				frame = requestAnimationFrame(attempt);
				return;
			}
			landed = true;
			window.clearTimeout(timer);
			timer = window.setTimeout(stop, HEADING_SETTLE_MS);
			if (documentRef.current && typeof ResizeObserver !== 'undefined') {
				observer = new ResizeObserver(() => scroll(heading));
				observer.observe(documentRef.current);
			}
			consume();
		};

		stopRef.current = stop;
		for (const type of USER_INPUT_EVENTS) {
			pane?.addEventListener(type, giveUp, { passive: true });
		}
		timer = window.setTimeout(giveUp, HEADING_LAND_TIMEOUT_MS);
		attempt();
	}, [heading, path, isMarkdown, scroll, consume, paneRef, documentRef]);
}

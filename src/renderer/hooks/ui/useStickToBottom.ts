/**
 * useStickToBottom - keep a scrolling box pinned to its newest content.
 *
 * For a box whose content GROWS while the user watches it (streaming command
 * output, a live log tail). It follows the tail as long as the user is at the
 * bottom, and stops the moment they scroll up to read something - then resumes
 * on its own when they scroll back down.
 *
 * That "stops the moment they scroll up" half is the whole point. A box that
 * unconditionally jumps to the bottom on every chunk makes reading earlier
 * output impossible: the user scrolls up, the next chunk yanks them back, and
 * the box feels like it is fighting them.
 *
 * ## Why pinning is derived, not remembered
 *
 * Whether we are pinned is recomputed from the element's own geometry on every
 * scroll event, rather than tracked as "did the user or did we cause this". A
 * remembered flag needs to tell a programmatic scroll from a user scroll, which
 * means a guard flag, which means a race whenever a scroll event does not
 * arrive (scrolling to where you already are fires nothing). Geometry has no
 * such ambiguity: after we scroll to the bottom we ARE at the bottom, so the
 * event our own scroll produces recomputes to exactly the state we set.
 *
 * ## Usage
 *
 * ```tsx
 * const stickRef = useStickToBottom(text);
 * return <div ref={stickRef} className="overflow-auto">{text}</div>;
 * ```
 *
 * Pass whatever value changes when the content changes as `contentKey`. It is
 * the signal to re-pin, so it must change on every append.
 *
 * A box that shows a "jump to the latest" pill once the reader scrolls up uses
 * `useStickToBottomState` instead, which adds whether the box is at the
 * bottom, what arrived below the reader, and a `scrollToBottom` action.
 *
 * Distinct from `useScrollIntoView`, which brings ONE element into view inside
 * a list (keyboard navigation of a dropdown), and from the transcript's own
 * MutationObserver auto-scroll in `TerminalOutput`, which owns the whole
 * conversation pane. This hook is for a single self-contained scrolling box.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useEventListener } from '../utils/useEventListener';

/**
 * How close to the bottom still counts as "at the bottom", in pixels.
 *
 * Matches the transcript's own threshold in `TerminalOutput`, so a user who is
 * a few pixels off the bottom gets the same follow-the-output behavior in the
 * card as they do in the conversation around it. Sub-pixel layout rounding also
 * means an exact equality test would drop the pin at rest on some zoom levels.
 */
const BOTTOM_THRESHOLD_PX = 50;

/** Nothing arrived below the reader. */
const NO_UNREAD = { hasNewContent: false, newItemCount: 0 } as const;

export interface StickToBottomOptions {
	/** Set false to leave scrolling entirely to the user. */
	enabled?: boolean;
	/**
	 * How many items (messages, entries) the box holds. Optional: only a box
	 * that wants a "N new" count needs it. Items added while the reader is
	 * scrolled up are counted in `newItemCount`.
	 */
	itemCount?: number;
}

export interface StickToBottomState<T extends HTMLElement> {
	/** The callback ref to put on the scrolling element. */
	ref: (node: T | null) => void;
	/** Whether the box is following its newest content (at, or near, the bottom). */
	isAtBottom: boolean;
	/** Whether anything grew below the reader since they scrolled up. */
	hasNewContent: boolean;
	/** Items added below the reader since they scrolled up (see `itemCount`). */
	newItemCount: number;
	/** Jump to the newest content and follow it again (a "jump to bottom" pill or shortcut). */
	scrollToBottom: () => void;
}

/**
 * The full form of `useStickToBottom`: the follow behavior plus what a "jump
 * to the latest" indicator needs to draw itself. Use it when the box shows a
 * pill once the reader scrolls up (Quick Chat's conversation); use the plain
 * hook when the box only follows its tail (a shell command's output card).
 *
 * @param contentKey - changes whenever the content grows; triggers a re-pin
 */
export function useStickToBottomState<T extends HTMLElement>(
	contentKey: unknown,
	{ enabled = true, itemCount = 0 }: StickToBottomOptions = {}
): StickToBottomState<T> {
	// State, not a ref: `useEventListener` needs to re-subscribe when the
	// element arrives, and a ref assignment does not re-render. The element is
	// null until the box mounts, which the hook below already treats as "skip".
	const [element, setElement] = useState<T | null>(null);

	// The follow decision lives in a ref so the layout effect reads it without a
	// render in between; `isAtBottom` mirrors it for the UI. Setting the same
	// value again is a no-op render, so the scroll handler only re-renders when
	// the reader crosses the threshold.
	const pinnedRef = useRef(true);
	const [isAtBottom, setIsAtBottom] = useState(true);
	const [unread, setUnread] = useState<{ hasNewContent: boolean; newItemCount: number }>(NO_UNREAD);
	const seenContentKeyRef = useRef(contentKey);
	const seenItemCountRef = useRef(itemCount);

	const setPinned = useCallback((pinned: boolean) => {
		pinnedRef.current = pinned;
		setIsAtBottom(pinned);
		if (pinned) setUnread(NO_UNREAD);
	}, []);

	const measurePinned = useCallback((node: T): boolean => {
		return node.scrollHeight - node.scrollTop - node.clientHeight <= BOTTOM_THRESHOLD_PX;
	}, []);

	// A box that mounts (again) starts at its newest content: a conversation
	// hidden behind a picker comes back at the latest reply, not at the top.
	const ref = useCallback(
		(node: T | null) => {
			if (node) setPinned(true);
			setElement(node);
		},
		[setPinned]
	);

	useEventListener(
		'scroll',
		() => {
			if (element) setPinned(measurePinned(element));
		},
		{ target: element, enabled }
	);

	// Layout effect, not a passive one: the scroll has to land in the same frame
	// the new content does, or the box paints once at the old position and the
	// output visibly jumps afterwards.
	useLayoutEffect(() => {
		const grewBy = itemCount - seenItemCountRef.current;
		const changed = contentKey !== seenContentKeyRef.current;
		seenContentKeyRef.current = contentKey;
		seenItemCountRef.current = itemCount;
		if (!enabled || !element) return;
		if (pinnedRef.current) {
			element.scrollTop = element.scrollHeight;
			return;
		}
		// Content that shrank to fit fires no scroll event: re-measure, and a
		// reader who is now at the bottom follows again. Measuring only ever
		// re-pins here; an append that pushes the bottom away stays unpinned.
		if (measurePinned(element)) {
			setPinned(true);
			element.scrollTop = element.scrollHeight;
			return;
		}
		if (changed || grewBy > 0) {
			setUnread((prev) => ({
				hasNewContent: true,
				newItemCount: prev.newItemCount + Math.max(0, grewBy),
			}));
		}
	}, [element, contentKey, itemCount, enabled, measurePinned, setPinned]);

	const scrollToBottom = useCallback(() => {
		if (!element) return;
		element.scrollTop = element.scrollHeight;
		setPinned(true);
	}, [element, setPinned]);

	return { ref, isAtBottom, ...unread, scrollToBottom };
}

/**
 * @param contentKey - changes whenever the content grows; triggers a re-pin
 * @param enabled    - set false to leave scrolling entirely to the user
 * @returns a callback ref to put on the scrolling element
 */
export function useStickToBottom<T extends HTMLElement>(
	contentKey: unknown,
	enabled: boolean = true
): (node: T | null) => void {
	return useStickToBottomState<T>(contentKey, { enabled }).ref;
}

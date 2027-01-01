/** Within this time and distance, a press continues the last click (the macOS and Windows defaults). */
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 5;
/** Double selects a word, triple a paragraph. More clicks keep the paragraph. */
const MAX_CLICKS = 3;

type Press = Pick<PointerEvent, 'button' | 'clientX' | 'clientY' | 'timeStamp'>;

/**
 * Counts the clicks of a page that gets pointer events relayed to it. The browser does not:
 * `detail` is always 0 on a pointer event. Timed by the presses themselves, so a slow link to
 * the page does not turn a double-click into two single ones.
 */
export function createClickCounter() {
	let last: Press | null = null;
	let count = 1;
	return {
		/** A button went down: the number of this click. */
		press: ({ button, clientX, clientY, timeStamp }: Press): number => {
			const continues =
				last !== null &&
				button === last.button &&
				timeStamp - last.timeStamp <= MULTI_CLICK_MS &&
				Math.hypot(clientX - last.clientX, clientY - last.clientY) <= MULTI_CLICK_PX;
			count = continues ? Math.min(MAX_CLICKS, count + 1) : 1;
			last = { button, clientX, clientY, timeStamp };
			return count;
		},
		/** The click in progress, for the release that ends it. */
		current: (): number => count,
	};
}

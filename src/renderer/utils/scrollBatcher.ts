/**
 * Scroll steps sent one at a time, with the steps that arrive meanwhile added up.
 *
 * A trackpad or a finger reports a move many times a second. Where each step is a
 * round trip (a page streamed from the host), one request per step falls behind
 * the finger and fills the queue that clicks and frames share. Here one step is in
 * flight, and what came in since goes out as a single step when it settles, so the
 * page moves the full distance however slow the link is.
 */
export interface ScrollBatcher<Point> {
	/** Scroll by `dx`, `dy` at `at`. Steps that wait together go to the newest point. */
	push: (at: Point, dx: number, dy: number) => void;
	/** Send what is waiting now. Call it before other input, which must act on the scrolled page. */
	flush: () => void;
}

/** `send` reports its own failures: a step that fails is dropped, and the next one is still sent. */
export function createScrollBatcher<Point>(
	send: (at: Point, dx: number, dy: number) => Promise<unknown>
): ScrollBatcher<Point> {
	let waiting: { at: Point; dx: number; dy: number } | null = null;
	let inFlight = 0;

	const flush = () => {
		if (!waiting) return;
		const { at, dx, dy } = waiting;
		waiting = null;
		inFlight += 1;
		const settle = () => {
			inFlight -= 1;
			if (inFlight === 0) flush();
		};
		send(at, dx, dy).then(settle, settle);
	};

	return {
		push: (at, dx, dy) => {
			waiting = { at, dx: (waiting?.dx ?? 0) + dx, dy: (waiting?.dy ?? 0) + dy };
			if (inFlight === 0) flush();
		},
		flush,
	};
}

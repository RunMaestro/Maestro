/**
 * Tests for shared/autoRunReviewQueue.ts: the queue of finished Auto Runs the
 * programme modal steps through.
 *
 * Pinned: N runs that finish together each keep a review, in finish order; a
 * duplicate completion queues once; the counter reads "Auto Run i of N"; Prev
 * and Next stop at both ends; Dismiss shows the next run (the previous one at
 * the end) and Dismiss all empties the queue; a run that finishes while the
 * queue is open grows the counter without moving the review on screen. With
 * several agents, the review steps, counts and dismisses inside the agent of
 * the run on screen.
 */

import { describe, expect, it } from 'vitest';
import {
	EMPTY_REVIEW_QUEUE,
	MAX_QUEUED_REVIEWS,
	agentReviews,
	canStepReview,
	closeReviewQueue,
	currentReview,
	dismissAllReviews,
	dismissReview,
	enqueueReview,
	focusReview,
	reviewCounterText,
	reviewPosition,
	stepReview,
	type AutoRunReview,
	type AutoRunReviewQueue,
} from '../../shared/autoRunReviewQueue';

/** A run of `agent-1` unless `extra` names another agent. */
const run = (entryId: string, finishedAt: number, extra: Partial<AutoRunReview> = {}) => ({
	entryId,
	sessionId: 'agent-1',
	finishedAt,
	...extra,
});
const onAgent = (sessionId: string) => ({ sessionId });

function queueOf(...reviews: AutoRunReview[]): AutoRunReviewQueue {
	return reviews.reduce<AutoRunReviewQueue>(
		(queue, review) => enqueueReview(queue, review),
		EMPTY_REVIEW_QUEUE
	);
}

const ids = (queue: AutoRunReviewQueue) => queue.reviews.map((review) => review.entryId);

describe('N runs finishing together', () => {
	it('keeps one review per run, ordered by finish time whatever order they were reported in', () => {
		const queue = queueOf(
			run('c', 300),
			run('a', 100),
			run('e', 500),
			run('b', 200),
			run('d', 400)
		);
		expect(ids(queue)).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(queue.reviews).toHaveLength(5);
	});

	it('puts runs that finished at the same moment in the order they were reported', () => {
		expect(ids(queueOf(run('x', 100), run('y', 100), run('z', 100)))).toEqual(['x', 'y', 'z']);
	});

	it('makes the first run current, and the counter reads "Auto Run i of N"', () => {
		const queue = queueOf(run('a', 100), run('b', 200), run('c', 300));
		expect(currentReview(queue)?.entryId).toBe('a');
		expect(reviewPosition(queue)).toEqual({ position: 1, total: 3 });
		expect(reviewCounterText(queue)).toBe('Auto Run 1 of 3');
		expect(reviewCounterText(EMPTY_REVIEW_QUEUE)).toBeNull();
		expect(reviewPosition(EMPTY_REVIEW_QUEUE)).toBeNull();
	});

	it('queues the same completion once, and hands back the same queue', () => {
		const queue = queueOf(run('a', 100), run('b', 200));
		const again = enqueueReview(queue, run('a', 999));
		expect(again).toBe(queue);
		expect(ids(again)).toEqual(['a', 'b']);
		expect(again.reviews[0].finishedAt).toBe(100);
	});
});

describe('a run finishing while the queue is open', () => {
	it('grows the counter and leaves the review on screen where it is', () => {
		let queue = queueOf(run('a', 100), run('b', 200), run('c', 300));
		queue = stepReview(queue, 'next');
		expect(reviewCounterText(queue)).toBe('Auto Run 2 of 3');

		queue = enqueueReview(queue, run('d', 400));
		expect(currentReview(queue)?.entryId).toBe('b');
		expect(reviewCounterText(queue)).toBe('Auto Run 2 of 4');

		// A late report of an earlier finish lands before the review on screen:
		// the position moves, the review does not.
		queue = enqueueReview(queue, run('early', 50));
		expect(currentReview(queue)?.entryId).toBe('b');
		expect(reviewCounterText(queue)).toBe('Auto Run 3 of 5');
	});
});

describe('Prev and Next', () => {
	it('step one run at a time and stop at both ends', () => {
		let queue = queueOf(run('a', 100), run('b', 200), run('c', 300));
		expect(canStepReview(queue, 'prev')).toBe(false);
		expect(canStepReview(queue, 'next')).toBe(true);
		expect(stepReview(queue, 'prev')).toBe(queue);

		queue = stepReview(stepReview(queue, 'next'), 'next');
		expect(currentReview(queue)?.entryId).toBe('c');
		expect(canStepReview(queue, 'next')).toBe(false);
		expect(stepReview(queue, 'next')).toBe(queue);

		queue = stepReview(queue, 'prev');
		expect(currentReview(queue)?.entryId).toBe('b');
		expect(reviewCounterText(queue)).toBe('Auto Run 2 of 3');
	});

	it('cannot step a queue of one, or an empty one', () => {
		const one = queueOf(run('a', 100));
		expect(canStepReview(one, 'next')).toBe(false);
		expect(canStepReview(one, 'prev')).toBe(false);
		expect(canStepReview(EMPTY_REVIEW_QUEUE, 'next')).toBe(false);
	});
});

describe('Dismiss and Dismiss all', () => {
	it('dismissing the review on screen shows the next run', () => {
		let queue = queueOf(run('a', 100), run('b', 200), run('c', 300));
		queue = stepReview(queue, 'next');
		queue = dismissReview(queue, 'b');
		expect(ids(queue)).toEqual(['a', 'c']);
		expect(currentReview(queue)?.entryId).toBe('c');
		expect(reviewCounterText(queue)).toBe('Auto Run 2 of 2');
	});

	it('dismissing the last run shows the one before it, and the only run empties the queue', () => {
		let queue = queueOf(run('a', 100), run('b', 200));
		queue = stepReview(queue, 'next');
		queue = dismissReview(queue, 'b');
		expect(currentReview(queue)?.entryId).toBe('a');
		queue = dismissReview(queue, 'a');
		expect(queue.reviews).toEqual([]);
		expect(queue.currentId).toBeNull();
	});

	it('dismissing a run off screen leaves the review on screen alone', () => {
		let queue = queueOf(run('a', 100), run('b', 200), run('c', 300));
		queue = stepReview(queue, 'next');
		queue = dismissReview(queue, 'c');
		expect(currentReview(queue)?.entryId).toBe('b');
		expect(reviewCounterText(queue)).toBe('Auto Run 2 of 2');
	});

	it('dismissing a run that is not queued changes nothing', () => {
		const queue = queueOf(run('a', 100));
		expect(dismissReview(queue, 'nope')).toBe(queue);
	});

	it('Dismiss all empties the queue', () => {
		const queue = dismissAllReviews(queueOf(run('a', 100), run('b', 200), run('c', 300)));
		expect(queue.reviews).toEqual([]);
		expect(currentReview(queue)).toBeNull();
		expect(dismissAllReviews(queue)).toBe(queue);
	});
});

describe('opening the queue on a run', () => {
	it('moves to a queued run without reordering or duplicating it', () => {
		const queue = focusReview(queueOf(run('a', 100), run('b', 200), run('c', 300)), run('c', 300));
		expect(ids(queue)).toEqual(['a', 'b', 'c']);
		expect(reviewCounterText(queue)).toBe('Auto Run 3 of 3');
	});

	it('adds a run its completion never queued (an older History row), in finish order', () => {
		const queue = focusReview(
			queueOf(run('b', 200), run('c', 300)),
			run('old', 10, { transient: true })
		);
		expect(ids(queue)).toEqual(['old', 'b', 'c']);
		expect(reviewCounterText(queue)).toBe('Auto Run 1 of 3');
	});

	it('closing clears the agent on screen and any run opened only to look at, and keeps the rest', () => {
		let queue = focusReview(
			queueOf(run('b', 200), run('c', 300, onAgent('agent-2'))),
			run('old', 10, { ...onAgent('agent-2'), transient: true })
		);
		queue = focusReview(queue, run('older', 5, { transient: true }));
		queue = closeReviewQueue(queue);
		expect(ids(queue)).toEqual(['c']);
		expect(currentReview(queue)?.entryId).toBe('c');
		expect(closeReviewQueue(EMPTY_REVIEW_QUEUE)).toBe(EMPTY_REVIEW_QUEUE);
	});

	it('a completion reported for a run opened on request keeps it in the queue', () => {
		let queue = focusReview(EMPTY_REVIEW_QUEUE, run('a', 100, { transient: true }));
		queue = enqueueReview(queue, run('a', 100));
		expect(queue.reviews[0].transient).toBe(false);
		// Opening it on request again does not make it transient.
		expect(focusReview(queue, run('a', 100, { transient: true })).reviews[0].transient).toBe(false);
	});
});

describe('one agent at a time', () => {
	// a1, b1, a2, b2, a3 in finish order: agents A and B interleaved.
	const mixed = () =>
		queueOf(
			run('a1', 100, onAgent('A')),
			run('b1', 200, onAgent('B')),
			run('a2', 300, onAgent('A')),
			run('b2', 400, onAgent('B')),
			run('a3', 500, onAgent('A'))
		);

	it("lists one agent's runs in finish order", () => {
		expect(agentReviews(mixed(), 'A').map((review) => review.entryId)).toEqual(['a1', 'a2', 'a3']);
		expect(agentReviews(mixed(), 'nobody')).toEqual([]);
	});

	it('counts and steps only through the runs of the agent on screen', () => {
		let queue = mixed();
		expect(currentReview(queue)?.entryId).toBe('a1');
		expect(reviewCounterText(queue)).toBe('Auto Run 1 of 3');
		queue = stepReview(queue, 'next');
		expect(currentReview(queue)?.entryId).toBe('a2');
		queue = stepReview(queue, 'next');
		expect(currentReview(queue)?.entryId).toBe('a3');
		expect(canStepReview(queue, 'next')).toBe(false);

		queue = focusReview(queue, run('b2', 400, onAgent('B')));
		expect(reviewCounterText(queue)).toBe('Auto Run 2 of 2');
		expect(canStepReview(queue, 'next')).toBe(false);
		queue = stepReview(queue, 'prev');
		expect(currentReview(queue)?.entryId).toBe('b1');
		expect(canStepReview(queue, 'prev')).toBe(false);
	});

	it("dismissing the run on screen shows the same agent's next run, never another agent's", () => {
		let queue = stepReview(mixed(), 'next'); // a2
		queue = dismissReview(queue, 'a2');
		expect(currentReview(queue)?.entryId).toBe('a3');
		queue = dismissReview(queue, 'a3');
		expect(currentReview(queue)?.entryId).toBe('a1');
		// A's last run: another agent's run becomes current (the review closes then).
		queue = dismissReview(queue, 'a1');
		expect(currentReview(queue)?.sessionId).toBe('B');
		expect(agentReviews(queue, 'A')).toEqual([]);
	});

	it("Dismiss all for one agent keeps the other agents' runs", () => {
		const queue = dismissAllReviews(mixed(), { sessionId: 'A' });
		expect(ids(queue)).toEqual(['b1', 'b2']);
		expect(currentReview(queue)?.entryId).toBe('b1');

		const offScreen = dismissAllReviews(mixed(), { sessionId: 'B' });
		expect(ids(offScreen)).toEqual(['a1', 'a2', 'a3']);
		expect(currentReview(offScreen)?.entryId).toBe('a1');

		const none = mixed();
		expect(dismissAllReviews(none, { sessionId: 'nobody' })).toBe(none);
	});
});

describe('the cap', () => {
	it('drops the oldest runs past the cap, never the one on screen', () => {
		let queue: AutoRunReviewQueue = EMPTY_REVIEW_QUEUE;
		for (let i = 0; i < MAX_QUEUED_REVIEWS + 5; i++) {
			queue = enqueueReview(queue, run(`r${i}`, i));
		}
		expect(queue.reviews).toHaveLength(MAX_QUEUED_REVIEWS);
		// r0 is on screen (the first run queued), so r1..r5 went instead.
		expect(currentReview(queue)?.entryId).toBe('r0');
		expect(ids(queue).slice(0, 2)).toEqual(['r0', 'r6']);
	});
});

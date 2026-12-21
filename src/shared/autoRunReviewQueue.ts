/**
 * The queue of finished Auto Runs waiting for their review (the programme).
 *
 * When several runs finish around the same time, each one keeps its own
 * review: the user steps through them ("Auto Run 2 of 5", Prev / Next), and
 * dismisses one or all. Nothing here replaces or drops a review on its own,
 * except the oldest ones past `MAX_QUEUED_REVIEWS`.
 *
 * Pure and immutable: every function returns a new queue, or the SAME queue
 * when nothing changed, so a store can skip a render on a no-op. The renderer
 * keeps the queue in `autoRunReviewStore`; the CLI reads it over the bridge
 * (`maestro-cli autorun programme --queue`).
 *
 * The current review is held by id, never by index, so a run that finishes
 * while the user reads another one joins the queue without moving the view.
 */

/** One finished run in the queue, keyed by its final History entry. */
export interface AutoRunReview {
	/** The run's final History entry (`AutoRunProgramme.entryId`). */
	entryId: string;
	/** Agent that ran it. */
	sessionId?: string;
	/** When the run finished, epoch ms. The queue is in this order. */
	finishedAt: number;
	/**
	 * Opened on request (a History row, the palette) rather than queued by its
	 * completion: it leaves the queue when the review closes, so an old run the
	 * user looked at once does not wait in the queue afterwards.
	 */
	transient?: boolean;
}

export interface AutoRunReviewQueue<T extends AutoRunReview = AutoRunReview> {
	/** Oldest finish first. */
	readonly reviews: readonly T[];
	/** The review on screen. `null` only when the queue is empty. */
	readonly currentId: string | null;
}

export type ReviewStep = 'next' | 'prev';

/** Past this many, the oldest review that is not on screen is dropped. */
export const MAX_QUEUED_REVIEWS = 50;

export const EMPTY_REVIEW_QUEUE: AutoRunReviewQueue<never> = Object.freeze({
	reviews: Object.freeze([]) as readonly never[],
	currentId: null,
});

function indexOfReview(queue: AutoRunReviewQueue, entryId: string | null): number {
	if (!entryId) return -1;
	return queue.reviews.findIndex((review) => review.entryId === entryId);
}

/** Drop the oldest reviews past the cap, never the one on screen. */
function capReviews<T extends AutoRunReview>(reviews: T[], currentId: string | null): T[] {
	let excess = reviews.length - MAX_QUEUED_REVIEWS;
	if (excess <= 0) return reviews;
	return reviews.filter((review) => {
		if (excess > 0 && review.entryId !== currentId) {
			excess--;
			return false;
		}
		return true;
	});
}

/**
 * Add a finished run. A run already queued (the same completion reported
 * twice) keeps its place; the only change is that a completion makes a
 * transient review stay. The run is placed by `finishedAt`, after any run that
 * finished at the same moment. The review on screen stays on screen; an empty
 * queue makes the new run current.
 */
export function enqueueReview<T extends AutoRunReview>(
	queue: AutoRunReviewQueue<T>,
	review: T
): AutoRunReviewQueue<T> {
	const existing = indexOfReview(queue, review.entryId);
	if (existing !== -1) {
		const held = queue.reviews[existing];
		if (!held.transient || review.transient) return queue;
		const reviews = [...queue.reviews];
		reviews[existing] = { ...held, transient: false };
		return { reviews, currentId: queue.currentId };
	}
	const reviews = [...queue.reviews];
	let at = reviews.length;
	while (at > 0 && reviews[at - 1].finishedAt > review.finishedAt) at--;
	reviews.splice(at, 0, review);
	const currentId = queue.currentId ?? review.entryId;
	return { reviews: capReviews(reviews, currentId), currentId };
}

/** Open the queue on one run: added when it is not queued yet, and made current. */
export function focusReview<T extends AutoRunReview>(
	queue: AutoRunReviewQueue<T>,
	review: T
): AutoRunReviewQueue<T> {
	const added = enqueueReview(queue, review);
	if (added.currentId === review.entryId) return added;
	return { reviews: capReviews([...added.reviews], review.entryId), currentId: review.entryId };
}

/**
 * Dismiss one run. When it was on screen, the run after it takes its place, or
 * the one before it when it was the last.
 */
export function dismissReview<T extends AutoRunReview>(
	queue: AutoRunReviewQueue<T>,
	entryId: string
): AutoRunReviewQueue<T> {
	const index = indexOfReview(queue, entryId);
	if (index === -1) return queue;
	const reviews = queue.reviews.filter((_, i) => i !== index);
	if (queue.currentId !== entryId) return { reviews, currentId: queue.currentId };
	const next = reviews[Math.min(index, reviews.length - 1)];
	return { reviews, currentId: next?.entryId ?? null };
}

/**
 * The review closed (Escape, the close button): every queued completion stays
 * for later, and the transient reviews leave.
 */
export function closeReviewQueue<T extends AutoRunReview>(
	queue: AutoRunReviewQueue<T>
): AutoRunReviewQueue<T> {
	let next = queue;
	for (const review of queue.reviews) {
		if (review.transient) next = dismissReview(next, review.entryId);
	}
	return next;
}

/** Dismiss every run. */
export function dismissAllReviews<T extends AutoRunReview>(
	queue: AutoRunReviewQueue<T>
): AutoRunReviewQueue<T> {
	return queue.reviews.length === 0 ? queue : (EMPTY_REVIEW_QUEUE as AutoRunReviewQueue<T>);
}

/** Whether Prev / Next has a run to go to. The ends do not wrap. */
export function canStepReview(queue: AutoRunReviewQueue, step: ReviewStep): boolean {
	const index = indexOfReview(queue, queue.currentId);
	if (index === -1) return false;
	return step === 'next' ? index < queue.reviews.length - 1 : index > 0;
}

/** Move to the next or previous run; at either end, nothing changes. */
export function stepReview<T extends AutoRunReview>(
	queue: AutoRunReviewQueue<T>,
	step: ReviewStep
): AutoRunReviewQueue<T> {
	if (!canStepReview(queue, step)) return queue;
	const index = indexOfReview(queue, queue.currentId);
	const target = queue.reviews[index + (step === 'next' ? 1 : -1)];
	return { reviews: queue.reviews, currentId: target.entryId };
}

/** The review on screen, or `null` when the queue is empty. */
export function currentReview<T extends AutoRunReview>(queue: AutoRunReviewQueue<T>): T | null {
	const index = indexOfReview(queue, queue.currentId);
	return index === -1 ? null : queue.reviews[index];
}

/** Where the current review sits: 1-based `position` of `total`. */
export function reviewPosition(
	queue: AutoRunReviewQueue
): { position: number; total: number } | null {
	const index = indexOfReview(queue, queue.currentId);
	return index === -1 ? null : { position: index + 1, total: queue.reviews.length };
}

/** "Auto Run 2 of 5", or `null` when the queue is empty. */
export function reviewCounterText(queue: AutoRunReviewQueue): string | null {
	const at = reviewPosition(queue);
	return at ? `Auto Run ${at.position} of ${at.total}` : null;
}

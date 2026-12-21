/**
 * autoRunReviewStore - the finished Auto Runs waiting for their programme.
 *
 * Holds the review queue (`src/shared/autoRunReviewQueue.ts`, which owns every
 * rule: order, dedupe, stepping, dismissal) and the programmes already built
 * for it. The programme modal is a VIEW over this store: the modal store only
 * says whether it is open, so closing it never throws a queued review away.
 *
 * Every write goes through `src/renderer/services/autoRunProgramme.ts`, which
 * also opens and closes the modal; nothing else should call these actions.
 *
 * `autoOpenPending` says a run finished since the modal last opened, so it
 * should open by itself once the user is not typing or dictating
 * (`useAutoRunReviewAutoOpen()` waits for that moment).
 * The queue lives as long as the window: after a reload, each run's History
 * entry still has its View programme button.
 */

import { create } from 'zustand';
import type { AutoRunProgramme } from '../../shared/autoRunProgramme';
import {
	EMPTY_REVIEW_QUEUE,
	closeReviewQueue,
	dismissAllReviews,
	dismissReview,
	enqueueReview,
	focusReview,
	stepReview,
	type AutoRunReview,
	type AutoRunReviewQueue,
	type ReviewStep,
} from '../../shared/autoRunReviewQueue';

interface AutoRunReviewState {
	queue: AutoRunReviewQueue;
	/** Programmes already built, by entry id. Only queued runs keep one. */
	programmes: Record<string, AutoRunProgramme>;
	/** A run finished since the modal last opened: open it when the user is free. */
	autoOpenPending: boolean;
}

interface AutoRunReviewActions {
	enqueue: (review: AutoRunReview) => void;
	focus: (review: AutoRunReview, programme: AutoRunProgramme) => void;
	cacheProgramme: (programme: AutoRunProgramme) => void;
	step: (step: ReviewStep) => void;
	dismiss: (entryId: string) => void;
	dismissAll: () => void;
	close: () => void;
	setAutoOpenPending: (pending: boolean) => void;
}

export type AutoRunReviewStore = AutoRunReviewState & AutoRunReviewActions;

/** Keep only the programmes of runs still queued. */
function withQueue(
	state: AutoRunReviewState,
	queue: AutoRunReviewQueue,
	programmes: Record<string, AutoRunProgramme> = state.programmes
): Partial<AutoRunReviewState> | AutoRunReviewState {
	if (queue === state.queue && programmes === state.programmes) return state;
	const kept: Record<string, AutoRunProgramme> = {};
	for (const review of queue.reviews) {
		const programme = programmes[review.entryId];
		if (programme) kept[review.entryId] = programme;
	}
	return { queue, programmes: kept };
}

export const useAutoRunReviewStore = create<AutoRunReviewStore>()((set) => ({
	queue: EMPTY_REVIEW_QUEUE,
	programmes: {},
	autoOpenPending: false,

	enqueue: (review) => set((state) => withQueue(state, enqueueReview(state.queue, review))),

	focus: (review, programme) =>
		set((state) =>
			withQueue(state, focusReview(state.queue, review), {
				...state.programmes,
				[review.entryId]: programme,
			})
		),

	cacheProgramme: (programme) =>
		set((state) => {
			const queued = state.queue.reviews.some((review) => review.entryId === programme.entryId);
			if (!queued || state.programmes[programme.entryId] === programme) return state;
			return { programmes: { ...state.programmes, [programme.entryId]: programme } };
		}),

	step: (step) => set((state) => withQueue(state, stepReview(state.queue, step))),

	dismiss: (entryId) => set((state) => withQueue(state, dismissReview(state.queue, entryId))),

	dismissAll: () => set((state) => withQueue(state, dismissAllReviews(state.queue))),

	close: () => set((state) => withQueue(state, closeReviewQueue(state.queue))),

	setAutoOpenPending: (pending) =>
		set((state) => (state.autoOpenPending === pending ? state : { autoOpenPending: pending })),
}));

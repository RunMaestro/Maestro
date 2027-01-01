/**
 * autoRunReviewStore - the finished Auto Runs waiting for their programme.
 *
 * Holds the review queue (`src/shared/autoRunReviewQueue.ts`, which owns every
 * rule: order, dedupe, stepping, dismissal) and the programmes already built
 * for it. The programme modal is a VIEW over this store: the modal store only
 * says whether it is open. Closing it drops the runs of the agent it showed and
 * no other agent's.
 *
 * Every write goes through `src/renderer/services/autoRunProgramme.ts`, which
 * also opens and closes the modal; nothing else should call these actions.
 *
 * `pendingAutoOpen` names the agents with a run that finished since their
 * review last showed, and the first such run. Each opens by itself once that
 * agent is the active one and the user is not typing or dictating
 * (`useAutoRunReviewAutoOpen()` waits for that moment); until then the agent's
 * Left Bar row carries the unread dot.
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
	/**
	 * Agent id to the first of its runs that finished since its review last
	 * showed: open it when the user is on that agent and free.
	 */
	pendingAutoOpen: Readonly<Record<string, string>>;
}

interface AutoRunReviewActions {
	enqueue: (review: AutoRunReview) => void;
	/** Make a run current, adding it when it is not queued; `programme` caches its sheet when known. */
	focus: (review: AutoRunReview, programme?: AutoRunProgramme) => void;
	cacheProgramme: (programme: AutoRunProgramme) => void;
	step: (step: ReviewStep) => void;
	dismiss: (entryId: string) => void;
	dismissAll: (scope?: { sessionId: string | undefined }) => void;
	/** The review closed: the agent on screen is done, the other agents' runs stay. */
	close: () => void;
	/** Mark an agent's run to open by itself; an agent already waiting keeps its first run. */
	markPending: (sessionId: string, entryId: string) => void;
	/** The agent's review showed (or it has nothing left to show): stop waiting. */
	clearPending: (sessionId: string) => void;
	/** No review opens by itself any more (the setting went off): no agent waits. */
	clearAllPending: () => void;
}

export type AutoRunReviewStore = AutoRunReviewState & AutoRunReviewActions;

/** Keep only the programmes of runs still queued, and the waiting agents that still have one. */
function withQueue(
	state: AutoRunReviewState,
	queue: AutoRunReviewQueue,
	programmes: Record<string, AutoRunProgramme> = state.programmes
): Partial<AutoRunReviewState> | AutoRunReviewState {
	if (queue === state.queue && programmes === state.programmes) return state;
	const kept: Record<string, AutoRunProgramme> = {};
	const agents = new Set<string>();
	for (const review of queue.reviews) {
		const programme = programmes[review.entryId];
		if (programme) kept[review.entryId] = programme;
		if (review.sessionId) agents.add(review.sessionId);
	}
	const waiting = Object.keys(state.pendingAutoOpen);
	if (waiting.every((sessionId) => agents.has(sessionId))) return { queue, programmes: kept };
	const pendingAutoOpen: Record<string, string> = {};
	for (const sessionId of waiting) {
		if (agents.has(sessionId)) pendingAutoOpen[sessionId] = state.pendingAutoOpen[sessionId];
	}
	return { queue, programmes: kept, pendingAutoOpen };
}

export const useAutoRunReviewStore = create<AutoRunReviewStore>()((set) => ({
	queue: EMPTY_REVIEW_QUEUE,
	programmes: {},
	pendingAutoOpen: {},

	enqueue: (review) => set((state) => withQueue(state, enqueueReview(state.queue, review))),

	focus: (review, programme) =>
		set((state) =>
			withQueue(
				state,
				focusReview(state.queue, review),
				programme ? { ...state.programmes, [review.entryId]: programme } : state.programmes
			)
		),

	cacheProgramme: (programme) =>
		set((state) => {
			const queued = state.queue.reviews.some((review) => review.entryId === programme.entryId);
			if (!queued || state.programmes[programme.entryId] === programme) return state;
			return { programmes: { ...state.programmes, [programme.entryId]: programme } };
		}),

	step: (step) => set((state) => withQueue(state, stepReview(state.queue, step))),

	dismiss: (entryId) => set((state) => withQueue(state, dismissReview(state.queue, entryId))),

	dismissAll: (scope) => set((state) => withQueue(state, dismissAllReviews(state.queue, scope))),

	close: () => set((state) => withQueue(state, closeReviewQueue(state.queue))),

	markPending: (sessionId, entryId) =>
		set((state) => {
			if (state.pendingAutoOpen[sessionId]) return state;
			if (!state.queue.reviews.some((review) => review.entryId === entryId)) return state;
			return { pendingAutoOpen: { ...state.pendingAutoOpen, [sessionId]: entryId } };
		}),

	clearPending: (sessionId) =>
		set((state) => {
			if (!(sessionId in state.pendingAutoOpen)) return state;
			const { [sessionId]: _cleared, ...rest } = state.pendingAutoOpen;
			return { pendingAutoOpen: rest };
		}),

	clearAllPending: () =>
		set((state) =>
			Object.keys(state.pendingAutoOpen).length === 0 ? state : { pendingAutoOpen: {} }
		),
}));

/** Whether an agent has a finished run waiting to open by itself (the Left Bar row's dot). */
export const selectReviewWaiting =
	(sessionId: string) =>
	(state: AutoRunReviewStore): boolean =>
		sessionId in state.pendingAutoOpen;

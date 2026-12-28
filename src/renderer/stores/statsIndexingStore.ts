/**
 * Renderer mirror of the main-process stats indexing state, plus how it is
 * being presented.
 *
 * The state is written ONLY from main (`stats:indexingUpdate`, and the one
 * `getIndexingState` read the host performs on mount, since a window can open
 * mid-scan). What the renderer owns is the presentation: every scan starts as
 * the corner card, a click on the card (or the command palette) expands it to
 * the modal, "Continue in background" shrinks it back, and the card can be
 * hidden for the rest of that scan.
 *
 * A scan never opens as the modal on its own. It starts without the user
 * asking (an app launch, a dashboard open), it runs in the background
 * whatever is on screen, and it blocks nothing, so taking the window over
 * for it only costs the user their place.
 */

import { create } from 'zustand';
import {
	EMPTY_STATS_INDEXING_STATE,
	summarizeStatsIndexing,
	type StatsIndexingState,
} from '../../shared/statsIndexing';

export type StatsIndexingPresentation = 'modal' | 'card' | 'hidden';

interface StatsIndexingStore {
	state: StatsIndexingState;
	presentation: StatsIndexingPresentation;
	applyState: (state: StatsIndexingState) => void;
	/** Modal -> corner card. The scan keeps running either way. */
	sendToBackground: () => void;
	/** Card -> nothing on screen, until the next scan starts. */
	hideCard: () => void;
	/** Card (or hidden) -> modal. */
	bringToFront: () => void;
}

const isScanVisible = (state: StatsIndexingState) => summarizeStatsIndexing(state, 0) !== null;

export const useStatsIndexingStore = create<StatsIndexingStore>()((set) => ({
	state: EMPTY_STATS_INDEXING_STATE,
	presentation: 'card',
	applyState: (next) =>
		set((s) => {
			const startedNow = !isScanVisible(s.state) && isScanVisible(next);
			return startedNow ? { state: next, presentation: 'card' } : { state: next };
		}),
	sendToBackground: () => set({ presentation: 'card' }),
	hideCard: () => set({ presentation: 'hidden' }),
	bringToFront: () => set({ presentation: 'modal' }),
}));

/** Whether a scan large enough to report is running. */
export function selectStatsIndexingActive(s: { state: StatsIndexingState }): boolean {
	return isScanVisible(s.state);
}

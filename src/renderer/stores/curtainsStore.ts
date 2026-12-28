/**
 * This window's view of the Curtains.
 *
 * The closed/open flag lives in the main process (src/main/curtains.ts); this
 * store turns each change into the phase this window draws. `idle` mounts
 * nothing and loads no art. `closing` and `closed` cover the window and take
 * the keyboard; `opening` lets both go at once, so the app is usable while the
 * cloth is still lifting.
 */

import { create } from 'zustand';

export type CurtainsPhase = 'idle' | 'closing' | 'closed' | 'opening';

interface CurtainsStoreState {
	phase: CurtainsPhase;
	/**
	 * A raise that arrived mid-close: the close plays backwards from where the
	 * cloth is, instead of snapping shut and then opening.
	 */
	retreating: boolean;
	/**
	 * Follow the main process. `instant` puts the curtains straight into place
	 * with no travel: a window that opens or reloads while they are down.
	 */
	applyClosed: (closed: boolean, options?: { instant?: boolean }) => void;
	/** The travel for `phase` finished. A stale call (the phase moved on) does nothing. */
	settle: (phase: CurtainsPhase) => void;
}

export const useCurtainsStore = create<CurtainsStoreState>()((set, get) => ({
	phase: 'idle',
	retreating: false,
	applyClosed: (closed, options) => {
		const { phase } = get();
		if (closed) {
			if (phase === 'closing' || phase === 'closed') return;
			set({ phase: options?.instant ? 'closed' : 'closing', retreating: false });
			return;
		}
		if (phase === 'closing') set({ phase: 'opening', retreating: true });
		else if (phase === 'closed') set({ phase: 'opening', retreating: false });
	},
	settle: (expected) => {
		const { phase } = get();
		if (phase !== expected) return;
		if (phase === 'closing') set({ phase: 'closed' });
		else if (phase === 'opening') set({ phase: 'idle', retreating: false });
	},
}));

/** True while the curtains cover the window and own the keyboard. */
export function isCurtainsDownPhase(phase: CurtainsPhase): boolean {
	return phase === 'closing' || phase === 'closed';
}

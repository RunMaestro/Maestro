/**
 * This window's view of the agent modals.
 *
 * The records live in the main process (src/main/agent-modals/controller.ts).
 * This store holds the ones this window may show and which one is on screen.
 * One is shown at a time. A modal the user set aside stays mounted, hidden, so
 * a half-filled form is still there when they come back to it.
 */

import { create } from 'zustand';
import type { AgentModalRecord } from '../../shared/agentModal';

interface AgentModalStoreState {
	/** Open modals this window owns, oldest first. */
	modals: AgentModalRecord[];
	/** The one on screen. */
	activeId: string | null;
	/** Modals shown at least once in this window: these are mounted. */
	shownIds: string[];
	/** Modals whose waiting notice the user dismissed. It does not come back. */
	noticeDismissedIds: string[];
	/** Take a new list. Whatever is gone from it leaves the screen. */
	setModals: (modals: AgentModalRecord[]) => void;
	show: (id: string) => void;
	/** Show one that was just reopened. It may not be in this window's list yet. */
	reveal: (modal: AgentModalRecord) => void;
	/** Take the modal off the screen and keep it open. */
	setAside: () => void;
	/** The user dismissed the notice for a modal that waits. */
	dismissNotice: (id: string) => void;
}

export const useAgentModalStore = create<AgentModalStoreState>()((set, get) => ({
	modals: [],
	activeId: null,
	shownIds: [],
	noticeDismissedIds: [],
	setModals: (modals) =>
		set(({ activeId, shownIds, noticeDismissedIds }) => {
			const isOpen = (id: string) => modals.some((modal) => modal.id === id);
			return {
				modals,
				activeId: activeId !== null && isOpen(activeId) ? activeId : null,
				shownIds: shownIds.filter(isOpen),
				noticeDismissedIds: noticeDismissedIds.filter(isOpen),
			};
		}),
	show: (id) =>
		set(({ modals, shownIds }) =>
			modals.some((modal) => modal.id === id)
				? { activeId: id, shownIds: shownIds.includes(id) ? shownIds : [...shownIds, id] }
				: {}
		),
	reveal: (modal) => {
		const { modals, show } = get();
		if (!modals.some(({ id }) => id === modal.id)) set({ modals: [...modals, modal] });
		show(modal.id);
	},
	setAside: () => set({ activeId: null }),
	dismissNotice: (id) =>
		set(({ modals, noticeDismissedIds }) =>
			// One that just ended must not silence a later modal with the same id.
			modals.some((modal) => modal.id === id)
				? { noticeDismissedIds: [...noticeDismissedIds, id] }
				: {}
		),
}));

/** Modals that are open but not on screen. */
export function selectWaitingAgentModals({
	modals,
	activeId,
}: Pick<AgentModalStoreState, 'modals' | 'activeId'>): AgentModalRecord[] {
	return modals.filter((modal) => modal.id !== activeId);
}

/** Waiting modals to announce: the user has neither seen them nor dismissed their notice. */
export function selectUnseenAgentModals({
	modals,
	shownIds,
	noticeDismissedIds,
}: Pick<AgentModalStoreState, 'modals' | 'shownIds' | 'noticeDismissedIds'>): AgentModalRecord[] {
	return modals.filter(({ id }) => !shownIds.includes(id) && !noticeDismissedIds.includes(id));
}

/**
 * The modal that should come up by itself now: the oldest one never shown,
 * unless it was opened with `--background`. One the user set aside waits for them.
 */
export function selectNextAgentModal({
	modals,
	activeId,
	shownIds,
}: Pick<AgentModalStoreState, 'modals' | 'activeId' | 'shownIds'>): AgentModalRecord | undefined {
	if (activeId !== null) return undefined;
	return modals.find((modal) => !modal.background && !shownIds.includes(modal.id));
}

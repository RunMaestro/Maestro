import { create } from 'zustand';

interface ArchiveUndoState {
	/** The thread archived last, offered back for a few seconds. */
	thread: { id: string; name: string } | null;
	offer: (thread: { id: string; name: string }) => void;
	clear: () => void;
}

export const useArchiveUndoStore = create<ArchiveUndoState>()((set) => ({
	thread: null,
	offer: (thread) => set({ thread }),
	clear: () => set({ thread: null }),
}));

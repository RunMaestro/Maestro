/**
 * Threads whose own worktree is being made. Until the move is done or has failed,
 * nothing may start in the folder they are leaving. Never saved: a move ends with the app.
 */

import { create } from 'zustand';

interface ThreadMoveState {
	moving: ReadonlySet<string>;
	setMoving: (sessionId: string, moving: boolean) => void;
}

export const useThreadMoveStore = create<ThreadMoveState>((set) => ({
	moving: new Set(),
	setMoving: (sessionId, on) =>
		set((state) => {
			const moving = new Set(state.moving);
			if (on) moving.add(sessionId);
			else moving.delete(sessionId);
			return { moving };
		}),
}));

export const isThreadMoving = (sessionId: string): boolean =>
	useThreadMoveStore.getState().moving.has(sessionId);

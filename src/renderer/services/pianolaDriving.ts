/**
 * What Pianola covers right now, for code outside its workspace: whoever announces a
 * finished turn, and the agent menus. Kept apart from the workspace, so that asking
 * costs nothing while Pianola is off.
 */

import { useSyncExternalStore } from 'react';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { notifyToast } from '../stores/notificationStore';
import type { Session } from '../types';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';

export interface PianolaReach {
	/** Pianola is switched on and its state is known. */
	on: boolean;
	/** Agents it keeps going. */
	driven: ReadonlySet<string>;
	/** Agents Pianola is actively watching (not paused) so its Needs You inbox owns their prompts. */
	watched?: ReadonlySet<string>;
	/** Agents it covers, while it covers all of Maestro. Null when it does not. */
	covered: ReadonlySet<string> | null;
	/** Agents the person left out one by one. */
	leftOut: ReadonlySet<string>;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

export const NO_REACH: PianolaReach = {
	on: false,
	driven: EMPTY_IDS,
	watched: EMPTY_IDS,
	covered: null,
	leftOut: EMPTY_IDS,
};

let reach = NO_REACH;
const listeners = new Set<() => void>();

export function notePianolaReach(next: PianolaReach): void {
	reach = next;
	for (const listener of listeners) listener();
}

const subscribeReach = (listener: () => void): (() => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

const getWatchedSnapshot = (): ReadonlySet<string> => reach.watched ?? EMPTY_IDS;

/** Reactive set of agent/thread IDs currently owned by an active (non-paused) Pianola watch. */
export const usePianolaWatchedIds = (): ReadonlySet<string> =>
	useSyncExternalStore(subscribeReach, getWatchedSnapshot, getWatchedSnapshot);

/** True when an active Pianola watch covers this agent or its worktree parent. */
export const isWatchedByPianola = (
	session: Pick<Session, 'id' | 'parentSessionId' | 'isPianola'>
): boolean =>
	!session.isPianola && (reach.watched?.has(session.parentSessionId ?? session.id) ?? false);

/** For such an agent a finished turn is not news: Pianola says so once the work is done. */
export const isDrivenByPianola = (agentId: string): boolean => reach.driven.has(agentId);

function report(change: Promise<unknown>, done: string): void {
	change.then(
		() => notifyCenterFlash({ message: done, color: 'theme' }),
		(error: unknown) =>
			notifyToast({ type: 'error', title: 'Pianola', message: ipcErrorMessage(error) })
	);
}

/** Switch one agent on or off, as its settings do. */
async function switchAgent(agent: Session, on: boolean): Promise<void> {
	// Not a static import: it leads to the workspace, which imports this file while it loads.
	const { switchAgentPianola } = await import('./pianolaAgentSwitch');
	await switchAgentPianola(agent, on);
}

/** The entry an agent's menu offers, or null when Pianola has nothing to change about it. */
export function pianolaMenuEntry(session: Session): { label: string; run: () => void } | null {
	const { id, name } = session;
	if (reach.covered) {
		const out = reach.covered.has(id);
		if (!out && !reach.leftOut.has(id)) return null;
		return {
			label: out ? 'Leave Out of Pianola' : 'Include in Pianola Again',
			run: () =>
				report(
					window.maestro.pianola.leaveOut({ agentId: id }, out),
					out ? `Pianola leaves ${name} alone` : `Pianola covers ${name} again`
				),
		};
	}
	// A worktree goes with its parent.
	if (!reach.on || session.isPianola || session.parentSessionId) return null;
	const on = reach.driven.has(id);
	return {
		label: on ? 'Leave Out of Pianola' : 'Keep Moving with Pianola',
		run: () =>
			report(
				switchAgent(session, !on),
				on ? `Pianola leaves ${name} alone` : `Pianola keeps ${name} moving`
			),
	};
}

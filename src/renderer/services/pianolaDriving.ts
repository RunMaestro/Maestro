/**
 * What Pianola covers right now, for code outside its workspace: whoever announces a
 * finished turn, and the agent menus. Kept apart from the workspace, so that asking
 * costs nothing while Pianola is off.
 */

import { notifyCenterFlash } from '../stores/centerFlashStore';
import { notifyToast } from '../stores/notificationStore';
import type { Session } from '../types';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';

export interface PianolaReach {
	/** Pianola is switched on and its state is known. */
	on: boolean;
	/** Agents it keeps going. */
	driven: ReadonlySet<string>;
	/** Agents it covers, while it covers all of Maestro. Null when it does not. */
	covered: ReadonlySet<string> | null;
	/** Agents the person left out one by one. */
	leftOut: ReadonlySet<string>;
}

export const NO_REACH: PianolaReach = {
	on: false,
	driven: new Set(),
	covered: null,
	leftOut: new Set(),
};

let reach = NO_REACH;

export function notePianolaReach(next: PianolaReach): void {
	reach = next;
}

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
	const { saveAgentPianola } = await import('./pianolaAgentSwitch');
	await saveAgentPianola(agent, { on: !on, words: '' }, { on, words: '' });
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

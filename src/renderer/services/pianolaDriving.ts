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
	/** Agents it keeps going. */
	driven: ReadonlySet<string>;
	/** Agents it covers, while it covers all of Maestro. Null when it does not. */
	covered: ReadonlySet<string> | null;
	/** Agents the person left out one by one. */
	leftOut: ReadonlySet<string>;
}

export const NO_REACH: PianolaReach = { driven: new Set(), covered: null, leftOut: new Set() };

let reach = NO_REACH;

export function notePianolaReach(next: PianolaReach): void {
	reach = next;
}

/** For such an agent a finished turn is not news: Pianola says so once the work is done. */
export const isDrivenByPianola = (agentId: string): boolean => reach.driven.has(agentId);

/** The entry an agent's menu offers, or null when Pianola does not cover everything. */
export function pianolaMenuEntry(
	session: Pick<Session, 'id' | 'name'>
): { label: string; run: () => void } | null {
	if (!reach.covered) return null;
	const out = reach.covered.has(session.id);
	if (!out && !reach.leftOut.has(session.id)) return null;
	return {
		label: out ? 'Leave Out of Pianola' : 'Include in Pianola Again',
		run: () =>
			void window.maestro.pianola.leaveOut({ agentId: session.id }, out).then(
				() =>
					notifyCenterFlash({
						message: out
							? `Pianola leaves ${session.name} alone`
							: `Pianola covers ${session.name} again`,
						color: 'theme',
					}),
				(error: unknown) =>
					notifyToast({ type: 'error', title: 'Pianola', message: ipcErrorMessage(error) })
			),
	};
}

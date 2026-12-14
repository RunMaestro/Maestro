/**
 * The Curtains: the one closed/open flag every window and the CLI share.
 *
 * Main owns it so a close reaches every Maestro window and every browser
 * client at once, and a window that opens or reloads while the curtains are
 * down comes up behind them. Every change is broadcast on
 * `CURTAINS_CHANGED_CHANNEL`; each renderer draws its own curtain from that.
 *
 * The palette command, the hotkey (`curtains:*` IPC) and `maestro-cli
 * curtains` (the `curtains_command` WebSocket message) all call
 * `runCurtainsCommand` on this one controller.
 */

import {
	CURTAINS_CHANGED_CHANNEL,
	curtainsClosedAfter,
	type CurtainsAction,
	type CurtainsState,
} from '../shared/curtains';

export type CurtainsBroadcast = (channel: string, state: CurtainsState) => void;

export interface CurtainsController {
	getState(): CurtainsState;
	/** Apply one action and return the state after it. A no-op change broadcasts nothing. */
	run(action: CurtainsAction): CurtainsState;
}

export function createCurtainsController(
	broadcast: CurtainsBroadcast,
	now: () => number = Date.now
): CurtainsController {
	let state: CurtainsState = { closed: false, changedAt: null };
	return {
		getState: () => ({ ...state }),
		run(action) {
			const closed = curtainsClosedAfter(state.closed, action);
			if (closed !== state.closed) {
				state = { closed, changedAt: now() };
				broadcast(CURTAINS_CHANGED_CHANNEL, { ...state });
			}
			return { ...state };
		},
	};
}

let controller: CurtainsController | null = null;

/** Install the app's controller. Called once, when the IPC handlers register. */
export function setCurtainsController(next: CurtainsController | null): void {
	controller = next;
}

/** The app's controller, or null before the IPC handlers have registered. */
export function getCurtainsController(): CurtainsController | null {
	return controller;
}

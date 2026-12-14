/**
 * The Curtains: a theatre curtain that comes across every Maestro window and
 * goes back up on Enter, Escape, a click, or the hotkey.
 *
 * It is a visual screen, not a lock. Agents, Auto Run and Cue keep running
 * behind it, and anyone at the keyboard can raise it. Never describe it as
 * secure or private.
 *
 * The main process owns the one closed/open flag (src/main/curtains.ts) and
 * broadcasts every change on `CURTAINS_CHANGED_CHANNEL`, so the curtains close
 * and rise in every window and every browser client at once. The palette
 * command, the hotkey, and `maestro-cli curtains` all write that one flag.
 */

/** Main to renderer push: the new `CurtainsState`, after every change. */
export const CURTAINS_CHANGED_CHANNEL = 'curtains:changed';

/** WebSocket message type for `maestro-cli curtains`, and its reply. */
export const CURTAINS_COMMAND = 'curtains_command';
export const CURTAINS_COMMAND_RESULT = 'curtains_command_result';

/** How long the leaves take to come across (the close). */
export const CURTAINS_CLOSE_MS = 2600;
/** How long the leaves take to go back to the wings (the open). */
export const CURTAINS_OPEN_MS = 2400;
/** The reduced-motion stand-in for both: a short fade. */
export const CURTAINS_FADE_MS = 240;

/**
 * Curtain up at launch: the curtains hang closed behind the splash and open
 * once the UI is ready. The opening is quicker than a hotkey raise so it never
 * reads as a wait.
 */
export const LAUNCH_CURTAIN_OPEN_MS = 1400;

/**
 * localStorage mirror of the `curtainUpAtLaunch` setting. The launch curtain is
 * decided by a classic script in index.html, before any setting can load, so
 * the renderer copies the setting here whenever it changes. A missing key reads
 * as ON (the default). Keep in sync with `src/renderer/public/curtain-up.js`.
 */
export const CURTAIN_UP_STORAGE_KEY = 'maestro:curtainUpAtLaunch';

export interface CurtainsState {
	/** True while the curtains are across (closing or closed). */
	closed: boolean;
	/** Epoch ms of the last change, or null when they have never moved. */
	changedAt: number | null;
}

export const CURTAINS_ACTIONS = ['close', 'open', 'toggle', 'status'] as const;
export type CurtainsAction = (typeof CURTAINS_ACTIONS)[number];

export interface CurtainsCommandRequest {
	action: CurtainsAction;
}

export interface CurtainsCommandResult {
	success: boolean;
	error?: string;
	state?: CurtainsState;
}

/** Validate a raw `curtains_command` message. */
export function parseCurtainsCommandRequest(
	raw: Record<string, unknown>
): { ok: true; request: CurtainsCommandRequest } | { ok: false; error: string } {
	const action = raw.action;
	if (typeof action !== 'string' || !(CURTAINS_ACTIONS as readonly string[]).includes(action)) {
		return {
			ok: false,
			error: `Unknown curtains action: ${String(action)} (expected ${CURTAINS_ACTIONS.join(', ')})`,
		};
	}
	return { ok: true, request: { action: action as CurtainsAction } };
}

/** Whether the curtains are closed after `action`, from `closed` before it. */
export function curtainsClosedAfter(closed: boolean, action: CurtainsAction): boolean {
	switch (action) {
		case 'close':
			return true;
		case 'open':
			return false;
		case 'toggle':
			return !closed;
		case 'status':
			return closed;
	}
}

/** Counts behind the curtain. Counts only: never names or content. */
export interface CurtainsAudience {
	/** Agents with a turn in flight. */
	working: number;
	/** Agents waiting for the user (a question or a permission). */
	waiting: number;
}

const agents = (n: number) => `${n} agent${n === 1 ? '' : 's'}`;

/**
 * The one small line under "Intermission". Who needs the user comes first,
 * because that is the reason to raise the curtain.
 */
export function curtainsAudienceLine({ working, waiting }: CurtainsAudience): string {
	if (waiting > 0) {
		const needs = `${agents(waiting)} ${waiting === 1 ? 'needs' : 'need'} you`;
		return working > 0 ? `${needs}, ${working} still playing` : needs;
	}
	if (working > 0) return `${agents(working)} still playing`;
	return 'The house is quiet';
}

/** One line a person reads in the CLI. */
export function describeCurtainsState(state: CurtainsState): string {
	return state.closed ? 'Curtains closed' : 'Curtains open';
}

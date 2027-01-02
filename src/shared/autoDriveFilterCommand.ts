/**
 * The wire format of `maestro-cli auto-drive filter`: read the filter written
 * from an agent's Auto Drive instructions, or have the agent write it again.
 *
 * In `shared/` because all three processes need it: the CLI builds the request,
 * main checks it, and the renderer runs the function the settings form's button
 * does (`services/autoDriveFilter.ts`).
 */

import type { AutoDriveFilterState } from './autoDriveFilter';

export const AUTO_DRIVE_FILTER_ACTIONS = ['show', 'regenerate'] as const;

export interface AutoDriveFilterCommandRequest {
	/** `regenerate` answers at once, with `writing` set: a model takes a while. */
	action: (typeof AUTO_DRIVE_FILTER_ACTIONS)[number];
	sessionId: string;
}

export interface AutoDriveFilterCommandResult {
	success: boolean;
	error?: string;
	/** The instructions the filter belongs to. */
	instructions?: string;
	/** Whether Auto Drive is switched on for the agent. */
	enabled?: boolean;
	state?: AutoDriveFilterState;
}

/** Narrow the renderer's answer. A malformed one is a failed command. */
export function normalizeAutoDriveFilterCommandResult(raw: unknown): AutoDriveFilterCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'The app returned an invalid response' };
	}
	const result = raw as AutoDriveFilterCommandResult;
	return { ...result, success: result.success === true };
}

/** Check a request off the wire. */
export function parseAutoDriveFilterCommandRequest(
	raw: Record<string, unknown>
): { ok: true; request: AutoDriveFilterCommandRequest } | { ok: false; error: string } {
	const action = AUTO_DRIVE_FILTER_ACTIONS.find((known) => known === raw.action);
	if (!action) {
		return {
			ok: false,
			error: `Unknown action. Use one of: ${AUTO_DRIVE_FILTER_ACTIONS.join(', ')}`,
		};
	}
	const { sessionId } = raw;
	if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: 'Missing sessionId' };
	return { ok: true, request: { action, sessionId } };
}

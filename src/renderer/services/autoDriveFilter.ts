/**
 * The filter an agent writes from its Auto Drive instructions
 * (`shared/autoDriveFilter.ts`), from the renderer's side: when to write it, and
 * the read and rewrite behind the settings form and `maestro-cli auto-drive filter`.
 */

import { activeAutoDrive, parseAutoDriveSettings } from '../../shared/autoDrive';
import type {
	AutoDriveFilterCommandRequest,
	AutoDriveFilterCommandResult,
} from '../../shared/autoDriveFilterCommand';
import { ipcErrorMessage } from '../../shared/serializeError';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import type { Session } from '../types';
import { helperTurnLaunch } from '../utils/helperTurnLaunch';
import { logger } from '../utils/logger';
import { getActiveTab } from '../utils/tabHelpers';

/** Have the agent write the filter for its saved instructions. Resolves once it has started. */
async function writeFilter(session: Session, replace: boolean): Promise<void> {
	const settings = parseAutoDriveSettings(session.autoDrive);
	const tab = getActiveTab(session) ?? session.aiTabs?.[0];
	if (!settings) throw new Error('This agent has no Auto Drive instructions.');
	if (!tab) throw new Error('This agent has no AI tab to read its launch settings from.');
	await window.maestro.autoDrive.writeFilter({
		agentId: session.id,
		instructions: settings.instructions,
		launch: helperTurnLaunch(session, tab),
		replace,
	});
}

/** Write another filter for the agent's saved instructions, whatever is there now. */
export async function regenerateAutoDriveFilter(sessionId: string): Promise<void> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) throw new Error('Agent not found.');
	await writeFilter(session, true);
}

/**
 * Write a filter for every agent whose instructions changed, now and until the
 * returned function is called. It watches the saved setting, not the form, so a
 * change from the CLI, a group default or a new agent counts too. Main skips a
 * text that already has one. For the one window that owns app-wide effects.
 */
export function followAutoDriveInstructions(): () => void {
	const seen = new Map<string, string>();
	const check = (sessions: readonly Session[]) => {
		for (const session of sessions) {
			const instructions = activeAutoDrive(session.autoDrive)?.instructions;
			if (instructions === seen.get(session.id)) continue;
			if (!instructions) {
				seen.delete(session.id);
				continue;
			}
			seen.set(session.id, instructions);
			writeFilter(session, false).catch((error: unknown) => {
				logger.warn('Auto Drive filter not started', '[AutoDrive]', error);
			});
		}
	};
	check(useSessionStore.getState().sessions);
	return useSessionStore.subscribe((state, previous) => {
		if (state.sessions !== previous.sessions) check(state.sessions);
	});
}

/** `maestro-cli auto-drive filter`. */
export async function runRemoteAutoDriveFilterCommand({
	action,
	sessionId,
}: AutoDriveFilterCommandRequest): Promise<AutoDriveFilterCommandResult> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const settings = parseAutoDriveSettings(session?.autoDrive);
	if (!session) return { success: false, error: 'Agent not found' };
	if (!settings) return { success: false, error: 'This agent has no Auto Drive instructions.' };
	try {
		if (action === 'regenerate') await regenerateAutoDriveFilter(sessionId);
		const { instructions, enabled } = settings;
		const state = await window.maestro.autoDrive.getFilter(instructions);
		return { success: true, instructions, enabled, state };
	} catch (error) {
		return { success: false, error: ipcErrorMessage(error) };
	}
}

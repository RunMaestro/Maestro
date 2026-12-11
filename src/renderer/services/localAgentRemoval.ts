import { isStationPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import { notifyToast } from '../stores/notificationStore';
import { useSessionStore } from '../stores/sessionStore';
import type { Session } from '../types';
import { captureException } from '../utils/sentry';
import { getTerminalSessionId } from '../utils/terminalTabHelpers';
import { killAgentAiProcesses } from './process';

/** Individual removal applies only to rows the desktop manages independently. */
export function refuseStationAgentRemoval(session: Session): boolean {
	if (!isStationPointer(session.liftedTo)) return false;
	notifyToast({
		color: 'yellow',
		title: 'Station agent cannot be removed individually',
		message: 'Use Unlink Station to remove the station and its agents from your Left Bar.',
	});
	return true;
}

/** Clean up resources keyed by the local agent ID. A hosted agent's checkout is on its host. */
export async function cleanupLocalAgent(session: Session): Promise<void> {
	const id = session.id;
	void window.maestro.stats.recordSessionClosed(id, Date.now()).catch((error: unknown) => {
		captureException(error, { extra: { sessionId: id, operation: 'record-session-closed' } });
	});

	try {
		await killAgentAiProcesses(id);
	} catch (error) {
		captureException(error, { extra: { sessionId: id, operation: 'kill-ai' } });
	}

	try {
		await window.maestro.process.kill(`${id}-terminal`);
	} catch (error) {
		captureException(error, { extra: { sessionId: id, operation: 'kill-terminal' } });
	}

	for (const tab of session.terminalTabs || []) {
		try {
			await window.maestro.process.kill(getTerminalSessionId(id, tab.id));
		} catch (error) {
			captureException(error, {
				extra: { sessionId: id, tabId: tab.id, operation: 'kill-terminal-tab' },
			});
		}
	}

	try {
		await window.maestro.playbooks.deleteAll(id);
	} catch (error) {
		captureException(error, { extra: { sessionId: id, operation: 'delete-playbooks' } });
	}
}

/** Drop local rows and choose a surviving agent when the selected one goes away. */
export function removeLocalAgentRows(ids: ReadonlySet<string>, selectFirst = false): void {
	const store = useSessionStore.getState();
	const remaining = store.sessions.filter((session) => !ids.has(session.id));
	if (remaining.length !== store.sessions.length) store.setSessions(remaining);
	if (selectFirst || ids.has(store.activeSessionId)) {
		store.setActiveSessionId(remaining[0]?.id ?? '');
	}
}

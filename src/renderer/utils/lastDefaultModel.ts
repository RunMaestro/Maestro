import type { Session } from '../types';
import { tabLastLogAt } from '../../shared/parkedTranscript';
import { getSessionActivityTimestamp } from './studioThreads';

const setupOf = (session: Session) =>
	JSON.stringify([
		session.toolType,
		session.sessionSshRemoteConfig?.enabled ? session.sessionSshRemoteConfig.remoteId : null,
		session.liftedTo?.peer ?? null,
		session.customPath ?? null,
		session.customArgs ?? null,
		session.customEnvVars ?? null,
	]);

/**
 * What this CLI last reported running in a conversation where nobody had picked
 * a model, on the same computer and with the same setup. That is the closest
 * Maestro can come to a CLI's own default without reading its settings.
 */
export function lastDefaultModel(
	sessions: readonly Session[],
	session: Session
): string | undefined {
	const setup = setupOf(session);
	let latest: { at: number; model: string } | undefined;
	for (const other of sessions) {
		if (other.customModel || other.toolType !== session.toolType || setupOf(other) !== setup)
			continue;
		for (const tab of other.aiTabs) {
			if (tab.customModel || !tab.lastReportedModel) continue;
			// A browser client can hold a chat without its messages.
			const at = tabLastLogAt(tab) ?? getSessionActivityTimestamp(other);
			if (!latest || at > latest.at) latest = { at, model: tab.lastReportedModel };
		}
	}
	return latest?.model;
}

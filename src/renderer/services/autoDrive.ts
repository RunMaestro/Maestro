/**
 * Auto Drive: answer a finished turn the way the user said they would.
 *
 * `autoDriveFinishedTurn` is called once by the exit listener when an AI tab's
 * turn has ended well, whoever sent the message that started it: the user, a
 * `maestro-cli dispatch`, or another agent. A model reads the reply against the
 * agent's Auto Drive instructions (`maestro-lib/auto-drive/`), and the message it
 * picks goes through the ordinary queue, marked as Auto Drive's. That message's
 * own turn ends here again, so a chain continues until the model stops it, the
 * user steps in, or the limit is reached.
 *
 * A reply that holds its question for the user (`findHeldQuestion`) stops here,
 * before any model reads it.
 *
 * The user always wins: anything that touched the tab while the model was
 * reading (a message, a queued item, a changed setting) drops the answer.
 *
 * Every turn looked at leaves one outcome in the stats database, without its text.
 */

import {
	activeAutoDrive,
	boundAutoDriveTurn,
	countConsecutiveAutoDrives,
} from '../../shared/autoDrive';
import { resolveTurnProvider } from '../../shared/maestro-lib/agents/providerSwap';
import {
	createAutoDriver,
	type AutoDriveHost,
	type DrivableTurn,
} from '../../shared/maestro-lib/auto-drive/drive';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import type { AITab, Session } from '../types';
import { helperTurnLaunch } from '../utils/helperTurnLaunch';
import { generateId } from '../utils/ids';
import { isAnswerEntry } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { getTabDisplayName } from '../utils/tabHelpers';
import { readFinishedTurn } from './finishedTurn';
import { enqueuePromptForTab } from './queuedPrompt';

const LOG_CONTEXT = '[AutoDrive]';

interface TabTurn extends DrivableTurn {
	session: Session;
	tab: AITab;
	/** The turn was read-only, so its answer is: it must not grant more. */
	readOnly?: boolean;
}

const host: AutoDriveHost<TabTurn> = {
	read(agentId, tabId) {
		const session = selectSessionById(agentId)(useSessionStore.getState());
		const settings = activeAutoDrive(session?.autoDrive);
		const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
		if (!session || !settings || !tab || tab.state === 'busy' || tab.agentError) return null;
		if (session.executionQueue?.some((item) => item.tabId === tabId)) return null;

		const finished = readFinishedTurn(tab);
		if (!finished) return null;
		const { request, reply } = finished;
		return {
			agentId,
			tabId,
			session,
			tab,
			settings,
			requestId: request.id,
			readOnly: request.readOnly,
			turn: { request: request.text, reply: reply.text.trim() },
			said: tab.logs
				.slice(tab.logs.indexOf(request) + 1)
				.filter(isAnswerEntry)
				.map((entry) => entry.text),
			sentInARow: countConsecutiveAutoDrives(tab.logs),
		};
	},

	decide: ({ session, tab, settings, turn }) =>
		window.maestro.autoDrive.evaluate({
			agentId: session.id,
			tabId: tab.id,
			settings,
			turn: boundAutoDriveTurn(turn),
			launch: helperTurnLaunch(session, tab),
		}),

	send: ({ agentId, tabId, readOnly }, { message, consultChain }) =>
		enqueuePromptForTab({
			sessionId: agentId,
			tabId,
			text: message,
			consultChain,
			readOnlyMode: readOnly,
			// The words are a model's, so an `@name` in them consults nobody.
			planMentions: false,
			autoDrive: true,
		}) !== null,

	release: ({ agentId, tabId }) => window.maestro.autoDrive.release(agentId, tabId),

	notify: ({ session, tab }, title, message) =>
		notifyToast({
			color: 'yellow',
			title,
			message,
			project: session.name,
			tabName: getTabDisplayName(tab, session.agentSessionId),
			sessionId: session.id,
			tabId: tab.id,
		}),

	/** For the Usage Dashboard's Activity tab. */
	count: ({ session, tab }, outcome) => {
		window.maestro.stats
			.recordAutoDrive({
				id: generateId(),
				sessionId: session.id,
				agentType: resolveTurnProvider(tab, session),
				outcome,
				decidedAt: Date.now(),
			})
			.catch((error) => logger.warn('Turn not counted', LOG_CONTEXT, error));
	},

	log: logger,
};

const driver = createAutoDriver(host);

/** Decide a finished turn and send the answer. Never throws: the caller does not wait. */
export function autoDriveFinishedTurn(sessionId: string, tabId: string): Promise<void> {
	return driver.turnFinished(sessionId, tabId);
}

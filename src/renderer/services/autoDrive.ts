/**
 * Auto Drive: answer a finished turn the way the user said they would.
 *
 * `autoDriveFinishedTurn` is called once by the exit listener when an AI tab's
 * turn has ended well, whoever sent the message that started it: the user, a
 * `maestro-cli dispatch`, or another agent. A model reads the reply against the
 * agent's Auto Drive instructions (`src/main/auto-drive/`), and the message it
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
	AUTO_DRIVE_LABEL,
	AUTO_DRIVE_MAX_CONSECUTIVE,
	activeAutoDrive,
	boundAutoDriveTurn,
	countConsecutiveAutoDrives,
	type AutoDriveResult,
	type AutoDriveSettings,
	type AutoDriveTurn,
} from '../../shared/autoDrive';
import { findHeldQuestion, type HitlGate } from '../../shared/autorunMarkers';
import { ipcErrorMessage } from '../../shared/serializeError';
import type { AutoDriveOutcome } from '../../shared/stats-types';
import { resolveTurnProvider } from '../../shared/maestro-lib/agents/providerSwap';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import type { AITab, LogEntry, Session } from '../types';
import { helperTurnLaunch } from '../utils/helperTurnLaunch';
import { generateId } from '../utils/ids';
import { isAnswerEntry } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { getTabDisplayName } from '../utils/tabHelpers';
import { readFinishedTurn } from './finishedTurn';
import { enqueuePromptForTab } from './queuedPrompt';

const LOG_CONTEXT = '[AutoDrive]';

/** The finished turn Auto Drive may answer, read off a tab at rest. */
interface DrivableTurn {
	session: Session;
	tab: AITab;
	settings: AutoDriveSettings;
	/** The message that started the turn. The answer is dropped once it is not the last one. */
	request: LogEntry;
	turn: AutoDriveTurn;
}

/**
 * The turn a tab came to rest on, or `null` when it is not Auto Drive's to
 * answer: the setting is off, more work is queued, or there is no finished turn
 * of the user's to read (`readFinishedTurn`).
 */
function readDrivableTurn(sessionId: string, tabId: string): DrivableTurn | null {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const settings = activeAutoDrive(session?.autoDrive);
	const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
	if (!session || !settings || !tab || tab.state === 'busy' || tab.agentError) return null;
	if (session.executionQueue?.some((item) => item.tabId === tabId)) return null;

	const finished = readFinishedTurn(tab);
	if (!finished) return null;
	const { request, reply } = finished;
	return {
		session,
		tab,
		settings,
		request,
		turn: { request: request.text, reply: reply.text.trim() },
	};
}

function evaluate({ session, tab, settings, turn }: DrivableTurn): Promise<AutoDriveResult> {
	return window.maestro.autoDrive.evaluate({
		agentId: session.id,
		tabId: tab.id,
		settings,
		turn: boundAutoDriveTurn(turn),
		launch: helperTurnLaunch(session, tab),
	});
}

/**
 * The reason last shown per agent. A model that is down fails at the end of every
 * turn, and one notice says it; the next decision clears it.
 */
const shownProblems = new Map<string, string>();

function notifyAutoDrive({ session, tab }: DrivableTurn, title: string, message: string): void {
	notifyToast({
		color: 'yellow',
		title,
		message,
		project: session.name,
		tabName: getTabDisplayName(tab, session.agentSessionId),
		sessionId: session.id,
		tabId: tab.id,
	});
}

/**
 * The question the turn holds for the user. Read on everything the agent said in
 * it, in full: the model's copy is the last answer alone, and is cut to fit.
 */
function heldForUser({ tab, request }: DrivableTurn): HitlGate | null {
	const said = tab.logs.slice(tab.logs.indexOf(request) + 1).filter(isAnswerEntry);
	for (const entry of said) {
		const held = findHeldQuestion(entry.text);
		if (held) return held;
	}
	return null;
}

/** Count the turn for the Usage Dashboard's Activity tab. */
function recordOutcome({ session, tab }: DrivableTurn, outcome: AutoDriveOutcome): void {
	window.maestro.stats
		.recordAutoDrive({
			id: generateId(),
			sessionId: session.id,
			agentType: resolveTurnProvider(tab, session),
			outcome,
			decidedAt: Date.now(),
		})
		.catch((error) => logger.warn('Turn not counted', LOG_CONTEXT, error));
}

/** Decide a finished turn and send the answer. Never throws: the caller does not wait. */
export async function autoDriveFinishedTurn(sessionId: string, tabId: string): Promise<void> {
	const ended = readDrivableTurn(sessionId, tabId);
	if (!ended) return;
	const outcome = await driveTurn(ended);
	if (outcome) recordOutcome(ended, outcome);
}

/** What became of the turn, or `null` when Auto Drive's model is Off and it never looked. */
async function driveTurn(ended: DrivableTurn): Promise<AutoDriveOutcome | null> {
	const sessionId = ended.session.id;
	const tabId = ended.tab.id;
	const held = heldForUser(ended);
	if (held) {
		logger.info('Question held for the user', LOG_CONTEXT, {
			agentId: sessionId,
			tabId,
			reason: held.reason,
		});
		return 'held';
	}
	if (countConsecutiveAutoDrives(ended.tab.logs) >= AUTO_DRIVE_MAX_CONSECUTIVE) {
		notifyAutoDrive(
			ended,
			`${AUTO_DRIVE_LABEL} paused`,
			`It sent ${AUTO_DRIVE_MAX_CONSECUTIVE} messages in a row. Send one yourself to let it continue.`
		);
		return 'limit';
	}

	let result: AutoDriveResult;
	try {
		result = await evaluate(ended);
	} catch (error) {
		logger.error('Turn not checked', LOG_CONTEXT, error);
		result = { action: 'unavailable', reason: ipcErrorMessage(error) };
	}

	if (result.action === 'unavailable') {
		if (shownProblems.get(sessionId) !== result.reason) {
			shownProblems.set(sessionId, result.reason);
			notifyAutoDrive(ended, `${AUTO_DRIVE_LABEL} could not read the reply`, result.reason);
		}
		return 'unavailable';
	}
	shownProblems.delete(sessionId);
	if (result.action === 'off') return null;
	if (result.action === 'stop') return result.filtered ? 'no-question' : 'left';

	const now = readDrivableTurn(sessionId, tabId);
	const untouched =
		now?.request.id === ended.request.id &&
		now.settings.instructions === ended.settings.instructions &&
		now.settings.model === ended.settings.model;
	const queued =
		untouched &&
		enqueuePromptForTab({
			sessionId,
			tabId,
			text: result.message,
			consultChain: result.consultChain,
			// A read-only turn stays read-only: the answer must not grant more.
			readOnlyMode: ended.request.readOnly,
			// The words are a model's, so an `@name` in them consults nobody.
			planMentions: false,
			autoDrive: true,
		});
	if (queued) return 'sent';
	window.maestro.autoDrive.release(sessionId, tabId);
	return 'superseded';
}

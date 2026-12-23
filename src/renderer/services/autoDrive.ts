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
 * The user always wins: anything that touched the tab while the model was
 * reading (a message, a queued item, a changed setting) drops the answer.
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
import { getClaudeTokenSourceFields } from '../../shared/claudeTokenMode';
import { ipcErrorMessage } from '../../shared/serializeError';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import type { AITab, LogEntry, Session } from '../types';
import { logger } from '../utils/logger';
import { codifyTurnSettings, projectTabProvider } from '../utils/providerTabSessions';
import { getTabDisplayName, hasActiveWizard } from '../utils/tabHelpers';
import { collectHandoffTurn } from './crossAgentHandoff';
import { enqueuePromptForTab } from './queuedPrompt';
import { isTurnStoppedNote } from './turnInterrupt';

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
 * answer: the setting is off, more work is queued, the turn was stopped or said
 * nothing, or the tab's conversation belongs to something else (a consult's
 * caller, a wizard, a document chat, a sketch).
 */
function readDrivableTurn(sessionId: string, tabId: string): DrivableTurn | null {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const settings = activeAutoDrive(session?.autoDrive);
	const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
	if (!session || !settings || !tab || tab.state === 'busy' || tab.agentError) return null;
	if (tab.consultOrigin || tab.documentOrigin || tab.sketchOrigin || hasActiveWizard(tab)) {
		return null;
	}
	if (session.executionQueue?.some((item) => item.tabId === tabId)) return null;

	let requestIndex = tab.logs.length - 1;
	while (requestIndex >= 0 && tab.logs[requestIndex].source !== 'user') requestIndex--;
	const request = tab.logs[requestIndex];
	if (!request || tab.logs.slice(requestIndex).some(isTurnStoppedNote)) return null;
	const reply = collectHandoffTurn(tab.logs)?.answer;
	if (!reply) return null;
	return { session, tab, settings, request, turn: { request: request.text, reply } };
}

function evaluate({ session, tab, settings, turn }: DrivableTurn): Promise<AutoDriveResult> {
	const provider = projectTabProvider(session, tab).agent;
	return window.maestro.autoDrive.evaluate({
		agentId: session.id,
		tabId: tab.id,
		settings,
		turn: boundAutoDriveTurn(turn),
		launch: {
			agentType: provider.toolType,
			cwd: session.cwd,
			sessionSshRemoteConfig: session.sessionSshRemoteConfig,
			customPath: provider.customPath,
			customArgs: provider.customArgs,
			customEnvVars: provider.customEnvVars,
			customModel: codifyTurnSettings(tab, session).turnModel,
			claudeTokenSource: getClaudeTokenSourceFields(provider),
		},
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

/** Decide a finished turn and send the answer. Never throws: the caller does not wait. */
export async function autoDriveFinishedTurn(sessionId: string, tabId: string): Promise<void> {
	const ended = readDrivableTurn(sessionId, tabId);
	if (!ended) return;
	if (countConsecutiveAutoDrives(ended.tab.logs) >= AUTO_DRIVE_MAX_CONSECUTIVE) {
		notifyAutoDrive(
			ended,
			`${AUTO_DRIVE_LABEL} paused`,
			`It sent ${AUTO_DRIVE_MAX_CONSECUTIVE} messages in a row. Send one yourself to let it continue.`
		);
		return;
	}

	let result: AutoDriveResult;
	try {
		result = await evaluate(ended);
	} catch (error) {
		logger.error('Turn not checked', LOG_CONTEXT, error);
		result = { action: 'unavailable', reason: ipcErrorMessage(error) };
	}

	if (result.action === 'unavailable') {
		if (shownProblems.get(sessionId) === result.reason) return;
		shownProblems.set(sessionId, result.reason);
		notifyAutoDrive(ended, `${AUTO_DRIVE_LABEL} could not read the reply`, result.reason);
		return;
	}
	shownProblems.delete(sessionId);
	if (result.action !== 'send') return;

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
	if (!queued) window.maestro.autoDrive.release(sessionId, tabId);
}

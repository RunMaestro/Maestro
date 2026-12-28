/**
 * refusalSideStep - the desktop's half of asking a refused message again on the
 * Refusal model, for a user with automatic side-stepping on (Settings > Models >
 * System Two).
 *
 * The decision and the transcript's words are the library's
 * (`maestro-lib/refusal/side-step`), and its retry engine runs the steps
 * (`retryStore`). This module reads the tab for them, checks that the model
 * answers, and takes the refused exchange out of the provider's session.
 */

import { modelMapSlotLabel } from '../../shared/local-models/model-map';
import { RUN_ON_TEST_PROMPT } from '../../shared/local-models/run-on';
import type { ModelRefusal } from '../../shared/modelRefusal';
import { planRefusalSideStep, refusalTargetContextWindow } from '../../shared/refusalSideStep';
import type { RelevantContext } from '../../shared/relevantContext';
import {
	decideRefusalSideStep as decideOnTurn,
	excerptForReask as excerptOfLogs,
	foldSteersIntoRefused,
	REFUSED_TURN_NOT_ALONE,
	refusalStandsText,
	restoredMessageEntries,
	type RefusalReaskPlan as LibRefusalReaskPlan,
	type RefusalSideStep as LibRefusalSideStep,
	type RefusalSideStepDecision as LibRefusalSideStepDecision,
	type RefusedExchangeRemoval as LibRefusedExchangeRemoval,
} from '../../shared/maestro-lib/refusal/side-step';
import { useAgentStore } from '../stores/agentStore';
import { getSessionAiTab, getSessionById, updateAiTab } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { AITab, LogEntry, QueuedItem, QueuedTurnSettings, Session } from '../types';
import { readTabContextUsage } from '../utils/contextUsage';
import { helperTurnLaunch } from '../utils/helperTurnLaunch';
import { generateId } from '../utils/ids';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { isAnswerEntry } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { formatModelDisplayName } from '../utils/modelFamily';
import { resolveTurnProvider } from '../utils/providerTabSessions';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { hostedTargetOf } from './hostedTurns';
import { deleteTabMessage } from './messageDeletion';
import { buildQueuedMessageItem } from './queuedPrompt';
import { refusalModelWindow } from './refusalModelWindow';
import { flushBatchedOutputNow } from './sessionPersistenceFlush';

export type RefusalSideStep = LibRefusalSideStep<QueuedTurnSettings>;
export type RefusalSideStepDecision = LibRefusalSideStepDecision<QueuedItem>;
export type RefusalReaskPlan = LibRefusalReaskPlan<QueuedTurnSettings>;
export type RefusedExchangeRemoval = LibRefusedExchangeRemoval<LogEntry>;

/**
 * What the tab's latest turn is asked again on, with the window its endpoint reports.
 * `reportedModel` is the model that answered, when the caller was told it.
 */
export function planTabReask(
	session: Session,
	tab: AITab,
	reportedModel = tab.lastReportedModel
): RefusalReaskPlan {
	const { modelMap, localModelEndpoints } = useSettingsStore.getState();
	const provider = resolveTurnProvider(tab, session);
	const plan = planRefusalSideStep(
		modelMap,
		{ provider, model: tab.turnModel, reportedModel, runOn: tab.turnRunOnTarget },
		refusalModelWindow(modelMap.refusal)
	);
	if (!plan.ok) return plan;
	const { target } = plan;
	// An effort level belongs to the provider it was picked for.
	const effort =
		target.provider === provider && target.runOn.type === 'provider' ? tab.turnEffort : undefined;
	return {
		ok: true,
		settings: { ...target, ...(effort ? { effort } : {}) },
		toModel: modelMapSlotLabel(modelMap.refusal, localModelEndpoints, 'refusal'),
		window: refusalTargetContextWindow(
			target,
			useAgentStore
				.getState()
				.getCapabilitySnapshot(target.provider, getSessionSshRemoteId(session))
		),
	};
}

/** The part of a conversation the Refusal model needs for `focus`, without secrets. */
export function excerptForReask(
	logs: readonly LogEntry[],
	focus: string,
	window: number
): RelevantContext {
	return excerptOfLogs(logs, focus, window, isAnswerEntry);
}

/** Whether the turn that was just refused on this tab is asked again (`maestro-lib/refusal/side-step`). */
export function decideRefusalSideStep(
	sessionId: string,
	tabId: string,
	sent: QueuedItem | undefined,
	refusal: ModelRefusal
): RefusalSideStepDecision {
	const settings = useSettingsStore.getState();
	const ignore = (reason: string): RefusalSideStepDecision => ({ kind: 'ignore', reason });
	if (!settings.refusalSideStepEnabled) return ignore('Side-step refusals is off');
	const session = getSessionById(sessionId);
	const tab = getSessionAiTab(sessionId, tabId);
	if (!session || !tab) return ignore('The tab is gone');
	// A hosted agent's turn and its recovery belong to its host.
	if (hostedTargetOf(session)) return ignore('The agent is hosted; its host handles the refusal');

	return decideOnTurn<QueuedItem, LogEntry>(
		{
			where: { sessionId, tabId },
			logs: tab.logs,
			sent,
			model: tab.turnModel,
			relevantOnly: settings.refusalSideStepContext === 'relevant',
			plan: (reportedModel) => planTabReask(session, tab, reportedModel),
			contextUsage: () => readTabContextUsage(tab.usageStats, resolveTurnProvider(tab, session)),
			buildItem: (message) =>
				buildQueuedMessageItem({
					session,
					tab,
					text: message.text,
					images: message.images,
					readOnlyMode: message.readOnly,
					autoDrive: message.autoDrive,
					// Its mentions were consulted when it was first sent.
					planMentions: false,
				}),
			isAnswer: isAnswerEntry,
			modelName: formatModelDisplayName,
			log: logger,
		},
		refusal
	);
}

/**
 * Say in the tab why a refusal stands. Kept in the transcript, so every client of the
 * tab shows it, also with toasts off. The provider's explanation goes along: for a
 * cyber refusal it names the Cyber Verification Program.
 */
export function noteRefusalStands(
	sessionId: string,
	tabId: string,
	reason: string,
	explanation?: string
): void {
	const note: LogEntry = {
		id: generateId(),
		timestamp: Date.now(),
		source: 'system',
		text: refusalStandsText(reason, explanation),
	};
	updateAiTab(sessionId, tabId, (tab) => ({ ...tab, logs: [...tab.logs, note] }));
}

/** How long a provider's own model gets to answer the readiness check. */
const PROVIDER_READY_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * Whether the Refusal model answers right now. Undefined when it does, else why not.
 *
 * Asked before the refused exchange is deleted, with a turn that carries none of the
 * conversation: a server can list its models and still refuse every message (one
 * whose attestation fails does), so only a finished turn counts. It runs where the
 * message would, with the same harness, key and SSH remote.
 */
export async function refusalModelProblem(
	sessionId: string,
	tabId: string,
	step: RefusalSideStep
): Promise<string | undefined> {
	const session = getSessionById(sessionId);
	const tab = getSessionAiTab(sessionId, tabId);
	if (!session || !tab) return 'The tab is gone.';
	const { model, runOn } = step.settings;
	const provider = step.settings.provider ?? resolveTurnProvider(tab, session);
	const launch = helperTurnLaunch(session, tab, provider);
	const ssh = launch.sessionSshRemoteConfig;
	try {
		if (runOn?.type === 'source') {
			const result = await window.maestro.localModels.runOn.test({
				subject: {
					toolType: provider,
					cwd: (ssh?.enabled && ssh.workingDirOverride) || launch.cwd,
					customPath: launch.customPath,
					customArgs: launch.customArgs,
					customEnvVars: launch.customEnvVars,
					sshRemoteConfig: ssh,
				},
				target: runOn,
			});
			return result.ok ? undefined : result.message;
		}
		const reply = await window.maestro.context.groomContext(
			launch.cwd,
			provider,
			RUN_ON_TEST_PROMPT,
			{
				sshRemoteConfig: ssh,
				customPath: launch.customPath,
				customArgs: launch.customArgs,
				customEnvVars: launch.customEnvVars,
				customModel: model,
				claudeTokenSource: launch.claudeTokenSource,
				readOnly: true,
				disableTools: true,
				timeoutMs: PROVIDER_READY_TIMEOUT_MS,
				ownerAgentId: sessionId,
				exactProvider: true,
			}
		);
		return reply.trim() ? undefined : 'It returned an empty reply.';
	} catch (error) {
		return ipcErrorMessage(error, 'The check did not run.');
	}
}

/**
 * Take the refused message and the refusal out of the provider's session and the
 * tab. The turn's process must have exited: it writes the same session.
 */
export async function removeRefusedExchange(
	sessionId: string,
	tabId: string,
	step: RefusalSideStep
): Promise<RefusedExchangeRemoval> {
	// Output still in the batch would land after the delete, as a reply to nothing.
	flushBatchedOutputNow();
	const logs = getSessionAiTab(sessionId, tabId)?.logs ?? [];
	const index = logs.findIndex((entry) => entry.id === step.messageId);
	if (index === -1) return { ok: false, error: 'The refused message is no longer in the tab.' };
	// Read now, not when the refusal arrived: a steer the turn never took is back in the
	// queue, and one the agent runs as a turn of its own must not be deleted.
	const folded = foldSteersIntoRefused(logs, index);
	if (!folded) return { ok: false, error: REFUSED_TURN_NOT_ALONE };
	const outcome = await deleteTabMessage(sessionId, tabId, step.messageId, {
		providerMessageId: step.providerMessageId,
		newest: true,
		wholeTurn: true,
		keepRecall: true,
	});
	return outcome.ok ? { ok: true, ...folded } : { ok: false, error: outcome.message };
}

/** Put the person's message back in the tab, with the pill when it is asked again. */
export function restoreRefusedMessage(
	sessionId: string,
	tabId: string,
	message: LogEntry,
	reask?: { itemId: string; pill: RefusalSideStep['pill'] }
): void {
	const restored = restoredMessageEntries(message, { newId: generateId, now: Date.now }, reask);
	const added = [restored.message, restored.pill].filter(Boolean) as LogEntry[];
	updateAiTab(sessionId, tabId, (tab) => ({ ...tab, logs: [...tab.logs, ...added] }));
}

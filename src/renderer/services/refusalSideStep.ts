/**
 * refusalSideStep - the desktop's half of asking a refused message again on the
 * Refusal models, for a user with automatic side-stepping on (Settings > Models >
 * System Two).
 *
 * The decision and the transcript's words are the library's
 * (`maestro-lib/refusal/side-step`), and its retry engine runs the steps
 * (`retryStore`). This module reads the tab for them, checks that a model
 * answers, and takes the refused exchange out of the provider's session.
 */

import { isAutoModel } from '../../shared/autoModel';
import { formatModelMapSlotSpec, modelMapSlotLabel } from '../../shared/local-models/model-map';
import { RUN_ON_TEST_PROMPT } from '../../shared/local-models/run-on';
import type { ModelRefusal } from '../../shared/modelRefusal';
import {
	planRefusalSideStep,
	refusalLaunchSettings,
	refusalTargetContextWindow,
	type RefusalCandidate,
	type RefusalChain,
	type RefusalSideStepPlan,
} from '../../shared/refusalSideStep';
import type { RelevantContext } from '../../shared/relevantContext';
import {
	decideRefusalSideStep as decideOnTurn,
	excerptForReask as excerptOfLogs,
	foldSteersIntoRefused,
	REFUSED_TURN_NOT_ALONE,
	refusalStandsText,
	restoredMessageEntries,
	type RefusalReaskModel as LibRefusalReaskModel,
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
import { resolveTabPermissionMode } from '../../shared/agentMetadata';
import type { LaunchPermissionMode } from '../../shared/maestro-lib/launch/env';
import { permissionProblem } from '../../shared/maestro-lib/refusal/unattended';
import { isAnswerEntry } from '../utils/logEntries';
import { logger } from '../utils/logger';
import { formatModelDisplayName } from '../utils/modelFamily';
import {
	projectTabProvider,
	resolveTabProvider,
	resolveTurnProvider,
} from '../utils/providerTabSessions';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { hostedTargetOf } from './hostedTurns';
import { deleteTabMessage } from './messageDeletion';
import { buildQueuedMessageItem } from './queuedPrompt';
import { refusalModelWindow } from './refusalModelWindow';
import { flushBatchedOutputNow } from './sessionPersistenceFlush';

export type RefusalSideStep = LibRefusalSideStep<QueuedTurnSettings>;
export type RefusalSideStepDecision = LibRefusalSideStepDecision<QueuedItem>;
export type RefusalReaskModel = LibRefusalReaskModel<QueuedTurnSettings>;
export type RefusalReaskPlan = LibRefusalReaskPlan<QueuedTurnSettings>;
type RefusalCandidates = Extract<RefusalSideStepPlan, { ok: true }>['candidates'];
export type RefusedExchangeRemoval = LibRefusedExchangeRemoval<LogEntry>;

/**
 * The Refusal models the tab's latest turn can be asked again on, each with its window.
 * `reportedModel` is the model that answered, when the caller was told it. `chain` is for
 * a turn that is no longer the latest. A model of another provider that cannot hold the
 * turn to `mode` is left out: it would have more access than the user gave the turn.
 */
export function planTabReask(
	session: Session,
	tab: AITab,
	mode: LaunchPermissionMode,
	reportedModel = tab.lastReportedModel,
	chain = chainOfTurn(session, tab, reportedModel)
): RefusalReaskPlan {
	const { modelMap, localModelEndpoints } = useSettingsStore.getState();
	const { turn, asked } = chain;
	const plan = planRefusalSideStep(modelMap.refusal, turn, {
		asked,
		reportedWindow: refusalModelWindow,
	});
	if (!plan.ok) return plan;
	const toModel = ({ slot, target }: RefusalCandidate): RefusalReaskModel => {
		const { customEffort: effort } = refusalLaunchSettings(target, turn);
		return {
			slot,
			settings: { ...target, ...(effort ? { effort } : {}) },
			toModel: modelMapSlotLabel(slot, localModelEndpoints),
			window: refusalTargetContextWindow(
				target,
				useAgentStore
					.getState()
					.getCapabilitySnapshot(target.provider, getSessionSshRemoteId(session))
			),
		};
	};
	const problemOf = ({ target }: RefusalCandidate) =>
		target.provider === turn.provider ? null : permissionProblem(target.provider, mode);
	const [first, ...rest] = answeringFirst(plan.candidates).filter((one) => !problemOf(one));
	if (!first) {
		const message = plan.candidates.map(problemOf).find(Boolean) ?? '';
		return { ok: false, reason: 'unsupported', message };
	}
	return { ok: true, models: [toModel(first), ...rest.map(toModel)], chain };
}

/** The chain the tab's latest turn is part of, or a new one that starts with it. */
function chainOfTurn(session: Session, tab: AITab, reportedModel?: string): RefusalChain {
	return (
		tab.turnRefusalChain ?? {
			turn: {
				provider: resolveTurnProvider(tab, session),
				model: tab.turnModel,
				reportedModel,
				runOn: tab.turnRunOnTarget,
				effort: tab.turnEffort,
			},
			asked: [],
		}
	);
}

/** How long a Refusal model that failed its check is tried after the others. */
const FAILED_CHECK_MEMORY_MS = 5 * 60 * 1000;

/** When each Refusal model last failed its check, by its spelling. */
const failedChecks = new Map<string, number>();

/** Forget the failed checks, so each test starts with none. */
export function __resetRefusalModelChecks(): void {
	failedChecks.clear();
}

/**
 * The candidates with the ones that just failed a check at the end. They stay in the
 * list: when nothing else answers, one of them may be back.
 */
function answeringFirst(candidates: RefusalCandidates): RefusalCandidates {
	const failed = ({ slot }: RefusalCandidate) => {
		const at = failedChecks.get(formatModelMapSlotSpec(slot));
		return at !== undefined && Date.now() - at < FAILED_CHECK_MEMORY_MS;
	};
	const [first, ...rest] = [
		...candidates.filter((candidate) => !failed(candidate)),
		...candidates.filter(failed),
	];
	return [first, ...rest];
}

/** The part of a conversation a Refusal model needs for `focus`, without secrets. */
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

	const readOnly =
		sent?.readOnlyMode || tab.logs.filter((entry) => entry.source === 'user').pop()?.readOnly;
	const mode = readOnly ? 'readonly' : resolveTabPermissionMode(tab);

	return decideOnTurn<QueuedItem, LogEntry>(
		{
			where: { sessionId, tabId },
			logs: tab.logs,
			sent,
			model: tab.turnModel,
			chain: tab.turnRefusalChain,
			detached: !!tab.turnDetached,
			relevantOnly: settings.refusalSideStepContext === 'relevant',
			plan: (reportedModel) => planTabReask(session, tab, mode, reportedModel),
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

/** How long any Refusal model gets when another waits behind it. */
const READY_TIMEOUT_WITH_NEXT_MS = 60 * 1000;

/**
 * Whether a Refusal model answers right now. Undefined when it does, else why not.
 *
 * Asked before the refused exchange is deleted, with a turn that carries none of the
 * conversation: a server can list its models and still refuse every message (one
 * whose attestation fails does), so only a finished turn counts. It runs where the
 * message would, with the same harness, key and SSH remote. A model that fails goes to
 * the end of the list for a while (`answeringFirst`). `last` when no other follows it.
 */
export async function refusalModelProblem(
	sessionId: string,
	tabId: string,
	{ slot, settings }: Pick<RefusalReaskModel, 'slot' | 'settings'>,
	last: boolean
): Promise<string | undefined> {
	const problem = await checkRefusalModel(sessionId, tabId, settings, last);
	const spec = formatModelMapSlotSpec(slot);
	if (problem) failedChecks.set(spec, Date.now());
	else failedChecks.delete(spec);
	return problem;
}

async function checkRefusalModel(
	sessionId: string,
	tabId: string,
	settings: QueuedTurnSettings,
	last: boolean
): Promise<string | undefined> {
	const session = getSessionById(sessionId);
	const tab = getSessionAiTab(sessionId, tabId);
	if (!session || !tab) return 'The tab is gone.';
	const { model, runOn } = settings;
	const provider = settings.provider ?? resolveTurnProvider(tab, session);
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
				...(last ? {} : { turnTimeoutMs: READY_TIMEOUT_WITH_NEXT_MS }),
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
				timeoutMs: last ? PROVIDER_READY_TIMEOUT_MS : READY_TIMEOUT_WITH_NEXT_MS,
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
		detached: step.detached,
	});
	return outcome.ok ? { ok: true, ...folded } : { ok: false, error: outcome.message };
}

/**
 * The tab settings that keep a Claude Code tab on the Refusal model it was just moved
 * to, or undefined when the tab keeps its own model.
 *
 * Claude refuses a conversation, not only a message: the answer a Refusal model wrote
 * joins the session, and Claude refuses the messages after it too. So going back costs
 * a refusal per message, and the user picks the model again when they want it back.
 *
 * Not for an excerpt: that answer is in a session of its own, and the tab's session does
 * not fit the Refusal model, or the user chose not to send all of it there. Not for
 * another provider either: a tab has no control to change its provider back.
 */
function refusalModelHold(
	tab: AITab,
	session: Session,
	{ provider, model, runOn }: QueuedTurnSettings,
	pill: RefusalSideStep['pill']
): Partial<AITab> | undefined {
	if (pill.excerpt || provider !== 'claude-code') return undefined;
	if (resolveTabProvider(tab, session) !== provider) return undefined;
	if (model) return { runOn, customModel: model };
	const own = tab.customModel ?? projectTabProvider(session, tab).agent.customModel;
	if (runOn?.type === 'source' && isAutoModel(own)) {
		// Auto picks the place itself and would pass over the source.
		const named = tab.turnModel ?? tab.lastReportedModel;
		return named ? { runOn, customModel: named } : undefined;
	}
	// A source names its model, so the tab's own stays stored for the way back. The
	// provider's default model has no name to store over one the tab or agent is set to.
	return runOn?.type === 'source' || !own ? { runOn } : undefined;
}

/**
 * Put the person's message back in the tab, with the pill when it is asked again. A
 * Claude Code tab moves to the model it is asked on here, not when the answer arrives,
 * so a message queued behind it is sent to that model too.
 */
export function restoreRefusedMessage(
	sessionId: string,
	tabId: string,
	message: LogEntry,
	reask?: { itemId: string; pill: RefusalSideStep['pill']; settings: QueuedTurnSettings }
): void {
	const session = getSessionById(sessionId);
	updateAiTab(sessionId, tabId, (tab) => {
		const hold = session && reask && refusalModelHold(tab, session, reask.settings, reask.pill);
		const restored = restoredMessageEntries(
			message,
			{ newId: generateId, now: Date.now },
			reask && { ...reask, pill: { ...reask.pill, ...(hold ? { tabStays: true } : {}) } }
		);
		const added = [restored.message, restored.pill].filter(Boolean) as LogEntry[];
		return { ...tab, ...hold, logs: [...tab.logs, ...added] };
	});
}

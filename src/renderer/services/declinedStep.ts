/**
 * A step the model declined in prose, and the offer to ask the Refusal model.
 *
 * A turn that ends normally can still say "I won't do that part". The exit
 * listener hands every finished turn to {@link checkFinishedTurnForDecline};
 * main flags and judges the reply (`src/main/refusal-check/`), and a declined
 * step becomes a card under that reply.
 *
 * The turn may have sent, bought or changed things, so nothing is deleted and
 * nothing runs again. The follow-up asks for the declined step alone. It goes when
 * the user sends it, or at once when they picked that (`refusalDeclinedStep: 'ask'`),
 * their own request asks for the step, and they wrote nothing since. It carries exactly what the preview shows: the
 * relevant part of the conversation, without secrets, in a provider session of
 * its own. Resuming the tab's session instead would send all of it unread.
 */

import type {
	DeclinedStepCommandRequest,
	DeclinedStepCommandResult,
	DeclinedStepPreview,
	DeclinedStepSummary,
} from '../../shared/declinedStepCommands';
import { endpointModelRunsHere, findLocalModelEndpoint } from '../../shared/local-models/endpoints';
import { REFUSAL_LOG_CONTEXT } from '../../shared/modelRefusal';
import { resolveTabPermissionMode } from '../../shared/agentMetadata';
import {
	declinedStepMessage,
	STEP_NOT_IN_REQUEST,
} from '../../shared/maestro-lib/refusal/declined-step';
import { permissionProblem } from '../../shared/maestro-lib/refusal/unattended';
import { redactForModel } from '../../shared/relevantContext';
import { ipcErrorMessage } from '../../shared/serializeError';
import { getSessionAiTab, getSessionById, updateAiTab } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { AITab, LogEntry, QueuedTurnSettings } from '../types';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { formatModelDisplayName } from '../utils/modelFamily';
import { resolveTurnProvider } from '../utils/providerTabSessions';
import { readFinishedTurn } from './finishedTurn';
import { hostedTargetOf } from './hostedTurns';
import { enqueuePromptForTab } from './queuedPrompt';
import { excerptForReask, planTabReask } from './refusalSideStep';

type DeclinedStepEntry = LogEntry & { declinedStep: NonNullable<LogEntry['declinedStep']> };

const isDeclinedStepEntry = (entry: LogEntry): entry is DeclinedStepEntry => !!entry.declinedStep;

/**
 * Check a turn that just ended well. `tab` is the tab as the turn left it: a
 * queued message may already be running in the live one. Never throws.
 */
export async function checkFinishedTurnForDecline(sessionId: string, tab: AITab): Promise<void> {
	if (!useSettingsStore.getState().refusalSideStepEnabled) return;
	const session = getSessionById(sessionId);
	const turn = readFinishedTurn(tab);
	if (!session || !turn || hostedTargetOf(session)) return;
	const where = { agentId: sessionId, tabId: tab.id };
	// Asked already: the Refusal model's own answer has nobody else to go to.
	if (tab.turnDetached) return;
	const plan = planTabReask(session, tab);
	if (!plan.ok) {
		logger.info('Reply not checked', REFUSAL_LOG_CONTEXT, { ...where, reason: plan.reason });
		return;
	}

	let verdict;
	try {
		verdict = await window.maestro.refusalCheck.evaluate({
			...where,
			turn: { request: turn.request.text, reply: turn.reply.text },
		});
	} catch (error) {
		// Nobody is waiting on the check, so a failure is for the log alone.
		logger.error('Reply not checked', REFUSAL_LOG_CONTEXT, {
			...where,
			reason: ipcErrorMessage(error),
		});
		return;
	}
	if (verdict.status !== 'declined') return;

	const { step, quote, asked } = verdict;
	const offer: DeclinedStepEntry = {
		id: generateId(),
		timestamp: Date.now(),
		source: 'system',
		// Plain-text fallback, and what cross-tab search matches on.
		text: `Declined: ${step}`,
		declinedStep: {
			step,
			quote,
			...(asked ? { asked } : {}),
			status: 'offered',
			...(tab.turnModel ? { fromModel: formatModelDisplayName(tab.turnModel) } : {}),
			...(turn.request.readOnly ? { readOnly: true } : {}),
		},
	};
	updateAiTab(sessionId, tab.id, (current) => {
		const at = current.logs.findIndex((entry) => entry.id === turn.reply.id);
		// The reply was deleted while the model read it.
		if (at === -1) return current;
		return {
			...current,
			logs: [...current.logs.slice(0, at + 1), offer, ...current.logs.slice(at + 1)],
		};
	});
	logger.info('Declined step offered to the Refusal model', REFUSAL_LOG_CONTEXT, {
		...where,
		stepId: offer.id,
	});
	if (useSettingsStore.getState().refusalDeclinedStep === 'ask') {
		askOfferedStep(sessionId, tab.id, offer.id);
	}
}

/** Ask for a step nobody clicked. When it cannot go, the card stays as the offer. */
function askOfferedStep(sessionId: string, tabId: string, stepId: string): void {
	const stays = !findStep(sessionId, tabId, stepId)?.declinedStep.asked
		? STEP_NOT_IN_REQUEST
		: tabMovedOn(sessionId, tabId, stepId)
			? TAB_MOVED_ON
			: null;
	const request = stays
		? { ok: false as const, message: stays }
		: prepareDeclinedStep(sessionId, tabId, stepId);
	const problem = request.ok ? askDeclinedStep(sessionId, tabId, request) : request.message;
	if (!problem) return;
	logger.info('Declined step not asked', REFUSAL_LOG_CONTEXT, {
		agentId: sessionId,
		tabId,
		stepId,
		reason: problem,
	});
}

function findStep(sessionId: string, tabId: string, stepId: string): DeclinedStepEntry | undefined {
	return getSessionAiTab(sessionId, tabId)
		?.logs.filter(isDeclinedStepEntry)
		.find((entry) => entry.id === stepId);
}

function patchStep(
	sessionId: string,
	tabId: string,
	stepId: string,
	patch: Partial<DeclinedStepEntry['declinedStep']>
): void {
	updateAiTab(sessionId, tabId, (tab) => ({
		...tab,
		logs: tab.logs.map((entry) =>
			entry.id === stepId && entry.declinedStep
				? { ...entry, declinedStep: { ...entry.declinedStep, ...patch } }
				: entry
		),
	}));
}

/** Whether the Refusal model runs on this machine. A provider's never does. */
function refusalModelRunsHere(): boolean {
	const { modelMap, localModelEndpoints } = useSettingsStore.getState();
	const slot = modelMap.refusal;
	if (slot.type === 'local') return true;
	if (slot.type !== 'endpoint') return false;
	const found = findLocalModelEndpoint(localModelEndpoints, slot.endpointId);
	return found.ok && endpointModelRunsHere(found.endpoint, slot.model);
}

/** What a send would carry, and what it runs on. The dialog shows `preview`. */
export type DeclinedStepRequest =
	| { ok: true; preview: DeclinedStepPreview; settings: QueuedTurnSettings; readOnly: boolean }
	| { ok: false; message: string };

/** Build the follow-up for a declined step. Sends nothing. */
export function prepareDeclinedStep(
	sessionId: string,
	tabId: string,
	stepId: string,
	note?: string
): DeclinedStepRequest {
	const session = getSessionById(sessionId);
	const tab = getSessionAiTab(sessionId, tabId);
	const entry = findStep(sessionId, tabId, stepId);
	if (!session || !tab || !entry)
		return { ok: false, message: 'That step is no longer in the tab.' };
	if (entry.declinedStep.status === 'sent') {
		return { ok: false, message: `${entry.declinedStep.toModel} was already asked for this step.` };
	}
	const plan = planTabReask(session, tab);
	if (!plan.ok) return { ok: false, message: plan.message };
	const { step, quote, asked, readOnly } = entry.declinedStep;
	// Another provider may not be able to hold the turn to the limit it had.
	const { provider } = plan.settings;
	const problem =
		!provider || provider === resolveTurnProvider(tab, session)
			? null
			: permissionProblem(provider, readOnly ? 'readonly' : resolveTabPermissionMode(tab));
	if (problem) return { ok: false, message: problem };

	const before = tab.logs.slice(0, tab.logs.indexOf(entry));
	const request = before.filter((candidate) => candidate.source === 'user').pop()?.text ?? '';
	const context = excerptForReask(before, `${step}\n${quote}\n${request}`, plan.window);
	const message = redactForModel(declinedStepMessage(step, { asked, note }));
	return {
		ok: true,
		settings: plan.settings,
		readOnly: !!readOnly,
		preview: {
			stepId,
			toModel: plan.toModel,
			runsHere: refusalModelRunsHere(),
			message: message.text,
			context: context.text,
			included: context.included,
			omitted: context.omitted,
			redacted: context.redacted || message.redacted,
			tokens: context.tokens,
		},
	};
}

/** Send a prepared follow-up, word for word. Returns why it could not be sent, or null. */
export function askDeclinedStep(
	sessionId: string,
	tabId: string,
	request: Extract<DeclinedStepRequest, { ok: true }>
): string | null {
	const { preview, settings, readOnly } = request;
	// Two clicks, or a click and the CLI: the step is asked for once.
	const status = findStep(sessionId, tabId, preview.stepId)?.declinedStep.status;
	if (!status || status === 'sent') return 'This step was already asked for, or is gone.';
	const queued = enqueuePromptForTab({
		sessionId,
		tabId,
		text: preview.message,
		turnSettings: settings,
		refusalExcerpt: preview.context,
		// A read-only turn's follow-up must not grant more.
		readOnlyMode: readOnly,
		// The step is a model's words, so an `@name` in it consults nobody.
		planMentions: false,
	});
	if (!queued) return 'The tab is gone.';
	patchStep(sessionId, tabId, preview.stepId, { status: 'sent', toModel: preview.toModel });
	logger.info('Declined step sent to the Refusal model', REFUSAL_LOG_CONTEXT, {
		agentId: sessionId,
		tabId,
		stepId: preview.stepId,
		to: preview.toModel,
		runsHere: preview.runsHere,
		included: preview.included,
		omitted: preview.omitted,
		redacted: preview.redacted,
		tokens: preview.tokens,
	});
	return null;
}

/** Put the offer away. The reply it is about stays. */
export function dismissDeclinedStep(sessionId: string, tabId: string, stepId: string): void {
	if (findStep(sessionId, tabId, stepId)?.declinedStep.status !== 'offered') return;
	patchStep(sessionId, tabId, stepId, { status: 'dismissed' });
	logger.info('Declined step dismissed', REFUSAL_LOG_CONTEXT, {
		agentId: sessionId,
		tabId,
		stepId,
	});
}

function summarize(sessionId: string, tabId: string): DeclinedStepSummary[] {
	return (getSessionAiTab(sessionId, tabId)?.logs ?? [])
		.filter(isDeclinedStepEntry)
		.map(({ id, timestamp, declinedStep }) => ({
			id,
			timestamp,
			step: declinedStep.step,
			quote: declinedStep.quote,
			status: declinedStep.status,
			...(declinedStep.fromModel ? { fromModel: declinedStep.fromModel } : {}),
			...(declinedStep.toModel ? { toModel: declinedStep.toModel } : {}),
		}));
}

const TAB_MOVED_ON = 'Not sent: the tab has a newer message than this step';

/** Whether anything was sent in the tab, or waits to be, after the step was declined. */
function tabMovedOn(sessionId: string, tabId: string, stepId: string): boolean {
	const logs = getSessionAiTab(sessionId, tabId)?.logs ?? [];
	const at = logs.findIndex((entry) => entry.id === stepId);
	const queue = getSessionById(sessionId)?.executionQueue ?? [];
	return (
		logs.slice(at + 1).some((entry) => entry.source === 'user') ||
		queue.some((item) => item.tabId === tabId)
	);
}

/** Run one `maestro-cli tab refusals` command. Expected failures are answers, not throws. */
export function runRemoteDeclinedStepCommand({
	action,
	sessionId,
	tabId,
	stepId,
	note,
	ifLatest,
}: DeclinedStepCommandRequest): DeclinedStepCommandResult {
	if (!getSessionAiTab(sessionId, tabId)) {
		return { success: false, error: `AI tab not found: ${tabId}` };
	}
	const steps = summarize(sessionId, tabId);
	if (action === 'list') return { success: true, steps };

	const matches = stepId
		? steps.filter((step) => step.id.startsWith(stepId))
		: steps.filter((step) => step.status === 'offered').slice(-1);
	const target = matches.find((step) => step.id === stepId) ?? matches[0];
	if (!target) {
		return {
			success: false,
			error: stepId ? `No declined step matches ${stepId}` : 'This tab has no open declined step',
			steps,
		};
	}
	if (matches.length > 1 && target.id !== stepId) {
		return { success: false, error: `${stepId} matches ${matches.length} declined steps`, steps };
	}

	if (action === 'dismiss') {
		if (target.status !== 'offered') {
			return { success: false, error: `This step is already ${target.status}`, steps };
		}
		dismissDeclinedStep(sessionId, tabId, target.id);
		return { success: true, steps: summarize(sessionId, tabId) };
	}
	if (action === 'ask' && ifLatest && tabMovedOn(sessionId, tabId, target.id)) {
		return {
			success: false,
			error: TAB_MOVED_ON,
			steps,
		};
	}
	const request = prepareDeclinedStep(sessionId, tabId, target.id, note);
	if (!request.ok) return { success: false, error: request.message, steps };
	if (action === 'ask') {
		const problem = askDeclinedStep(sessionId, tabId, request);
		if (problem) return { success: false, error: problem, steps };
	}
	return { success: true, preview: request.preview, steps: summarize(sessionId, tabId) };
}

/**
 * The wire format of `maestro-cli tab refusals`: the declined steps of an AI tab, and
 * what a person can do with one (see what would be sent, send it, dismiss it).
 *
 * In `shared/` because all three processes need it: the CLI builds the request,
 * main checks it, and the renderer runs the same functions the card's buttons do
 * (`services/declinedStep.ts`).
 */

export const DECLINED_STEP_COMMAND_ACTIONS = ['list', 'preview', 'ask', 'dismiss'] as const;

export type DeclinedStepCommandAction = (typeof DECLINED_STEP_COMMAND_ACTIONS)[number];

export interface DeclinedStepCommandRequest {
	action: DeclinedStepCommandAction;
	sessionId: string;
	tabId: string;
	/** The offer, by id or unique prefix. Absent: the tab's newest open offer. */
	stepId?: string;
}

export type DeclinedStepStatus = 'offered' | 'sent' | 'dismissed';

export interface DeclinedStepSummary {
	id: string;
	step: string;
	quote: string;
	status: DeclinedStepStatus;
	fromModel?: string;
	toModel?: string;
	timestamp: number;
}

/** Exactly what asking the Refusal model sends. */
export interface DeclinedStepPreview {
	stepId: string;
	/** The Refusal model, as the user names it. */
	toModel: string;
	/** The model runs on this machine, so nothing leaves it. */
	runsHere: boolean;
	/** The message, without secrets. */
	message: string;
	/** The relevant part of the conversation that goes ahead of it, without secrets. */
	context: string;
	/** Messages of the conversation in `context`, and left out of it. */
	included: number;
	omitted: number;
	/** Whether a secret was removed from the message or the context. */
	redacted: boolean;
	tokens: number;
}

export interface DeclinedStepCommandResult {
	success: boolean;
	error?: string;
	/** Every action: the tab's declined steps after it ran, oldest first. */
	steps?: DeclinedStepSummary[];
	/** `preview` and `ask`: what would go, or went. */
	preview?: DeclinedStepPreview;
}

/** Narrow the renderer's answer. A malformed one is a failed command. */
export function normalizeDeclinedStepCommandResult(raw: unknown): DeclinedStepCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'The app returned an invalid response' };
	}
	const result = raw as DeclinedStepCommandResult;
	return { ...result, success: result.success === true };
}

/** Check a request off the wire. */
export function parseDeclinedStepCommandRequest(
	raw: Record<string, unknown>
): { ok: true; request: DeclinedStepCommandRequest } | { ok: false; error: string } {
	const action = DECLINED_STEP_COMMAND_ACTIONS.find((known) => known === raw.action);
	if (!action) {
		return {
			ok: false,
			error: `Unknown action. Use one of: ${DECLINED_STEP_COMMAND_ACTIONS.join(', ')}`,
		};
	}
	const { sessionId, tabId, stepId } = raw;
	if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: 'Missing sessionId' };
	if (typeof tabId !== 'string' || !tabId) return { ok: false, error: 'Missing tabId' };
	if (stepId !== undefined && (typeof stepId !== 'string' || !stepId)) {
		return { ok: false, error: 'Invalid stepId' };
	}
	return { ok: true, request: { action, sessionId, tabId, ...(stepId ? { stepId } : {}) } };
}

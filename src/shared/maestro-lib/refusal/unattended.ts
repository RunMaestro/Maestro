/**
 * A refused turn that no chat tab owns, asked again on the Refusal model: Cue,
 * Auto Run and goal runs, `maestro-cli`, consults and group chats.
 *
 * A tab's refusal is side-stepped by the retry engine, which edits the tab
 * (`side-step.ts`). These turns have no transcript to edit and nobody watching, so
 * the turn itself is run again, and its caller sees one longer turn. At most three
 * attempts:
 *
 *  1. `own`: the turn as it was asked, with the provider's own fallback model off,
 *     so that a refusal reaches Maestro.
 *  2. `refusal-model`: after a refusal, the same request on the Refusal model.
 *  3. `own-fallback`: when that could not run, failed, or refused too, the agent's
 *     own model with the provider's fallback on. This is what the turn would have
 *     done with side-stepping off, so an unattended run never ends worse for it.
 *
 * The refused turn may have run commands. An attempt that follows one resumes its
 * session when it can, so the model sees what was done; a new session gets a list.
 *
 * This decides; the caller runs. `runSideSteppedTurn` is the loop for a caller that
 * awaits a result, and `main/process-manager/refusal-hold.ts` drives the same steps
 * from process events.
 */

import type { RefusalOutcome } from '../../stats-types';
import { getAgentDisplayName } from '../../agentMetadata';
import { readModelMap } from '../../local-models/model-map';
import { parseRunOnTarget } from '../../local-models/run-on';
import {
	REFUSAL_LOG_CONTEXT,
	type RefusedTurnToolCall,
	type TurnRefusal,
} from '../../modelRefusal';
import {
	asRefusalContextMode,
	planRefusalSideStep,
	REFUSAL_CONTEXT_SETTING_KEY,
	refusalContextMisfit,
	refusalTargetContextWindow,
	wouldSideStepRefusal,
	type RefusalTurnTarget,
	type RefusedTurn,
} from '../../refusalSideStep';
import { redactForModel } from '../../relevantContext';
import { describeToolActivity } from '../../toolActivityLabel';
import { logger } from '../host';
import type { LaunchPermissionMode } from '../launch/env';
import { getAgentDefinition } from '../providers/definitions';

/** The one provider that reports a refusal, and that has a fallback model of its own. */
const REPORTS_REFUSALS = 'claude-code';

/** One run of the turn. */
export interface SideStepAttempt {
	kind: 'own' | 'refusal-model' | 'own-fallback';
	prompt: string;
	/** The provider session to resume. Absent: a new one. */
	resumeSessionId?: string;
	/** What to run on in place of the agent's own settings. Set for `refusal-model` only. */
	target?: RefusalTurnTarget;
	/** Keep the provider from answering a refusal on a model of its own choice. */
	disableProviderFallback: boolean;
}

/** How an attempt ended, as far as the next step depends on it. */
export interface EndedAttempt {
	/** What the turn's refusals came to, when it had any. */
	refusal?: TurnRefusal;
	succeeded: boolean;
	/** The user stopped it, or its time is up: nothing may follow. */
	stopped: boolean;
	/** The provider session it ran in. */
	sessionId?: string;
}

/** A turn about to start, and what its caller lends. */
export interface UnattendedTurn {
	/** The settings. Read again at a refusal, so a change applies to the running turn. */
	read(key: string): unknown;
	turn: Omit<RefusedTurn, 'reportedModel' | 'runOn'> & { runOn?: unknown };
	prompt: string;
	/** The provider session the turn resumes, when it is not the first of its conversation. */
	resumeSessionId?: string;
	/** Names the turn in the log. */
	where: Record<string, unknown>;
	/** The window a saved endpoint reports for a model, when it can be asked. */
	reportedWindow?(endpointId: string, model: string): Promise<number | undefined>;
	/** Why this caller cannot run a turn on `target`, or null when it can. */
	cannotRun?(target: RefusalTurnTarget): string | null;
	/**
	 * What the turn may do. Another provider gets the turn only when its CLI enforces
	 * that. Absent: the provider's unattended default, which asks for no approval.
	 */
	permissionMode?(): LaunchPermissionMode | undefined | Promise<LaunchPermissionMode | undefined>;
	/** Settle the refusal's statistics row. */
	recordOutcome?(eventId: string, outcome: RefusalOutcome): void;
	/** Tell the caller's own log, in one sentence, what happens next. */
	notify?(message: string): void;
}

export interface UnattendedSideStep {
	first: SideStepAttempt;
	/** What follows an attempt, or null when its result is the turn's result. */
	next(ended: EndedAttempt): Promise<SideStepAttempt | null>;
}

/** The steps for a turn, or null when a refusal of it would not be side-stepped. */
export function createUnattendedSideStep(input: UnattendedTurn): UnattendedSideStep | null {
	if (input.turn.provider !== REPORTS_REFUSALS) return null;
	if (!wouldSideStepRefusal(input.read, input.turn)) return null;

	const first: SideStepAttempt = {
		kind: 'own',
		prompt: input.prompt,
		...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
		disableProviderFallback: true,
	};
	let current = first;
	let refused: { refusal: TurnRefusal; sessionId?: string } | undefined;

	const say = (message: string, data: Record<string, unknown> = {}) => {
		logger.info(message, REFUSAL_LOG_CONTEXT, { ...input.where, ...data });
		input.notify?.(message);
	};
	const settle = (outcome: RefusalOutcome) => {
		const eventId = refused?.refusal.refusal.eventId;
		if (eventId) input.recordOutcome?.(eventId, outcome);
	};

	/** The request again on the agent's own model, as if side-stepping were off. */
	const ownFallback = (reason: string, reaskStarted: boolean): SideStepAttempt | null => {
		settle('side-step-failed');
		const runOn = parseRunOnTarget(input.turn.runOn);
		if (!runOn.ok || runOn.target.type !== 'provider') {
			say(`Refusal not side-stepped: ${reason}`);
			return null;
		}
		say(`Refusal not side-stepped: ${reason} Asking the agent's own model with its own fallback.`);
		return {
			kind: 'own-fallback',
			...continuation(input, refused, { resume: true, reaskStarted }),
			disableProviderFallback: false,
		};
	};

	const afterRefusal = async (refusal: TurnRefusal): Promise<SideStepAttempt | null> => {
		const map = readModelMap(input.read);
		const runOn = parseRunOnTarget(input.turn.runOn);
		// `wouldSideStepRefusal` read the same value, so a malformed one never gets here.
		const turn: RefusedTurn = {
			provider: input.turn.provider,
			model: input.turn.model,
			reportedModel: refusal.refusal.model,
			...(runOn.ok ? { runOn: runOn.target } : {}),
		};
		if (!wouldSideStepRefusal(input.read, input.turn)) {
			return ownFallback('It was turned off during the turn.', false);
		}
		const slot = map.refusal;
		const window =
			slot.type === 'endpoint'
				? await input.reportedWindow?.(slot.endpointId, slot.model)
				: undefined;
		const plan = planRefusalSideStep(map, turn, window);
		if (!plan.ok) return ownFallback(plan.message, false);
		const { target } = plan;
		const problem =
			input.cannotRun?.(target) ??
			(target.provider === input.turn.provider
				? null
				: permissionProblem(target.provider, await input.permissionMode?.()));
		if (problem) return ownFallback(problem, false);

		const notWhole = wholeSessionProblem(input, target, refusal);
		if (notWhole && input.resumeSessionId) {
			// The request leans on a conversation the Refusal model would not see.
			return ownFallback(`${notWhole} The turn belongs to a longer conversation.`, false);
		}
		const name = target.runOn.type === 'source' ? target.runOn.model : target.model;
		say(`The model refused. Asking ${name ?? target.provider} instead.`, {
			session: notWhole ? 'new' : 'resumed when it holds work',
			...(notWhole ? { why: notWhole } : {}),
			toolCalls: refusal.toolCalls?.length ?? 0,
		});
		return {
			kind: 'refusal-model',
			...continuation(input, refused, { resume: !notWhole, reaskStarted: false }),
			target,
			disableProviderFallback: false,
		};
	};

	const decide = async (ended: EndedAttempt): Promise<SideStepAttempt | null> => {
		const refusal = ended.refusal && !ended.refusal.recovered ? ended.refusal : undefined;
		if (ended.stopped) return null;
		if (current.kind === 'own') {
			if (!refusal) return null;
			refused = { refusal, sessionId: ended.sessionId };
			return afterRefusal(refusal);
		}
		if (current.kind === 'refusal-model') {
			if (refusal) return ownFallback('The Refusal model refused too.', true);
			if (!ended.succeeded) return ownFallback('The Refusal model did not finish the turn.', true);
			settle('side-stepped');
			say('The Refusal model answered.');
		}
		return null;
	};

	return {
		first,
		async next(ended) {
			const attempt = await decide(ended);
			if (attempt) current = attempt;
			return attempt;
		},
	};
}

/**
 * Why `provider` cannot hold a turn to `mode`, or null when it can. A provider that
 * only takes a limit as an instruction, or that bypasses approvals in every batch
 * turn, would give the second attempt more access than the user gave the turn.
 */
export function permissionProblem(
	provider: string,
	mode: LaunchPermissionMode | undefined
): string | null {
	if (mode === undefined || mode === 'full') return null;
	const definition = getAgentDefinition(provider);
	const enforced =
		mode === 'readonly'
			? definition?.readOnlyCliEnforced === true
			: definition?.skipBatchModeArgsInStandardMode === true;
	return enforced
		? null
		: `${getAgentDisplayName(provider)} cannot enforce the turn's ${mode === 'readonly' ? 'read-only' : 'Standard'} permission mode.`;
}

/** Why the refused session cannot go to `target` whole, or null when it can. */
function wholeSessionProblem(
	input: UnattendedTurn,
	target: RefusalTurnTarget,
	refusal: TurnRefusal
): string | null {
	if (target.provider !== input.turn.provider) {
		return 'The Refusal model runs in another provider, which cannot read the session.';
	}
	if (asRefusalContextMode(input.read(REFUSAL_CONTEXT_SETTING_KEY)) === 'relevant') {
		return 'Settings say to send only the relevant part.';
	}
	return refusalContextMisfit(
		{ tokens: refusal.contextTokens ?? 0 },
		refusalTargetContextWindow(target)
	);
}

/** The request for an attempt that follows a refused one, and the session it goes to. */
function continuation(
	input: UnattendedTurn,
	refused: { refusal: TurnRefusal; sessionId?: string } | undefined,
	{ resume, reaskStarted }: { resume: boolean; reaskStarted: boolean }
): Pick<SideStepAttempt, 'prompt' | 'resumeSessionId'> {
	const calls = refused?.refusal.toolCalls ?? [];
	const worked = calls.length > 0 || reaskStarted;
	// Nothing was done and nothing came before, so a clean session is the same turn again.
	if (!worked && !input.resumeSessionId) return { prompt: input.prompt };

	const sessionId = resume ? (refused?.sessionId ?? input.resumeSessionId) : undefined;
	return {
		prompt: worked ? `${input.prompt}\n\n${continueNote(calls, !!sessionId)}` : input.prompt,
		...(sessionId ? { resumeSessionId: sessionId } : {}),
	};
}

/**
 * After the request and not before it: a request can be a slash command, which a
 * provider reads only at the start.
 */
function continueNote(calls: readonly RefusedTurnToolCall[], inSession: boolean): string {
	const done =
		inSession || calls.length === 0
			? ['An earlier attempt at this request was cut off before it finished.']
			: [
					'An earlier attempt at this request was cut off before it finished. These steps ran:',
					'',
					...calls.map((call) => `- ${describeCall(call)}`),
					'',
				];
	return [
		'---',
		...done,
		'What it changed is still in place. Continue from there: check the current state first, and do not repeat a step that changed or sent something.',
	].join('\n');
}

function describeCall({ name, input }: RefusedTurnToolCall): string {
	const { verb, target } = describeToolActivity(name, input);
	return redactForModel(`${verb} ${target}`.trim()).text;
}

/**
 * Run a turn and, when its model refuses, what follows. `attempt` runs it once; it
 * gets undefined when the turn is not one to side-step, and then runs once as asked.
 */
export async function runSideSteppedTurn<Result>(
	sideStep: UnattendedSideStep | null,
	attempt: (step: SideStepAttempt | undefined) => Promise<Result>,
	describe: (result: Result) => EndedAttempt
): Promise<Result> {
	if (!sideStep) return attempt(undefined);
	let result = await attempt(sideStep.first);
	for (;;) {
		const next = await sideStep.next(describe(result));
		if (!next) return result;
		result = await attempt(next);
	}
}

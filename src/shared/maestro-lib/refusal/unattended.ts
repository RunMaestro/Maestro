/**
 * A refused turn that no chat tab owns, asked again on the Refusal models: Cue,
 * Auto Run and goal runs, `maestro-cli`, consults and group chats.
 *
 * A tab's refusal is side-stepped by the retry engine, which edits the tab
 * (`side-step.ts`). These turns have no transcript to edit and nobody watching, so
 * the turn itself is run again, and its caller sees one longer turn. The attempts:
 *
 *  1. `own`: the turn as it was asked, with the provider's own fallback model off,
 *     so that a refusal reaches Maestro.
 *  2. `refusal-model`: after a refusal, the same request on the first Refusal model
 *     that can take it, then on the next when it fails or refuses too.
 *  3. `own-fallback`: when none of them could run or answer, the agent's own model with the provider's fallback on. This is what the turn would have
 *     done with side-stepping off, so an unattended run never ends worse for it.
 *
 * A Refusal model can also refuse in prose, on a turn that ends well. Its reply is
 * judged (`UnattendedTurn.judge`) only while another model is left, and only when the
 * turn ran no tool: work that was done is not started over for one declined step.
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
import { formatModelMapSlotSpec, readModelMap } from '../../local-models/model-map';
import { parseRunOnTarget } from '../../local-models/run-on';
import {
	REFUSAL_LOG_CONTEXT,
	type RefusedTurnToolCall,
	type TurnRefusal,
} from '../../modelRefusal';
import type { RefusalCheckTurn, RefusalCheckVerdict } from '../../proseRefusal';
import {
	asRefusalContextMode,
	planRefusalModel,
	REFUSAL_CONTEXT_SETTING_KEY,
	REFUSAL_SIDE_STEP_SETTING_KEY,
	refusalContextMisfit,
	refusalModelsLeft,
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
	/** What it answered. */
	reply?: string;
	/** Whether it ran a tool. Absent when the caller cannot tell, which counts as yes. */
	usedTools?: boolean;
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
	/** Whether a reply declined the request in prose (`check-reply.ts`), on the user's own machines. */
	judge?(turn: RefusalCheckTurn): Promise<RefusalCheckVerdict>;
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
	/** What the Refusal models did before they were passed on from. */
	const since: WorkSince = { calls: [], unlisted: false };
	/** The Refusal models that were tried or passed over, and why each could not take the turn. */
	const asked: string[] = [];
	const passedOver: string[] = [];

	const say = (message: string, data: Record<string, unknown> = {}) => {
		logger.info(message, REFUSAL_LOG_CONTEXT, { ...input.where, ...data });
		input.notify?.(message);
	};
	const settle = (outcome: RefusalOutcome) => {
		const eventId = refused?.refusal.refusal.eventId;
		if (eventId) input.recordOutcome?.(eventId, outcome);
	};

	/** The request again on the agent's own model, as if side-stepping were off. */
	const ownFallback = (reason: string): SideStepAttempt | null => {
		settle('side-step-failed');
		const runOn = parseRunOnTarget(input.turn.runOn);
		if (!runOn.ok || runOn.target.type !== 'provider') {
			say(`Refusal not side-stepped: ${reason}`);
			return null;
		}
		say(`Refusal not side-stepped: ${reason} Asking the agent's own model with its own fallback.`);
		return {
			kind: 'own-fallback',
			...continuation(input, refused, since, { resume: true }),
			disableProviderFallback: false,
		};
	};

	/**
	 * The request on the next Refusal model that can take it, else on the agent's own.
	 * `reason` is why the attempt before it did not settle the turn.
	 */
	const nextModel = async (
		refusal: TurnRefusal,
		reason?: string
	): Promise<SideStepAttempt | null> => {
		const giveUp = (why: string) =>
			ownFallback([reason, ...passedOver, why].filter(Boolean).join(' '));
		const runOn = parseRunOnTarget(input.turn.runOn);
		// `wouldSideStepRefusal` read the same value, so a malformed one never gets here.
		const turn: RefusedTurn = {
			provider: input.turn.provider,
			model: input.turn.model,
			reportedModel: refusal.refusal.model,
			...(runOn.ok ? { runOn: runOn.target } : {}),
		};
		if (input.read(REFUSAL_SIDE_STEP_SETTING_KEY) !== true) {
			return giveUp('It was turned off during the turn.');
		}
		const left = refusalModelsLeft(readModelMap(input.read).refusal, asked);
		if (!left.ok) return giveUp(left.reason === 'all-asked' ? '' : left.message);

		for (const slot of left.models) {
			asked.push(formatModelMapSlotSpec(slot));
			const window =
				slot.type === 'endpoint'
					? await input.reportedWindow?.(slot.endpointId, slot.model)
					: undefined;
			const plan = planRefusalModel(slot, turn, window);
			if (!plan.ok) {
				passedOver.push(plan.message);
				continue;
			}
			const { target } = plan;
			const notWhole = wholeSessionProblem(input, target, refusal);
			const problem =
				(await cannotTake(input, target)) ??
				// The request leans on a conversation this model would not see.
				(notWhole && input.resumeSessionId
					? `${notWhole} The turn belongs to a longer conversation.`
					: null);
			if (problem) {
				passedOver.push(problem);
				continue;
			}
			const name =
				(target.runOn.type === 'source' ? target.runOn.model : target.model) ?? target.provider;
			say(`${reason ?? 'The model refused.'} Asking ${name} instead.`, {
				session: notWhole ? 'new' : 'resumed when it holds work',
				...(notWhole ? { why: notWhole } : {}),
				...(passedOver.length > 0 ? { passedOver: [...passedOver] } : {}),
				toolCalls: refusal.toolCalls?.length ?? 0,
			});
			return {
				kind: 'refusal-model',
				...continuation(input, refused, since, { resume: !notWhole }),
				target,
				disableProviderFallback: false,
			};
		}
		return giveUp('');
	};

	/** Whether the Refusal model's reply declines the request, while another model is left. */
	const declinedInProse = async (ended: EndedAttempt): Promise<boolean> => {
		if (!input.judge || !ended.reply || !ranNoTool(current, ended)) return false;
		if (!refusalModelsLeft(readModelMap(input.read).refusal, asked).ok) return false;
		const verdict = await input.judge({ request: input.prompt, reply: ended.reply });
		return verdict.status === 'declined';
	};

	const decide = async (ended: EndedAttempt): Promise<SideStepAttempt | null> => {
		const refusal = ended.refusal && !ended.refusal.recovered ? ended.refusal : undefined;
		if (ended.stopped) return null;
		if (current.kind === 'own') {
			if (!refusal) return null;
			refused = { refusal, sessionId: ended.sessionId };
			return nextModel(refusal);
		}
		if (current.kind === 'refusal-model' && refused) {
			if (refusal) {
				since.calls.push(...(refusal.toolCalls ?? []));
				return nextModel(refused.refusal, 'The Refusal model refused too.');
			}
			if (!ended.succeeded) {
				// A turn that failed has no list of its steps.
				if (!ranNoTool(current, ended)) since.unlisted = true;
				return nextModel(refused.refusal, 'The Refusal model did not finish the turn.');
			}
			if (await declinedInProse(ended)) {
				return nextModel(refused.refusal, 'The Refusal model declined in its reply.');
			}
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

/** Whether it is certain that a turn on `provider` ran no tool. Not known counts as no. */
export function provesNoTool(provider: string, usedTools: boolean | undefined): boolean {
	return usedTools === false && getAgentDefinition(provider)?.toolCallsUnreported !== true;
}

function ranNoTool({ target }: SideStepAttempt, { usedTools }: EndedAttempt): boolean {
	return !!target && provesNoTool(target.provider, usedTools);
}

/** Why this caller's turn cannot run on `target`, or null when it can. */
export async function cannotTake(
	input: Pick<UnattendedTurn, 'turn' | 'cannotRun' | 'permissionMode'>,
	target: RefusalTurnTarget
): Promise<string | null> {
	const problem = input.cannotRun?.(target);
	if (problem || target.provider === input.turn.provider) return problem ?? null;
	return permissionProblem(target.provider, await input.permissionMode?.());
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

/** What was done after the refused turn, by the models asked since. */
interface WorkSince {
	calls: RefusedTurnToolCall[];
	/** One of them may have done something that is not in `calls`. */
	unlisted: boolean;
}

/** The request for an attempt that follows a refused one, and the session it goes to. */
function continuation(
	input: UnattendedTurn,
	refused: { refusal: TurnRefusal; sessionId?: string } | undefined,
	since: WorkSince,
	{ resume }: { resume: boolean }
): Pick<SideStepAttempt, 'prompt' | 'resumeSessionId'> {
	const calls = refused?.refusal.toolCalls ?? [];
	const worked = calls.length > 0 || since.calls.length > 0 || since.unlisted;
	// Nothing was done and nothing came before, so a clean session is the same turn again.
	if (!worked && !input.resumeSessionId) return { prompt: input.prompt };

	const sessionId = resume ? (refused?.sessionId ?? input.resumeSessionId) : undefined;
	return {
		// The session holds the refused turn's steps, and none of another session's.
		prompt: worked
			? `${input.prompt}\n\n${continueNote([...(sessionId ? [] : calls), ...since.calls], since.unlisted)}`
			: input.prompt,
		...(sessionId ? { resumeSessionId: sessionId } : {}),
	};
}

/**
 * After the request and not before it: a request can be a slash command, which a
 * provider reads only at the start.
 */
function continueNote(calls: readonly RefusedTurnToolCall[], unlisted: boolean): string {
	const done =
		calls.length === 0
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
		...(unlisted ? ['It may have run steps that are not listed here.'] : []),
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

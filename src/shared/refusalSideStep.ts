/**
 * Automatic refusal side-stepping: when a model refuses a chat message, Maestro
 * takes the message and the refusal out of the conversation, asks the Model
 * Map's Refusal model the same question, and leaves the tab on its own model.
 *
 * This module decides WHERE the message is asked again. It is shared because two
 * processes must agree: the renderer arms the recovery of a chat tab
 * (`renderer/stores/retryStore.ts`) and main, for the same turns, tells Claude
 * Code not to pick a fallback model of its own (`handle-spawn.ts`). A turn with no
 * tab (Cue, Auto Run, the CLI, consults, group chats) is planned here too, by
 * `maestro-lib/refusal/unattended.ts`.
 *
 * The answer is a set of per-turn settings. Nothing on the tab changes, so there
 * is nothing to switch back.
 */

import type { AgentCapabilitiesSnapshot } from './agentCapabilities';
import { getContextWindowForAgent } from './agentConstants';
import { isValidAgentId, type AgentId } from './agentIds';
import { getAgentDisplayName } from './agentMetadata';
import { formatContextWindow, formatTokensCompact } from './formatters';
import { MODEL_SERVER_ENDPOINT_ID } from './local-models/model-server';
import {
	isModelMapSlotSet,
	readModelMap,
	type ModelMap,
	type ModelMapSlot,
} from './local-models/model-map';
import {
	agentRunOnSupport,
	formatRunOnSpec,
	parseRunOnTarget,
	RUN_ON_DEFAULT_CONTEXT_TOKENS,
	runOnDefaultContextTokens,
	type RunOnTarget,
} from './local-models/run-on';
import { normalizeModelId, sameModel } from './modelPricing';

/** The setting behind the toggle at the top of System Two. Off by default. */
export const REFUSAL_SIDE_STEP_SETTING_KEY = 'refusalSideStepEnabled';

/** The setting behind {@link RefusalContextMode}. */
export const REFUSAL_CONTEXT_SETTING_KEY = 'refusalSideStepContext';

/**
 * How much of the conversation goes with a message asked again:
 *
 * - `auto`: the whole session, or only the relevant part (`relevantContext.ts`)
 *   when the session is too large for the Refusal model's window.
 * - `relevant`: always only the relevant part, in a session of its own. It is
 *   smaller, and secrets are removed; a resumed session goes as it is.
 */
export const REFUSAL_CONTEXT_MODES = ['auto', 'relevant'] as const;

export type RefusalContextMode = (typeof REFUSAL_CONTEXT_MODES)[number];

export const DEFAULT_REFUSAL_CONTEXT_MODE: RefusalContextMode = 'auto';

/** Read a stored mode; anything unknown is the default. */
export function asRefusalContextMode(value: unknown): RefusalContextMode {
	return REFUSAL_CONTEXT_MODES.find((mode) => mode === value) ?? DEFAULT_REFUSAL_CONTEXT_MODE;
}

/** The setting behind {@link DeclinedStepMode}. */
export const DECLINED_STEP_SETTING_KEY = 'refusalDeclinedStep';

/**
 * What happens to a step the model declined in the words of a finished reply:
 *
 * - `offer`: a card under the reply, and the user sends it.
 * - `ask`: the Refusal model is asked for the step at once. For a user who is not in
 *   the app, such as one whose messages arrive through `maestro-cli`.
 */
export const DECLINED_STEP_MODES = ['offer', 'ask'] as const;

export type DeclinedStepMode = (typeof DECLINED_STEP_MODES)[number];

/** Read a stored mode. Anything unknown is `offer`, which sends nothing. */
export function asDeclinedStepMode(value: unknown): DeclinedStepMode {
	return DECLINED_STEP_MODES.find((mode) => mode === value) ?? 'offer';
}

/**
 * Claude Code's documented switch for its own refusal fallback. Set on a turn
 * Maestro will side-step, so the refusal reaches Maestro and the user's chosen
 * model answers rather than one Claude Code picks.
 */
export const CLAUDE_DISABLE_REFUSAL_FALLBACK_ENV = 'CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK';

/** Add the variable that keeps Claude Code's fallback off. The user's own value wins. */
export function withoutProviderFallback(
	env: Record<string, string> | undefined
): Record<string, string> {
	return { [CLAUDE_DISABLE_REFUSAL_FALLBACK_ENV]: '1', ...env };
}

/** What the refused turn ran on. */
export interface RefusedTurn {
	provider: string;
	/** The model the turn was sent with. Absent when it ran on the provider's default. */
	model?: string;
	/** The model that answered, as the provider named it. Known only once it has. */
	reportedModel?: string;
	runOn?: RunOnTarget;
}

/** The per-turn settings that send one message to the Refusal model. */
export interface RefusalTurnTarget {
	provider: AgentId;
	/** Absent for the provider's default model, and for a model source, which names its own. */
	model?: string;
	runOn: RunOnTarget;
}

/**
 * The launch settings that put a turn on `target`, in place of the turn's own. An
 * effort belongs to its provider's models, so it does not go to a model source or
 * to another provider.
 */
export function refusalLaunchSettings(
	target: RefusalTurnTarget,
	turn: { provider: string; effort?: string }
): { customModel?: string; customEffort?: string; runOn: RunOnTarget } {
	const keepsEffort = target.provider === turn.provider && target.runOn.type === 'provider';
	return {
		customModel: target.model,
		customEffort: keepsEffort ? turn.effort : undefined,
		runOn: target.runOn,
	};
}

export type RefusalSideStepPlan =
	| { ok: true; target: RefusalTurnTarget }
	| { ok: false; reason: 'not-set' | 'same-model' | 'unsupported'; message: string };

const PROVIDER: RunOnTarget = Object.freeze({ type: 'provider' });

/** Whether `id` names the model an alias points at: `opus` and `claude-opus-5-6`. */
function isAliasOf(alias: string, id: string): boolean {
	return normalizeModelId(id)
		.split(/[^a-z0-9]+/)
		.includes(normalizeModelId(alias));
}

/**
 * Why asking `target` could reach the model that refused, or null when it cannot.
 *
 * A provider's default model has no name here: the plan, the account or the CLI's
 * own config decides it. So a slot that names the turn's own provider and no model
 * is turned down, whatever the turn ran on. The other way round is known once the
 * provider has named the model that answered.
 */
function sameModelProblem(target: RefusalTurnTarget, turn: RefusedTurn): string | null {
	const same = 'The Refusal model is the model that refused. Pick a different one.';
	const runOn = turn.runOn ?? PROVIDER;
	if (target.provider !== turn.provider) return null;
	if (formatRunOnSpec(target.runOn) !== formatRunOnSpec(runOn)) return null;
	// A source names its model itself; whatever the harness was set to is not used.
	if (runOn.type === 'source') return same;

	const asked = target.model?.trim();
	const sent = turn.model?.trim();
	const answered = turn.reportedModel?.trim();
	if (!asked) {
		if (!sent) return same;
		return (
			`The Refusal model is ${getAgentDisplayName(target.provider)}'s default model, which can be ` +
			'the one that refused. Pick one of its models in Settings > Models > System Two.'
		);
	}
	if ([sent, answered].some((model) => model && sameModel(asked, model))) return same;
	// The default is the newest of its line, which is what an alias names too.
	return !sent && answered && isAliasOf(asked, answered) ? same : null;
}

function slotTarget(
	slot: ModelMapSlot,
	turn: RefusedTurn,
	reportedContextTokens: number | undefined
): RefusalSideStepPlan {
	if (slot.type === 'provider') {
		if (!slot.agentId || !isValidAgentId(slot.agentId)) {
			return {
				ok: false,
				reason: 'unsupported',
				message: `The Refusal model names an agent Maestro does not know: "${slot.agentId ?? ''}".`,
			};
		}
		return {
			ok: true,
			target: {
				provider: slot.agentId,
				...(slot.modelId ? { model: slot.modelId } : {}),
				runOn: PROVIDER,
			},
		};
	}
	// A bare model cannot run an agent turn. The tab's own harness does, pointed at it.
	const support = agentRunOnSupport(turn.provider);
	if (!support.supported || !isValidAgentId(turn.provider)) {
		return {
			ok: false,
			reason: 'unsupported',
			message: `${getAgentDisplayName(turn.provider)} cannot run on the Refusal model.${
				support.supported ? '' : ` ${support.reason}`
			}`,
		};
	}
	const source =
		slot.type === 'local'
			? { endpointId: MODEL_SERVER_ENDPOINT_ID, model: slot.modelId }
			: { endpointId: slot.endpointId, model: slot.model };
	return {
		ok: true,
		target: {
			provider: turn.provider,
			runOn: {
				type: 'source',
				...source,
				contextTokens: runOnDefaultContextTokens(source, reportedContextTokens),
			},
		},
	};
}

/**
 * Where a refused turn is asked again, or why it cannot be.
 * `reportedContextTokens` is what the Refusal model's endpoint says it holds.
 * Without it an endpoint model is launched at the smallest agent window.
 */
export function planRefusalSideStep(
	map: ModelMap,
	turn: RefusedTurn,
	reportedContextTokens?: number
): RefusalSideStepPlan {
	const slot = map.refusal;
	if (!isModelMapSlotSet('refusal', slot)) {
		return {
			ok: false,
			reason: 'not-set',
			message: 'No Refusal model is set. Pick one in Settings > Models > System Two.',
		};
	}
	const plan = slotTarget(slot, turn, reportedContextTokens);
	const problem = plan.ok ? sameModelProblem(plan.target, turn) : null;
	return problem ? { ok: false, reason: 'same-model', message: problem } : plan;
}

/**
 * Whether a turn about to launch would be side-stepped if it were refused, from
 * any settings reader. `runOn` is the launch's stored target, read here; a
 * malformed one answers false, because that launch is refused anyway. The
 * re-asked turn itself also answers false: it already runs on the Refusal model.
 * The model of a turn on the provider's default is not known before it answers, so
 * the renderer can still turn that one down.
 */
export function wouldSideStepRefusal(
	read: (key: string) => unknown,
	turn: Omit<RefusedTurn, 'runOn'> & { runOn?: unknown }
): boolean {
	if (read(REFUSAL_SIDE_STEP_SETTING_KEY) !== true) return false;
	const runOn = parseRunOnTarget(turn.runOn);
	return runOn.ok && planRefusalSideStep(readModelMap(read), { ...turn, runOn: runOn.target }).ok;
}

/**
 * The share of the Refusal model's window the conversation may already fill
 * when the message is asked again. The re-ask resumes the whole provider
 * session, and the harness needs the rest for the message, its tool calls and
 * the reply: Claude Code holds back an output budget (`runOnOutputTokens`) and
 * a compaction buffer, about half of a 40K window. Past this, Claude Code
 * compacts on every request ("Autocompact is thrashing") and the turn ends
 * "Prompt is too long": measured 2026-12-21, a 26K-45K session re-asked on a
 * 40K Ollama model thrashed for 15 minutes.
 */
export const REFUSAL_REASK_MAX_CONTEXT_FILL = 0.5;

/**
 * The window the re-asked turn runs in: the size a model source is launched at,
 * else the provider's window for the model (`getContextWindowForAgent`). Zero
 * when unknown.
 */
export function refusalTargetContextWindow(
	target: RefusalTurnTarget,
	snapshot?: AgentCapabilitiesSnapshot
): number {
	if (target.runOn.type === 'source') {
		return target.runOn.contextTokens ?? runOnDefaultContextTokens(target.runOn);
	}
	return getContextWindowForAgent(target.provider, snapshot, { model: target.model });
}

/**
 * Why the whole conversation cannot go to the Refusal model, or null when it
 * fits. For the log: the relevant part goes instead. `context` is the tab's
 * context reading (the gauge's); a missing reading or an unknown window is no
 * evidence of a misfit, so it passes.
 */
export function refusalContextMisfit(
	context: { tokens: number; window?: number } | null | undefined,
	targetWindow: number
): string | null {
	if (!context || !(context.tokens > 0) || !(targetWindow > 0)) return null;
	if (context.tokens <= targetWindow * REFUSAL_REASK_MAX_CONTEXT_FILL) return null;
	const own = context.window ? ` of its ${formatContextWindow(context.window)} window` : '';
	return (
		`The conversation fills ${formatTokensCompact(context.tokens)} tokens${own}, too much for ` +
		`the Refusal model's ${formatContextWindow(targetWindow)} window.`
	);
}

/**
 * The share of the Refusal model's window an excerpt may fill. Smaller than a
 * resumed session's share: that reading includes the harness's own prompt and
 * tools, and an excerpt goes on top of them.
 */
const EXCERPT_WINDOW_SHARE = 0.15;

/** The most an excerpt may hold on any window: it is the relevant part, not a copy. */
const EXCERPT_MAX_TOKENS = 16_000;

/** How many tokens of conversation the relevant part may hold for this window. */
export function refusalExcerptBudget(targetWindow: number): number {
	const window = targetWindow > 0 ? targetWindow : RUN_ON_DEFAULT_CONTEXT_TOKENS;
	return Math.min(EXCERPT_MAX_TOKENS, Math.floor(window * EXCERPT_WINDOW_SHARE));
}

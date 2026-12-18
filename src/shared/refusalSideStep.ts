/**
 * Automatic refusal side-stepping: when a model refuses a chat message, Maestro
 * takes the message and the refusal out of the conversation, asks the Model
 * Map's Refusal model the same question, and leaves the tab on its own model.
 *
 * This module decides WHERE the message is asked again. It is shared because two
 * processes must agree: the renderer arms the recovery
 * (`renderer/stores/retryStore.ts`) and main, for the same turns, tells Claude
 * Code not to pick a fallback model of its own (`handle-spawn.ts`).
 *
 * The answer is a set of per-turn settings. Nothing on the tab changes, so there
 * is nothing to switch back.
 */

import { isValidAgentId, type AgentId } from './agentIds';
import { getAgentDisplayName } from './agentMetadata';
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
	runOnDefaultContextTokens,
	type RunOnTarget,
} from './local-models/run-on';

/** The setting behind the toggle at the top of System Two. Off by default. */
export const REFUSAL_SIDE_STEP_SETTING_KEY = 'refusalSideStepEnabled';

/**
 * Claude Code's documented switch for its own refusal fallback. Set on a turn
 * Maestro will side-step, so the refusal reaches Maestro and the user's chosen
 * model answers rather than one Claude Code picks.
 */
export const CLAUDE_DISABLE_REFUSAL_FALLBACK_ENV = 'CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK';

/** What the refused turn ran on. */
export interface RefusedTurn {
	provider: string;
	model?: string;
	runOn?: RunOnTarget;
}

/** The per-turn settings that send one message to the Refusal model. */
export interface RefusalTurnTarget {
	provider: AgentId;
	/** Absent for the provider's default model, and for a model source, which names its own. */
	model?: string;
	runOn: RunOnTarget;
}

export type RefusalSideStepPlan =
	| { ok: true; target: RefusalTurnTarget }
	| { ok: false; reason: 'not-set' | 'same-model' | 'unsupported'; message: string };

const PROVIDER: RunOnTarget = Object.freeze({ type: 'provider' });

function targetKey(target: { provider: string; model?: string; runOn?: RunOnTarget }): string {
	const runOn = target.runOn ?? PROVIDER;
	// A source names its model itself; whatever the harness was set to is not used.
	const model = runOn.type === 'source' ? '' : (target.model ?? '').trim().toLowerCase();
	return [target.provider, formatRunOnSpec(runOn), model].join('|');
}

function slotTarget(slot: ModelMapSlot, turn: RefusedTurn): RefusalSideStepPlan {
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
			runOn: { type: 'source', ...source, contextTokens: runOnDefaultContextTokens(source) },
		},
	};
}

/** Where a refused turn is asked again, or why it cannot be. */
export function planRefusalSideStep(map: ModelMap, turn: RefusedTurn): RefusalSideStepPlan {
	const slot = map.refusal;
	if (!isModelMapSlotSet('refusal', slot)) {
		return {
			ok: false,
			reason: 'not-set',
			message: 'No Refusal model is set. Pick one in Settings > Models > System Two.',
		};
	}
	const plan = slotTarget(slot, turn);
	if (plan.ok && targetKey(plan.target) === targetKey(turn)) {
		return {
			ok: false,
			reason: 'same-model',
			message: 'The Refusal model is the model that refused. Pick a different one.',
		};
	}
	return plan;
}

/**
 * Whether a turn about to launch would be side-stepped if it were refused, from
 * any settings reader. `runOn` is the launch's stored target, read here; a
 * malformed one answers false, because that launch is refused anyway. The
 * re-asked turn itself also answers false: it already runs on the Refusal model.
 */
export function wouldSideStepRefusal(
	read: (key: string) => unknown,
	turn: Omit<RefusedTurn, 'runOn'> & { runOn?: unknown }
): boolean {
	if (read(REFUSAL_SIDE_STEP_SETTING_KEY) !== true) return false;
	const runOn = parseRunOnTarget(turn.runOn);
	return runOn.ok && planRefusalSideStep(readModelMap(read), { ...turn, runOn: runOn.target }).ok;
}

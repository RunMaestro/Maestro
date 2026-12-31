/**
 * The model and effort a Quick Chat message runs at.
 *
 * Quick Chat is for the question that comes up in the middle of something else,
 * so by default it answers on the provider's light model at its lowest effort,
 * whatever the agent is set to for real work. The user can pick another model or
 * effort, or the agent's own, in Settings. Model names mean nothing to another
 * provider, and Quick Chat's agent can change, so a pick is kept per provider.
 */

import { QUICK_CHAT_AGENT_DEFAULT, QUICK_CHAT_FAST, type QuickChatSettings } from './quickChat';
import { resolveEffortLevel, resolveTierModel } from './modelTiers';
import type { ToolType } from './types';

/** What a message runs at. Undefined leaves the agent's own setting in force. */
export interface QuickChatTurnSettings {
	model?: string;
	effort?: string;
}

/** The provider's light model and lowest effort; undefined where Maestro knows of none. */
export function quickChatFastSettings(toolType: ToolType, model?: string): QuickChatTurnSettings {
	const light = resolveTierModel(toolType, 'low');
	return {
		model: light,
		effort: resolveEffortLevel(toolType, 'low', undefined, model ?? light),
	};
}

/** The user's pick for a provider: `fast` unless they chose something else. */
export function quickChatTurnChoice(
	toolType: ToolType,
	settings: Pick<QuickChatSettings, 'models' | 'efforts'>
): { model: string; effort: string } {
	return {
		model: settings.models[toolType] ?? QUICK_CHAT_FAST,
		effort: settings.efforts[toolType] ?? QUICK_CHAT_FAST,
	};
}

/** Resolve the user's pick for a provider to what the turn is sent with. */
export function resolveQuickChatTurnSettings(
	toolType: ToolType,
	settings: Pick<QuickChatSettings, 'models' | 'efforts'>
): QuickChatTurnSettings {
	const choice = quickChatTurnChoice(toolType, settings);
	const resolve = (value: string, fast: string | undefined) =>
		value === QUICK_CHAT_FAST ? fast : value === QUICK_CHAT_AGENT_DEFAULT ? undefined : value;
	const model = resolve(choice.model, resolveTierModel(toolType, 'low'));
	return { model, effort: resolve(choice.effort, quickChatFastSettings(toolType, model).effort) };
}

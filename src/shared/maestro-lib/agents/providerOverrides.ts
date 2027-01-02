/**
 * The agent-level settings that belong to one provider, and how a provider move
 * parks and restores them. Kept apart from providerSwap.ts so the translation
 * commit (translation/session.ts) can use it without an import cycle.
 */

import type { ToolType } from '../../types';
import type { HarnessControlMode } from '../providers/native-control';
import type { ProjectKnowledge } from '../translation/types';

/**
 * The agent-level overrides that belong to one provider. They are parked under
 * `providerOverrides` while the agent runs on another provider: a Claude binary
 * path, a Codex model, or an OpenCode environment means nothing to the others.
 *
 * Settings that are not provider-specific (name, working directory, SSH remote,
 * nudge and new-session messages, Agent Resilience, the Codex auto-reset flag,
 * directory grants) are not here, and a switch never touches them.
 */
export interface ProviderAgentOverrides {
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/** Env vars switched off in the editor: kept, never spawned with. */
	customEnvVarsDisabled?: Record<string, string>;
	customModel?: string;
	customEffort?: string;
	customProviderPath?: string;
	customContextWindow?: number;
	/** Provenance of `customContextWindow` (finding AD1); travels with it. */
	contextWindowSource?: 'user-edited';
	/** The Claude token-source setting: `enableMaestroP`, `maestroPMode`, `maestroPPath`. */
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	/** Native vs current transport mode is provider-specific and must never leak across swaps (e.g. OMP -> Claude). */
	harnessControlMode?: HarnessControlMode;
	/** The live project files this provider must be told about; a conversion to it wrote them. */
	projectKnowledge?: ProjectKnowledge;
}

// Keyed by every field of ProviderAgentOverrides, so a field added there fails
// to compile until it is listed here too. A field missing from this list would
// silently stay live across a switch and leak into the next provider's spawn.
const OVERRIDE_KEY_SET: Record<keyof ProviderAgentOverrides, true> = {
	customPath: true,
	customArgs: true,
	customEnvVars: true,
	customEnvVarsDisabled: true,
	customModel: true,
	customEffort: true,
	customProviderPath: true,
	customContextWindow: true,
	contextWindowSource: true,
	enableMaestroP: true,
	maestroPMode: true,
	maestroPPath: true,
	harnessControlMode: true,
	projectKnowledge: true,
};

/** Every agent-level field a provider switch parks and restores. */
export const PROVIDER_OVERRIDE_KEYS = Object.keys(OVERRIDE_KEY_SET) as ReadonlyArray<
	keyof ProviderAgentOverrides
>;

/** The agent fields the override helpers read. */
export interface ProviderOverridesHolder extends ProviderAgentOverrides {
	toolType: ToolType;
	/**
	 * Parked agent-level overrides for every provider this agent is NOT
	 * currently using. Never holds an entry for `toolType`.
	 */
	providerOverrides?: Partial<Record<ToolType, ProviderAgentOverrides>>;
}

/** The overrides the agent has set right now, leaving out the ones it does not. */
function liveProviderOverrides(agent: ProviderOverridesHolder): ProviderAgentOverrides {
	const live: Record<string, unknown> = {};
	for (const key of PROVIDER_OVERRIDE_KEYS) {
		if (agent[key] !== undefined) live[key] = agent[key];
	}
	return live as ProviderAgentOverrides;
}

/**
 * The agent-level overrides `agent` runs with on `provider`: its live fields
 * when `provider` is the current one, otherwise whatever `provider` parked
 * when the agent last switched away from it (empty if it never ran there).
 *
 * This is exactly what {@link switchAgentProvider} restores, so a surface that
 * previews or edits a switch reads it rather than the live fields. An edit form
 * that showed blanks for the incoming provider would save those blanks over the
 * restored values and clear them. Overrides that are unset are left out.
 */
export function providerOverridesFor(
	agent: ProviderOverridesHolder,
	provider: ToolType
): ProviderAgentOverrides {
	// A legacy agent stored no provider and runs as the default one.
	if (provider === (agent.toolType ?? 'claude-code')) return liveProviderOverrides(agent);
	return { ...agent.providerOverrides?.[provider] };
}

/**
 * The agent fields that move `agent` from its current provider to `newProvider`:
 * the outgoing provider's overrides parked under `providerOverrides`, and the
 * incoming provider's lifted out of it into the live fields. Every override key
 * is present in the result (unset ones as undefined), so spreading it over the
 * agent clears whatever the outgoing provider had set.
 *
 * A plain switch and a provider translation both move an agent through this, so
 * Claude -> Codex -> Claude lands back on the Claude account, model and env vars
 * the agent left with.
 */
export function swapProviderOverrides(
	agent: ProviderOverridesHolder,
	newProvider: ToolType
): ProviderAgentOverrides & {
	providerOverrides: Partial<Record<ToolType, ProviderAgentOverrides>> | undefined;
} {
	// The live values win over any entry the map holds for the outgoing
	// provider: by the invariant there should be none, and the live fields are
	// what that provider actually ran with.
	const parked: Partial<Record<ToolType, ProviderAgentOverrides>> = {
		...(agent.providerOverrides ?? {}),
	};
	const outgoing = liveProviderOverrides(agent);
	if (Object.keys(outgoing).length > 0) {
		parked[agent.toolType] = outgoing;
	} else {
		delete parked[agent.toolType];
	}
	const incoming: ProviderAgentOverrides = parked[newProvider] ?? {};
	delete parked[newProvider];

	const restored: Record<string, unknown> = {};
	for (const key of PROVIDER_OVERRIDE_KEYS) restored[key] = incoming[key];
	return {
		...(restored as ProviderAgentOverrides),
		providerOverrides: Object.keys(parked).length > 0 ? parked : undefined,
	};
}

/**
 * Which providers an Encore Feature gates, and whether one may be offered or run.
 *
 * `acp` is the only gated provider: an ACP agent runs a command the user typed,
 * so it needs the `acpAgents` feature. While the feature is off the provider
 * must have no footprint: no picker row, no CLI choice, no detection result. An
 * agent that already uses it stays listed (unlike a dormant agent, see
 * `agentVisibility.ts`) and refuses to run with a message that names the feature.
 *
 * Every picker, CLI provider list, detection result and spawn path asks here, so
 * the answer cannot differ between them. An unknown flags input (a missing
 * settings file, a caller with no store) resolves to the defaults, which are off.
 */

import type { AgentId } from './agentIds';
import {
	encoreDisabledMessage,
	resolveEncoreFeatures,
	type EncoreFeatureDefaults,
} from './encoreFeatureDefaults';

const PROVIDER_ENCORE_FLAGS: Partial<Record<AgentId, keyof EncoreFeatureDefaults>> = {
	acp: 'acpAgents',
};

/**
 * The raw persisted `encoreFeatures` value or resolved flags, or a function that
 * reads them. The function runs only for a gated provider, so a caller that would
 * open the settings file pays nothing for the others.
 */
export type EncoreFlagsSource = unknown | (() => unknown);

/** The Encore Feature a provider needs, or undefined when it needs none. */
function requiredFeature(providerId: string): keyof EncoreFeatureDefaults | undefined {
	return Object.prototype.hasOwnProperty.call(PROVIDER_ENCORE_FLAGS, providerId)
		? PROVIDER_ENCORE_FLAGS[providerId as AgentId]
		: undefined;
}

/** Whether a provider may be offered to the user and may start a turn. */
export function isProviderEnabled(providerId: string, encoreFeatures: EncoreFlagsSource): boolean {
	const flag = requiredFeature(providerId);
	if (!flag) return true;
	const raw = typeof encoreFeatures === 'function' ? encoreFeatures() : encoreFeatures;
	return resolveEncoreFeatures(raw)[flag];
}

/** The provider ids, without those a switched-off Encore Feature gates. */
export function enabledProviderIds<T extends string>(
	providerIds: readonly T[],
	encoreFeatures: EncoreFlagsSource
): T[] {
	return providerIds.filter((id) => isProviderEnabled(id, encoreFeatures));
}

/** Records with a provider `id` (definitions, detected agents, tiles), filtered the same way. */
export function enabledProviders<T extends { id: string }>(
	providers: readonly T[],
	encoreFeatures: EncoreFlagsSource
): T[] {
	return providers.filter(({ id }) => isProviderEnabled(id, encoreFeatures));
}

/** Why this provider may not run a turn now, or undefined when it may. */
export function providerDisabledReason(
	providerId: string,
	encoreFeatures: EncoreFlagsSource
): string | undefined {
	const flag = requiredFeature(providerId);
	if (!flag || isProviderEnabled(providerId, encoreFeatures)) return undefined;
	return encoreDisabledMessage(flag);
}

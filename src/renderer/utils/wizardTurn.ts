/**
 * What both wizards (onboarding and inline) need to know about a provider before they start one
 * of their turns.
 */

import { getAgentDisplayName } from '../../shared/agentMetadata';
import { isNativeOnlyProvider } from '../../shared/maestro-lib/providers/native-control';

/**
 * True for a provider whose wizard turn names a permission mode, because its arguments carry no
 * access. Such a turn can also be refused with no process and no exit, so its launch answer and
 * its agent errors must be read.
 */
export function wizardTurnNamesAccess(agentType: string): boolean {
	return agentType === 'grok' || isNativeOnlyProvider(agentType);
}

/** The access a wizard turn asks for: discovery only reads, generation writes the documents. */
export function wizardTurnAccess(
	agentType: string,
	phase: 'discovery' | 'generation'
): { permissionMode?: 'readonly' | 'full'; readOnlyMode?: true } {
	if (!wizardTurnNamesAccess(agentType)) return {};
	return phase === 'discovery'
		? { permissionMode: 'readonly', readOnlyMode: true }
		: { permissionMode: 'full' };
}

/** True when the agent names the program itself, so detecting the provider does not matter. */
export function wizardHasOwnCommand(agentType: string, customPath: string | undefined): boolean {
	return wizardTurnNamesAccess(agentType) && !!customPath?.trim();
}

/** The provider's name at the start of a wizard's failure message. */
export function wizardProviderLabel(agentType: string): string {
	return agentType === 'grok' ? 'Grok' : getAgentDisplayName(agentType);
}

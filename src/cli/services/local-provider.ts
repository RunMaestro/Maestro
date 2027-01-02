// Whether an agent's provider can start on this machine. `send` and the Auto Run commands
// ask before they do anything else, so a refusal leaves no run record behind.

import { ACP_NO_COMMAND_MESSAGE } from '../../shared/maestro-lib/harness/acp/failure';
import { isNativeOnlyProvider } from '../../shared/maestro-lib/providers/native-control';
import { providerDisabledReason } from '../../shared/providerEncoreGate';
import type { SessionInfo } from '../../shared/types';
import { readEncoreFlags } from '../utils/encore-gate';
import { detectAgent } from './agent-spawner';

export interface LocalProviderProblem {
	code: string;
	message: string;
}

/** Why the agent cannot start here, or undefined when it can. */
export async function localProviderProblem(
	agent: Pick<SessionInfo, 'toolType' | 'customPath'>,
	providerName: string
): Promise<LocalProviderProblem | undefined> {
	const { toolType } = agent;
	const disabled = providerDisabledReason(toolType, readEncoreFlags);
	if (disabled) return { code: 'PROVIDER_DISABLED', message: disabled };

	const codePrefix = toolType.toUpperCase().replace(/-/g, '_');
	if (isNativeOnlyProvider(toolType)) {
		// It has no program to look for. The turn names a command that is not there.
		return agent.customPath?.trim()
			? undefined
			: { code: `${codePrefix}_NO_COMMAND`, message: ACP_NO_COMMAND_MESSAGE };
	}
	const { available } = await detectAgent(toolType);
	return available
		? undefined
		: {
				code: `${codePrefix}_NOT_FOUND`,
				message: `${providerName} CLI not found. Please install ${providerName}.`,
			};
}

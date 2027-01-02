// `--control-mode` on `create-agent` and `update-agent`: the Control Mode choice
// the New Agent and Edit Agent dialogs offer (`harnessControlMode` on the agent).
// `current` is the default and is stored as an unset field; `native` opts the
// agent into its provider's native protocol.

import { AGENT_IDS } from '../../shared/agentIds';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import {
	isHarnessControlMode,
	isNativeOnlyProvider,
	supportsNativeControl,
	type HarnessControlMode,
} from '../../shared/maestro-lib/providers/native-control';

/** The value of `--control-mode`, normalized. Throws on anything but current or native. */
export function parseControlMode(raw: string): HarnessControlMode {
	const mode = raw.trim().toLowerCase();
	if (!isHarnessControlMode(mode)) {
		throw new Error(`--control-mode expects current or native, got "${raw}"`);
	}
	return mode;
}

/**
 * Why `--control-mode` does not apply to an agent of this provider, or undefined
 * when it does. The dialogs show Control Mode only for these providers.
 */
export function controlModeRefusal(toolType: string, agentRef: string): string | undefined {
	if (isNativeOnlyProvider(toolType)) {
		return `--control-mode does not apply to ${agentRef}: ${getAgentDisplayName(toolType)} always runs over its native protocol.`;
	}
	if (supportsNativeControl(toolType)) return undefined;
	const supported = AGENT_IDS.filter(
		(id) => supportsNativeControl(id) && !isNativeOnlyProvider(id)
	).join(', ');
	return `--control-mode only applies to agents with native control (${supported}); ${agentRef} is a ${toolType} agent.`;
}

/**
 * Said when native control is set on an agent that runs over SSH. The dialogs
 * allow the pair and say the same under the choice; the spawn refuses each turn.
 */
export const NATIVE_OVER_SSH_NOTICE =
	'Native control is local-only: turns over SSH are refused until SSH is off or the control mode is current.';

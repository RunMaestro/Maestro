// `--control-mode` on `create-agent` and `update-agent`: the Drive with choice the New
// Agent and Edit Agent dialogs offer (`harnessControlMode` on the agent). `current` (or
// `cli`) is the default and is stored as an unset field; `native`, or the transport's own
// name (`acp`, `rpc`, `sdk`), opts the agent into its provider's native protocol.

import { AGENT_IDS } from '../../shared/agentIds';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import {
	isHarnessControlMode,
	isNativeOnlyProvider,
	nativeTransport,
	supportsNativeControl,
	type HarnessControlMode,
} from '../../shared/maestro-lib/providers/native-control';

const TRANSPORT_NAMES: ReadonlySet<string> = new Set(['acp', 'rpc', 'sdk']);

/** The value of `--control-mode`, normalized. Throws on anything that names no mode. */
export function parseControlMode(raw: string): HarnessControlMode {
	const mode = raw.trim().toLowerCase();
	if (isHarnessControlMode(mode)) return mode;
	if (mode === 'cli') return 'current';
	if (TRANSPORT_NAMES.has(mode)) return 'native';
	throw new Error(`--control-mode expects cli, acp, rpc, sdk, current or native, got "${raw}"`);
}

/**
 * Why `--control-mode` does not apply to an agent of this provider, or undefined
 * when it does. The dialogs show Drive with only for these providers. `raw` is the value
 * given: a transport by name must be the one this provider has.
 */
export function controlModeRefusal(
	toolType: string,
	agentRef: string,
	raw?: string
): string | undefined {
	if (isNativeOnlyProvider(toolType)) {
		return `--control-mode does not apply to ${agentRef}: ${getAgentDisplayName(toolType)} always runs over its native protocol.`;
	}
	if (supportsNativeControl(toolType)) {
		const named = raw?.trim().toLowerCase() ?? '';
		const transport = nativeTransport(toolType);
		if (!TRANSPORT_NAMES.has(named) || named === transport?.toLowerCase()) return undefined;
		return `--control-mode ${named} does not apply to ${agentRef}: ${getAgentDisplayName(toolType)} offers cli and ${transport?.toLowerCase()}.`;
	}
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
	'This connection is local-only: turns over SSH are refused until SSH is off or the control mode is cli.';

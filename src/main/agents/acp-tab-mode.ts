/**
 * The session mode of one ACP Agent tab: read it, or change it.
 *
 * ACP has no fixed list of modes. Each agent names its own ("Ask", "Plan", "Code") when it
 * opens a session. The mode picker (`tabs:getAcpMode`, `tabs:setAcpMode`) and
 * `maestro-cli tab mode` both come here. The mode itself is state of the tab's live
 * session, which `warmAcpSessionManager` holds.
 */

import { observedSessionOf, type AcpTabMode } from '../../shared/acp/capabilities';
import { providerDisabledReason } from '../../shared/providerEncoreGate';
import { warmAcpSessionManager } from '../process-manager/spawners/WarmAcpSessionManager';
import { getLiveSessions, getSettingsStore } from '../stores/getters';

function disabledReason(): string | undefined {
	return providerDisabledReason('acp', () => getSettingsStore().get('encoreFeatures'));
}

/**
 * The modes a tab can be put in, and its mode. Empty for an agent that has offered none, and
 * while the ACP feature is off.
 */
export function readAcpTabMode(agentId: string, tabId: string): AcpTabMode {
	if (disabledReason()) return { modes: [], current: null };
	const live = warmAcpSessionManager.getTabMode(tabId);
	const agent = getLiveSessions().find((session) => session.id === agentId);
	return {
		// Before the tab's own session opens, the agent's last session is the best list there is.
		modes: [...(live.offered ?? observedSessionOf(agent)?.modes ?? [])],
		current: live.current ?? null,
	};
}

/** Put a tab in a mode, now or when its next session opens. Throws the reason it cannot. */
export async function changeAcpTabMode(
	agentId: string,
	tabId: string,
	modeId: string
): Promise<AcpTabMode> {
	const off = disabledReason();
	if (off) throw new Error(off);
	const { modes } = readAcpTabMode(agentId, tabId);
	if (modes.length === 0) {
		throw new Error(
			'No modes are known for this agent. An ACP agent names them when it opens a conversation, so send it a message first.'
		);
	}
	if (!modes.some(({ id }) => id === modeId)) {
		throw new Error(
			`The agent does not offer the mode "${modeId}". It offers: ${modes.map(({ id }) => id).join(', ')}.`
		);
	}
	await warmAcpSessionManager.setTabMode(agentId, tabId, modeId);
	return readAcpTabMode(agentId, tabId);
}

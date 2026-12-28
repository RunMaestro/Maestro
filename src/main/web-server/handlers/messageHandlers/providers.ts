/**
 * Provider detection over the WebSocket bridge: `list_providers`.
 *
 * The CLI half of the provider list in New Agent and the refresh beside each
 * provider (`maestro-cli list providers [provider] [--recheck]`). It runs the
 * same `detectProviders()` and `refreshProviders()` the `agents:detect` and
 * `agents:refresh` IPC handlers do, so a `--recheck` here clears the same
 * detection cache and updates the same status pills the app shows.
 */

import { detectProviders, refreshProviders } from '../../../agents/provider-detection';
import { getSettingsStore, getSshRemoteById } from '../../../stores/getters';
import { toDetectedProviderRows } from '../../../../shared/detectedProviders';
import { PICKABLE_AGENT_IDS } from '../../../../shared/agentMetadata';
import { enabledProviderIds } from '../../../../shared/providerEncoreGate';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export async function handleListProviders(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const type = 'list_providers_result';
	try {
		const agentId = typeof message.agentId === 'string' ? message.agentId.trim() : '';
		// The providers New Agent offers, in its order.
		const getEncoreFeatures = () => getSettingsStore().get('encoreFeatures');
		const listed: readonly string[] = enabledProviderIds(PICKABLE_AGENT_IDS, getEncoreFeatures);
		if (agentId && !listed.includes(agentId)) {
			throw new Error(`Unknown provider "${agentId}". Providers: ${listed.join(', ')}.`);
		}
		const sshRemoteId =
			typeof message.sshRemoteId === 'string' && message.sshRemoteId.trim()
				? message.sshRemoteId.trim()
				: undefined;
		// The app answers an unknown remote with every provider "not found"; a caller
		// that named one is told the remote is wrong instead.
		if (sshRemoteId && !getSshRemoteById(sshRemoteId)) {
			throw new Error(`No SSH remote with id "${sshRemoteId}" (see maestro-cli list ssh-remotes).`);
		}

		const deps = {
			getAgentDetector: () => ctx.callbacks.getDebugPackageDeps?.()?.getAgentDetector() ?? null,
			getSshRemote: getSshRemoteById,
			getEncoreFeatures,
		};
		const recheck = message.recheck === true;
		const { agents, debugInfo } = recheck
			? await refreshProviders(deps, { agentId: agentId || undefined, sshRemoteId })
			: { agents: await detectProviders(deps, { sshRemoteId }), debugInfo: null };

		// The detector only reports a Settings path that works. One that does not (detection
		// fell back to PATH) is the one a caller most needs to see, so this machine's rows take
		// the path as Settings holds it, and none when Settings holds none (a path cleared while
		// detection ran is gone). A remote's rows do not: those paths are not the remote's.
		const settingsPaths = sshRemoteId ? null : (deps.getAgentDetector()?.getCustomPaths() ?? {});
		const rows = toDetectedProviderRows(
			settingsPaths
				? agents.map((agent) => ({ ...agent, customPath: settingsPaths[agent.id] }))
				: agents
		);
		ctx.send(client, {
			type,
			success: true,
			sshRemoteId: sshRemoteId ?? null,
			recheck,
			providers: agentId ? rows.filter((row) => row.id === agentId) : rows,
			debugInfo,
			requestId: message.requestId,
		});
	} catch (error) {
		ctx.send(client, {
			type,
			success: false,
			error: error instanceof Error ? error.message : String(error),
			requestId: message.requestId,
		});
	}
}

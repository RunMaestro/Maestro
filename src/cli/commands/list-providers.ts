// List providers command - which provider CLIs Maestro detects, as the New
// Agent dialog lists them.
//
// Detection runs in the desktop (it caches what it found), so this asks the
// running app. `--recheck` is the CLI half of the refresh beside a provider in
// New Agent and Edit Agent: it clears that cache and detects again, so a CLI
// installed after Maestro started is found, and for a named provider that is
// still missing it reports why.

import { withMaestroClient } from '../services/maestro-client';
import { failCommand, failFromError } from '../services/session-command';
import { formatDetectedProviders } from '../output/formatter';
import type { DetectedProviderRow, ProviderRefreshDebugInfo } from '../../shared/detectedProviders';

interface ListProvidersOptions {
	recheck?: boolean;
	sshRemote?: string;
	json?: boolean;
}

interface ListProvidersResult {
	success: boolean;
	error?: string;
	sshRemoteId?: string | null;
	providers?: DetectedProviderRow[];
	debugInfo?: ProviderRefreshDebugInfo | null;
}

export async function listProviders(
	provider: string | undefined,
	options: ListProvidersOptions
): Promise<void> {
	let result: ListProvidersResult;
	try {
		result = await withMaestroClient((client) =>
			client.sendCommand<ListProvidersResult>(
				{
					type: 'list_providers',
					...(provider ? { agentId: provider } : {}),
					recheck: options.recheck === true,
					...(options.sshRemote ? { sshRemoteId: options.sshRemote } : {}),
				},
				'list_providers_result'
			)
		);
	} catch (error) {
		failFromError(error, options.json);
	}
	if (!result.success) failCommand(result.error || 'Listing providers failed', options.json);

	const providers = result.providers ?? [];
	const debugInfo = result.debugInfo ?? null;
	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				sshRemoteId: result.sshRemoteId ?? null,
				rechecked: options.recheck === true,
				providers,
				debugInfo,
			})
		);
		return;
	}
	console.log(formatDetectedProviders(providers, debugInfo));
}

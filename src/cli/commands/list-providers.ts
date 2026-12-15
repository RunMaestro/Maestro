// List providers command - which provider CLIs Maestro detects, as the New
// Agent dialog lists them.
//
// Detection runs in the desktop (it caches what it found), so this asks the
// running app. `--recheck` is the CLI half of the refresh beside a provider in
// New Agent and Edit Agent: it clears that cache and detects again, so a CLI
// installed after Maestro started is found, and for a named provider that is
// still missing it reports why.

import { failCommand, failFromError, sendSimpleCommand } from '../services/session-command';
import { formatDetectedProviders } from '../output/formatter';
import { resolveSshRemoteId } from '../services/storage';
import { errorText } from '../../shared/serializeError';
import type { DetectedProviderRow, ProviderRefreshDebugInfo } from '../../shared/detectedProviders';

interface ListProvidersOptions {
	recheck?: boolean;
	sshRemote?: string;
	json?: boolean;
}

/**
 * How long the desktop gets to answer. The bridge's default reply window is shorter than
 * one remote check: the binary probe, then the maestro-p probe (up to 15 s on its own),
 * then for a named `--recheck` the lookup that explains a miss.
 */
export const LIST_PROVIDERS_TIMEOUT_MS = 60_000;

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
	// A name or an ID prefix resolves to the remote's real ID, as `create-agent
	// --ssh-remote` takes it; the desktop only knows remotes by full ID.
	let sshRemoteId: string | undefined;
	if (options.sshRemote) {
		try {
			sshRemoteId = resolveSshRemoteId(options.sshRemote);
		} catch (error) {
			failCommand(errorText(error), options.json);
		}
	}
	let result: ListProvidersResult;
	try {
		result = await sendSimpleCommand<ListProvidersResult>(
			{
				type: 'list_providers',
				...(provider ? { agentId: provider } : {}),
				recheck: options.recheck === true,
				...(sshRemoteId ? { sshRemoteId } : {}),
			},
			'list_providers_result',
			LIST_PROVIDERS_TIMEOUT_MS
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
	console.log(
		formatDetectedProviders(providers, debugInfo, { onSshRemote: Boolean(result.sshRemoteId) })
	);
}

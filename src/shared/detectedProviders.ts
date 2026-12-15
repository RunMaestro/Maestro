/**
 * What provider detection reports, shared by the desktop (`agents:refresh`)
 * and `maestro-cli list providers` (`list_providers` over the WebSocket
 * bridge). Detection itself lives in `src/main/agents/provider-detection.ts`.
 */

import type { AgentStatus } from './agentCapabilities';
import { PICKABLE_AGENT_IDS } from './agentMetadata';

/** Why a refreshed provider is still missing: the debug panel New Agent shows under it. */
export interface ProviderRefreshDebugInfo {
	agentId: string;
	available: boolean;
	path: string | null;
	binaryName: string;
	envPath: string;
	homeDir: string;
	platform: string;
	whichCommand: string;
	error: string | null;
}

/** One provider, as `maestro-cli list providers` reports it. */
export interface DetectedProviderRow {
	id: string;
	name: string;
	/** The program detection looks for. */
	binaryName: string | null;
	available: boolean;
	/** Where it was found. */
	path: string | null;
	/** The path set for this provider in Settings, if any. */
	customPath: string | null;
	/** Readiness from the provider's capability snapshot (`auth_required`, ...), when there is one. */
	status: AgentStatus | null;
	version: string | null;
	/** Why it is not usable: a connection error, or the snapshot's last probe error. */
	error: string | null;
}

/** The fields of a detected agent config (`agents:detect`) a row is built from. */
export interface DetectedAgentFields {
	id: string;
	name: string;
	binaryName?: string;
	available?: boolean;
	path?: string;
	customPath?: string;
	hidden?: boolean;
	error?: string;
	snapshot?: { status: AgentStatus; version?: string; lastError?: string };
}

/** Picker position of a provider; one the registry does not know sorts last. */
function pickerRank(id: string): number {
	const rank = (PICKABLE_AGENT_IDS as readonly string[]).indexOf(id);
	return rank === -1 ? PICKABLE_AGENT_IDS.length : rank;
}

/**
 * The providers the New Agent dialog lists (every one that is not hidden), as
 * rows in its order (`PICKABLE_AGENT_IDS`). A snapshot's last error is only
 * reported while it is not `ok`, so a provider that has recovered does not show
 * its old failure.
 */
export function toDetectedProviderRows(
	agents: readonly DetectedAgentFields[]
): DetectedProviderRow[] {
	return agents
		.filter((agent) => !agent.hidden)
		.sort((a, b) => pickerRank(a.id) - pickerRank(b.id) || a.name.localeCompare(b.name))
		.map((agent) => {
			const snapshot = agent.snapshot;
			const snapshotError =
				snapshot && snapshot.status !== 'ok' ? (snapshot.lastError ?? null) : null;
			return {
				id: agent.id,
				name: agent.name,
				binaryName: agent.binaryName ?? null,
				available: agent.available === true,
				path: agent.path ?? null,
				customPath: agent.customPath ?? null,
				status: snapshot?.status ?? null,
				version: snapshot?.version ?? null,
				error: agent.error || snapshotError || null,
			};
		});
}

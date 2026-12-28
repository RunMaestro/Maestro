/**
 * Shared local workspace & provider discovery for Maestro Crew CLI and headless
 * runtime hosts (`maestro-cli host`). Keeps both paths aligned on remote/SSH
 * session exclusion (`liftedTo`, `sessionSshRemoteConfig`, legacy `sshRemoteConfig`)
 * and resolved-path deduplication.
 */

import * as path from 'path';

export interface CrewDiscoveredWorkspace {
	workspaceId: string;
	workspaceRoot: string;
}

export interface CrewDiscoverableSession {
	id?: unknown;
	cwd?: unknown;
	toolType?: unknown;
	liftedTo?: unknown;
	sessionSshRemoteConfig?: { enabled?: boolean } | null;
	sshRemoteConfig?: { enabled?: boolean } | null;
}

export interface DiscoverCrewWorkspacesOptions {
	/** Optional explicit workspace root prepended ahead of discovered sessions (e.g. CLI `--workspace`). */
	explicitWorkspaceRoot?: string;
	/** Optional fallback workspace root when no local sessions exist (e.g. `process.cwd()` for CLI). */
	fallbackWorkspaceRoot?: string;
}

export interface CrewDiscoveryResult {
	workspaces: CrewDiscoveredWorkspace[];
	detectedProviders: string[];
}

/**
 * Extract deduplicated local workspace roots and detected provider tool types from
 * Maestro sessions/agents, skipping remote/hosted (`liftedTo` or SSH-enabled) entries.
 */
export function discoverCrewWorkspacesAndProviders(
	sessions: readonly CrewDiscoverableSession[],
	options: DiscoverCrewWorkspacesOptions = {}
): CrewDiscoveryResult {
	const workspaces: CrewDiscoveredWorkspace[] = [];
	const seen = new Set<string>();
	const providerSet = new Set<string>();

	const pushWorkspace = (id: string, root: string): void => {
		const resolved = path.resolve(root);
		if (seen.has(resolved)) return;
		seen.add(resolved);
		workspaces.push({ workspaceId: id, workspaceRoot: resolved });
	};

	if (options.explicitWorkspaceRoot) {
		pushWorkspace('cli-workspace', options.explicitWorkspaceRoot);
	}

	for (const session of sessions) {
		if (typeof session.toolType === 'string' && session.toolType.trim().length > 0) {
			providerSet.add(session.toolType.trim());
		}
		if (
			session.liftedTo ||
			session.sessionSshRemoteConfig?.enabled ||
			session.sshRemoteConfig?.enabled
		) {
			continue;
		}
		if (typeof session.id !== 'string' || typeof session.cwd !== 'string' || !session.cwd.trim()) {
			continue;
		}
		pushWorkspace(session.id, session.cwd);
	}

	if (workspaces.length === 0 && options.fallbackWorkspaceRoot) {
		pushWorkspace('cwd', options.fallbackWorkspaceRoot);
	}

	return {
		workspaces,
		detectedProviders: Array.from(providerSet),
	};
}

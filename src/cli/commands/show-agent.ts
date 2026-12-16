// Show agent command
// Displays detailed information about a specific agent including history and usage stats.
// A `peer:agent` target (Federation) reads the agent from that peer's host instead, in the same
// shape: its History is the host's (with the project's shared History), the same entries the
// desktop's mirrored History column shows.

import os from 'os';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { HistoryEntry, SessionInfo } from '../../shared/types';
import { agentGroupLookup } from '../../shared/groupHierarchy';
import {
	getSessionById,
	readHistory,
	readGroups,
	readPrimaryAgentId,
	readAgentConfig,
	readSettings,
} from '../services/storage';
import { formatAgentDetail, formatError } from '../output/formatter';
import { readAgentSessionSettings } from '../services/agent-settings';
import {
	PeerResolveError,
	peerErrorCode,
	routeAgentTarget,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';
import { ExitCode } from '../exit-codes';
import { resolveAgentAccountDir } from '../../shared/agentAccountDir';
import { describeCodexModelIssue } from '../../shared/codexCyberAccess';
import { readCodexAccountAccess } from '../../main/agents/codex-model-access';

/**
 * The model warning the Edit Agent modal would show for a Codex agent, read
 * from the agent's own account cache (`$CODEX_HOME/models_cache.json`): the
 * model is missing (retired) or does not accept the agent's Daybreak program.
 * `null` when there is nothing to warn about or nothing can be known (SSH).
 */
function codexModelWarning(agent: SessionInfo): string | null {
	if (agent.toolType !== 'codex' || agent.sessionSshRemoteConfig?.enabled) return null;
	const agentConfig = readAgentConfig('codex');
	const codexHome = resolveAgentAccountDir(
		{ toolType: 'codex', customEnvVars: agent.customEnvVars },
		{
			agentLevelEnvVars: agentConfig.customEnvVars as Record<string, string> | undefined,
			globalShellEnvVars: readSettings().shellEnvVars as Record<string, string> | undefined,
			env: process.env,
			homeDir: os.homedir(),
		}
	);
	if (!codexHome) return null;
	const model =
		agent.customModel || (typeof agentConfig.model === 'string' ? agentConfig.model : '');
	return describeCodexModelIssue(
		readCodexAccountAccess(codexHome),
		model,
		agent.cyberAccessProgram ?? null
	);
}

interface ShowAgentOptions {
	json?: boolean;
}

/** The History entry fields the stats and the recent rows read. */
type StatsEntry = Pick<
	HistoryEntry,
	'id' | 'type' | 'timestamp' | 'summary' | 'success' | 'elapsedTimeMs' | 'usageStats' | 'hostname'
>;

/** Totals over an agent's History: the same for a local agent and a peer's. */
function historyStats(history: readonly StatsEntry[]) {
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let totalCacheReadTokens = 0;
	let totalCacheCreationTokens = 0;
	let totalCost = 0;
	let totalElapsedMs = 0;
	let successCount = 0;
	let failureCount = 0;
	for (const entry of history) {
		if (entry.usageStats) {
			totalInputTokens += entry.usageStats.inputTokens || 0;
			totalOutputTokens += entry.usageStats.outputTokens || 0;
			totalCacheReadTokens += entry.usageStats.cacheReadInputTokens || 0;
			totalCacheCreationTokens += entry.usageStats.cacheCreationInputTokens || 0;
			totalCost += entry.usageStats.totalCostUsd || 0;
		}
		if (entry.elapsedTimeMs) totalElapsedMs += entry.elapsedTimeMs;
		if (entry.success === true) successCount++;
		else if (entry.success === false) failureCount++;
	}
	return {
		historyEntries: history.length,
		successCount,
		failureCount,
		totalInputTokens,
		totalOutputTokens,
		totalCacheReadTokens,
		totalCacheCreationTokens,
		totalCost,
		totalElapsedMs,
	};
}

/** The newest 10 entries as `show agent` lists them; `hostname` names another machine's work. */
function recentHistoryRows(history: readonly StatsEntry[]) {
	return [...history]
		.sort((a, b) => b.timestamp - a.timestamp)
		.slice(0, 10)
		.map((entry) => ({
			id: entry.id,
			type: entry.type,
			timestamp: entry.timestamp,
			summary: entry.summary,
			success: entry.success,
			elapsedTimeMs: entry.elapsedTimeMs,
			cost: entry.usageStats?.totalCostUsd,
			...(entry.hostname ? { hostname: entry.hostname } : {}),
		}));
}

export function showAgent(agentId: string, options: ShowAgentOptions): void | Promise<void> {
	const route = routeAgentTarget(agentId);
	if (route.kind === 'peer') return showPeerAgent(route.target, options);
	try {
		const agent = getSessionById(agentId);

		if (!agent) {
			throw new Error(`Agent not found: ${agentId}`);
		}

		// The group's name, and whether it (or its parent) is hidden from the Left Bar
		const { groupName, groupHidden } = agentGroupLookup(readGroups())(agent.groupId);

		// Get history entries for this agent
		const history = readHistory(undefined, agent.id);

		const output = {
			id: agent.id,
			name: agent.name,
			toolType: agent.toolType,
			sessionKind: agent.sessionKind ?? 'agent',
			archived: typeof agent.archivedAt === 'number',
			...(typeof agent.archivedAt === 'number' ? { archivedAt: agent.archivedAt } : {}),
			cwd: agent.cwd,
			projectRoot: agent.projectRoot,
			groupId: agent.groupId,
			groupName: groupName ?? undefined,
			groupHidden,
			autoRunFolderPath: agent.autoRunFolderPath,
			// Where this agent's worktrees go (Git menu -> Configure Worktrees).
			// Null when unset; `create-worktree` then picks the desktop default.
			worktreeBasePath: agent.worktreeConfig?.basePath ?? null,
			// Whether this is the Primary Agent (Settings > General > Primary Agent).
			primary: agent.id === readPrimaryAgentId(),
			// Editable per-agent settings (the Edit Agent modal fields) so callers
			// can read the full config without parsing raw store files.
			...readAgentSessionSettings(agent),
			// The warning for a Codex model that is retired or does not accept the
			// agent's Daybreak program on this account (read from the local cache).
			codexModelWarning: codexModelWarning(agent),
			stats: historyStats(history),
			recentHistory: recentHistoryRows(history),
		};

		if (options.json) {
			console.log(JSON.stringify(output, null, 2));
		} else {
			console.log(formatAgentDetail(output));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		if (options.json) {
			console.error(JSON.stringify({ error: message }));
		} else {
			console.error(formatError(message));
		}
		process.exit(1);
	}
}

/** A host tab as `show agent` lists it, so a turn started from here can be found again. */
interface PeerTabRow {
	id: string;
	name: string | null;
	state: 'idle' | 'busy';
	agentSessionId: string | null;
}

/**
 * The peer's agent in the local output shape, plus `peer` and its tabs. `history` is the host's
 * (its own entries and the project's shared History); null when the host could not serve it, and
 * `stats` is null then too.
 */
function peerAgentOutput(
	agent: AgentRecord,
	peer: string,
	groupName: string | null | undefined,
	groupHidden: boolean | null,
	history: HistoryEntry[] | null
) {
	const worktree = agent.worktreeConfig as { basePath?: string } | undefined;
	const tabs: PeerTabRow[] = (agent.aiTabs ?? []).map((tab) => ({
		id: tab.id,
		name: tab.name ?? null,
		state: tab.state === 'busy' ? 'busy' : 'idle',
		agentSessionId: tab.agentSessionId ?? null,
	}));
	return {
		id: agent.id,
		name: agent.name,
		toolType: agent.toolType,
		cwd: agent.cwd ?? '',
		projectRoot: agent.projectRoot ?? agent.cwd ?? '',
		groupId: agent.groupId,
		groupName,
		groupHidden,
		autoRunFolderPath: agent.autoRunFolderPath,
		worktreeBasePath: worktree?.basePath ?? null,
		// The Primary Agent is a setting of THIS machine; a peer's agent is never it.
		primary: false,
		// The record mirrors the persisted `Session` fields these settings are read from; every
		// one is optional and read with a null default, so a field the host did not send is unset.
		...readAgentSessionSettings(agent as unknown as SessionInfo),
		peer,
		activeTabId: agent.activeTabId ?? null,
		tabs,
		stats: history ? historyStats(history) : null,
		recentHistory: history ? recentHistoryRows(history) : [],
	};
}

async function showPeerAgent(target: PeerTarget, options: ShowAgentOptions): Promise<void> {
	try {
		const output = await withPeerAgent(target, async ({ agent, client, peer }) => {
			// The group is a label only: a host that cannot list its groups still shows the agent,
			// with `groupName` and `groupHidden` null (unknown). An ungrouped agent omits `groupName`.
			let groupName: string | null | undefined;
			let groupHidden: boolean | null = false;
			if (agent.groupId) {
				const groups = await client.groups.list();
				if (groups.ok) {
					const info = agentGroupLookup(groups.value)(agent.groupId);
					groupName = info.groupName ?? undefined;
					groupHidden = info.groupHidden;
				} else {
					groupName = null;
					groupHidden = null;
				}
			}
			// A host too old to serve History still shows the agent, with `stats: null`.
			const history = await client.history.list(agent.id);
			return peerAgentOutput(
				agent,
				peer,
				groupName,
				groupHidden,
				history.ok ? history.value : null
			);
		});
		if (options.json) {
			console.log(JSON.stringify(output, null, 2));
		} else {
			console.log(formatAgentDetail(output));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		const peerError = error instanceof PeerResolveError ? error : undefined;
		if (options.json) {
			console.error(
				JSON.stringify({
					error: message,
					...(peerError ? { code: peerErrorCode(peerError.code), peer: peerError.peer } : {}),
				})
			);
		} else {
			console.error(formatError(message));
		}
		process.exit(peerError?.exitCode ?? ExitCode.GeneralError);
	}
}

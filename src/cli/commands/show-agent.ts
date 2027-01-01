// Show agent command
// Displays detailed information about a specific agent including history and usage stats.
// A `peer:agent` target (Federation) reads the agent from that peer's host instead, in the same
// shape: its History is the host's (with the project's shared History), the same entries the
// desktop's mirrored History column shows. The local id of an agent that moved to a host keeps its
// settings from here and reads its History from that host too, where its turns are recorded.

import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { HistoryEntry, SessionInfo } from '../../shared/types';
import type { CapabilitySubject } from '../../shared/acp/capabilities';
import { reportedUsage } from '../../shared/acp/usage-display';
import { withLocalHistoryOfHosted } from '../../shared/history';
import { agentGroupLookup } from '../../shared/groupHierarchy';
import { getSessionById, readHistory, readGroups, readPrimaryAgentId } from '../services/storage';
import { formatAgentDetail, formatError, formatWarning } from '../output/formatter';
import { readAcpAgentReport } from '../services/acp-capabilities';
import { readAgentSessionSettings } from '../services/agent-settings';
import {
	PeerResolveError,
	hostCallError,
	peerErrorCode,
	readFromHost,
	routeAgentTarget,
	type HostedRead,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';
import { ExitCode } from '../exit-codes';
import { isRemoteBrowserTunnelOn, runsOnAnotherMachine } from '../../shared/browserTunnel';
import { listCodexModelDaybreakSupport } from '../../shared/codexCyberAccess';
import { describeAgentCodexModelIssue, readAgentCodexAccess } from '../services/codex-access';

interface ShowAgentOptions {
	json?: boolean;
}

/** The History entry fields the stats and the recent rows read. */
type StatsEntry = Pick<
	HistoryEntry,
	'id' | 'type' | 'timestamp' | 'summary' | 'success' | 'elapsedTimeMs' | 'usageStats' | 'hostname'
>;

/**
 * Totals over an agent's History: the same for a local agent and a peer's. A total is null
 * when an ACP agent never sent the figure.
 */
function historyStats(history: readonly StatsEntry[], agent: CapabilitySubject) {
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
	const reported = reportedUsage(agent, {
		inputTokens: totalInputTokens,
		outputTokens: totalOutputTokens,
		cacheReadInputTokens: totalCacheReadTokens,
		cacheCreationInputTokens: totalCacheCreationTokens,
		totalCostUsd: totalCost,
		contextWindow: 0,
	});
	return {
		historyEntries: history.length,
		successCount,
		failureCount,
		totalInputTokens: reported.tokens ? totalInputTokens : null,
		totalOutputTokens: reported.tokens ? totalOutputTokens : null,
		totalCacheReadTokens: reported.tokens ? totalCacheReadTokens : null,
		totalCacheCreationTokens: reported.tokens ? totalCacheCreationTokens : null,
		totalCost: reported.cost ? totalCost : null,
		totalElapsedMs,
	};
}

/** The newest 10 entries as `show agent` lists them; `hostname` names another machine's work. */
function recentHistoryRows(history: readonly StatsEntry[], agent: CapabilitySubject) {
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
			cost: reportedUsage(agent, entry.usageStats).cost
				? entry.usageStats?.totalCostUsd
				: undefined,
			...(entry.hostname ? { hostname: entry.hostname } : {}),
		}));
}

export function showAgent(agentId: string, options: ShowAgentOptions): void | Promise<void> {
	const route = routeAgentTarget(agentId);
	if (route.kind === 'peer') return showPeerAgent(route.target, options);
	let agent: SessionInfo | undefined;
	try {
		agent = getSessionById(agentId);
	} catch {
		// Reported by the read below.
	}
	const hosted =
		agent &&
		readFromHost(agent, async ({ client, agent: hostAgent, peer }) => {
			const listed = await client.history.list(hostAgent.id);
			if (!listed.ok) throw hostCallError(peer, listed.error);
			return { hostAgentId: hostAgent.id, entries: listed.value };
		});
	if (hosted) return hosted.then((host) => showLocalAgent(agentId, options, host));
	showLocalAgent(agentId, options);
}

/** `host` is what the host of an agent that moved answered; its History joins the one here. */
function showLocalAgent(
	agentId: string,
	options: ShowAgentOptions,
	host?: HostedRead<{ hostAgentId: string; entries: HistoryEntry[] }>
): void {
	try {
		const agent = getSessionById(agentId);

		if (!agent) {
			throw new Error(`Agent not found: ${agentId}`);
		}

		// The group's name, and whether it (or its parent) is hidden from the Left Bar
		const { groupName, groupHidden } = agentGroupLookup(readGroups())(agent.groupId);

		// Get history entries for this agent
		const localHistory = readHistory(undefined, agent.id);
		const history =
			host && 'value' in host
				? withLocalHistoryOfHosted(host.value.entries, localHistory, host.value.hostAgentId)
				: localHistory;
		const codexAccess = readAgentCodexAccess(agent);

		const output = {
			id: agent.id,
			name: agent.name,
			toolType: agent.toolType,
			sessionKind: agent.sessionKind ?? 'agent',
			// Only an agent on another machine has a tunnel to switch.
			...(runsOnAnotherMachine(agent) ? { browserTunnel: isRemoteBrowserTunnelOn(agent) } : {}),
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
			// What an ACP agent said it can do under these settings, and when. Null until a
			// turn or `acp check` connected to it. A peer's agent has no such field: the
			// record is on its host.
			...(agent.toolType === 'acp' ? { acp: readAcpAgentReport(agent) } : {}),
			// The warning for a Codex model that is retired or does not accept the
			// agent's Daybreak program on this account (read from the local cache).
			codexModelWarning: describeAgentCodexModelIssue(agent, codexAccess),
			// Every model this agent's account offers, with its Daybreak support:
			// `{ model, daybreak, programs }[]`. Null when it cannot be read (SSH).
			codexModels: listCodexModelDaybreakSupport(codexAccess),
			// Where a hosted agent runs, and whether `stats` and `recentHistory` have its host's
			// turns ('host') or only what this machine recorded ('local', with why).
			...(host
				? {
						hostedOn: host.peer,
						historySource: 'value' in host ? 'host' : 'local',
						...('error' in host ? { hostError: host.error } : {}),
					}
				: {}),
			stats: historyStats(history, agent),
			recentHistory: recentHistoryRows(history, agent),
		};

		if (options.json) {
			console.log(JSON.stringify(output, null, 2));
		} else {
			console.log(formatAgentDetail(output));
			if (host && 'error' in host) {
				console.error(
					formatWarning(
						`This agent runs on "${host.peer}", which could not be read: ${host.error} The stats and history above are only what this machine recorded.`
					)
				);
			}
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
		// By provider only: what the agent reported before is recorded on its host.
		stats: history ? historyStats(history, agent.toolType) : null,
		recentHistory: history ? recentHistoryRows(history, agent.toolType) : [],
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

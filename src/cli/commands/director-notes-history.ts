// Director's Notes History command
// Displays unified history aggregated across all agents

import {
	readGroups,
	readSessions,
	readHistory,
	readSettings,
	resolveGroupId,
} from '../services/storage';
import { hostCallError, readFromHost, type HostedRead } from '../services/peer-resolver';
import { agentIdsInGroups } from '../../shared/groupHierarchy';
import { UNGROUPED_ID, UNGROUPED_NAME } from '../../shared/statsGroupRollup';
import { isAgentDormant } from '../../shared/agentVisibility';
import {
	assertDirectorNotesEnabled,
	getDefaultDirectorNotesLookbackDays,
	resolveDirectorNotesFormat,
	type DirectorNotesOutputFormat,
} from '../utils/director-notes-common';
import { formatError, formatDirectorNotesHistory } from '../output/formatter';
import type { HistoryEntry, HistoryEntryType } from '../../shared/types';
import {
	ALL_HISTORY_ENTRY_TYPES,
	createHistorySearchMatcher,
	isHistoryEntryType,
	missingHistoryEntries,
} from '../../shared/history';
import { formatDurationDecimal } from '../../shared/duration';

interface DirectorNotesHistoryOptions {
	days?: string;
	format?: DirectorNotesOutputFormat;
	filter?: string;
	limit?: string;
	search?: string;
	group?: string[];
	json?: boolean;
}

interface UnifiedHistoryEntry extends HistoryEntry {
	agentName?: string;
	sourceSessionId: string;
}

/** How long one host is given for its History; the hosts are read side by side. */
const HOSTED_READ_TIMEOUT_MS = 10_000;

/** What each hosted agent's host recorded, under the local agent id. */
interface HostedAgentRead {
	agentId: string;
	read: HostedRead<HistoryEntry[]>;
}

/** Every live hosted agent's own entries on its host; undefined when no agent is hosted. */
function readHostedAgents(): Promise<HostedAgentRead[]> | undefined {
	const encoreFeatures = readSettings().encoreFeatures;
	const reads = readSessions().flatMap((agent) => {
		if (isAgentDormant(agent, encoreFeatures)) return [];
		const read = readFromHost(agent, async ({ client, agent: hostAgent, peer }) => {
			const listed = await client.history.list(hostAgent.id, { timeoutMs: HOSTED_READ_TIMEOUT_MS });
			if (!listed.ok) throw hostCallError(peer, listed.error);
			return listed.value
				.filter((entry) => entry.sessionId === hostAgent.id)
				.map((entry) => ({ ...entry, sessionId: agent.id }));
		});
		return read ? [read.then((result) => ({ agentId: agent.id, read: result }))] : [];
	});
	return reads.length > 0 ? Promise.all(reads) : undefined;
}

export function directorNotesHistory(options: DirectorNotesHistoryOptions): void | Promise<void> {
	let hosted: Promise<HostedAgentRead[]> | undefined;
	try {
		assertDirectorNotesEnabled();
		hosted = readHostedAgents();
	} catch {
		// Reported by the listing below.
	}
	if (hosted) return hosted.then((reads) => printHistory(options, reads));
	printHistory(options, []);
}

function printHistory(options: DirectorNotesHistoryOptions, hosted: HostedAgentRead[]): void {
	try {
		assertDirectorNotesEnabled();

		const format = resolveDirectorNotesFormat(options);
		const lookbackDays = options.days
			? parseInt(options.days, 10)
			: getDefaultDirectorNotesLookbackDays();
		const limit = options.limit ? parseInt(options.limit, 10) : 100;
		const typeFilter = options.filter?.toUpperCase() as HistoryEntryType | undefined;
		const matchesSearch = createHistorySearchMatcher(options.search);

		if (typeFilter && !isHistoryEntryType(typeFilter)) {
			throw new Error(
				`Invalid filter: ${options.filter}. Must be one of: ${ALL_HISTORY_ENTRY_TYPES.map((t) => t.toLowerCase()).join(', ')}`
			);
		}

		const now = Date.now();
		const cutoffTime = lookbackDays > 0 ? now - lookbackDays * 24 * 60 * 60 * 1000 : 0;

		// Build session name map. A dormant agent (Pianola with its Encore flag
		// off) contributes nothing: its entries are dropped below.
		const sessions = readSessions();
		const encoreFeatures = readSettings().encoreFeatures;
		const dormantIds = new Set<string>();
		const sessionNameMap = new Map<string, string>();
		for (const s of sessions) {
			if (isAgentDormant(s, encoreFeatures)) {
				dormantIds.add(s.id);
				continue;
			}
			if (s.id && s.name) {
				sessionNameMap.set(s.id, s.name);
			}
		}

		// Same rule as the group picker beside the Director's Notes search box:
		// it narrows the stats as well as the list.
		const groupAgentIds = options.group?.length
			? new Set(
					agentIdsInGroups(
						options.group.map((name) =>
							name.toLowerCase() === UNGROUPED_NAME.toLowerCase()
								? UNGROUPED_ID
								: resolveGroupId(name)
						),
						readGroups(),
						sessions
					)
				)
			: undefined;

		// Aggregate history from all sessions
		const allEntries: UnifiedHistoryEntry[] = [];
		const agentsWithEntries = new Set<string>();
		let autoCount = 0;
		let userCount = 0;
		let cueCount = 0;
		let agentEntryCount = 0;
		let relayCount = 0;

		// readHistory with no args returns all entries across all sessions
		const local = readHistory();
		const entries = [
			...local,
			...missingHistoryEntries(
				local,
				hosted.flatMap(({ read }) => ('value' in read ? read.value : []))
			),
		];
		// A hosted agent whose host did not answer: only its entries recorded here are listed.
		const unreadHosts = hosted.flatMap(({ agentId, read }) =>
			'error' in read && (!groupAgentIds || groupAgentIds.has(agentId))
				? [{ agentId, agentName: sessionNameMap.get(agentId), host: read.peer, error: read.error }]
				: []
		);
		for (const { agentId, agentName, host, error } of format === 'json' ? [] : unreadHosts) {
			console.error(
				`Warning: "${agentName ?? agentId}" runs on "${host}", which did not answer (${error}). Only its entries recorded here are listed.`
			);
		}

		for (const entry of entries) {
			if (cutoffTime > 0 && entry.timestamp < cutoffTime) continue;
			if (entry.sessionId && dormantIds.has(entry.sessionId)) continue;
			if (groupAgentIds && !groupAgentIds.has(entry.sessionId ?? '')) continue;

			// Track stats before type filter
			if (entry.sessionId) agentsWithEntries.add(entry.sessionId);
			if (entry.type === 'AUTO') autoCount++;
			else if (entry.type === 'USER') userCount++;
			else if (entry.type === 'CUE') cueCount++;
			else if (entry.type === 'AGENT') agentEntryCount++;
			else if (entry.type === 'RELAY') relayCount++;

			// Apply type filter
			if (typeFilter && entry.type !== typeFilter) continue;

			const unified: UnifiedHistoryEntry = {
				...entry,
				sourceSessionId: entry.sessionId || 'unknown',
				agentName: entry.sessionId ? sessionNameMap.get(entry.sessionId) : undefined,
			};
			// Same matcher the Director's Notes search box runs, before the limit.
			if (matchesSearch && !matchesSearch(unified)) continue;
			allEntries.push(unified);
		}

		// Sort newest first
		allEntries.sort((a, b) => b.timestamp - a.timestamp);

		// Apply limit
		const limitedEntries = allEntries.slice(0, limit);

		const stats = {
			agentCount: agentsWithEntries.size,
			autoCount,
			userCount,
			cueCount,
			agentEntryCount,
			relayCount,
			totalCount: autoCount + userCount + cueCount + agentEntryCount + relayCount,
			lookbackDays,
		};

		if (format === 'json') {
			console.log(
				JSON.stringify(
					{
						stats,
						total: allEntries.length,
						showing: limitedEntries.length,
						...(unreadHosts.length > 0 ? { unreadHosts } : {}),
						entries: limitedEntries.map((e) => ({
							id: e.id,
							type: e.type,
							timestamp: e.timestamp,
							date: new Date(e.timestamp).toISOString(),
							summary: e.summary,
							agentName: e.agentName,
							sourceSessionId: e.sourceSessionId,
							projectPath: e.projectPath,
							success: e.success,
							elapsedTimeMs: e.elapsedTimeMs,
							cost: e.usageStats?.totalCostUsd,
						})),
					},
					null,
					2
				)
			);
		} else if (format === 'markdown') {
			const lines: string[] = [];
			lines.push("# Director's Notes - History");
			lines.push('');
			lines.push(
				`**Period:** ${lookbackDays > 0 ? `Last ${lookbackDays} day${lookbackDays !== 1 ? 's' : ''}` : 'All time'}`
			);
			lines.push(
				`**Stats:** ${stats.agentCount} agents, ${stats.totalCount} entries (${stats.autoCount} auto, ${stats.userCount} user, ${stats.cueCount} cue, ${stats.agentEntryCount} agent, ${stats.relayCount} relay)`
			);
			lines.push(`**Showing:** ${limitedEntries.length} of ${allEntries.length} entries`);
			lines.push('');

			if (limitedEntries.length === 0) {
				lines.push('*No entries found for the specified period.*');
			} else {
				lines.push('| Date | Type | Agent | Summary | Cost | Duration |');
				lines.push('|------|------|-------|---------|------|----------|');

				for (const entry of limitedEntries) {
					const date = new Date(entry.timestamp).toLocaleString();
					const agent = entry.agentName || entry.sourceSessionId.slice(0, 8);
					const summary = (entry.summary || '')
						.replace(/\|/g, '\\|')
						.replace(/\n/g, ' ')
						.slice(0, 60);
					const cost =
						entry.usageStats?.totalCostUsd !== undefined
							? `$${entry.usageStats.totalCostUsd.toFixed(4)}`
							: '-';
					const duration = entry.elapsedTimeMs ? formatDurationDecimal(entry.elapsedTimeMs) : '-';
					lines.push(`| ${date} | ${entry.type} | ${agent} | ${summary} | ${cost} | ${duration} |`);
				}
			}

			console.log(lines.join('\n'));
		} else {
			console.log(
				formatDirectorNotesHistory(
					{
						stats,
						total: allEntries.length,
						showing: limitedEntries.length,
						entries: limitedEntries,
					},
					lookbackDays
				)
			);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		if (resolveDirectorNotesFormat(options) === 'json') {
			console.error(JSON.stringify({ error: message }));
		} else {
			console.error(formatError(message));
		}
		process.exit(1);
	}
}

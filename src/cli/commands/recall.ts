// Search commands (`maestro-cli search`, formerly `recall`) - search the
// messages and tab names of every agent, and jump the desktop to one of them.
// The CLI half of the Search modal.
//
// The corpus lives in the desktop renderer, so both verbs ride the one
// `recall_command` message and run the same service the modal uses
// (`src/renderer/services/recall.ts`), the same round trip as `tab closed` /
// `tab reopen`. The CLI never keeps a second copy of anyone's messages.
//
// `search open` exists to move the view (it is the modal's Enter on a hit), so
// it takes no `--background`: in the background it would do nothing at all.

import { withMaestroClient } from '../services/maestro-client';
import {
	errorFrameMessage,
	failCommand,
	failFromError,
	resolveAgentOrFail,
} from '../services/session-command';
import { formatSuccess } from '../output/formatter';
import { formatRelativeTime } from '../../shared/formatters';
import { collapseWhitespace } from '../../shared/stringUtils';
import { parseTimeInput } from '../../shared/timeInput';
import {
	RECALL_DEFAULT_CLI_LIMIT,
	RECALL_MAX_CLI_LIMIT,
	RECALL_SCOPES,
	isRecallScope,
	normalizeRecallCommandResult,
	parseRecallFilterArgs,
	type RecallCommandRequest,
	type RecallCommandResult,
	type RecallScope,
	type RecallWireHit,
	type RecallWireRecentTab,
	type RecallWireTabHit,
} from '../../shared/recallCommands';

/**
 * How long the CLI waits for the desktop's answer. Past main's own renderer
 * deadline (15 s in `tabCallbacks.ts`), so a renderer that never answers is
 * reported with main's fallback text rather than as a bare timeout.
 */
export const RECALL_CLI_REPLY_MS = 20_000;

export interface RecallSearchOptions {
	regex?: boolean;
	caseSensitive?: boolean;
	/** Agent ids or names (exact or unique prefix); repeatable or comma lists. */
	agent?: string[];
	/** `dimension=value` facets to keep (the rail's include); repeatable. */
	filter?: string[];
	/** `dimension=value` facets to drop (the rail's exclude); repeatable. */
	exclude?: string[];
	/** all, messages, or tabs. */
	in?: string;
	/** `30m`, `2h`, `7d`, an ISO date, or epoch: as `parseTimeInput()` reads them. */
	since?: string;
	until?: string;
	limit?: string;
	json?: boolean;
}

export interface RecallRecentOptions {
	/** Forget the recent searches first. */
	clear?: boolean;
	json?: boolean;
}

export interface RecallOpenOptions {
	query?: string;
	regex?: boolean;
	json?: boolean;
}

/** Send one Recall verb and hand back the desktop's answer, or exit. */
async function sendRecallCommand(
	request: RecallCommandRequest,
	json?: boolean
): Promise<RecallCommandResult> {
	let raw: unknown;
	try {
		raw = await withMaestroClient((client) =>
			client.sendCommand<unknown>(
				{ type: 'recall_command', ...request },
				'recall_command_result',
				RECALL_CLI_REPLY_MS
			)
		);
	} catch (error) {
		return failFromError(error, json);
	}
	const frameError = errorFrameMessage(raw);
	if (frameError) return failCommand(frameError, json);
	const result = normalizeRecallCommandResult(raw);
	// Outside the try, so the desktop's own refusal ("Recall is off", "no such
	// message") is what gets reported rather than being re-caught and re-worded.
	if (!result.success) return failCommand(result.error || 'Search failed', json);
	return result;
}

/** `--agent a,b --agent c` -> resolved agent ids, in order, without repeats. */
function resolveAgentFilter(values: string[] | undefined, json?: boolean): string[] | undefined {
	const names = (values ?? [])
		.flatMap((value) => value.split(','))
		.map((value) => value.trim())
		.filter(Boolean);
	if (names.length === 0) return undefined;
	return [...new Set(names.map((name) => resolveAgentOrFail(name, json)))];
}

/** `--limit` as typed -> a whole number in range, or exit. */
function parseLimit(raw: string | undefined, json?: boolean): number {
	if (raw === undefined) return RECALL_DEFAULT_CLI_LIMIT;
	const text = raw.trim();
	const limit = /^\d+$/.test(text) ? Number(text) : NaN;
	if (!Number.isInteger(limit) || limit < 1 || limit > RECALL_MAX_CLI_LIMIT) {
		return failCommand(
			`Invalid limit "${raw}". Use a whole number from 1 to ${RECALL_MAX_CLI_LIMIT}.`,
			json
		);
	}
	return limit;
}

/** `--in` as typed -> a scope, or exit. */
function parseScope(raw: string | undefined, json?: boolean): RecallScope | undefined {
	if (raw === undefined) return undefined;
	const scope = raw.trim().toLowerCase();
	if (!isRecallScope(scope)) {
		return failCommand(`Invalid --in "${raw}". Use one of: ${RECALL_SCOPES.join(', ')}.`, json);
	}
	return scope;
}

/** `--since` / `--until` as typed -> epoch ms, or exit. */
function parseTimeFlag(
	flag: 'since' | 'until',
	raw: string | undefined,
	now: number,
	json?: boolean
): number | undefined {
	if (raw === undefined) return undefined;
	const ms = parseTimeInput(raw, now);
	if (ms === null) {
		return failCommand(
			`Invalid --${flag} "${raw}". Use 30m, 2h, 7d, 1w, an ISO date, or an epoch time.`,
			json
		);
	}
	return ms;
}

/** One tab hit as one line, with the ids `search open` takes at the end. */
export function describeRecallTabHit(hit: RecallWireTabHit): string {
	const when = hit.lastActivity > 0 ? formatRelativeTime(hit.lastActivity) : 'unknown time';
	const ref = hit.tabId ?? hit.agentSessionId ?? '';
	const unit = hit.state === 'history' ? 'History entries' : 'messages';
	return `${when}  ${hit.agentName || hit.agentId} / tab "${hit.tabName}" (${hit.state}, ${hit.turnCount} ${unit})  [${hit.agentId} ${ref}]`;
}

/** One Jump back in tab as one line, with the ids `search open` takes at the end. */
export function describeRecallRecentTab(tab: RecallWireRecentTab): string {
	const when = tab.lastActivity > 0 ? formatRelativeTime(tab.lastActivity) : 'unknown time';
	const ref = tab.tabId ?? tab.agentSessionId ?? '';
	return `${when}  ${tab.agentName || tab.agentId} / tab "${tab.tabName}" (${tab.state})  [${tab.agentId} ${ref}]`;
}

/** One hit as one line, with the ids `search open` takes at the end. */
export function describeRecallHit(hit: RecallWireHit): string {
	const when = hit.timestamp > 0 ? formatRelativeTime(hit.timestamp) : 'unknown time';
	const tab = `${hit.tabName || 'Untitled tab'}${hit.closed ? ' (closed)' : ''}`;
	const speaker = hit.speaker || 'Other';
	const snippet = collapseWhitespace(hit.snippet);
	return `${when}  ${hit.agentName || hit.agentId} / ${tab}  ${speaker}: ${snippet}  [${hit.agentId} ${hit.tabId} ${hit.logId}]`;
}

/**
 * `maestro-cli search <query...>` - search every agent's messages and tab names
 * (or only `--agent`'s), newest first. No hits is an answer, not an error.
 */
export async function recallSearch(
	queryWords: string[],
	options: RecallSearchOptions
): Promise<void> {
	const query = queryWords.join(' ').trim();
	if (!query) failCommand('A search query is required', options.json);
	const limit = parseLimit(options.limit, options.json);
	const agentIds = resolveAgentFilter(options.agent, options.json);
	const parsedFilters = parseRecallFilterArgs(options.filter, options.exclude);
	if (!parsedFilters.ok) return failCommand(parsedFilters.error, options.json);
	const { filters } = parsedFilters;
	const scope = parseScope(options.in, options.json);
	const now = Date.now();
	const since = parseTimeFlag('since', options.since, now, options.json);
	const until = parseTimeFlag('until', options.until, now, options.json);
	if (since !== undefined && until !== undefined && since > until) {
		return failCommand('--since is later than --until', options.json);
	}

	const result = await sendRecallCommand(
		{
			action: 'search',
			query,
			limit,
			...(scope ? { scope } : {}),
			...(since !== undefined ? { since } : {}),
			...(until !== undefined ? { until } : {}),
			...(options.regex ? { regex: true } : {}),
			...(options.caseSensitive ? { caseSensitive: true } : {}),
			...(agentIds ? { agentIds } : {}),
			...(filters ? { filters } : {}),
		},
		options.json
	);
	const hits = [...(result.hits ?? [])].sort((a, b) => b.timestamp - a.timestamp);
	const totalMatches = result.totalMatches ?? hits.length;
	const tabHits = [...(result.tabHits ?? [])].sort((a, b) => b.lastActivity - a.lastActivity);
	const totalTabMatches = result.totalTabMatches ?? tabHits.length;
	const truncated =
		result.truncated ?? (totalMatches > hits.length || totalTabMatches > tabHits.length);

	if (options.json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					query,
					hits,
					totalMatches,
					tabHits,
					totalTabMatches,
					truncated,
					...(result.agentCount !== undefined ? { agentCount: result.agentCount } : {}),
				},
				null,
				2
			)
		);
		return;
	}
	if (hits.length === 0 && tabHits.length === 0) {
		const what =
			scope === 'tabs' ? 'tab names' : scope === 'messages' ? 'messages' : 'messages or tab names';
		console.log(`No ${what} match "${query}"`);
		return;
	}
	if (tabHits.length > 0) {
		console.log('Tabs:');
		for (const hit of tabHits) console.log(`  ${describeRecallTabHit(hit)}`);
		console.log(`${totalTabMatches} tab${totalTabMatches === 1 ? '' : 's'}`);
		if (hits.length > 0) console.log('Messages:');
	}
	const indent = tabHits.length > 0 ? '  ' : '';
	for (const hit of hits) console.log(`${indent}${describeRecallHit(hit)}`);
	const agents = result.agentCount !== undefined ? ` across ${result.agentCount} agent(s)` : '';
	if (scope !== 'tabs') {
		console.log(`${totalMatches} message match${totalMatches === 1 ? '' : 'es'}${agents}`);
	}
	if (truncated) console.log(`Showing the newest (raise --limit, up to ${RECALL_MAX_CLI_LIMIT})`);
	console.log(
		'Open a message with: maestro-cli search open <agentId> <tabId> <logId>; a tab with: maestro-cli search open <agentId> <tab>'
	);
}

/**
 * `maestro-cli search recent` - what the Search modal shows before anything is
 * typed: the last searches run there, and the tabs with the newest activity.
 * `--clear` is the modal's Clear. A search run from the CLI is never added.
 */
export async function recallRecent(options: RecallRecentOptions): Promise<void> {
	const result = await sendRecallCommand(
		{ action: 'recent', ...(options.clear ? { clear: true } : {}) },
		options.json
	);
	const searches = result.recentSearches ?? [];
	const tabs = result.recentTabs ?? [];
	if (options.json) {
		console.log(JSON.stringify({ success: true, searches, tabs }, null, 2));
		return;
	}
	if (options.clear) console.log(formatSuccess('Cleared the recent searches'));
	console.log(searches.length ? 'Recent searches:' : 'No recent searches');
	for (const query of searches) console.log(`  ${query}`);
	console.log(tabs.length ? 'Recent tabs:' : 'No recent tabs');
	for (const tab of tabs) console.log(`  ${describeRecallRecentTab(tab)}`);
}

/**
 * `maestro-cli search open <agentId> <tab> [logId]` - take the desktop to that
 * message, reopening its tab first when it was closed. `--query` seeds the
 * tab's Find bar so every match stays highlighted. Without a logId it opens
 * the tab itself: TAB is a tab id, or the session id of a tab only History
 * remembers (resumed into a new tab).
 */
export async function recallOpen(
	agent: string,
	tabId: string,
	logId: string | undefined,
	options: RecallOpenOptions
): Promise<void> {
	const agentId = resolveAgentOrFail(agent, options.json);
	const tab = tabId.trim();
	if (!tab) failCommand('search open needs a tab id', options.json);
	if (logId === undefined) return openTab(agentId, tab, options.json);
	const log = logId.trim();
	if (!log) failCommand('search open needs a message id', options.json);
	const query = options.query?.trim();

	const result = await sendRecallCommand(
		{
			action: 'open',
			agentId,
			tabId: tab,
			logId: log,
			...(query ? { query } : {}),
			...(options.regex ? { regex: true } : {}),
		},
		options.json
	);
	const opened = result.opened ?? { agentId, tabId: tab, logId: log, reopened: false };

	if (options.json) {
		console.log(JSON.stringify({ success: true, ...opened }));
		return;
	}
	console.log(
		formatSuccess(
			`Opened message ${opened.logId} in tab ${opened.tabId} of ${opened.agentId}` +
				(opened.reopened ? ' (reopened the closed tab first)' : '')
		)
	);
}

/** `search open <agentId> <tab>`: the tab itself, however it has to come back. */
async function openTab(agentId: string, tab: string, json?: boolean): Promise<void> {
	const result = await sendRecallCommand({ action: 'openTab', agentId, tab }, json);
	const opened = result.openedTab ?? { agentId, tabId: tab, via: 'open' as const };
	if (json) {
		console.log(JSON.stringify({ success: true, ...opened }));
		return;
	}
	const how =
		opened.via === 'reopened'
			? ' (reopened the closed tab first)'
			: opened.via === 'resumed'
				? ' (resumed from History into a new tab)'
				: '';
	console.log(formatSuccess(`Opened tab ${opened.tabId} of ${opened.agentId}${how}`));
}

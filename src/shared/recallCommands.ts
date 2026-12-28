/**
 * Wire shape of `maestro-cli search` (formerly `recall`; `recall_command` over
 * the WebSocket bridge). The corpus lives in the desktop renderer, so the CLI
 * asks the window to run the same service the Search modal uses
 * (`services/recall.ts`), the same round trip as `maestro-cli tab closed` /
 * `tab reopen`.
 */

export const RECALL_COMMAND_ACTIONS = ['search', 'open', 'openTab', 'recent'] as const;
export type RecallCommandAction = (typeof RECALL_COMMAND_ACTIONS)[number];

/** Most hits one `recall search` may ask for. */
export const RECALL_MAX_CLI_LIMIT = 500;
/** Hits `recall search` returns when `--limit` is not given. */
export const RECALL_DEFAULT_CLI_LIMIT = 50;

/** What a search returns: message hits, tab-name hits, or both. */
export const RECALL_SCOPES = ['all', 'messages', 'tabs'] as const;
export type RecallScope = (typeof RECALL_SCOPES)[number];

export function isRecallScope(value: unknown): value is RecallScope {
	return typeof value === 'string' && (RECALL_SCOPES as readonly string[]).includes(value);
}

/**
 * The modal's facet rail, minus Agents (that one rides `agentIds`). The CLI's
 * `--filter` / `--exclude` name one of these with a value.
 */
export const RECALL_WIRE_FILTER_DIMENSIONS = [
	'group',
	'provider',
	'host',
	'speaker',
	'tab',
] as const;
export type RecallWireFilterDimension = (typeof RECALL_WIRE_FILTER_DIMENSIONS)[number];

/**
 * One dimension's filter as the caller typed it: names, labels or ids, matched
 * case-insensitively by the window against the same values the rail shows.
 */
export interface RecallWireFilter {
	include?: string[];
	exclude?: string[];
}
export type RecallWireFilters = Partial<Record<RecallWireFilterDimension, RecallWireFilter>>;

export interface RecallSearchRequest {
	action: 'search';
	query: string;
	regex?: boolean;
	caseSensitive?: boolean;
	/** Only these agents. Absent means every live agent. */
	agentIds?: string[];
	/** The rail's other facets (include or exclude), as the modal sets them. */
	filters?: RecallWireFilters;
	/** Messages, tabs, or both (default). */
	scope?: RecallScope;
	/** Time window (epoch ms), as the modal's time strip sets it. */
	since?: number;
	until?: number;
	/** Most message hits, and separately most tab hits. */
	limit?: number;
}

export interface RecallOpenRequest {
	action: 'open';
	agentId: string;
	tabId: string;
	logId: string;
	/** Seeds the tab's Find bar so every hit stays highlighted. */
	query?: string;
	regex?: boolean;
}

/** Open one tab hit: an open tab, a closed one (reopened), or one History remembers (resumed). */
export interface RecallOpenTabRequest {
	action: 'openTab';
	agentId: string;
	/** A tab id, or the provider session id of a tab known only from History. */
	tab: string;
}

/** What Search shows before anything is typed: recent searches and recent tabs. */
export interface RecallRecentRequest {
	action: 'recent';
	/** Forget the recent searches first. */
	clear?: boolean;
}

export type RecallCommandRequest =
	| RecallSearchRequest
	| RecallOpenRequest
	| RecallOpenTabRequest
	| RecallRecentRequest;

/** One hit as the CLI prints it. */
export interface RecallWireHit {
	agentId: string;
	agentName: string;
	tabId: string;
	tabName: string;
	logId: string;
	timestamp: number;
	/** You, Agent, Thinking, Tool, Error or Other. */
	speaker: string;
	snippet: string;
	closed: boolean;
	group: string;
	provider: string;
	host: string;
	agentSessionId: string | null;
	deepLink: string;
}

/** One tab-name hit as the CLI prints it. */
export interface RecallWireTabHit {
	agentId: string;
	agentName: string;
	/** Null for a tab known only from History; open it by `agentSessionId`. */
	tabId: string | null;
	tabName: string;
	/** open, closed or history. */
	state: string;
	agentSessionId: string | null;
	firstActivity: number;
	lastActivity: number;
	/** Messages in the tab, or History entries for a History-only tab. */
	turnCount: number;
	group: string;
	provider: string;
	host: string;
}

/** One Jump back in tab as the CLI prints it. */
export type RecallWireRecentTab = Pick<
	RecallWireTabHit,
	'agentId' | 'agentName' | 'tabId' | 'tabName' | 'state' | 'agentSessionId' | 'lastActivity'
>;

export interface RecallOpenOutcome {
	agentId: string;
	tabId: string;
	logId: string;
	/** The tab was in the closed-tab stack and was reopened first. */
	reopened: boolean;
}

export interface RecallCommandResult {
	success: boolean;
	error?: string;
	hits?: RecallWireHit[];
	totalMatches?: number;
	tabHits?: RecallWireTabHit[];
	totalTabMatches?: number;
	truncated?: boolean;
	agentCount?: number;
	opened?: RecallOpenOutcome;
	/** `openTab`: the tab now showing, and how it got there. */
	openedTab?: RecallOpenTabOutcome;
	/** `recent`: the last queries, newest first. */
	recentSearches?: string[];
	/** `recent`: the tabs with the newest activity, newest first. */
	recentTabs?: RecallWireRecentTab[];
}

export interface RecallOpenTabOutcome {
	agentId: string;
	tabId: string;
	/** Already open, reopened from the closed-tab stack, or resumed from History. */
	via: 'open' | 'reopened' | 'resumed';
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

function isRecallWireFilterDimension(value: unknown): value is RecallWireFilterDimension {
	return (
		typeof value === 'string' &&
		(RECALL_WIRE_FILTER_DIMENSIONS as readonly string[]).includes(value)
	);
}

function stringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((v): v is string => !!nonEmptyString(v)).map((v) => v.trim())
		: [];
}

/** Keep only well-formed dimensions and non-empty values; undefined when nothing is left. */
function readWireFilters(raw: unknown): RecallWireFilters | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const filters: RecallWireFilters = {};
	for (const [dimension, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!isRecallWireFilterDimension(dimension) || !value || typeof value !== 'object') continue;
		const include = stringList((value as RecallWireFilter).include);
		const exclude = stringList((value as RecallWireFilter).exclude);
		if (!include.length && !exclude.length) continue;
		filters[dimension] = {
			...(include.length ? { include } : {}),
			...(exclude.length ? { exclude } : {}),
		};
	}
	return Object.keys(filters).length ? filters : undefined;
}

/**
 * `--filter group=Work --exclude speaker=tool` as typed -> wire filters.
 * Each argument is `dimension=value`; a comma list of values is allowed.
 */
export function parseRecallFilterArgs(
	includes: string[] = [],
	excludes: string[] = []
): { ok: true; filters: RecallWireFilters | undefined } | { ok: false; error: string } {
	const filters: RecallWireFilters = {};
	const add = (arg: string, side: keyof RecallWireFilter): string | null => {
		const eq = arg.indexOf('=');
		const dimension = (eq < 0 ? arg : arg.slice(0, eq)).trim().toLowerCase();
		const values = (eq < 0 ? '' : arg.slice(eq + 1))
			.split(',')
			.map((v) => v.trim())
			.filter(Boolean);
		if (!isRecallWireFilterDimension(dimension)) {
			return `Unknown filter "${arg}". Use dimension=value, where dimension is one of: ${RECALL_WIRE_FILTER_DIMENSIONS.join(', ')}.`;
		}
		if (!values.length) return `Filter "${arg}" has no value. Use ${dimension}=<value>.`;
		const entry = (filters[dimension] ??= {});
		entry[side] = [...new Set([...(entry[side] ?? []), ...values])];
		return null;
	};
	for (const arg of includes) {
		const error = add(arg, 'include');
		if (error) return { ok: false, error };
	}
	for (const arg of excludes) {
		const error = add(arg, 'exclude');
		if (error) return { ok: false, error };
	}
	return { ok: true, filters: Object.keys(filters).length ? filters : undefined };
}

export function isRecallCommandAction(value: unknown): value is RecallCommandAction {
	return typeof value === 'string' && (RECALL_COMMAND_ACTIONS as readonly string[]).includes(value);
}

/** Validate a `recall_command` message from the bridge. */
export function parseRecallCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: RecallCommandRequest } | { ok: false; error: string } {
	const { action } = message;
	if (!isRecallCommandAction(action)) {
		return { ok: false, error: `Unknown recall action: ${String(action)}` };
	}
	if (action === 'search') {
		const query = nonEmptyString(message.query);
		if (!query) return { ok: false, error: 'A search query is required' };
		const request: RecallSearchRequest = { action, query };
		if (message.regex === true) request.regex = true;
		if (message.caseSensitive === true) request.caseSensitive = true;
		if (Array.isArray(message.agentIds)) {
			const ids = message.agentIds.filter((id): id is string => !!nonEmptyString(id));
			if (ids.length) request.agentIds = ids;
		}
		const filters = readWireFilters(message.filters);
		if (filters) request.filters = filters;
		if (message.scope !== undefined) {
			if (!isRecallScope(message.scope)) {
				return { ok: false, error: `scope must be one of: ${RECALL_SCOPES.join(', ')}` };
			}
			request.scope = message.scope;
		}
		for (const key of ['since', 'until'] as const) {
			if (message[key] === undefined) continue;
			const value = Number(message[key]);
			if (!Number.isFinite(value)) return { ok: false, error: `${key} must be a time in ms` };
			request[key] = value;
		}
		if (
			request.since !== undefined &&
			request.until !== undefined &&
			request.since > request.until
		) {
			return { ok: false, error: 'since is later than until' };
		}
		if (message.limit !== undefined) {
			const limit = Number(message.limit);
			if (!Number.isInteger(limit) || limit < 1 || limit > RECALL_MAX_CLI_LIMIT) {
				return {
					ok: false,
					error: `limit must be a whole number from 1 to ${RECALL_MAX_CLI_LIMIT}`,
				};
			}
			request.limit = limit;
		}
		return { ok: true, request };
	}
	if (action === 'recent') {
		return { ok: true, request: message.clear === true ? { action, clear: true } : { action } };
	}
	if (action === 'openTab') {
		const agentId = nonEmptyString(message.agentId);
		const tab = nonEmptyString(message.tab);
		if (!agentId || !tab) {
			return { ok: false, error: 'search open-tab needs an agent id and a tab id or session id' };
		}
		return { ok: true, request: { action, agentId, tab } };
	}
	const agentId = nonEmptyString(message.agentId);
	const tabId = nonEmptyString(message.tabId);
	const logId = nonEmptyString(message.logId);
	if (!agentId || !tabId || !logId) {
		return { ok: false, error: 'recall open needs an agent id, a tab id and a message id' };
	}
	const request: RecallOpenRequest = { action, agentId, tabId, logId };
	const query = nonEmptyString(message.query);
	if (query) request.query = query;
	if (message.regex === true) request.regex = true;
	return { ok: true, request };
}

function readHit(raw: unknown): RecallWireHit | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const str = (v: unknown) => (typeof v === 'string' ? v : '');
	if (!str(r.agentId) || !str(r.tabId) || !str(r.logId)) return null;
	return {
		agentId: str(r.agentId),
		agentName: str(r.agentName),
		tabId: str(r.tabId),
		tabName: str(r.tabName),
		logId: str(r.logId),
		timestamp: typeof r.timestamp === 'number' ? r.timestamp : 0,
		speaker: str(r.speaker),
		snippet: str(r.snippet),
		closed: r.closed === true,
		group: str(r.group),
		provider: str(r.provider),
		host: str(r.host),
		agentSessionId: typeof r.agentSessionId === 'string' ? r.agentSessionId : null,
		deepLink: str(r.deepLink),
	};
}

function readTabHit(raw: unknown): RecallWireTabHit | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const str = (v: unknown) => (typeof v === 'string' ? v : '');
	const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
	if (!str(r.agentId) || !str(r.tabName)) return null;
	return {
		agentId: str(r.agentId),
		agentName: str(r.agentName),
		tabId: typeof r.tabId === 'string' && r.tabId ? r.tabId : null,
		tabName: str(r.tabName),
		state: str(r.state),
		agentSessionId: typeof r.agentSessionId === 'string' ? r.agentSessionId : null,
		firstActivity: num(r.firstActivity),
		lastActivity: num(r.lastActivity),
		turnCount: num(r.turnCount),
		group: str(r.group),
		provider: str(r.provider),
		host: str(r.host),
	};
}

function readRecentTab(raw: unknown): RecallWireRecentTab | null {
	const hit = readTabHit(raw);
	if (!hit) return null;
	const { agentId, agentName, tabId, tabName, state, agentSessionId, lastActivity } = hit;
	return { agentId, agentName, tabId, tabName, state, agentSessionId, lastActivity };
}

/** Coerce whatever came back from the renderer (or the bridge) into a result. */
export function normalizeRecallCommandResult(raw: unknown): RecallCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'No answer from the Maestro window' };
	}
	const r = raw as Record<string, unknown>;
	if (r.success !== true) {
		return { success: false, error: typeof r.error === 'string' ? r.error : 'Recall failed' };
	}
	const result: RecallCommandResult = { success: true };
	if (Array.isArray(r.hits)) {
		result.hits = r.hits.map(readHit).filter((h): h is RecallWireHit => h !== null);
	}
	if (typeof r.totalMatches === 'number') result.totalMatches = r.totalMatches;
	if (Array.isArray(r.tabHits)) {
		result.tabHits = r.tabHits.map(readTabHit).filter((h): h is RecallWireTabHit => h !== null);
	}
	if (Array.isArray(r.recentSearches)) result.recentSearches = stringList(r.recentSearches);
	if (Array.isArray(r.recentTabs)) {
		result.recentTabs = r.recentTabs
			.map(readRecentTab)
			.filter((t): t is RecallWireRecentTab => t !== null);
	}
	if (typeof r.totalTabMatches === 'number') result.totalTabMatches = r.totalTabMatches;
	if (r.openedTab && typeof r.openedTab === 'object') {
		const o = r.openedTab as Record<string, unknown>;
		if (
			typeof o.agentId === 'string' &&
			typeof o.tabId === 'string' &&
			(o.via === 'open' || o.via === 'reopened' || o.via === 'resumed')
		) {
			result.openedTab = { agentId: o.agentId, tabId: o.tabId, via: o.via };
		}
	}
	if (typeof r.truncated === 'boolean') result.truncated = r.truncated;
	if (typeof r.agentCount === 'number') result.agentCount = r.agentCount;
	if (r.opened && typeof r.opened === 'object') {
		const o = r.opened as Record<string, unknown>;
		if (
			typeof o.agentId === 'string' &&
			typeof o.tabId === 'string' &&
			typeof o.logId === 'string'
		) {
			result.opened = {
				agentId: o.agentId,
				tabId: o.tabId,
				logId: o.logId,
				reopened: o.reopened === true,
			};
		}
	}
	return result;
}

/**
 * Wire shape of `maestro-cli recall` (`recall_command` over the WebSocket
 * bridge). The corpus lives in the desktop renderer, so the CLI asks the window
 * to run the same service the Recall modal uses (`services/recall.ts`), the
 * same round trip as `maestro-cli tab closed` / `tab reopen`.
 */

export const RECALL_COMMAND_ACTIONS = ['search', 'open'] as const;
export type RecallCommandAction = (typeof RECALL_COMMAND_ACTIONS)[number];

/** Most hits one `recall search` may ask for. */
export const RECALL_MAX_CLI_LIMIT = 500;
/** Hits `recall search` returns when `--limit` is not given. */
export const RECALL_DEFAULT_CLI_LIMIT = 50;

/**
 * The modal's facet rail, minus Agents (that one rides `agentIds`). The CLI's
 * `--filter` / `--exclude` name one of these with a value.
 */
export const RECALL_WIRE_FILTER_DIMENSIONS = [
	'group',
	'provider',
	'host',
	'speaker',
	'when',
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

export type RecallCommandRequest = RecallSearchRequest | RecallOpenRequest;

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
	truncated?: boolean;
	agentCount?: number;
	opened?: RecallOpenOutcome;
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

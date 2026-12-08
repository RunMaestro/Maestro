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

export interface RecallSearchRequest {
	action: 'search';
	query: string;
	regex?: boolean;
	caseSensitive?: boolean;
	/** Only these agents. Absent means every live agent. */
	agentIds?: string[];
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

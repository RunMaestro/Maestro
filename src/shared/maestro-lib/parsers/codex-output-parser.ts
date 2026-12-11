/**
 * Codex CLI Output Parser
 *
 * Parses JSON output from OpenAI Codex CLI (`codex exec --json`).
 *
 * Codex v0.111.0+ uses two JSONL formats:
 *
 * 1. Stdout `--json` output (current format):
 *    - session_meta: Session initialization (contains payload.id for resume)
 *    - event_msg: Events (agent_message commentary, task_started, token_count, user_message)
 *    - response_item: Structured items (message, function_call, function_call_output, reasoning, custom_tool_call)
 *    - turn_context: Turn metadata (model, context window, etc.)
 *
 * 2. `codex exec --json` thread events (still current: verified on codex 0.160.0):
 *    - thread.started, turn.started, item.started, item.completed, turn.completed
 *    - tool items: command_execution, file_change, mcp_tool_call, web_search, todo_list
 *
 * Key schema details:
 * - Session IDs are in session_meta payload.id (current) or thread_id (legacy)
 * - Text content is in response_item payload.content (current) or item.text (legacy)
 * - Token stats are in event_msg payload.info.total_token_usage (current) or usage (legacy)
 * - Tool use is response_item payload.type "function_call"/"custom_tool_call" (current) or item.type "command_execution" (legacy)
 *
 * @see https://github.com/openai/codex
 */

import type { ToolType, AgentError } from '../../types';
import type { AgentOutputParser, ParsedEvent } from './agent-output-parser';
import { captureException } from '../host';
import { getErrorPatterns, matchErrorPattern, stripJsonEventLines } from './error-patterns';
import { cleanToolOutputText } from '../../toolOutput';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Codex's notice when a resumed thread runs on a different model than the one
 * that recorded it: "This session was recorded with model `X` but is resuming
 * with `Y`. Consider switching back to `X` as it may affect Codex performance."
 */
const MODEL_SWITCH_NOTICE = /\bwas recorded with model\b.*\bbut is resuming with\b/is;

/** Whether an item-level Codex notice only reports a deliberate model switch. */
function isModelSwitchNotice(message: unknown): boolean {
	return typeof message === 'string' && MODEL_SWITCH_NOTICE.test(message);
}

/**
 * Known OpenAI model context window sizes (in tokens)
 * Source: https://platform.openai.com/docs/models
 */
/**
 * HTTP statuses from Codex that no repetition can fix: the request itself is
 * wrong, or the caller needs new credentials or a newer binary. 408 and 429 are
 * deliberately absent - a timeout and a throttle are the two 4xx that do clear
 * on their own, and a 429 has to stay retryable so a real quota outage still
 * reaches the token-exhaustion strategy.
 */
/**
 * A line `codex exec` never writes. The app-server translator emits it at each
 * mid-turn `thread/tokenUsage/updated` with what the active turn spent since
 * the previous one, in exec field names under `usage`. Parsed into `callUsage`
 * (the Throughput Gauge's live reading), never into `usage`: `turn.completed`
 * still reports the whole turn.
 */
export const CODEX_CALL_USAGE_LINE_TYPE = 'maestro.call_usage';

/**
 * A line `codex exec` never writes. The app-server translator emits it for each
 * live reasoning-summary delta (`item/reasoning/summaryTextDelta`), text in
 * `text`. Parsed as a partial reasoning event, so the Thinking display grows
 * while the model reasons instead of appearing only when the item completes.
 */
export const CODEX_REASONING_DELTA_LINE_TYPE = 'maestro.reasoning_delta';

const HARD_CLIENT_ERROR_STATUSES: ReadonlySet<number> = new Set([
	400, 401, 403, 404, 405, 409, 413, 422,
]);

const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
	// GPT-4o family
	'gpt-4o': 128000,
	'gpt-4o-mini': 128000,
	'gpt-4o-2024-05-13': 128000,
	'gpt-4o-2024-08-06': 128000,
	'gpt-4o-2024-11-20': 128000,
	// o1/o3/o4 reasoning models
	o1: 200000,
	'o1-mini': 128000,
	'o1-preview': 128000,
	o3: 200000,
	'o3-mini': 200000,
	'o4-mini': 200000,
	// GPT-4 Turbo
	'gpt-4-turbo': 128000,
	'gpt-4-turbo-preview': 128000,
	'gpt-4-1106-preview': 128000,
	// GPT-4 (original)
	'gpt-4': 8192,
	'gpt-4-32k': 32768,
	// GPT-5 family (Codex default)
	'gpt-5': 200000,
	'gpt-5.1': 200000,
	'gpt-5.1-codex': 200000,
	'gpt-5.1-codex-max': 200000,
	'gpt-5.2': 400000,
	'gpt-5.2-codex': 400000,
	'gpt-5.2-codex-max': 400000,
	'gpt-5.3': 400000,
	'gpt-5.3-codex': 400000,
	'gpt-5.3-codex-max': 400000,
	// Default fallback (Codex defaults to GPT-5.2)
	default: 400000,
};

/**
 * Get the context window size for a given model.
 * Checks ~/.codex/models_cache.json first (dynamic), falls back to hardcoded table.
 */
function getModelContextWindow(model: string): number {
	// Try dynamic lookup from Codex CLI's models cache
	try {
		const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
		const cachePath = path.join(codexHome, 'models_cache.json');
		const cacheContent = fs.readFileSync(cachePath, 'utf8');
		const cache = JSON.parse(cacheContent);
		if (Array.isArray(cache.models)) {
			const found = cache.models.find((m: { slug?: string }) => m.slug === model);
			if (found?.context_window && typeof found.context_window === 'number') {
				return found.context_window;
			}
		}
	} catch {
		// Fall through to hardcoded table
	}

	// Try exact match from hardcoded table
	if (MODEL_CONTEXT_WINDOWS[model]) {
		return MODEL_CONTEXT_WINDOWS[model];
	}
	// Try prefix match (e.g., "gpt-4o-2024-11-20" matches "gpt-4o")
	for (const [prefix, size] of Object.entries(MODEL_CONTEXT_WINDOWS)) {
		if (model.startsWith(prefix)) {
			return size;
		}
	}
	return MODEL_CONTEXT_WINDOWS['default'];
}

/**
 * Read Codex configuration from ~/.codex/config.toml
 * Returns the model name and context window override if set
 */
function readCodexConfig(): { model?: string; contextWindow?: number } {
	try {
		const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
		const configPath = path.join(codexHome, 'config.toml');

		if (!fs.existsSync(configPath)) {
			return {};
		}

		const content = fs.readFileSync(configPath, 'utf8');
		const result: { model?: string; contextWindow?: number } = {};

		// Simple TOML parsing for the fields we care about
		// model = "gpt-5.1"
		const modelMatch = content.match(/^\s*model\s*=\s*"([^"]+)"/m);
		if (modelMatch) {
			result.model = modelMatch[1];
		}

		// model_context_window = 128000
		const windowMatch = content.match(/^\s*model_context_window\s*=\s*(\d+)/m);
		if (windowMatch) {
			result.contextWindow = parseInt(windowMatch[1], 10);
		}

		return result;
	} catch {
		// Config file doesn't exist or can't be read - use defaults
		return {};
	}
}

/**
 * Raw message structure from Codex JSON output
 * Supports both current (response_item/event_msg) and legacy (item.completed) formats
 */
interface CodexRawMessage {
	type?: // Current format (v0.111.0+)
		| 'session_meta'
		| 'response_item'
		| 'event_msg'
		| 'turn_context'
		// Legacy format
		| 'thread.started'
		| 'turn.started'
		| 'item.started'
		| 'item.completed'
		| 'turn.completed'
		| 'turn.failed'
		| 'error'
		// Maestro's own (see CODEX_CALL_USAGE_LINE_TYPE and CODEX_REASONING_DELTA_LINE_TYPE)
		| typeof CODEX_CALL_USAGE_LINE_TYPE
		| typeof CODEX_REASONING_DELTA_LINE_TYPE;
	// Current format fields
	timestamp?: string;
	payload?: CodexPayload;
	// Legacy format fields
	thread_id?: string;
	/** The thread's model, as the app-server reported it (see event-translator.ts). */
	model?: string;
	item?: CodexItem;
	usage?: CodexUsage;
	error?: string | { message?: string; type?: string };
	/** Text of the bare exec-JSON `error` event (`{"type":"error","message":"..."}`). */
	message?: string;
	/** Text of a `maestro.reasoning_delta` line. */
	text?: string;
}

/**
 * Payload structure for current Codex format (response_item, event_msg, session_meta, turn_context)
 */
interface CodexPayload {
	// Common
	id?: string;
	type?: string;

	// session_meta payload
	cwd?: string;
	cli_version?: string;
	model_provider?: string;

	// response_item message payload
	role?: string;
	content?: Array<{ type: string; text?: string }>;
	phase?: string; // 'commentary' | 'final'

	// response_item function_call / custom_tool_call payload
	name?: string;
	arguments?: string;
	call_id?: string;

	// response_item function_call_output / custom_tool_call_output payload
	output?: string;

	// response_item reasoning payload
	summary?: unknown[];
	encrypted_content?: string;

	// event_msg payload
	message?: string;
	info?: {
		/** The running SESSION total, including every earlier turn and process. */
		total_token_usage?: CodexTokenUsage;
		/** This event's own API call. */
		last_token_usage?: CodexTokenUsage;
		model_context_window?: number;
	};

	// turn_context payload
	model?: string;
	model_context_window?: number;
	turn_id?: string;
}

/** The token counters on a `token_count` event's `info`. */
interface CodexTokenUsage {
	input_tokens?: number;
	cached_input_tokens?: number;
	output_tokens?: number;
	reasoning_output_tokens?: number;
	total_tokens?: number;
}

type CodexTokenField =
	| 'input_tokens'
	| 'cached_input_tokens'
	| 'output_tokens'
	| 'reasoning_output_tokens';

function tokenCount(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Item structure for item.started and item.completed events
 */
interface CodexItem {
	id?: string;
	type?:
		| 'reasoning'
		| 'agent_message'
		| 'tool_call'
		| 'tool_result'
		| 'command_execution'
		| 'file_change'
		| 'mcp_tool_call'
		| 'web_search'
		| 'todo_list'
		| 'error';
	text?: string;
	message?: string;
	phase?: string;
	// Legacy tool_call/tool_result fields (Codex < v0.111.0); `tool` is also the
	// tool name on an mcp_tool_call.
	tool?: string;
	args?: Record<string, unknown>;
	output?: string | number[];
	// command_execution fields (Codex v0.111.0+)
	command?: string;
	aggregated_output?: string;
	exit_code?: number | null;
	status?: 'in_progress' | 'completed' | 'failed';
	// file_change: one entry per file the patch touched
	changes?: Array<{ path?: string; kind?: string }>;
	// mcp_tool_call
	server?: string;
	arguments?: unknown;
	result?: { content?: Array<{ type?: string; text?: string }>; structured_content?: unknown };
	error?: { message?: string };
	// web_search
	query?: string;
	// todo_list
	items?: Array<{ text?: string; completed?: boolean }>;
}

/**
 * Usage statistics from turn.completed events
 */
interface CodexUsage {
	input_tokens?: number;
	output_tokens?: number;
	cached_input_tokens?: number;
	reasoning_output_tokens?: number;
}

/**
 * Extract a human-readable error message from Codex's polymorphic error field.
 * Codex sends errors as either a plain string or { message?, type? } object.
 */
function extractErrorText(error: CodexRawMessage['error'], fallback = 'Unknown error'): string {
	if (typeof error === 'object' && error?.message) return error.message;
	if (typeof error === 'string') return error;
	return fallback;
}

/**
 * Whether a raw line is Codex announcing a retry it is about to make, rather
 * than a failure of the turn.
 *
 * `codex exec --json` forwards every transient stream failure as a bare
 * `{"type":"error","message":"Reconnecting... 2/5 (stream disconnected before
 * completion: ...)"}`. Upstream, that notification carries `will_retry: true`,
 * but the exec JSONL writer drops the flag, so the text is the only signal left.
 * Codex core formats every retry notice as `Reconnecting... N/M` or
 * `Reconnecting... waiting for network`, which is what this keys on.
 *
 * Treated like `stream_error` (see transformEventMsg): progress, never an error.
 * Raising it put a turn Codex was still retrying into the blocking error state,
 * and StdoutHandler's once-only `errorEmitted` latch then swallowed the real
 * terminal error if the retries ran out (#1694).
 */
export function isCodexRetryNotice(obj: Record<string, unknown>): boolean {
	return (
		obj.type === 'error' &&
		typeof obj.message === 'string' &&
		/^Reconnecting\.\.\./.test(obj.message)
	);
}

/**
 * Badge status for a Codex tool item. A non-zero exit code is a failure even
 * when Codex says `completed`, and `failed` is never shown as success: the
 * badge used to draw a check mark next to `false` (exit 1, status failed).
 */
function codexItemStatus(
	item: CodexItem,
	completedLine: boolean
): 'running' | 'completed' | 'failed' {
	if (item.status === 'failed' || item.error?.message) return 'failed';
	if (typeof item.exit_code === 'number' && item.exit_code !== 0) return 'failed';
	if (item.status === 'in_progress') return 'running';
	// web_search and todo_list carry no status word; item.completed is the signal.
	return completedLine || item.status === 'completed' ? 'completed' : 'running';
}

/**
 * The command a user would recognize, out of the login-shell wrapper Codex runs
 * every command through (`/bin/zsh -lc 'cat hello.txt'` -> `cat hello.txt`).
 * Anything that is not exactly `<sh> -c <one word>` comes back unchanged, so
 * an unexpected shape degrades to the old full string, never to a wrong one.
 */
export function unwrapShellCommand(command: string): string {
	const match = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+([\s\S]+)$/.exec(command.trim());
	if (!match) return command;
	const word = readSingleShellWord(match[1]);
	return word ? word : command;
}

/** POSIX-unquote `text` if it is exactly one shell word, else null. */
function readSingleShellWord(text: string): string | null {
	let word = '';
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "'") {
			const end = text.indexOf("'", i + 1);
			if (end < 0) return null;
			word += text.slice(i + 1, end);
			i = end + 1;
		} else if (ch === '"') {
			i++;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === '\\' && '\\$`"\n'.includes(text[i + 1] ?? '')) i++;
				word += text[i++];
			}
			if (i >= text.length) return null;
			i++;
		} else if (ch === '\\' && i + 1 < text.length) {
			word += text[i + 1];
			i += 2;
		} else if (/\s/.test(ch)) {
			return null; // a second word: not the single argument of -c
		} else {
			word += ch;
			i++;
		}
	}
	return word;
}

/**
 * Extract the human-readable reasoning text from a `response_item` reasoning payload.
 *
 * Codex emits `summary` in two shapes depending on the CLI version:
 *  - string[]                                                       (older app-server)
 *  - Array<{ type: 'summary_text'; text: string }>                  (newer Responses API)
 *
 * If `summary` is absent, empty, or only contains blank strings, returns '' so the
 * caller can fall back to a non-displayable `system` event (encrypted_content only).
 */
export function extractReasoningSummaryText(summary: unknown): string {
	if (!Array.isArray(summary) || summary.length === 0) {
		return '';
	}
	const parts: string[] = [];
	for (const entry of summary) {
		if (typeof entry === 'string') {
			if (entry.trim()) parts.push(entry);
		} else if (entry && typeof entry === 'object') {
			const obj = entry as { type?: unknown; text?: unknown };
			if (obj.type === 'summary_text' && typeof obj.text === 'string' && obj.text.trim()) {
				parts.push(obj.text);
			}
		}
	}
	return parts.join('\n').trim();
}

/**
 * Codex CLI Output Parser Implementation
 *
 * Transforms Codex's JSON format into normalized ParsedEvents.
 * Verified against Codex CLI v0.111.0 output schema.
 */
export class CodexOutputParser implements AgentOutputParser {
	readonly agentId: ToolType = 'codex';

	// Resolve config/cache once on the first parsed object, never during registration.
	private configLoaded = false;
	private contextWindow = MODEL_CONTEXT_WINDOWS.default;
	/**
	 * Provenance of `contextWindow`: true only once Codex itself reported a
	 * `model_context_window` (turn_context or token_count). The lazy seed
	 * is a config value or a model lookup, never provider truth, so
	 * it deliberately leaves this false. Emitted as `usage.contextWindowReported`
	 * so `StdoutHandler.buildUsageStats` can mark the window authoritative
	 * (finding P1) without guessing from the number alone.
	 */
	private contextWindowReported = false;
	private model = 'gpt-5.2-codex-max';
	/**
	 * What the session had already spent before this process's first API call,
	 * subtracted from every `total_token_usage` this parser reports.
	 *
	 * `total_token_usage` is the running SESSION total, and a resumed run
	 * (`exec resume <id>`) is a new process whose first `token_count` already
	 * carries every earlier turn. Every consumer delta-normalizes per PROCESS
	 * (`UsageAccumulator` returns a process's first event as-is), so that first
	 * event reported the whole conversation again as this turn's usage, and each
	 * resumed turn re-billed all the ones before it. Reporting totals from the
	 * start of the process makes a resumed turn look exactly like a fresh one,
	 * which is the shape the per-process accumulator already handles, so none of
	 * them has to learn about resume (Open Question 5 in the turn contract).
	 *
	 * Derived from the first event itself: its `total - last` is precisely what
	 * came before this call (zero in a fresh session). With no `last_token_usage`
	 * there is nothing to derive it from, and the baseline stays zero, which is
	 * the old behavior. Parsers are created per process, so this never spans
	 * two runs.
	 */
	private usageBaseline: Record<CodexTokenField, number> | null = null;

	// Track tool name from tool_call to carry over to tool_result
	// (Codex emits tool_call and tool_result as separate item.completed events,
	// but tool_result doesn't include the tool name)
	private lastToolName: string | null = null;
	/**
	 * Tool name per open `call_id`.
	 *
	 * `function_call_output` carries the `call_id` but not the tool name, so the
	 * name has to be carried forward from the matching `function_call`. The
	 * single `lastToolName` slot below used to do that job for every call at
	 * once, which is why two tools running in parallel mis-attributed their
	 * completion: the second `function_call` overwrote the slot, so the first
	 * output to arrive was labeled with the second tool's name and merged onto
	 * its badge (issue #1485).
	 *
	 * `lastToolName` is kept as the fallback for legacy `tool_call`/`tool_result`
	 * items, which carry no id at all and therefore cannot be correlated any
	 * better than "the most recent one".
	 */
	private readonly toolNamesByCallId = new Map<string, string>();

	/**
	 * Parse a single JSON line from Codex output.
	 * Delegates to parseJsonObject after JSON.parse.
	 *
	 * Current format (v0.111.0+):
	 * - { type: 'session_meta', payload: { id, cwd, cli_version } }
	 * - { type: 'event_msg', payload: { type: 'agent_message', message, phase } }
	 * - { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage } } }
	 * - { type: 'response_item', payload: { type: 'message', role, content } }
	 * - { type: 'response_item', payload: { type: 'function_call', name, arguments, call_id } }
	 * - { type: 'response_item', payload: { type: 'function_call_output', call_id, output } }
	 * - { type: 'turn_context', payload: { model, model_context_window } }
	 *
	 * Legacy format (older versions):
	 * - { type: 'thread.started', thread_id }
	 * - { type: 'item.completed', item: { type, ... } }
	 * - { type: 'turn.completed', usage: { ... } }
	 */
	parseJsonLine(line: string): ParsedEvent | null {
		if (!line.trim()) {
			return null;
		}

		try {
			return this.parseJsonObject(JSON.parse(line));
		} catch {
			// Not valid JSON - return as raw text event
			return {
				type: 'text',
				text: line,
				raw: line,
			};
		}
	}

	/**
	 * Parse a pre-parsed JSON object into a normalized event.
	 * Core logic extracted from parseJsonLine to avoid redundant JSON.parse calls.
	 */
	parseJsonObject(parsed: unknown): ParsedEvent | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		if (!this.configLoaded) {
			const config = readCodexConfig();
			this.model = config.model || this.model;
			// Priority: 1) explicit model_context_window in config, 2) lookup by model name
			this.contextWindow = config.contextWindow || getModelContextWindow(this.model);
			// Initialize before transforming either entry point's first event so native
			// windows cannot later be overwritten by a deferred config/cache seed.
			this.configLoaded = true;
		}

		return this.transformMessage(parsed as CodexRawMessage);
	}

	/**
	 * Transform a parsed Codex message into a normalized ParsedEvent
	 */
	private transformMessage(msg: CodexRawMessage): ParsedEvent {
		// ================================================================
		// Current format (Codex v0.111.0+ with --json)
		// ================================================================

		// Handle session_meta (session initialization with payload.id)
		if (msg.type === 'session_meta' && msg.payload) {
			return {
				type: 'init',
				sessionId: msg.payload.id,
				raw: msg,
			};
		}

		// Handle turn_context (contains model and context window info)
		if (msg.type === 'turn_context' && msg.payload) {
			if (msg.payload.model_context_window) {
				this.contextWindow = msg.payload.model_context_window;
				this.contextWindowReported = true;
			}
			if (msg.payload.model) {
				this.model = msg.payload.model;
			}
			return {
				type: 'system',
				...(msg.payload.model ? { servedModel: msg.payload.model } : {}),
				raw: msg,
			};
		}

		// Handle event_msg (agent_message commentary, token_count, task_started, user_message)
		if (msg.type === 'event_msg' && msg.payload) {
			return this.transformEventMsg(msg.payload, msg);
		}

		// Handle response_item (message, function_call, function_call_output, reasoning, custom_tool_call)
		if (msg.type === 'response_item' && msg.payload) {
			return this.transformResponseItem(msg.payload, msg);
		}

		// ================================================================
		// Legacy format (older Codex versions)
		// ================================================================

		// Handle thread.started (session initialization with thread_id)
		if (msg.type === 'thread.started') {
			return {
				type: 'init',
				sessionId: msg.thread_id,
				...(msg.model ? { servedModel: msg.model } : {}),
				raw: msg,
			};
		}

		// Handle turn.started (agent is processing)
		if (msg.type === 'turn.started') {
			return {
				type: 'system',
				raw: msg,
			};
		}

		// Handle item.started events (command_execution in progress)
		if (msg.type === 'item.started' && msg.item) {
			return this.transformItemStarted(msg.item, msg);
		}

		// Handle item.completed events (reasoning, agent_message, tool_call, tool_result, command_execution)
		if (msg.type === 'item.completed' && msg.item) {
			return this.transformItemCompleted(msg.item, msg);
		}

		if (msg.type === CODEX_REASONING_DELTA_LINE_TYPE) {
			const text = typeof msg.text === 'string' ? msg.text : '';
			if (!text) return { type: 'system', raw: msg };
			return { type: 'text', text, isPartial: true, isReasoning: true, raw: msg };
		}

		if (msg.type === CODEX_CALL_USAGE_LINE_TYPE) {
			const usage = msg.usage ?? {};
			return {
				type: 'system',
				callUsage: {
					inputTokens: usage.input_tokens || 0,
					// Output counted the way extractUsageFromRaw counts it, so the
					// turn's report nets these out exactly.
					outputTokens: (usage.output_tokens || 0) + (usage.reasoning_output_tokens || 0),
					cacheReadInputTokens: usage.cached_input_tokens || 0,
					cacheCreationInputTokens: 0,
				},
				raw: msg,
			};
		}

		// Handle turn.completed (end of turn with usage stats)
		if (msg.type === 'turn.completed') {
			const event: ParsedEvent = {
				type: 'usage',
				raw: msg,
			};
			const usage = this.extractUsageFromRaw(msg);
			if (usage) {
				event.usage = usage;
			}
			return event;
		}

		// Handle turn.failed (API errors, model not found, stream disconnections)
		if (msg.type === 'turn.failed') {
			return {
				type: 'error',
				text: extractErrorText(msg.error, 'Turn failed'),
				raw: msg,
			};
		}

		// A retry Codex is about to make. Progress, not an error, and kept out of
		// `streamedText` for the same reason as `stream_error` below.
		if (isCodexRetryNotice(msg as Record<string, unknown>)) {
			return {
				type: 'text',
				isRetryNotice: true,
				text: String(msg.message),
				isPartial: true,
				isReasoning: true,
				raw: msg,
			};
		}

		// Handle error messages. Legacy shapes carry the text in `error`; the
		// bare exec-JSON `error` event carries it in `message` (the same fallback
		// detectErrorFromParsed makes). Without it the event read "Unknown error",
		// and the CLI, which keeps the FIRST error text of a turn, reported that
		// instead of the API's own message on the `turn.failed` line after it.
		if (msg.type === 'error' || msg.error) {
			return {
				type: 'error',
				text: extractErrorText(msg.error ?? msg.message),
				raw: msg,
			};
		}

		// Default: preserve as system event
		return {
			type: 'system',
			raw: msg,
		};
	}

	/**
	 * Transform an event_msg payload (current format)
	 * Types: agent_message, task_started, token_count, user_message
	 */
	private transformEventMsg(payload: CodexPayload, msg: CodexRawMessage): ParsedEvent {
		// agent_message: commentary or final response text shown to user
		if (payload.type === 'agent_message' && payload.message) {
			if (payload.phase && !['commentary', 'final', 'final_answer'].includes(payload.phase)) {
				return { type: 'system', raw: msg };
			}
			const isCommentary = payload.phase === 'commentary';
			if (isCommentary) {
				// Commentary is intermediate progress text - emit as partial text
				return {
					type: 'text',
					text: payload.message,
					isPartial: true,
					responsePhase: 'commentary',
					raw: msg,
				};
			}
			// Final response
			return {
				type: 'result',
				text: payload.message,
				isPartial: false,
				responsePhase:
					payload.phase === 'final' || payload.phase === 'final_answer' ? 'final' : 'candidate',
				raw: msg,
			};
		}

		// token_count: usage statistics
		if (payload.type === 'token_count' && payload.info?.total_token_usage) {
			const tokenUsage = this.usageSinceProcessStart(
				payload.info.total_token_usage,
				payload.info.last_token_usage
			);
			const inputTokens = tokenUsage.input_tokens || 0;
			const outputTokens = tokenUsage.output_tokens || 0;
			const cachedInputTokens = tokenUsage.cached_input_tokens || 0;
			const reasoningOutputTokens = tokenUsage.reasoning_output_tokens || 0;
			const totalOutputTokens = outputTokens + reasoningOutputTokens;

			// Cache the window the same way `turn_context` does. Without this the
			// denominator flaps inside a single turn whenever Codex carries
			// `model_context_window` in `token_count` but not in an earlier
			// `turn_context`: this event reports the real window with the flag set
			// (renderer rank 2), then `turn.completed` falls back through
			// `extractUsageFromRaw` to the config or lookup-table seed
			// with the flag clear (rank 3, the stored override wins). The value-level
			// flap predates the flag, but the flag makes it cross a precedence tier.
			if (payload.info.model_context_window) {
				this.contextWindow = payload.info.model_context_window;
				this.contextWindowReported = true;
			}

			return {
				type: 'usage',
				usage: {
					inputTokens,
					outputTokens: totalOutputTokens,
					cacheReadTokens: cachedInputTokens,
					cacheCreationTokens: 0,
					contextWindow: payload.info.model_context_window || this.contextWindow,
					// Authoritative when this payload carried the window itself, or when an
					// earlier turn_context reported the cached one. A config / static-table
					// seed leaves the flag off (see `contextWindowReported`).
					contextWindowReported: payload.info.model_context_window
						? true
						: this.contextWindowReported,
					reasoningTokens: reasoningOutputTokens,
				},
				raw: msg,
			};
		}

		// error: the turn failed server-side. Codex reports these through
		// EventMsg::Error, which carries its text in `payload.message` rather
		// than the top-level `error` field the legacy shapes use. Without this
		// branch the event fell through to a benign `system` event and the user
		// just watched the agent go quiet with no explanation (see #1378, where
		// remote compaction 404'd mid-conversation).
		if (payload.type === 'error' && payload.message) {
			return {
				type: 'error',
				text: payload.message,
				raw: msg,
			};
		}

		// stream_error: a transient stream failure that Codex retries on its own
		// ("stream error: ...; retrying 1/5"). Surface it as progress text, NOT
		// as an error - flagging it would pause a session that is about to
		// recover on its own, and the once-only `errorEmitted` latch in
		// StdoutHandler would then swallow the real error if the retries do run
		// out.
		//
		// `isReasoning` keeps it OUT of `streamedText`. That buffer is what
		// ExitHandler emits as the final answer when a turn ends without a result
		// message - so on a turn that retries and then dies, the user would have
		// been handed "stream error: ...; retrying 1/5" as the agent's response.
		// Visible as progress, never the answer.
		if (payload.type === 'stream_error' && payload.message) {
			return {
				type: 'text',
				isRetryNotice: true,
				text: payload.message,
				isPartial: true,
				isReasoning: true,
				raw: msg,
			};
		}

		// task_started, user_message, and other event types - system events
		return {
			type: 'system',
			raw: msg,
		};
	}

	/**
	 * Transform a response_item payload (current format)
	 * Types: message, function_call, function_call_output, reasoning, custom_tool_call, custom_tool_call_output
	 */
	private transformResponseItem(payload: CodexPayload, msg: CodexRawMessage): ParsedEvent {
		// message: user or assistant text content
		if (payload.type === 'message') {
			const textContent = this.extractTextFromContent(payload.content);

			if (payload.role === 'assistant') {
				if (payload.phase && !['commentary', 'final', 'final_answer'].includes(payload.phase)) {
					return { type: 'system', raw: msg };
				}
				const isCommentary = payload.phase === 'commentary';
				if (isCommentary) {
					return {
						type: 'text',
						text: textContent,
						isPartial: true,
						responsePhase: 'commentary',
						raw: msg,
					};
				}
				// Final assistant message
				return {
					type: 'result',
					text: textContent,
					isPartial: false,
					responsePhase:
						payload.phase === 'final' || payload.phase === 'final_answer' ? 'final' : 'candidate',
					raw: msg,
				};
			}

			// User/developer/system messages - skip (system events)
			return {
				type: 'system',
				raw: msg,
			};
		}

		// reasoning: model's thinking process.
		// Codex emits reasoning in two shapes depending on version:
		//   - summary: string[]                              (older app-server shape)
		//   - summary: Array<{ type: 'summary_text', text }> (newer Responses API shape)
		// If only `encrypted_content` is present (no plain-text summary), there is
		// nothing to show, so fall through to a system event so the line is preserved
		// in the raw buffer for debugging.
		if (payload.type === 'reasoning') {
			const summaryText = extractReasoningSummaryText(payload.summary);
			if (summaryText) {
				return {
					type: 'text',
					text: this.formatReasoningText(summaryText),
					isPartial: true,
					isReasoning: true,
					raw: msg,
				};
			}
			return {
				type: 'system',
				raw: msg,
			};
		}

		// function_call: tool invocation starting
		if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
			const toolName = payload.name || 'unknown';
			const callId = payload.call_id;
			if (callId) {
				this.toolNamesByCallId.set(callId, toolName);
			} else {
				// `lastToolName` is the fallback for calls that carry NO correlation
				// id, so only an id-less call may write it. Setting it here for every
				// call let an id-correlated one overwrite an id-less call that was
				// still open, and its output then arrived labeled with the other
				// tool's name - the same mis-attribution the id map exists to end.
				this.lastToolName = toolName;
			}
			let parsedArgs: unknown;
			try {
				parsedArgs = JSON.parse(payload.arguments || '{}');
			} catch {
				parsedArgs = payload.arguments || {};
			}
			return {
				type: 'tool_use',
				toolName,
				// Forwarding call_id is what lets the renderer merge this badge
				// with its own output rather than with whichever same-named badge
				// happens to still be running.
				...(callId ? { toolCallId: callId } : {}),
				toolState: {
					status: 'running',
					input: parsedArgs,
				},
				raw: msg,
			};
		}

		// function_call_output: tool execution completed
		if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
			const callId = payload.call_id;
			// An output that names its call id is answered from the map ALONE. It
			// must not fall back to lastToolName: an id the map does not know is an
			// output with no call to correlate to, and borrowing the most recent
			// name there labels an orphan with an unrelated tool. The fallback is
			// only for a payload that omits call_id entirely, which carries no
			// correlation information at all.
			const toolName = callId ? this.toolNamesByCallId.get(callId) : this.lastToolName || undefined;
			if (callId) {
				this.toolNamesByCallId.delete(callId);
			} else {
				// Only an id-less output consumes `lastToolName`. Clearing it on EVERY
				// completion was wrong the moment an id-correlated call finished while
				// an id-less one was still open: the id-correlated branch never reads
				// the slot, so wiping it there strands the still-open legacy call, and
				// its own output arrives with no name at all.
				this.lastToolName = null;
			}
			return {
				type: 'tool_use',
				toolName,
				...(callId ? { toolCallId: callId } : {}),
				toolState: {
					status: 'completed',
					output: this.decodeToolOutput(payload.output),
				},
				raw: msg,
			};
		}

		// Unknown response_item type - system event
		return {
			type: 'system',
			raw: msg,
		};
	}

	/**
	 * Extract text from a content array (current format)
	 * Content arrays have entries like { type: 'output_text', text: '...' }
	 */
	private extractTextFromContent(
		content: Array<{ type: string; text?: string }> | undefined
	): string {
		if (!content || !Array.isArray(content)) {
			return '';
		}
		return content
			.filter(
				(part) => part.type === 'input_text' || part.type === 'text' || part.type === 'output_text'
			)
			.map((part) => part.text || '')
			.filter((text) => text.trim())
			.join(' ');
	}

	/**
	 * Transform an item.started event
	 * Codex v0.111.0+ emits item.started for command_execution when a tool begins running
	 */
	private transformItemStarted(item: CodexItem, msg: CodexRawMessage): ParsedEvent {
		// Unknown item.started types are preserved as system events
		return this.toolItemEvent(item, msg, false) ?? { type: 'system', raw: msg };
	}

	/**
	 * The tool badge for a Codex `exec --json` tool item, from item.started or
	 * item.completed. Both lines describe the SAME item, so its id correlates
	 * them. Without an id, two parallel calls of one tool are indistinguishable
	 * to the renderer's name-matching fallback (issue #1485).
	 *
	 * Returns null for item types that are not tool calls.
	 */
	private toolItemEvent(
		item: CodexItem,
		msg: CodexRawMessage,
		completedLine: boolean
	): ParsedEvent | null {
		const tool = this.describeToolItem(item);
		if (!tool) return null;
		const status = codexItemStatus(item, completedLine);
		return {
			type: 'tool_use',
			toolName: tool.name,
			...(item.id ? { toolCallId: item.id } : {}),
			toolState: {
				status,
				input: tool.input,
				...(status !== 'running' && tool.output ? { output: tool.output } : {}),
				...(item.exit_code !== undefined ? { exitCode: item.exit_code } : {}),
			},
			raw: msg,
		};
	}

	/** Name, input, and finished output of a tool item, or null if it is not one. */
	private describeToolItem(
		item: CodexItem
	): { name: string; input: unknown; output?: string } | null {
		switch (item.type) {
			case 'command_execution': {
				const output = cleanToolOutputText(this.decodeToolOutput(item.aggregated_output));
				// A silent failure (`false`, a test runner that only sets $?) would
				// otherwise settle as a red badge with nothing under it.
				const exitNote =
					typeof item.exit_code === 'number' && item.exit_code !== 0 && !output
						? `Exit code ${item.exit_code}`
						: '';
				return {
					name: 'shell',
					input: { command: unwrapShellCommand(item.command ?? '') },
					output: output || exitNote,
				};
			}
			case 'file_change': {
				// One line per file: `<path> (<add|update|delete>)`. A raw string
				// input, like the apply_patch body Codex sends on other paths, so the
				// badge prints it as-is and the activity feed reads "Edited <path>".
				const lines = (item.changes ?? [])
					.filter((change) => change.path)
					.map((change) => (change.kind ? `${change.path} (${change.kind})` : change.path!));
				return { name: 'apply_patch', input: lines.join('\n') };
			}
			case 'mcp_tool_call': {
				const text = (item.result?.content ?? [])
					.map((block) => (block.type === 'text' && block.text ? block.text : ''))
					.filter(Boolean)
					.join('\n');
				return {
					// The `mcp__server__tool` shape every MCP-capable provider uses,
					// so the activity feed reads "Called <server> <tool>".
					name: `mcp__${item.server || 'mcp'}__${item.tool || 'tool'}`,
					input: item.arguments ?? {},
					output: item.error?.message || cleanToolOutputText(text),
				};
			}
			case 'web_search':
				return { name: 'web_search', input: { query: item.query ?? '' } };
			case 'todo_list':
				// `plan` with `step`/`status` is the shape Codex's update_plan tool
				// uses, which the inline checklist card already renders.
				return {
					name: 'update_plan',
					input: {
						plan: (item.items ?? []).map((todo) => ({
							step: todo.text ?? '',
							status: todo.completed ? 'completed' : 'pending',
						})),
					},
				};
			default:
				return null;
		}
	}

	/**
	 * Transform an item.completed event based on item type
	 */
	private transformItemCompleted(item: CodexItem, msg: CodexRawMessage): ParsedEvent {
		switch (item.type) {
			case 'error':
				// Exec JSON uses item-level errors for nonfatal notices, including
				// ignored config keys and under-development features. Unlike a
				// top-level error or turn.failed, these do not fail the turn.
				// Keep them visible independently of Thinking and out of the answer.
				if (isModelSwitchNotice(item.message)) {
					// Maestro changes a tab's model on purpose (the Auto model routes
					// each turn, the composer's model pill). The user cannot act on
					// this notice, so it stays out of the transcript.
					return { type: 'system', raw: msg };
				}
				return {
					type: 'warning',
					text:
						typeof item.message === 'string' && item.message.trim()
							? `Codex warning: ${item.message}`
							: 'Codex warning',
					raw: msg,
				};

			case 'reasoning':
				// Reasoning shows model's thinking process.
				// Format reasoning text: add line breaks before ** SECTION ** markers
				// Codex uses this pattern to separate thinking stages.
				//
				// `isReasoning` matters twice, exactly as it does on the
				// `response_item` reasoning path in transformResponseItem():
				//   1. StdoutHandler gates Codex thinking-chunk events on it, so
				//      without the flag this reasoning never reaches the thinking
				//      panel and never becomes a `source: 'thinking'` log entry -
				//      which is what "Context: Copy with Reasoning" keys off.
				//   2. Untagged partial text is appended to `streamedText`, the
				//      buffer ExitHandler emits as the final answer when a turn
				//      ends without a result message. Reasoning must never be
				//      handed to the user as the agent's response.
				return {
					type: 'text',
					text: this.formatReasoningText(item.text || ''),
					isPartial: true,
					isReasoning: true,
					raw: msg,
				};

			case 'agent_message':
				if (item.phase && !['commentary', 'final', 'final_answer'].includes(item.phase)) {
					return { type: 'system', raw: msg };
				}
				if (item.phase === 'commentary') {
					return {
						type: 'text',
						text: item.text || '',
						isPartial: true,
						responsePhase: 'commentary',
						raw: msg,
					};
				}
				// Phase-less agent messages are answer candidates until turn completion.
				return {
					type: 'result',
					text: item.text || '',
					isPartial: false,
					responsePhase:
						item.phase === 'final' || item.phase === 'final_answer' ? 'final' : 'candidate',
					raw: msg,
				};

			case 'command_execution':
			case 'file_change':
			case 'mcp_tool_call':
			case 'web_search':
			case 'todo_list':
				// Same id as the item.started line - see toolItemEvent.
				return this.toolItemEvent(item, msg, true) ?? { type: 'system', raw: msg };

			case 'tool_call':
				// Legacy: Agent is using a tool - store tool name for the subsequent tool_result
				this.lastToolName = item.tool || null;
				return {
					type: 'tool_use',
					toolName: item.tool,
					toolState: {
						status: 'running',
						input: item.args,
					},
					raw: msg,
				};

			case 'tool_result': {
				// Legacy: Tool execution completed - carry over tool name from preceding tool_call
				const toolName = this.lastToolName || undefined;
				this.lastToolName = null;
				return {
					type: 'tool_use',
					toolName,
					toolState: {
						status: 'completed',
						output: this.decodeToolOutput(item.output),
					},
					raw: msg,
				};
			}

			default:
				// Unknown item type - preserve as system event
				return {
					type: 'system',
					raw: msg,
				};
		}
	}

	/**
	 * Format reasoning text by adding line breaks before **section** markers
	 * Codex uses patterns like **Thinking**, **Planning**, **Executing** etc.
	 * to separate different stages of its thinking process
	 */
	private formatReasoningText(text: string): string {
		if (!text) {
			return text;
		}
		// Match patterns like **some description** (bold markdown sections)
		// Add a blank line before each section marker for better readability
		return text.replace(/(\*\*[^*]+\*\*)/g, '\n\n$1');
	}

	// Maximum length for tool output to prevent oversized log entries
	private static readonly MAX_TOOL_OUTPUT_LENGTH = 10000;

	/**
	 * Decode tool output which may be a string or byte array
	 * Codex sometimes returns command output as byte arrays
	 * Large outputs are truncated to MAX_TOOL_OUTPUT_LENGTH
	 */
	private decodeToolOutput(output: string | number[] | undefined): string {
		let decoded: string;

		if (output === undefined) {
			return '';
		} else if (typeof output === 'string') {
			decoded = output;
		} else if (Array.isArray(output)) {
			// Byte array - decode to string
			// Note: Using Buffer.from instead of String.fromCharCode(...output) to avoid
			// stack overflow on large arrays (spread operator has argument limit ~10K)
			try {
				decoded = Buffer.from(output).toString('utf-8');
			} catch (err) {
				captureException(err, {
					operation: 'codexParser:decodeToolOutput',
					outputType: typeof output,
					outputLength: output.length,
				});
				decoded = output.toString();
			}
		} else {
			decoded = String(output);
		}

		if (decoded.length > CodexOutputParser.MAX_TOOL_OUTPUT_LENGTH) {
			const originalLength = decoded.length;
			decoded =
				decoded.substring(0, CodexOutputParser.MAX_TOOL_OUTPUT_LENGTH) +
				`\n... [output truncated, ${originalLength} chars total]`;
		}

		return decoded;
	}

	/** A session running total, measured from the start of this process (see `usageBaseline`). */
	private usageSinceProcessStart(
		total: CodexTokenUsage,
		last: CodexTokenUsage | undefined
	): CodexTokenUsage {
		if (!this.usageBaseline) {
			const before = (field: CodexTokenField) =>
				last ? Math.max(0, tokenCount(total[field]) - tokenCount(last[field])) : 0;
			this.usageBaseline = {
				input_tokens: before('input_tokens'),
				cached_input_tokens: before('cached_input_tokens'),
				output_tokens: before('output_tokens'),
				reasoning_output_tokens: before('reasoning_output_tokens'),
			};
		}
		const baseline = this.usageBaseline;
		const since = (field: CodexTokenField) =>
			Math.max(0, tokenCount(total[field]) - baseline[field]);
		return {
			input_tokens: since('input_tokens'),
			cached_input_tokens: since('cached_input_tokens'),
			output_tokens: since('output_tokens'),
			reasoning_output_tokens: since('reasoning_output_tokens'),
		};
	}

	/**
	 * Extract usage statistics from raw Codex message
	 * Codex usage structure: { input_tokens, output_tokens, cached_input_tokens, reasoning_output_tokens }
	 * Note: Cost tracking is not supported - Codex doesn't provide cost and pricing varies by model
	 */
	private extractUsageFromRaw(msg: CodexRawMessage): ParsedEvent['usage'] | null {
		if (!msg.usage) {
			return null;
		}

		const usage = msg.usage;

		const inputTokens = usage.input_tokens || 0;
		const outputTokens = usage.output_tokens || 0;
		const cachedInputTokens = usage.cached_input_tokens || 0;
		const reasoningOutputTokens = usage.reasoning_output_tokens || 0;

		// Total output tokens = output_tokens + reasoning_output_tokens
		const totalOutputTokens = outputTokens + reasoningOutputTokens;

		return {
			inputTokens,
			outputTokens: totalOutputTokens,
			// Note: For OpenAI/Codex, cached_input_tokens is a SUBSET of input_tokens (already included)
			// Unlike Claude where cache tokens are separate and need to be added to get total context.
			// We still report cacheReadTokens for display purposes (shows cache efficiency).
			// Context calculations should use inputTokens + outputTokens, not add cache tokens again.
			cacheReadTokens: cachedInputTokens,
			// Note: Codex doesn't report cache creation tokens
			cacheCreationTokens: 0,
			// Note: costUsd omitted - Codex doesn't provide cost and pricing varies by model
			// Context window from Codex config (~/.codex/config.toml) or model lookup
			// table, unless a turn_context or token_count already replaced it with
			// Codex's own value. Both cache it now, so once either has reported a
			// window this reads the real one for the rest of the session instead of
			// dropping back to the seed mid-turn.
			contextWindow: this.contextWindow,
			contextWindowReported: this.contextWindowReported,
			// Store reasoning tokens separately for UI display
			reasoningTokens: reasoningOutputTokens,
		};
	}

	/**
	 * Check if an event is a final result message
	 * For Codex, agent_message items contain the actual response text
	 * We check for 'result' type which agent_message events are now marked as
	 */
	isResultMessage(event: ParsedEvent): boolean {
		return event.type === 'result' && !!event.text;
	}

	/**
	 * Extract session ID from an event
	 * Codex uses thread_id for session continuity
	 */
	extractSessionId(event: ParsedEvent): string | null {
		return event.sessionId || null;
	}

	/**
	 * Extract usage statistics from an event
	 */
	extractUsage(event: ParsedEvent): ParsedEvent['usage'] | null {
		return event.usage || null;
	}

	/**
	 * Extract slash commands from an event
	 * NOTE: Codex does not support slash commands
	 */
	extractSlashCommands(_event: ParsedEvent): string[] | null {
		// Codex doesn't have discoverable slash commands
		return null;
	}

	/**
	 * Detect an error from a line of agent output.
	 * Delegates to detectErrorFromParsed after JSON.parse.
	 */
	detectErrorFromLine(line: string): AgentError | null {
		if (!line.trim()) {
			return null;
		}

		try {
			const error = this.detectErrorFromParsed(JSON.parse(line));
			if (error) {
				error.raw = { ...(error.raw as Record<string, unknown>), errorLine: line };
			}
			return error;
		} catch {
			// Not JSON - skip pattern matching entirely
			return null;
		}
	}

	/**
	 * Detect an error from a pre-parsed JSON object.
	 * Core logic extracted from detectErrorFromLine to avoid redundant JSON.parse calls.
	 */
	detectErrorFromParsed(parsed: unknown): AgentError | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		const obj = parsed as Record<string, unknown>;
		let errorText: string | null = null;
		let parsedJson: unknown = null;

		// Current format (v0.111.0+): errors arrive wrapped in an `event_msg`
		// envelope with the text in `payload.message`. `stream_error` is
		// deliberately NOT treated as an error here - Codex retries those
		// itself, and raising one would both pause a recovering session and
		// burn StdoutHandler's once-only `errorEmitted` latch.
		if (obj.type === 'event_msg') {
			const payload = obj.payload as CodexPayload | undefined;
			if (payload?.type === 'error' && typeof payload.message === 'string' && payload.message) {
				parsedJson = parsed;
				errorText = payload.message;
			}
		} else if (isCodexRetryNotice(obj)) {
			// Codex is retrying on its own. If the retries run out, the turn still
			// ends on a terminal `error` / `turn.failed` line, which is caught here.
			return null;
		} else if (obj.type === 'error' || obj.type === 'turn.failed' || obj.error) {
			parsedJson = parsed;
			// Legacy shapes carry the text in `error`; the bare exec-JSON `error`
			// event carries it in `message`. Fall back to `message` instead of
			// discarding the event as "Unknown error".
			errorText = extractErrorText(obj.error as CodexRawMessage['error'], '');
			if (!errorText && typeof obj.message === 'string') {
				errorText = obj.message;
			}
			if (!errorText || errorText === 'Unknown error') errorText = null;
		}

		if (!errorText) {
			return null;
		}

		// The envelope already answered whether this can be retried, and the prose
		// does not: a hard 400 ("requires a newer version of Codex ... and try
		// again") reads as transient to every text matcher downstream, and was
		// scheduled as an availability outage that probes every 30 minutes with no
		// attempt cap. Read the status here, where the structure still exists.
		const permanentStatus =
			typeof obj.status === 'number' && HARD_CLIENT_ERROR_STATUSES.has(obj.status);

		const patterns = getErrorPatterns(this.agentId);
		const match = matchErrorPattern(patterns, errorText);

		if (match) {
			return {
				type: match.type,
				message: match.message,
				recoverable: permanentStatus ? false : match.recoverable,
				agentId: this.agentId,
				timestamp: Date.now(),
				parsedJson,
				// `match.message` is the pattern bank's curated wording, which is what
				// the user should read - but it is also all the retry scheduler used to
				// get, and it carries neither the phrasing that tells a plan-quota
				// outage from a throttle nor any "resets in 4h 12m". Codex says both of
				// those in its own text and nowhere else, so keep the line itself here.
				raw: { errorLine: errorText },
			};
		}

		if (parsedJson) {
			return {
				type: 'unknown',
				message: errorText,
				recoverable: !permanentStatus,
				agentId: this.agentId,
				timestamp: Date.now(),
				parsedJson,
			};
		}

		return null;
	}

	/**
	 * Detect an error from process exit information
	 */
	detectErrorFromExit(exitCode: number, stderr: string, stdout: string): AgentError | null {
		// Exit code 0 is success
		if (exitCode === 0) {
			return null;
		}

		// Check stderr and the plain-text part of stdout. Codex's JSONL events
		// were each classified as they streamed (detectErrorFromLine), and
		// matching them again here as one blob false-positives on ordinary turn
		// content.
		const combined = `${stderr}\n${stripJsonEventLines(stdout)}`;
		const patterns = getErrorPatterns(this.agentId);
		const match = matchErrorPattern(patterns, combined);

		if (match) {
			return {
				type: match.type,
				message: match.message,
				recoverable: match.recoverable,
				agentId: this.agentId,
				timestamp: Date.now(),
				raw: {
					exitCode,
					stderr,
					stdout,
					// Same reason as the event path above: `message` is the curated bank
					// wording, so the text that actually names the limit and its reset
					// has to travel separately or the retry scheduler never sees it.
					errorLine: combined,
				},
			};
		}

		// Non-zero exit with no recognized pattern - treat as crash
		return {
			type: 'agent_crashed',
			message: `Agent exited with code ${exitCode}`,
			recoverable: true,
			agentId: this.agentId,
			timestamp: Date.now(),
			raw: {
				exitCode,
				stderr,
				stdout,
			},
		};
	}
}

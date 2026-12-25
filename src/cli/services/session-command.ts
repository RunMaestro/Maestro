// Shared helpers for CLI commands that drive the running desktop app over the
// WebSocket bridge. Most of these commands follow the same shape: resolve an
// agent, send a single `{ type, sessionId, ... }` message, expect a
// `{ success, error? }` reply, then report it (JSON or human-readable) and exit
// non-zero on failure. Centralizing that here keeps the per-command files thin
// and the behavior consistent across the whole CLI surface.

import { UnsupportedCommandError, withMaestroClient } from './maestro-client';
import { MaestroNotRunningError } from './maestro-not-running';
import { CallerRunUnavailableError } from './caller-run-unavailable';
import { resolveAgentId, readActiveAgentId } from './storage';
import { errorText } from '../../shared/serializeError';
import type { DesktopSessionsSnapshot, DesktopTabEntry } from '../../shared/desktopTabs';
import type { WindowCommandResult } from '../../shared/windowCommands';
import { isAgentGuid } from '../../shared/group-chat-types';

export type { DesktopTabEntry };
import { formatError, formatSuccess } from '../output/formatter';
import { ExitCode, exitCodeForError, exitWith } from '../exit-codes';
import { isQuiet } from '../output/verbosity';

export interface SimpleResult {
	success: boolean;
	error?: string;
	[key: string]: unknown;
}

/** The desktop's answer when its window did not reply (`sessionCrudCallbacks.ts`). */
export const DESKTOP_NO_ANSWER = 'Renderer did not respond in time';

/**
 * How long the desktop window may take to accept a write that carries a deadline. Shorter than the
 * 5 s the desktop waits for it, so a write it answered {@link DESKTOP_NO_ANSWER} for is never
 * accepted later.
 */
export const DESKTOP_WINDOW_DEADLINE_MS = 4000;

/**
 * Send one command to the desktop and return the typed result. Pass `timeoutMs`
 * when the desktop may legitimately take longer than the client's default reply
 * window to answer. Without it the client's own default applies and the call
 * is exactly `sendCommand(payload, responseType)`.
 */
export async function sendSimpleCommand<
	T extends Pick<SimpleResult, 'success' | 'error'> = SimpleResult,
>(payload: Record<string, unknown>, responseType: string, timeoutMs?: number): Promise<T> {
	return withMaestroClient((client) =>
		timeoutMs === undefined
			? client.sendCommand<T>(payload, responseType)
			: client.sendCommand<T>(payload, responseType, timeoutMs)
	);
}

/**
 * Older handlers answer a failure with a generic `{ type: 'error', message }`
 * frame instead of their typed `*_result`. When that frame carries the
 * requestId the client resolves with it, so a caller must check for it rather
 * than read the missing typed fields as an empty success.
 */
export function errorFrameMessage(reply: unknown): string | null {
	if (reply && typeof reply === 'object' && (reply as { type?: unknown }).type === 'error') {
		const message = (reply as { message?: unknown }).message;
		return typeof message === 'string' && message ? message : 'Command failed';
	}
	return null;
}

/**
 * Print an error (JSON-aware) and exit non-zero. Never returns.
 *
 * `code` names the class of failure for a script: a bad invocation is
 * `InvalidUsage`, a bridge call that failed takes `exitCodeForError(error)`.
 * Left out, it is the general failure every caller of this had before.
 * `extra` adds fields to the JSON error (a machine-readable `code`, say).
 */
export function failCommand(
	message: string,
	json?: boolean,
	code: ExitCode = ExitCode.GeneralError,
	extra?: Record<string, unknown>
): never {
	if (json) {
		console.log(JSON.stringify({ success: false, error: message, ...extra }));
	} else {
		console.error(formatError(message));
	}
	return exitWith(code);
}

/**
 * Report a caught failure and exit with the code its class names: a closed app
 * is `NotRunning`, an old build `Unsupported`, a hung renderer `Timeout`, and
 * anything else the general failure. The one spelling of
 * `catch (error) { failCommand(...) }` so no verb reports 1 for all of them.
 */
export function failFromError(error: unknown, json?: boolean): never {
	exitIfMaestroNotRunning(error, { json });
	exitIfCallerRunUnavailable(error, { json });
	return failCommand(errorText(error), json, exitCodeForError(error));
}

/**
 * One bridge round trip for a verb that needs the reply's fields.
 *
 * A transport failure exits with the code for it (an older app build, a hung
 * renderer), and a reply the app marked `success: false` exits with its error,
 * so the caller reads a reply that succeeded and nothing else.
 * `failureFields` maps that error to extra JSON fields, such as the code a
 * turned-off Encore Feature reports (`encoreRefusalFields()`).
 */
export async function sendBridgeCommand<T extends { success: boolean; error?: string }>(
	payload: Record<string, unknown>,
	responseType: string,
	json: boolean | undefined,
	timeoutMs?: number,
	failureFields?: (error: string) => Record<string, unknown> | undefined
): Promise<T> {
	let reply: T;
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand<T>(payload, responseType, timeoutMs)
		);
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success) {
		const error = reply.error || errorFrameMessage(reply) || 'Request failed';
		failCommand(error, json, ExitCode.GeneralError, failureFields?.(error));
	}
	return reply;
}

/** Print a plain `Error: <message>` (or `{ success: false, error }` in JSON) and exit with `code` (1 by default). */
export function failPlain(
	message: string,
	json?: boolean,
	code: ExitCode = ExitCode.GeneralError
): never {
	if (json) {
		console.log(JSON.stringify({ success: false, error: message }));
	} else {
		console.error(`Error: ${message}`);
	}
	return exitWith(code);
}

/** Print `<message>` without an `Error:` prefix (or `{ success: false, error }` in JSON) and exit with `code` (1 by default). */
export function failBare(
	message: string,
	json?: boolean,
	code: ExitCode = ExitCode.GeneralError
): never {
	if (json) {
		console.log(JSON.stringify({ success: false, error: message }));
	} else {
		console.error(message);
	}
	return exitWith(code);
}

export interface CodedErrorOptions {
	/**
	 * Emit JSON (`{ success: false, error, code, ...extra }`). Defaults to `true`
	 * because most coded-error verbs are JSON-only; mixed-mode verbs pass
	 * `Boolean(options.json)`.
	 */
	json?: boolean;
	/** Pretty-print indent for JSON output. Defaults to `2`. */
	indent?: number;
	/** Extra top-level fields merged into the JSON payload (e.g. `{ peer }`). */
	extra?: Record<string, unknown>;
	/** Optional extra line written to stderr after the JSON payload. */
	stderrNote?: string;
	/** Exit code. Defaults to `ExitCode.GeneralError` (1). */
	exitCode?: ExitCode | number;
}

/** Print a coded error (JSON `{ success: false, error, code, ...extra }` or plain stderr) and exit. */
export function emitCodedError(
	error: string,
	code: string,
	options: CodedErrorOptions = {}
): never {
	const json = options.json ?? true;
	if (json) {
		console.log(
			JSON.stringify({ success: false, error, code, ...options.extra }, null, options.indent ?? 2)
		);
	} else {
		console.error(`Error: ${error}`);
	}
	if (options.stderrNote) {
		console.error(options.stderrNote);
	}
	return exitWith((options.exitCode ?? ExitCode.GeneralError) as ExitCode);
}

export interface NotRunningReportOptions {
	/** Report as JSON. Verbs that only speak JSON pass `true`. */
	json?: boolean;
	/** Fields a verb's error envelope always carries (e.g. `{ type: 'error' }`). */
	jsonExtra?: Record<string, unknown>;
	/** Write the JSON to stderr, for verbs whose JSON errors already go there. */
	stderrJson?: boolean;
	/** Pretty-print the JSON, for verbs that already indent their output. */
	indent?: number;
}

/**
 * If `error` says the desktop app is absent, report it the ONE way every
 * app-dependent verb does - the fixed message, `code: MAESTRO_NOT_RUNNING`,
 * exit 3 - and exit. If `error` says the caller run proof is missing,
 * malformed, or rejected by the host (close code 1008), delegate to
 * {@link exitIfCallerRunUnavailable} so every verb calling this helper also
 * reports `CALLER_RUN_UNAVAILABLE` with its stderr hint and exit 1. Otherwise
 * return, so the caller's own handling runs exactly as before.
 *
 * Put it first in any catch that wraps a bridge call. The point is that a
 * catch which re-words the error (`Failed to X: ${msg}`) or flattens it to a
 * string loses the type, and then nothing downstream can map it to exit 3 or
 * `CALLER_RUN_UNAVAILABLE`.
 */
export function exitIfMaestroNotRunning(
	error: unknown,
	options: NotRunningReportOptions = {}
): void {
	exitIfCallerRunUnavailable(error, options);
	if (!(error instanceof MaestroNotRunningError)) return;
	if (options.json) {
		const payload = JSON.stringify(
			{ ...options.jsonExtra, success: false, error: error.message, code: error.code },
			null,
			options.indent
		);
		if (options.stderrJson) console.error(payload);
		else console.log(payload);
	} else {
		console.error(formatError(error.message));
		console.error(error.hint);
	}
	exitWith(ExitCode.NotRunning);
}

/**
 * If `error` says the caller run proof is missing, malformed, or rejected by
 * the host (close code 1008), report it uniformly with code
 * `CALLER_RUN_UNAVAILABLE`, an actionable stderr hint (in both JSON and text
 * modes), and exit `ExitCode.GeneralError`. Honors `json`, `jsonExtra`,
 * `indent`, and `stderrJson`. Never exposes the proof path, file contents, or
 * OS error.
 */
export function exitIfCallerRunUnavailable(
	error: unknown,
	options: NotRunningReportOptions = {}
): void {
	if (!(error instanceof CallerRunUnavailableError)) return;
	if (options.json && options.stderrJson) {
		console.error(
			JSON.stringify(
				{ ...options.jsonExtra, success: false, error: error.message, code: error.code },
				null,
				options.indent
			)
		);
		console.error(error.hint);
		return exitWith(ExitCode.GeneralError);
	}
	return emitCodedError(error.message, error.code, {
		json: options.json ?? false,
		indent: options.indent,
		extra: options.jsonExtra,
		stderrNote: error.hint,
		exitCode: ExitCode.GeneralError,
	});
}

/**
 * Which peer, if any, left a bridge READ for the caller to answer from disk:
 * `'app-not-running'` when nothing is serving the data directory, and
 * `'headless-host'` when a `maestro-cli host` serves it but did not answer this
 * message (an older host, or one whose Cue engine is not running).
 *
 * Everything else is `null` and must be reported, never masked by figures
 * from disk: an old DESKTOP build that echoed (its fix is a restart), a
 * timeout, a renderer that never answered, an error frame.
 */
export type DiskFallbackPeer = 'app-not-running' | 'headless-host';

export function diskFallbackPeer(error: unknown): DiskFallbackPeer | null {
	if (error instanceof MaestroNotRunningError) return 'app-not-running';
	if (error instanceof UnsupportedCommandError && error.hostKind === 'headless') {
		return 'headless-host';
	}
	return null;
}

/** Report a `{ success }` result: success line, or error + exit(1) on failure. */
export function reportResult(
	result: Pick<SimpleResult, 'success' | 'error'>,
	options: {
		json?: boolean;
		successMessage: string;
		jsonExtra?: Record<string, unknown>;
		/** Commands returning a live snapshot preserve it on success and failure. */
		jsonResult?: Record<string, unknown>;
	}
): void {
	if (options.json && options.jsonResult) {
		console.log(JSON.stringify(options.jsonResult));
		if (!result.success) exitWith(ExitCode.GeneralError);
		return;
	}
	if (result.success) {
		if (options.json) {
			console.log(JSON.stringify({ success: true, ...options.jsonExtra }));
		} else if (!isQuiet()) {
			// --quiet suppresses incidental success lines (JSON is never gated).
			console.log(formatSuccess(options.successMessage));
		}
		return;
	}
	failCommand(result.error || errorFrameMessage(result) || 'Command failed', options.json);
}

/** Resolve an agent ID (partial match) or fail loudly. Never returns on error. */
export function resolveAgentOrFail(agentId: string, json?: boolean): string {
	try {
		return resolveAgentId(agentId);
	} catch (error) {
		return failFromError(error, json);
	}
}

/**
 * Resolve an optional `--agent` reference, or exit 1 with a plain error when
 * given an unknown/ambiguous ID. Returns `undefined` when omitted.
 */
export function resolveOptionalAgentOrFail(
	agent: string | undefined,
	json?: boolean
): string | undefined {
	if (!agent) return undefined;
	try {
		return resolveAgentId(agent);
	} catch (error) {
		return failPlain(errorText(error), json);
	}
}

/**
 * Resolve an agent for a verb that then drives the desktop (`dispatch`, `tab new`).
 *
 * The saved roster is read first, as `resolveAgentId()` always has. An agent
 * the desktop created a moment ago (a worktree child, an agent made in the app)
 * can be on screen before that file has it, so a miss asks the running desktop
 * for its live roster, which saves its pending edits before it answers: the
 * verb's next step reads the saved roster too. With no desktop to ask, or one
 * too old to know the question, the miss stands as it was reported.
 */
export async function resolveDesktopAgentId(ref: string): Promise<string> {
	try {
		return resolveAgentId(ref);
	} catch (notSaved) {
		if ((notSaved as NodeJS.ErrnoException)?.code !== 'AGENT_NOT_FOUND') throw notSaved;
		let roster: WindowCommandResult;
		try {
			roster = await sendSimpleCommand<WindowCommandResult>(
				{ type: 'window_command', action: 'agent-roster' },
				'window_command_result'
			);
		} catch {
			throw notSaved;
		}
		if (!roster.success || !roster.agents) throw notSaved;
		return resolveAgentId(ref, roster.agents);
	}
}

/**
 * The agent a verb acts on: `agentHint` (ID, prefix or name) when given, else
 * the agent the desktop has selected. Not the first stored agent, which is
 * what `resolveSessionId` falls back to: use this where acting on an agent the
 * user is not looking at would do visible harm (a composer, the tab on screen).
 *
 * Throws when the hint resolves to nothing, or when there is no hint and the
 * desktop never recorded a selection; `whose` finishes that message, as in
 * `whose composer you mean`.
 */
export function resolveAgentOrActive(agentHint: string | undefined, whose: string): string {
	const agentId = agentHint ? resolveAgentId(agentHint) : readActiveAgentId();
	if (!agentId) {
		throw new Error(`No active agent recorded. Pass --agent <id> to say ${whose}.`);
	}
	return agentId;
}

/**
 * Every open AI tab across all desktop agents, in tab-bar order within each
 * agent. Callers that care about position (tab reordering) rely on that
 * ordering, so do not sort the result.
 */
export async function listDesktopTabs(): Promise<DesktopTabEntry[]> {
	return (await readDesktopTabListing()).sessions;
}

/** How long a full tab ID may stay unlisted before it counts as unknown. */
const NEW_TAB_LISTING_WAIT_MS = 8_000;
const NEW_TAB_LISTING_POLL_MS = 300;

/**
 * The listing, waited for until it carries `tabId`. The desktop lists tabs from
 * its saved state, which lands a few seconds after `tab new` prints the new ID,
 * so a command sent straight to that ID was refused as "Tab not found". Only a
 * full ID waits: a name or a prefix that matches nothing is a typo.
 *
 * The polls name the tab they wait for, so the desktop answers with an empty
 * listing until it holds that tab. Building the full one blocks its main process
 * (about 65ms and 4.5MB on an install with 2,700 tabs), every 300ms. The last
 * read asks for the full listing, for the caller's own not-found message.
 */
async function readListingWithTab(tabId: string): Promise<Required<DesktopTabListing>> {
	if (!isAgentGuid(tabId)) return readDesktopTabListing();
	const deadline = Date.now() + NEW_TAB_LISTING_WAIT_MS;
	while (Date.now() < deadline) {
		const listing = await readDesktopTabListing(tabId);
		if (listing.sessions.some((t) => t.tabId === tabId)) return listing;
		await new Promise((resolve) => setTimeout(resolve, NEW_TAB_LISTING_POLL_MS));
	}
	return readDesktopTabListing();
}

/** The open tabs of a `list_desktop_sessions` reply. */
type DesktopTabListing = Pick<DesktopSessionsSnapshot, 'sessions' | 'tabs'>;

/**
 * The whole listing: the AI tabs, plus the file, browser and terminal tabs. With
 * `awaitTabId`, an empty one while the desktop does not hold that tab yet (a
 * desktop older than the field sends the whole listing either way).
 */
async function readDesktopTabListing(awaitTabId?: string): Promise<Required<DesktopTabListing>> {
	const res = await withMaestroClient((client) =>
		client.sendCommand<Partial<DesktopTabListing>>(
			{ type: 'list_desktop_sessions', ...(awaitTabId ? { awaitTabId } : {}) },
			'desktop_sessions_list'
		)
	);
	return { sessions: res.sessions ?? [], tabs: res.tabs ?? [] };
}

/** The tab-id argument that means "whatever tab is on screen right now". */
export const ACTIVE_TAB_KEYWORD = 'active';

/**
 * Resolve one desktop tab by querying the running app's open-tab list. Accepts
 * an exact tab ID, a unique prefix, or the literal `active` - which means the
 * selected tab of `agentHint`'s agent, or of the agent the desktop currently
 * has focused when no hint is given. Throws on not-found or ambiguous prefix so
 * callers fail loudly.
 *
 * `active` refuses while a file, browser or terminal tab is in front: the agent
 * still remembers an AI tab behind it, and `tab close active` used to close
 * that conversation instead of the tab the user was looking at.
 *
 * Returns the whole entry (not just the ids) because every tab verb that reads
 * before it writes - `tab show`, `tab thinking cycle` - needs the tab's current
 * settings, and it just came over the wire.
 */
export async function resolveTabEntry(tabId: string, agentHint?: string): Promise<DesktopTabEntry> {
	const { sessions: list, tabs } = await readListingWithTab(tabId);

	if (tabId.trim().toLowerCase() === ACTIVE_TAB_KEYWORD) {
		const agentId = resolveAgentOrActive(agentHint, 'whose active tab you mean');
		const front = tabs.find((t) => t.agentId === agentId && t.front);
		if (front) {
			throw new Error(
				`The tab in front on ${front.agentName} is a ${front.tabType} tab (${front.name ?? front.tabId}), not an AI tab. Pass the ID of the AI tab you mean.`
			);
		}
		const active = list.find((t) => t.agentId === agentId && t.active);
		if (active) return active;
		// An agent whose activeTabId points at a terminal / file tab has no active
		// AI tab; say so rather than silently acting on some other tab.
		throw new Error(`Agent ${agentId} has no active AI tab`);
	}

	return matchTabId(list, tabId, (entry) => entry.tabId);
}

/**
 * Pick one tab by an exact id or a unique id prefix. Throws `Ambiguous tab ID` or
 * `Tab not found`. The id rules every tab verb shares, for any tab list: the desktop's open tabs,
 * or a Federation host's.
 */
export function matchTabId<T>(tabs: readonly T[], tabId: string, idOf: (tab: T) => string): T {
	const exact = tabs.find((tab) => idOf(tab) === tabId);
	if (exact) return exact;
	const matches = tabs.filter((tab) => idOf(tab).startsWith(tabId));
	if (matches.length === 1) return matches[0];
	if (matches.length > 1) {
		throw new Error(`Ambiguous tab ID '${tabId}' (${matches.length} matches)`);
	}
	throw new Error(`Tab not found: ${tabId}`);
}

/**
 * Resolve one AI tab of `agentId` by exact ID, unique ID prefix, or the name on
 * its chip (any case). Throws when nothing matches or a name fits several tabs,
 * so a caller never reports landing on a tab that does not exist.
 */
export async function resolveAgentTab(agentId: string, ref: string): Promise<DesktopTabEntry> {
	const wanted = ref.trim();
	const { sessions } = await readListingWithTab(wanted);
	const list = sessions.filter((t) => t.agentId === agentId);
	const exact = list.find((t) => t.tabId === wanted);
	if (exact) return exact;

	const name = wanted.toLowerCase();
	const named = list.filter((t) => t.name?.trim().toLowerCase() === name);
	const matches =
		named.length > 0 ? named : wanted ? list.filter((t) => t.tabId.startsWith(wanted)) : [];
	if (matches.length === 1) return matches[0];
	if (matches.length > 1) {
		throw new Error(
			`Ambiguous tab "${ref}" (${matches.length} matches: ${matches.map((t) => t.tabId).join(', ')})`
		);
	}
	throw new Error(`Agent ${agentId} has no AI tab "${ref}"`);
}

/**
 * Resolve the agent (session) that owns a desktop tab. Thin wrapper over
 * {@link resolveTabEntry} for callers that only need the two ids.
 */
export async function resolveTabOwner(
	tabId: string,
	agentHint?: string
): Promise<{ agentId: string; tabId: string }> {
	const entry = await resolveTabEntry(tabId, agentHint);
	return { agentId: entry.agentId, tabId: entry.tabId };
}

export interface DesktopCommandSpec<
	T extends Pick<SimpleResult, 'success' | 'error'> = SimpleResult,
> {
	/** Outgoing bridge message payload (must include `type`). */
	payload: Record<string, unknown>;
	/** Expected reply frame `type`. */
	responseType: string;
	/** Optional reply timeout override (ms). */
	timeoutMs?: number;
	/** Whether the caller asked for `--json` output. */
	json?: boolean;
	/** Fallback error message when `result.success` is false without `result.error`. */
	fallbackError?: string;
	/**
	 * Error output style for non-JSON mode: `'plain'` prints `Error: <msg>`
	 * (via {@link failPlain}), `'formatted'` prints `formatError(msg)` (via
	 * {@link failCommand}). Defaults to `'plain'`.
	 */
	errorStyle?: 'plain' | 'formatted';
	/**
	 * When `true` (default), a reply with `!result.success` exits 1 before
	 * calling `onSuccess`. Set `false` for status-style verbs that handle
	 * `result.success` themselves.
	 */
	checkSuccess?: boolean;
	/** Handle a successful (or unchecked) reply. */
	onSuccess?: (result: T) => void | Promise<void>;
}

/**
 * Send one command to the desktop bridge, map `MaestroNotRunningError` to exit
 * 3, fail on `!result.success` (unless `checkSuccess: false`), and invoke
 * `onSuccess` when provided.
 */
export async function runDesktopCommand<
	T extends Pick<SimpleResult, 'success' | 'error'> = SimpleResult,
>(spec: DesktopCommandSpec<T>): Promise<T> {
	const fail = spec.errorStyle === 'formatted' ? failCommand : failPlain;
	let result: T;
	try {
		result = await sendSimpleCommand<T>(spec.payload, spec.responseType, spec.timeoutMs);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: spec.json });
		exitIfCallerRunUnavailable(error, { json: spec.json });
		return fail(errorText(error), spec.json, exitCodeForError(error));
	}
	if (spec.checkSuccess !== false && !result.success) {
		return fail(
			result.error || errorFrameMessage(result) || spec.fallbackError || 'Command failed',
			spec.json
		);
	}
	if (spec.onSuccess) {
		await spec.onSuccess(result);
	}
	return result;
}

/**
 * Common shape for an agent-scoped command: resolve the agent, send a single
 * message, report the result. `build` returns the message type, expected
 * response type, success line, and any extra payload fields.
 */
export async function runAgentCommand(
	agentId: string,
	options: { json?: boolean },
	build: (sessionId: string) => {
		type: string;
		responseType: string;
		successMessage: string;
		extraPayload?: Record<string, unknown>;
	}
): Promise<void> {
	const sessionId = resolveAgentOrFail(agentId, options.json);
	const { type, responseType, successMessage, extraPayload } = build(sessionId);
	try {
		const result = await sendSimpleCommand({ type, sessionId, ...extraPayload }, responseType);
		reportResult(result, { json: options.json, successMessage, jsonExtra: { sessionId } });
	} catch (error) {
		failFromError(error, options.json);
	}
}

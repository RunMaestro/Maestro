// Shared helpers for CLI commands that drive the running desktop app over the
// WebSocket bridge. Most of these commands follow the same shape: resolve an
// agent, send a single `{ type, sessionId, ... }` message, expect a
// `{ success, error? }` reply, then report it (JSON or human-readable) and exit
// non-zero on failure. Centralizing that here keeps the per-command files thin
// and the behavior consistent across the whole CLI surface.

import { withMaestroClient } from './maestro-client';
import { resolveAgentId, readActiveAgentId } from './storage';
import type { DesktopTabEntry, DesktopTabListing } from '../../shared/desktopTabs';
import { isAgentGuid } from '../../shared/group-chat-types';

export type { DesktopTabEntry };
import { formatError, formatSuccess } from '../output/formatter';
import { isQuiet } from '../output/verbosity';

export interface SimpleResult {
	success: boolean;
	error?: string;
	[key: string]: unknown;
}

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

/** Print an error (JSON-aware) and exit non-zero. Never returns. */
export function failCommand(message: string, json?: boolean): never {
	if (json) {
		console.log(JSON.stringify({ success: false, error: message }));
	} else {
		console.error(formatError(message));
	}
	return process.exit(1);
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
		if (!result.success) process.exit(1);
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
		return failCommand(error instanceof Error ? error.message : String(error), json);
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
 */
async function readListingWithTab(tabId: string): Promise<Required<DesktopTabListing>> {
	const deadline = Date.now() + (isAgentGuid(tabId) ? NEW_TAB_LISTING_WAIT_MS : 0);
	for (;;) {
		const listing = await readDesktopTabListing();
		if (listing.sessions.some((t) => t.tabId === tabId) || Date.now() >= deadline) return listing;
		await new Promise((resolve) => setTimeout(resolve, NEW_TAB_LISTING_POLL_MS));
	}
}

/** The whole listing: the AI tabs, plus the file, browser and terminal tabs. */
async function readDesktopTabListing(): Promise<Required<DesktopTabListing>> {
	const res = await withMaestroClient((client) =>
		client.sendCommand<Partial<DesktopTabListing>>(
			{ type: 'list_desktop_sessions' },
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

	const exact = list.find((s) => s.tabId === tabId);
	if (exact) return exact;
	const matches = list.filter((s) => s.tabId.startsWith(tabId));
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
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}

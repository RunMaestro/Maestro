/**
 * Wire shape for the `chat_shell_command` message - the CLI half of command
 * mode (`!`) in an AI chat: `maestro-cli dispatch --shell` runs a command in the
 * tab, `maestro-cli shell read` reads its card back, and `maestro-cli shell stop`
 * is the card's Stop button. One message with an `action`, for the same reason
 * `snoozeCommands.ts` gives: the verbs differ only in their fields.
 *
 * Nothing is decided here. The renderer owns the transcript and the running
 * process; this validates the request so it never receives an empty command.
 */

export const CHAT_SHELL_ACTIONS = ['run', 'read', 'stop'] as const;

export type ChatShellAction = (typeof CHAT_SHELL_ACTIONS)[number];

/** Output lines a read returns when the caller names no limit. */
export const DEFAULT_CHAT_SHELL_TAIL_LINES = 200;

/** How long `shell read --wait` waits when the caller names no limit. */
export const DEFAULT_CHAT_SHELL_WAIT_SECONDS = 120;

export interface ChatShellCommandRequest {
	action: ChatShellAction;
	/** The agent whose chat is addressed. */
	sessionId: string;
	/** AI tab to act on. Omitted: the agent's active AI tab. */
	tabId?: string;
	/** The command line (`run` only), without a leading `!`. */
	command?: string;
	/** Which run (`read` / `stop`). Omitted: the newest one in the tab. */
	runId?: string;
	/** Newest output lines to return (`read` only). */
	tail?: number;
	/** `run` only: leave the user's view where it is. */
	background?: boolean;
}

/**
 * `interrupted` is a card still marked running with no process behind it: the
 * app quit mid-run. Reporting it as `running` would make a waiting caller wait
 * forever.
 */
export type ChatShellRunStatus = 'running' | 'finished' | 'cancelled' | 'interrupted';

export interface ChatShellRun {
	runId: string;
	tabId: string;
	command: string;
	cwd: string;
	status: ChatShellRunStatus;
	exitCode?: number;
	durationMs?: number;
	/** True when the card hit its output cap and dropped the rest. */
	truncated?: boolean;
	/** Plain text, escape sequences removed (`read` only). */
	output?: string;
	/** Line count before `tail` was applied (`read` only). */
	totalLines?: number;
}

export type ChatShellCommandResult =
	| { success: true; run: ChatShellRun }
	| { success: false; error: string; code?: ChatShellErrorCode };

export type ChatShellErrorCode =
	| 'SESSION_NOT_FOUND'
	| 'TAB_NOT_FOUND'
	| 'RUN_NOT_FOUND'
	| 'DISPATCH_REFUSED';

function optionalString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Validate a raw `chat_shell_command` message. Runs in the main process. */
export function parseChatShellCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: ChatShellCommandRequest } | { ok: false; error: string } {
	const action = CHAT_SHELL_ACTIONS.find((a) => a === message.action);
	if (!action) {
		return {
			ok: false,
			error: `Invalid or missing shell action. Must be one of: ${CHAT_SHELL_ACTIONS.join(', ')}`,
		};
	}
	const sessionId = optionalString(message.sessionId);
	if (!sessionId) return { ok: false, error: `shell ${action} requires a sessionId` };

	// A malformed tab id must not fall back to the active tab: that would run
	// the command in a conversation the caller did not name.
	if (message.tabId !== undefined && !optionalString(message.tabId)) {
		return { ok: false, error: 'Invalid tabId: must be a non-empty string' };
	}
	const tabId = optionalString(message.tabId);
	const base = { action, sessionId, ...(tabId ? { tabId } : {}) };

	if (action === 'run') {
		const command = optionalString(message.command);
		if (!command) return { ok: false, error: 'shell run requires a command' };
		return {
			ok: true,
			request: { ...base, command, ...(message.background === true ? { background: true } : {}) },
		};
	}

	// Same rule as the tab id: never act on "the newest run" in place of a bad id.
	if (message.runId !== undefined && !optionalString(message.runId)) {
		return { ok: false, error: 'Invalid runId: must be a non-empty string' };
	}
	const runId = optionalString(message.runId);
	const target = { ...base, ...(runId ? { runId } : {}) };
	if (action === 'stop' || message.tail === undefined) return { ok: true, request: target };

	if (typeof message.tail !== 'number' || !Number.isInteger(message.tail) || message.tail < 1) {
		return { ok: false, error: 'Invalid tail: must be a positive whole number' };
	}
	return { ok: true, request: { ...target, tail: message.tail } };
}

/** Coerce a renderer reply into a well-formed result, so a malformed one reads as a failure. */
export function normalizeChatShellCommandResult(raw: unknown): ChatShellCommandResult {
	if (!raw || typeof raw !== 'object') return { success: false, error: 'Invalid shell response' };
	const candidate = raw as { success?: unknown; error?: unknown; run?: unknown };
	if (candidate.success === true && candidate.run && typeof candidate.run === 'object') {
		return candidate as ChatShellCommandResult;
	}
	if (candidate.success === false && typeof candidate.error === 'string') {
		return candidate as ChatShellCommandResult;
	}
	return { success: false, error: 'Shell command failed' };
}

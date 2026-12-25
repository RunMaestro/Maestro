/**
 * Wire shape for the `chat_shell_command` message - the CLI half of command
 * mode (`!`) in an AI chat: `maestro-cli dispatch --shell` runs a command in the
 * tab, `maestro-cli shell read` reads its card back, and `maestro-cli shell stop`
 * is the card's Stop button. One message with an `action`, for the same reason
 * `snoozeCommands.ts` gives: the verbs differ only in their fields.
 *
 * A hosted agent's command mode is the same message, sent to the agent's host by the machine that
 * shows it: it names the run itself (`runId`), so a `run` whose answer was lost is read back and
 * never started twice, and it follows the output with `rawFrom`.
 *
 * Nothing is decided here. The host that owns the transcript (the desktop's renderer, or a headless
 * host's `runtime/shell-commands.ts`) owns the running process; this validates the request so it
 * never receives an empty command.
 */

import { parseWireShellEnv } from './maestro-lib/client/agent-run';
import { normalizeOriginHost, readTurnEntryId } from './maestro-lib/client/types';
import { asRecord } from './typeGuards';

export const CHAT_SHELL_ACTIONS = ['run', 'read', 'stop'] as const;

export type ChatShellAction = (typeof CHAT_SHELL_ACTIONS)[number];

/** Output lines a read returns when the caller names no limit. */
export const DEFAULT_CHAT_SHELL_TAIL_LINES = 200;

/** How long `shell read --wait` waits when the caller names no limit. */
export const DEFAULT_CHAT_SHELL_WAIT_SECONDS = 120;

/**
 * Hard cap on captured output per command. Transcript logs are persisted to
 * the sessions file, so an unbounded producer (`!yes`, a chatty watcher) must
 * not be able to grow it without limit. Output past the cap is dropped and the
 * card is flagged `truncated`.
 */
export const SHELL_COMMAND_OUTPUT_LIMIT = 200_000;

/** The line a card is closed with when its host stopped while the command ran. */
export const SHELL_HOST_STOPPED_NOTE = 'The host stopped while this command was running.';
/** The same for an agent that came home without the end of the command. */
export const SHELL_LEFT_HOST_NOTE = 'The agent left its host while this command was running.';

/** Why a delete that would take the card of a running command with it is refused. */
export const SHELL_DELETE_REFUSAL = 'Its command is still running. Stop it, then delete it.';

/** Whether a transcript entry is the card of a command that still says it runs. */
export function isRunningShellCard(entry: unknown): boolean {
	const card = asRecord(asRecord(entry)?.shellCommand);
	return typeof card?.command === 'string' && card.status === 'running';
}

/** `entry`, a running card, closed with `note`: nothing runs its command any more. */
export function closedShellCard<T extends object>(entry: T, note = SHELL_HOST_STOPPED_NOTE): T {
	const { text, shellCommand } = entry as { text?: unknown; shellCommand?: object };
	return {
		...entry,
		text: `${typeof text === 'string' && text ? `${text}\n` : ''}${note}`,
		shellCommand: { ...shellCommand, status: 'cancelled' },
	};
}

/**
 * `tabs` with every running card closed, for a host that has just started (no process outlives it)
 * and for a transcript that leaves its host. The same array when none runs.
 */
export function withShellCardsClosed<T extends object>(tabs: T[], note?: string): T[] {
	let changed = false;
	const closed = tabs.map((tab) => {
		const logs = asRecord(tab)?.logs;
		if (!Array.isArray(logs) || !logs.some(isRunningShellCard)) return tab;
		changed = true;
		return {
			...tab,
			logs: logs.map((entry) => (isRunningShellCard(entry) ? closedShellCard(entry, note) : entry)),
		};
	});
	return changed ? closed : tabs;
}

export interface ChatShellCommandRequest {
	action: ChatShellAction;
	/** The agent whose chat is addressed. */
	sessionId: string;
	/** AI tab to act on. Omitted: the agent's active AI tab. */
	tabId?: string;
	/** The command line (`run` only), without a leading `!`. */
	command?: string;
	/**
	 * Which run (`read` / `stop`). Omitted: the newest one in the tab. On `run`: the id the new card
	 * takes; a run that already has it is answered as it stands, never started again.
	 */
	runId?: string;
	/** `run` only: the plain-English request an AI-written command came from. */
	request?: string;
	/** `run` only: the computer the command was typed on, when it is not the host. */
	originHost?: string;
	/** `run` only: variables on top of the host's own. */
	env?: Record<string, string>;
	/** `read` only: answer `raw`, the output as the card holds it from this character on. */
	rawFrom?: number;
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
	/** The card's text from `rawFrom` on, escape sequences kept (a `read` that named one). */
	raw?: string;
}

export type ChatShellCommandResult =
	| { success: true; run: ChatShellRun }
	| { success: false; error: string; code?: ChatShellErrorCode };

export type ChatShellErrorCode =
	| 'SESSION_NOT_FOUND'
	| 'TAB_NOT_FOUND'
	| 'RUN_NOT_FOUND'
	| 'DISPATCH_REFUSED'
	/** The host's window did not answer in time: a `run` may still have started. */
	| 'NO_ANSWER';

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
		const runId = readTurnEntryId(message.runId);
		// Minting another id would lose the caller's only handle on the run.
		if (message.runId !== undefined && !runId) return { ok: false, error: 'Invalid runId' };
		const env = parseWireShellEnv(message.env);
		if (!env) return { ok: false, error: 'Invalid env: must be names with text values' };
		const asked = optionalString(message.request);
		const originHost = normalizeOriginHost(message.originHost);
		return {
			ok: true,
			request: {
				...base,
				command,
				...(message.background === true ? { background: true } : {}),
				...(runId ? { runId } : {}),
				...(asked ? { request: asked } : {}),
				...(originHost ? { originHost } : {}),
				...(Object.keys(env).length > 0 ? { env } : {}),
			},
		};
	}

	// Same rule as the tab id: never act on "the newest run" in place of a bad id.
	if (message.runId !== undefined && !optionalString(message.runId)) {
		return { ok: false, error: 'Invalid runId: must be a non-empty string' };
	}
	const runId = optionalString(message.runId);
	const target = { ...base, ...(runId ? { runId } : {}) };
	if (action === 'read' && message.rawFrom !== undefined) {
		const from = message.rawFrom;
		if (typeof from !== 'number' || !Number.isInteger(from) || from < 0) {
			return { ok: false, error: 'Invalid rawFrom: must be a whole number, 0 or more' };
		}
		return { ok: true, request: { ...target, rawFrom: from } };
	}
	if (action === 'stop' || message.tail === undefined) return { ok: true, request: target };

	if (typeof message.tail !== 'number' || !Number.isInteger(message.tail) || message.tail < 1) {
		return { ok: false, error: 'Invalid tail: must be a positive whole number' };
	}
	return { ok: true, request: { ...target, tail: message.tail } };
}

const RUN_STATUSES: readonly ChatShellRunStatus[] = [
	'running',
	'finished',
	'cancelled',
	'interrupted',
];

/** Read a run a host answered with. Undefined when a field a card needs is missing. */
export function parseChatShellRun(raw: unknown): ChatShellRun | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const {
		runId,
		tabId,
		command,
		cwd,
		status,
		exitCode,
		durationMs,
		truncated,
		raw: text,
	} = raw as Record<string, unknown>;
	const known = RUN_STATUSES.find((candidate) => candidate === status);
	if (!known || typeof runId !== 'string' || typeof tabId !== 'string') return undefined;
	if (typeof command !== 'string' || typeof cwd !== 'string') return undefined;
	return {
		runId,
		tabId,
		command,
		cwd,
		status: known,
		...(typeof exitCode === 'number' ? { exitCode } : {}),
		...(typeof durationMs === 'number' ? { durationMs } : {}),
		...(truncated === true ? { truncated } : {}),
		...(typeof text === 'string' ? { raw: text } : {}),
	};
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

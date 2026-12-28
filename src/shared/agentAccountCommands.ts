/**
 * Wire shape for the `account_command` message - the CLI half of the Switch
 * Account modal (`maestro-cli account`). One message with an `action`, for the
 * same reason `snoozeCommands.ts` gives: the verbs differ only in their fields.
 *
 * Nothing is decided here. The renderer owns the account context and the
 * switch itself; this validates the request so a renderer never receives a
 * switch with no target account.
 */

export const ACCOUNT_COMMAND_ACTIONS = ['list', 'switch'] as const;

/**
 * How long the desktop waits for the renderer to answer an account command: a
 * switch copies every open conversation's transcript before it commits. The CLI
 * waits a little longer than this so the desktop's own timeout reply reaches it.
 */
export const ACCOUNT_COMMAND_TIMEOUT_MS = 120_000;

export type AccountCommandAction = (typeof ACCOUNT_COMMAND_ACTIONS)[number];

export interface AccountCommandRequest {
	action: AccountCommandAction;
	/** The agent whose account is listed or switched. */
	sessionId: string;
	/** Account directory to switch to (`switch` only). */
	targetAccountKey?: string;
}

export interface AccountCommandAccount {
	accountKey: string;
	/** Login email when known, otherwise the directory's short name. */
	label: string;
	email?: string;
	signedIn: boolean;
	isCurrent: boolean;
	/** `Session 42% · Weekly 10%`, or empty when the account was never sampled. */
	usage: string;
}

export type AccountCommandResult =
	| {
			success: true;
			accounts?: AccountCommandAccount[];
			/** `switch` only: conversations that could not be carried and will start fresh. */
			missingConversations?: number;
			unchanged?: boolean;
	  }
	| { success: false; error: string };

export function isAccountCommandAction(value: unknown): value is AccountCommandAction {
	return (
		typeof value === 'string' && ACCOUNT_COMMAND_ACTIONS.includes(value as AccountCommandAction)
	);
}

/**
 * Validate a raw `account_command` message. Runs in the main process, between a
 * CLI of any version and a renderer that must never be handed a switch with no
 * target.
 */
export function parseAccountCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: AccountCommandRequest } | { ok: false; error: string } {
	if (!isAccountCommandAction(message.action)) {
		return {
			ok: false,
			error: `Invalid or missing account action. Must be one of: ${ACCOUNT_COMMAND_ACTIONS.join(', ')}`,
		};
	}
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId.trim() : '';
	if (!sessionId) return { ok: false, error: `account ${message.action} requires a sessionId` };

	if (message.action === 'list') return { ok: true, request: { action: 'list', sessionId } };

	const targetAccountKey =
		typeof message.targetAccountKey === 'string' ? message.targetAccountKey.trim() : '';
	if (!targetAccountKey) {
		return { ok: false, error: 'account switch requires a target account (--to <accountKey>)' };
	}
	return { ok: true, request: { action: 'switch', sessionId, targetAccountKey } };
}

/** Coerce a renderer reply into a well-formed result, so a malformed one reads as a failure. */
export function normalizeAccountCommandResult(raw: unknown): AccountCommandResult {
	if (!raw || typeof raw !== 'object') return { success: false, error: 'Invalid account response' };
	const candidate = raw as { success?: unknown; error?: unknown };
	if (candidate.success !== true) {
		return {
			success: false,
			error: typeof candidate.error === 'string' ? candidate.error : 'Account command failed',
		};
	}
	return candidate as AccountCommandResult;
}

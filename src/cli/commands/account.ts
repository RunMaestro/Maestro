// Provider account commands - list an agent's login accounts, or move the agent
// onto another one. Mirrors the Switch Account modal. Rides the one
// `account_command` message; the desktop owns the account state, so these fail
// with the usual "not running" error when the app is down.

import {
	sendSimpleCommand,
	failCommand,
	resolveAgentOrFail,
	type SimpleResult,
} from '../services/session-command';
import { formatSuccess } from '../output/formatter';
import {
	ACCOUNT_COMMAND_TIMEOUT_MS,
	type AccountCommandAccount,
	type AccountCommandRequest,
} from '../../shared/agentAccountCommands';

/**
 * The desktop gives a switch {@link ACCOUNT_COMMAND_TIMEOUT_MS} to copy its
 * transcripts. Waiting a little past that lets its own "did not answer in time"
 * reply arrive instead of the client's generic 10s timeout cutting it off.
 */
const ACCOUNT_REPLY_TIMEOUT_MS = ACCOUNT_COMMAND_TIMEOUT_MS + 5_000;

export interface AccountOptions {
	agent: string;
	to?: string;
	json?: boolean;
}

interface AccountResponse extends SimpleResult {
	accounts?: AccountCommandAccount[];
	missingConversations?: number;
	unchanged?: boolean;
}

/** Send one account verb and hand back the desktop's answer. */
async function sendAccount(
	request: AccountCommandRequest,
	json?: boolean
): Promise<AccountResponse> {
	try {
		const result = (await sendSimpleCommand(
			{ type: 'account_command', ...request },
			'account_command_result',
			ACCOUNT_REPLY_TIMEOUT_MS
		)) as AccountResponse;
		if (!result.success) failCommand(result.error || 'Account command failed', json);
		return result;
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
}

/** `maestro-cli account list --agent <id>` */
export async function accountList(options: AccountOptions): Promise<void> {
	const sessionId = resolveAgentOrFail(options.agent, options.json);
	const result = await sendAccount({ action: 'list', sessionId }, options.json);
	if (options.json) {
		console.log(JSON.stringify({ success: true, accounts: result.accounts ?? [] }, null, 2));
		return;
	}
	const accounts = result.accounts ?? [];
	if (accounts.length === 0) {
		console.log('No provider accounts found for this agent.');
		return;
	}
	for (const a of accounts) {
		const marker = a.isCurrent ? '*' : ' ';
		const state = a.signedIn ? '' : ' (signed out)';
		const usage = a.usage ? `  ${a.usage}` : '';
		console.log(`${marker} ${a.accountKey}  ${a.label}${state}${usage}`);
	}
}

/** `maestro-cli account switch --agent <id> --to <accountKey>` */
export async function accountSwitch(options: AccountOptions): Promise<void> {
	const sessionId = resolveAgentOrFail(options.agent, options.json);
	if (!options.to) {
		failCommand('account switch requires --to <accountKey>', options.json);
	}
	const result = await sendAccount(
		{ action: 'switch', sessionId, targetAccountKey: options.to },
		options.json
	);
	if (options.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	if (result.unchanged) {
		console.log(formatSuccess('Agent already runs on that account.'));
		return;
	}
	const missing = result.missingConversations ?? 0;
	const note =
		missing > 0
			? ` ${missing} conversation${missing === 1 ? '' : 's'} could not be carried over and will start fresh.`
			: '';
	console.log(formatSuccess(`Agent now runs on ${options.to}.${note}`));
}

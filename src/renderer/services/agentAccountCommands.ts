/**
 * Runs a remote `account_command` (`maestro-cli account`) against the live
 * renderer state. The same services the Switch Account modal calls, so the CLI
 * and the modal cannot disagree about what a switch does.
 */

import { useSessionStore, selectSessionById } from '../stores/sessionStore';
import { useClaudeUsageStore } from '../stores/claudeUsageStore';
import { useCodexUsageStore } from '../stores/codexUsageStore';
import {
	loadAgentAccountContext,
	loadQuotaStoreFor,
	switchAgentAccount,
} from './agentAccountSwitch';
import {
	buildSwitchableAccounts,
	quotaWindowsByAccountKey,
} from '../../shared/providerAccountSwitch';
import type {
	AccountCommandAccount,
	AccountCommandRequest,
	AccountCommandResult,
} from '../../shared/agentAccountCommands';

export async function runRemoteAccountCommand(
	request: AccountCommandRequest
): Promise<AccountCommandResult> {
	const session = selectSessionById(request.sessionId)(useSessionStore.getState());
	if (!session) return { success: false, error: 'That agent no longer exists.' };

	if (request.action === 'list') {
		const context = await loadAgentAccountContext(session);
		if (context.blocker) return { success: false, error: context.blocker };
		// A list sent before any surface loaded the quota store would print every
		// account with an empty usage column.
		await loadQuotaStoreFor(session.toolType);
		const accounts: AccountCommandAccount[] = buildSwitchableAccounts({
			toolType: session.toolType,
			identities: context.identities,
			quotaByAccountKey: quotaWindowsByAccountKey(session.toolType, {
				claude: useClaudeUsageStore.getState().snapshots,
				codex: useCodexUsageStore.getState().snapshots,
			}),
			currentAccountKey: context.currentAccountKey,
			now: Date.now(),
		}).map((account) => ({
			accountKey: account.accountKey,
			label: account.label,
			email: account.email,
			signedIn: account.signedIn,
			isCurrent: account.isCurrent,
			usage: account.windows.map((w) => `${w.label} ${Math.round(w.percent)}%`).join(' · '),
		}));
		return { success: true, accounts };
	}

	const result = await switchAgentAccount(session.id, request.targetAccountKey ?? '');
	if (!result.ok) return { success: false, error: result.error };
	return {
		success: true,
		unchanged: result.unchanged,
		missingConversations: result.missingConversations,
	};
}

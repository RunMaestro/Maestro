/**
 * Deleting a message the person sent, with the reply that followed it, from an AI tab: the one
 * delete the message's Delete button, `maestro-cli tab delete-message`, and a Federation client of
 * this desktop all run.
 *
 * The turn leaves the agent's provider session first, so the agent forgets it, and only then the
 * tab. A hosted agent's provider session and tab live on its host, so the host does both (the
 * `delete-message` peer action) and every client of that host drops the entries. Here the removed
 * ids are also written on the tab (`deletedEntryIds`): this desktop's own Federation clients read
 * them, and on a hosted tab they hide the entries until the host's record names them.
 */

import { SHELL_DELETE_REFUSAL } from '../../shared/chatShellCommands';
import { resolveTurnProvider } from '../../shared/maestro-lib/agents/providerSwap';
import {
	messageDeletionSpan,
	withDeletedEntryIds,
	type MessageDeleteRequest,
	type MessageDeleteResult,
} from '../../shared/messageDeletion';
import { resolveSessionProjectPath } from '../components/AgentSessionsBrowser/utils/sessionProjectPath';
import { deleteShellCommandLog } from '../hooks/tabs/internal/deleteShellCommandLog';
import {
	getSessionAiTab,
	mapSessionTab,
	selectSessionById,
	updateSessionWith,
	useSessionStore,
} from '../stores/sessionStore';
import type { AITab, Session } from '../types';
import { logger } from '../utils/logger';
import { forgetHandoffRows } from './handoffRows';
import { hostedTargetOf, isHostTab } from './hostedTurns';
import { actOnMirroredAgentQuietly, callMirroredAgentAction } from './peerMirror';
import { ensureTabTranscript, TRANSCRIPT_NOT_LOADED } from './parkedTranscripts';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { isShellCommandRunning } from './shellCommand';
import { announceTranscriptChanged } from './transcriptAnnounce';

/** What a delete did: the ids that left the tab, or why nothing did, in words to show. */
export type TabMessageDeleteOutcome =
	| { ok: true; removedIds: string[] }
	/** `color`: red when the delete failed, yellow when it is not offered (Grok history). */
	| { ok: false; title: string; message: string; color: 'red' | 'yellow' };

const NOT_DELETED = 'Message was not deleted';

/** Whether a tab holds Grok history: a rendered id is not a native prompt index there. */
function holdsGrokHistory(session: Session, tab: AITab): boolean {
	// Logs keep no per-row provider, so mixed history is refused too, even after a newer turn on
	// another provider.
	return (
		session.toolType === 'grok' ||
		resolveTurnProvider(tab, session) === 'grok' ||
		!!tab.providerSessions?.grok
	);
}

/**
 * Take the turn out of the tab's provider session on the machine the agent runs on (here, or its
 * SSH remote). Null when it left, or the provider says it never recorded it; else why not.
 */
async function removeFromProviderSession(
	session: Session,
	tab: AITab,
	messageId: string,
	text: string
): Promise<string | null> {
	// `agentSessionId` always belongs to `session.toolType`; parked providers live in
	// `providerSessions`.
	const agentSessionId = tab.agentSessionId;
	if (!agentSessionId) return null;
	try {
		// A remote agent's transcript lives on its SSH remote, under the remote working directory
		// rather than the local cwd. Passing the agent's id lets main resolve its own account dir.
		const { projectPathForSessions, sshRemoteId } = resolveSessionProjectPath(session);
		const result = await window.maestro.agentSessions.deleteMessagePair(
			session.toolType,
			sshRemoteId ? (projectPathForSessions ?? session.cwd) : session.cwd,
			agentSessionId,
			messageId,
			text,
			sshRemoteId,
			session.id
		);
		return result.success ? null : result.error || 'The provider refused deletion.';
	} catch (error) {
		logger.error('[deleteTabMessage] Provider deletion failed', undefined, error);
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * Drop `ids` from the tab and name them on it, and drop the message (`text`, when this machine
 * drew it) from up-arrow recall.
 */
function removeFromTab(
	sessionId: string,
	tabId: string,
	ids: readonly string[],
	text: string | undefined
) {
	const gone = new Set(ids);
	const commandText = text?.trim();
	// By id against the CURRENT tab: output may have streamed in while the delete was awaited, and
	// a snapshot would drop it.
	updateSessionWith(sessionId, (s) => ({
		...s,
		aiCommandHistory: commandText
			? (s.aiCommandHistory || []).filter((cmd) => cmd !== commandText)
			: s.aiCommandHistory,
		aiTabs: mapSessionTab(s.aiTabs, tabId, (tab) => ({
			...tab,
			logs: tab.logs.filter((entry) => !gone.has(entry.id)),
			deletedEntryIds: withDeletedEntryIds(tab.deletedEntryIds, ids),
		})),
	}));
}

/**
 * Delete the message `messageId` in the AI tab `tabId`, with its reply. A command-mode card is
 * self-contained (the agent never saw the command or its output), so it goes alone and never
 * reaches the provider. Answers rather than throws for every expected refusal.
 */
export async function deleteTabMessage(
	sessionId: string,
	tabId: string,
	messageId: string
): Promise<TabMessageDeleteOutcome> {
	if (!(await ensureTabTranscript(sessionId, tabId)) && getSessionAiTab(sessionId, tabId)) {
		return { ok: false, title: NOT_DELETED, color: 'red', message: TRANSCRIPT_NOT_LOADED };
	}
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session)
		return { ok: false, title: NOT_DELETED, color: 'red', message: `No agent ${sessionId}.` };
	const tab = session.aiTabs.find((candidate) => candidate.id === tabId);
	if (!tab) return { ok: false, title: NOT_DELETED, color: 'red', message: `No tab ${tabId}.` };
	const logs = tab.logs ?? [];
	const index = logs.findIndex((log) => log.id === messageId);
	const log = index === -1 ? undefined : logs[index];
	const host = hostedTargetOf(session);
	// A hosted tab's logs here hold only what this machine drew (none for a tab it has not shown):
	// the host holds the record, so it decides whether the message exists.
	const hostTarget = host && isHostTab(host, tabId) ? host : null;
	if (!log && !hostTarget) {
		return {
			ok: false,
			title: NOT_DELETED,
			color: 'red',
			message: `No message ${messageId} in this tab.`,
		};
	}

	const span = log
		? log.shellCommand
			? { from: index, to: index + 1 }
			: messageDeletionSpan(logs, index)
		: null;
	// Its output would go on into a card that is gone, with nothing left to stop it. On a hosted tab
	// the host says so, for the commands it runs.
	const spanEntries = span ? logs.slice(span.from, span.to) : [];
	if (!hostTarget && spanEntries.some((entry) => isShellCommandRunning(entry.id))) {
		return { ok: false, title: NOT_DELETED, color: 'yellow', message: SHELL_DELETE_REFUSAL };
	}

	if (log?.shellCommand) {
		if (hostTarget) {
			const answer = await callMirroredAgentAction(hostTarget.tabPeer, hostTarget.agentId, {
				kind: 'delete-message',
				tabId,
				messageId,
			});
			// Not on the host: a card from before its commands ran there. It goes from here alone.
			if (!answer || (!answer.ok && answer.code !== 'not-found')) {
				return {
					ok: false,
					title: 'Command was not deleted',
					color: 'red',
					message: answer ? answer.error : 'Federation is not available in this window.',
				};
			}
		}
		useSessionStore.getState().setSessions((prev: Session[]) =>
			deleteShellCommandLog(prev, {
				sessionId,
				tabId,
				logId: messageId,
				command: log.shellCommand!.command,
			})
		);
		if (!hostTarget) announceTranscriptChanged({ sessionId, tabId });
		return { ok: true, removedIds: [messageId] };
	}

	if (log && log.source !== 'user') {
		return {
			ok: false,
			title: NOT_DELETED,
			color: 'red',
			message: 'Only a message you sent can be deleted, with the reply that followed it.',
		};
	}

	if (holdsGrokHistory(session, tab)) {
		return {
			ok: false,
			title: 'Grok history deletion unavailable',
			color: 'yellow',
			message:
				'Maestro cannot safely delete or edit Grok native history. This conversation is unchanged. Manage the session in Grok CLI using the same account and host, then refresh History.',
		};
	}

	const spanIds = spanEntries.map((entry) => entry.id);

	if (hostTarget) {
		// The host owns the provider session and the tab: it deletes for every client. What this
		// machine drew in the span goes too (a row only this machine holds).
		const answer = await actOnMirroredAgentQuietly(hostTarget.tabPeer, hostTarget.agentId, {
			kind: 'delete-message',
			tabId,
			messageId,
		});
		if ('error' in answer) {
			return {
				ok: false,
				title: NOT_DELETED,
				color: 'red',
				message: `It remains in the agent's context. ${answer.error}`,
			};
		}
		const hostIds = answer.result.kind === 'delete-message' ? answer.result.removedIds : [];
		const removedIds = [...new Set([...hostIds, ...spanIds])];
		removeFromTab(sessionId, tabId, removedIds, log?.text);
		return { ok: true, removedIds };
	}
	if (!log)
		return { ok: false, title: NOT_DELETED, color: 'red', message: `No message ${messageId}.` };

	const refused = await removeFromProviderSession(session, tab, messageId, log.text);
	if (refused) {
		return {
			ok: false,
			title: NOT_DELETED,
			color: 'red',
			message: `It remains in the agent's context. ${refused}`,
		};
	}
	removeFromTab(sessionId, tabId, spanIds, log.text);
	forgetHandoffRows(tab, spanEntries);
	// The tab record names the removed ids either way: a client that misses this drops them later.
	announceTranscriptChanged({ sessionId, tabId });
	return { ok: true, removedIds: spanIds };
}

/**
 * Answer one `delete_message` (`maestro-cli tab delete-message`, a Federation client's Delete).
 * The store is flushed before the answer, so the agent record a client reads next names the ids.
 */
export async function runRemoteDeleteMessage(
	request: MessageDeleteRequest
): Promise<MessageDeleteResult> {
	const outcome = await deleteTabMessage(request.sessionId, request.tabId, request.messageId);
	if (!outcome.ok) return { success: false, error: `${outcome.title}. ${outcome.message}` };
	try {
		await flushSessionPersistenceNow();
	} catch (error) {
		// Deleted either way; the record reaches clients with the next save.
		logger.warn('[runRemoteDeleteMessage] could not flush the tab before answering', undefined, {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return { success: true, removedIds: outcome.removedIds };
}

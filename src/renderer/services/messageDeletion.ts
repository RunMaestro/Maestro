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
import { userTurnSpan } from '../../shared/maestro-lib/agents/rules';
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
import type { AITab, LogEntry, Session, ToolType } from '../types';
import { logger } from '../utils/logger';
import {
	projectTabProvider,
	resolveTabNativeProvider,
	updateProviderSlot,
} from '../utils/providerTabSessions';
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

/** What a provider session's edit did: why it was refused, or the provider whose session it emptied. */
interface ProviderRemoval {
	refused?: string;
	emptied?: ToolType;
}

/**
 * Take the turn out of the tab's provider session on the machine the agent runs on (here, or its
 * SSH remote). A provider that never recorded the turn has nothing to refuse.
 */
async function removeFromProviderSession(
	session: Session,
	tab: AITab,
	log: LogEntry,
	options: DeleteTabMessageOptions
): Promise<ProviderRemoval> {
	const messageId = options.providerMessageId ?? log.id;
	const text = log.text;
	// The provider that ran this turn (a tab may have switched since), and its session for this
	// tab. The message leaves the tab only once it has left the agent's context too, or the
	// provider confirms it never recorded it (a turn that failed before the provider wrote
	// anything).
	const provider = log.turnProvider ?? resolveTabNativeProvider(tab, session);
	const projected = projectTabProvider(session, tab, provider);
	const agentSessionId = projected.tab?.agentSessionId;
	if (!agentSessionId) return {};
	try {
		// A remote agent's transcript lives on its SSH remote, under the remote working directory
		// rather than the local cwd. Passing the agent's id lets main resolve its own account dir.
		const { projectPathForSessions, sshRemoteId } = resolveSessionProjectPath(projected.agent);
		const result = await window.maestro.agentSessions.deleteMessagePair(
			provider,
			sshRemoteId ? (projectPathForSessions ?? session.cwd) : session.cwd,
			agentSessionId,
			messageId,
			text,
			sshRemoteId,
			session.id,
			...(options.newest ? [{ newest: true }] : [])
		);
		if (!result.success) return { refused: result.error || 'The provider refused deletion.' };
		return result.emptied ? { emptied: provider } : {};
	} catch (error) {
		logger.error('[deleteTabMessage] Provider deletion failed', undefined, error);
		return { refused: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Drop `ids` from the tab and name them on it, and drop the message from up-arrow recall
 * (`recallText`; undefined keeps it, as when the message is resent or this machine never drew it).
 * `emptied` names the provider whose session has no message left: the tab lets go of it, because a
 * provider cannot resume a conversation with nothing in it.
 */
function removeFromTab(
	sessionId: string,
	tabId: string,
	ids: readonly string[],
	recallText: string | undefined,
	emptied?: ToolType
) {
	const gone = new Set(ids);
	const commandText = recallText?.trim();
	// By id against the CURRENT tab: output may have streamed in while the delete was awaited, and
	// a snapshot would drop it.
	updateSessionWith(sessionId, (s) => ({
		...s,
		aiCommandHistory: commandText
			? (s.aiCommandHistory || []).filter((cmd) => cmd !== commandText)
			: s.aiCommandHistory,
		aiTabs: mapSessionTab(s.aiTabs, tabId, (tab) => ({
			...(emptied ? updateProviderSlot(tab, s, emptied, { agentSessionId: null }) : tab),
			logs: tab.logs.filter((entry) => !gone.has(entry.id)),
			deletedEntryIds: withDeletedEntryIds(tab.deletedEntryIds, ids),
		})),
	}));
}

export interface DeleteTabMessageOptions {
	/** The message's id in the provider's own session, when the caller knows it. */
	providerMessageId?: string;
	/**
	 * The message is the newest one in the provider's session. That finds a message whose sent text
	 * is more than the text on screen (agent context was wrapped around it).
	 */
	newest?: boolean;
	/** Take the messages steered into its turn too. The provider's session loses them either way. */
	wholeTurn?: boolean;
	/** Keep the text in up-arrow recall: the message is about to be sent again. */
	keepRecall?: boolean;
	/** Its turn ran in a provider session of its own, so the tab's session holds none of it. */
	detached?: boolean;
}

/**
 * Delete the message `messageId` in the AI tab `tabId`, with its reply. A command-mode card is
 * self-contained (the agent never saw the command or its output), so it goes alone and never
 * reaches the provider. Answers rather than throws for every expected refusal.
 */
export async function deleteTabMessage(
	sessionId: string,
	tabId: string,
	messageId: string,
	options: DeleteTabMessageOptions = {}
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
			: {
					from: index,
					to:
						(options.wholeTurn && userTurnSpan(logs, index)?.to) ||
						messageDeletionSpan(logs, index).to,
				}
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
		removeFromTab(sessionId, tabId, removedIds, options.keepRecall ? undefined : log?.text);
		return { ok: true, removedIds };
	}
	if (!log)
		return { ok: false, title: NOT_DELETED, color: 'red', message: `No message ${messageId}.` };

	const { refused, emptied }: ProviderRemoval = options.detached
		? {}
		: await removeFromProviderSession(session, tab, log, options);
	if (refused) {
		return {
			ok: false,
			title: NOT_DELETED,
			color: 'red',
			message: `It remains in the agent's context. ${refused}`,
		};
	}
	removeFromTab(sessionId, tabId, spanIds, options.keepRecall ? undefined : log.text, emptied);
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

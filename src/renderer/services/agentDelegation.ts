/**
 * agentDelegation - mark an agent's own hand-offs in its transcript.
 *
 * When an agent runs `maestro-cli dispatch` or `maestro-cli ask` from its shell,
 * the conversation that did it gets a pill naming the agent the work or question
 * went to - the same fact a typed `@mention` shows through its reply's
 * attribution header. How the caller and its tab are identified in the first
 * place is described in `src/shared/agentDelegation.ts`.
 *
 * The entry is a self-contained card (`isSelfContainedCard`), so streamed agent
 * output that arrives after it starts a new entry instead of being appended to
 * the pill. It raises no unread and moves no focus: it records what the agent
 * did, it does not ask for attention.
 *
 * No provider transcript holds the pill, so it is also stored under the
 * conversation's provider session (`handoffRows`). That copy is what a tab
 * reopened from History or Search shows.
 */

import { getSessionById, updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { generateId } from '../utils/ids';
import { findChatTab, updateChatTabs } from '../utils/tabHelpers';
import { truncateText } from '../../shared/formatters';
import type { AgentDelegationNotice } from '../../shared/agentDelegation';
import type { AITab, LogEntry, Session } from '../types';
import { resolveTabProvider, resolveTurnProvider } from '../utils/providerTabSessions';
import { persistHandoffRows } from './handoffRows';

type DelegationRecord = NonNullable<LogEntry['delegation']>;

/** Where a recorded pill lives, so an `ask` can settle it when the answer lands. */
export interface DelegationEntryRef {
	sessionId: string;
	tabId: string;
	entryId: string;
}

/** How a pending `ask` ended. */
export interface DelegationOutcome {
	status: 'done' | 'error' | 'canceled';
	error?: string;
	/** The consult tab that holds the exchange, learned only once it completes. */
	toTabId?: string;
	toToolType?: Session['toolType'];
}

/** One line is enough; the full prompt is already in the tool card that ran the command. */
const DELEGATION_SUBJECT_MAX_CHARS = 120;

/**
 * The tab whose turn ran the command, or nothing when that is not known.
 *
 * Only the tab the spawn stamped counts. One closed mid-turn still counts while
 * its turn runs, because a reopen shows what the turn wrote (`findChatTab`).
 * After that the pill has nowhere true to go.
 * Without a stamp (a Cue run, which has no tab, or an explicit `ask --from`
 * typed outside any turn) the caller's tab is unknowable, and guessing is worse
 * than no pill: a Cue run's consult once landed in whatever tab the user had
 * open, claiming a conversation about something else had delegated.
 *
 * The stamped tab must also be mid-turn. The stamp is an environment variable,
 * so every process the turn starts inherits it, including one that outlives the
 * turn: a daemon the agent launched (`vped live on`) kept dispatching hours
 * later, and each hand-off landed in the idle tab that had started it as
 * "Delegated to <itself>". A turn's shell ends with the turn, so a command
 * arriving while the stamped tab is idle came from such a leftover process,
 * not from the conversation.
 */
export function resolveDelegationSourceTab(
	session: Session,
	fromTabId?: string
): AITab | undefined {
	if (!fromTabId) return undefined;
	const tab = findChatTab(session, fromTabId);
	return tab?.state === 'busy' ? tab : undefined;
}

/** Pure: the transcript entry for one hand-off. Exported for unit testing. */
export function buildDelegationLogEntry(
	notice: AgentDelegationNotice,
	target: Pick<Session, 'id' | 'name' | 'toolType'> &
		Partial<Pick<Session, 'aiTabs' | 'activeTabId'>>,
	status?: DelegationRecord['status']
): LogEntry {
	const subject = truncateText(
		notice.prompt.replace(/\s+/g, ' ').trim(),
		DELEGATION_SUBJECT_MAX_CHARS
	);
	const targetTabId =
		notice.targetTabId ??
		(notice.kind === 'dispatch' && !notice.newTab ? target.activeTabId : undefined);
	const targetTab = target.aiTabs?.find((tab) => tab.id === targetTabId);
	const delegation: DelegationRecord = {
		kind: notice.kind,
		toSessionId: target.id,
		...(notice.targetTabId ? { toTabId: notice.targetTabId } : {}),
		toAgentName: target.name,
		toToolType:
			notice.targetProvider ??
			(targetTab?.state === 'busy' && !notice.queued
				? resolveTurnProvider(targetTab, target)
				: resolveTabProvider(targetTab, target)),
		subject,
		...(notice.newTab ? { newTab: true } : {}),
		...(notice.queued ? { queued: true } : {}),
		...(notice.reportsBack ? { reportsBack: true } : {}),
		...(status ? { status } : {}),
	};
	const verb = notice.kind === 'ask' ? 'Asked' : 'Delegated to';
	return {
		id: generateId(),
		timestamp: Date.now(),
		source: 'system',
		// Plain-text fallback, and what cross-tab search matches on.
		text: subject ? `${verb} ${target.name}: ${subject}` : `${verb} ${target.name}`,
		delegation,
	};
}

/**
 * Append a hand-off pill to the caller's transcript. Pass `pending` for an `ask`
 * that is still waiting on its answer. Returns where the pill landed, or null
 * when the caller, its tab, or the target no longer exists.
 */
export function recordAgentDelegation(
	notice: AgentDelegationNotice,
	options: { pending?: boolean } = {}
): DelegationEntryRef | null {
	const { sessions } = useSessionStore.getState();
	const caller = sessions.find((s) => s.id === notice.fromSessionId);
	const target = sessions.find((s) => s.id === notice.targetSessionId);
	if (!caller || !target) return null;
	const tab = resolveDelegationSourceTab(caller, notice.fromTabId);
	if (!tab) return null;

	const entry = buildDelegationLogEntry(notice, target, options.pending ? 'pending' : undefined);
	updateSessionWith(caller.id, (s) =>
		updateChatTabs(s, new Set([tab.id]), (t) => ({ ...t, logs: [...t.logs, entry] }))
	);
	persistHandoffRows(tab, [entry]);
	return { sessionId: caller.id, tabId: tab.id, entryId: entry.id };
}

/** Settle a pending `ask` pill once its consult ends. No-op if the tab or entry is gone. */
export function settleAgentDelegation(ref: DelegationEntryRef, outcome: DelegationOutcome): void {
	const session = getSessionById(ref.sessionId);
	const tab = session && findChatTab(session, ref.tabId);
	const entry = tab?.logs.find((log) => log.id === ref.entryId);
	if (!tab || !entry?.delegation) return;
	const settled: LogEntry = {
		...entry,
		delegation: {
			...entry.delegation,
			status: outcome.status,
			...(outcome.error ? { error: outcome.error } : {}),
			...(outcome.toTabId ? { toTabId: outcome.toTabId } : {}),
			...(outcome.toToolType ? { toToolType: outcome.toToolType } : {}),
		},
	};
	updateSessionWith(ref.sessionId, (s) =>
		updateChatTabs(s, new Set([ref.tabId]), (t) => ({
			...t,
			logs: t.logs.map((log) => (log.id === ref.entryId ? settled : log)),
		}))
	);
	persistHandoffRows(tab, [settled]);
}

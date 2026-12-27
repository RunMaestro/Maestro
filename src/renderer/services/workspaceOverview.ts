/**
 * Every agent and tab with the state it is in, read from the stores as the
 * window has them now. Answers `maestro-cli nav overview` and the voice
 * Conductor's questions about Maestro ("how many unread tabs do I have").
 *
 * A tab is counted by the rules its own surface uses: the chips the tab strip
 * draws (`tabStripVisibility()`), the drafts Draft Messages lists
 * (`collectDraftMessages()`), and the Auto Runs that show the AUTO badge.
 */

import { agentGroupLookup } from '../../shared/groupHierarchy';
import type { OverviewAgent, OverviewTab, WorkspaceOverview } from '../../shared/workspaceOverview';
import {
	STRIP_TAB_FIELDS,
	tabStripSlotKeys,
	tabStripVisibility,
	type StripTabType,
} from '../../shared/tabStripMembership';
import { snoozedEntryLabel } from '../../shared/snooze';
import { getLiveSessionsSnapshot } from '../hooks/session/useLiveSessions';
import { selectActiveBatchSessionIds, useBatchStore } from '../stores/batchStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { useSessionStore } from '../stores/sessionStore';
import type { Session } from '../types';
import { resolveTabRefTitle } from '../utils/panelLayout';
import { collectDraftMessages } from './draftMessages';

const TAB_KINDS = Object.keys(STRIP_TAB_FIELDS) as StripTabType[];

const AGENT_STATES: Partial<Record<Session['state'], OverviewAgent['state']>> = {
	busy: 'working',
	connecting: 'connecting',
	error: 'error',
};

function readTabs(session: Session, draftTabIds: ReadonlySet<string>): OverviewTab[] {
	const slots = tabStripSlotKeys(session);
	return TAB_KINDS.flatMap((kind) =>
		(session[STRIP_TAB_FIELDS[kind]] ?? [])
			.filter((tab) => tabStripVisibility(kind, tab, slots) === 'visible')
			.map((tab): OverviewTab => {
				const chat =
					kind === 'ai' ? session.aiTabs.find((entry) => entry.id === tab.id) : undefined;
				return {
					id: tab.id,
					kind,
					name: chat ? chat.name : resolveTabRefTitle(session, { type: kind, id: tab.id }),
					...(chat?.hasUnread ? { unread: true } : {}),
					...(chat?.starred ? { starred: true } : {}),
					...(chat?.state === 'busy' ? { working: true } : {}),
					...(draftTabIds.has(tab.id) ? { draft: true } : {}),
				};
			})
	);
}

export function readWorkspaceOverview(): WorkspaceOverview {
	const { activeSessionId, groups } = useSessionStore.getState();
	const sessions = getLiveSessionsSnapshot();
	const autoRunning = new Set(selectActiveBatchSessionIds(useBatchStore.getState()));
	const draftTabIds = new Set(collectDraftMessages(sessions).map((draft) => draft.tabId));
	const groupOf = agentGroupLookup(groups);
	const worktrees = new Map<string, number>();
	for (const { parentSessionId } of sessions) {
		if (parentSessionId) worktrees.set(parentSessionId, (worktrees.get(parentSessionId) ?? 0) + 1);
	}
	return {
		activeAgentId: activeSessionId || null,
		agents: sessions.map((session) => {
			const { groupName, groupHidden } = groupOf(session.groupId);
			const owned = worktrees.get(session.id);
			return {
				id: session.id,
				name: session.name,
				state: AGENT_STATES[session.state] ?? 'idle',
				...(session.bookmarked ? { bookmarked: true } : {}),
				...(autoRunning.has(session.id) ? { autoRun: true } : {}),
				...(owned ? { worktrees: owned } : {}),
				...(groupName ? { group: groupName } : {}),
				...(groupHidden ? { parked: true } : {}),
				queued: session.executionQueue?.length ?? 0,
				tabs: readTabs(session, draftTabIds),
				snoozed: (session.snoozedTabs ?? []).map((entry) => ({
					id: entry.id,
					name: snoozedEntryLabel(entry),
				})),
			};
		}),
		groups: groups.map((group) => group.name),
		groupChats: useGroupChatStore.getState().groupChats.map((chat) => chat.name),
	};
}

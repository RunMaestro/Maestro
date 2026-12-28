/**
 * The renderer's one way to a tab's subagents. The Right Bar tab, the badges, the
 * shortcut and `maestro-cli subagents` all build the tree here, from the tab's log
 * and what the provider's files last said.
 */

import type { AITab, LogEntry, Session } from '../types';
import { ipcErrorMessage } from '../../shared/serializeError';
import { hostedPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import { agentSubagentLineage } from '../../shared/maestro-lib/providers/capabilities';
import {
	buildSubagentTree,
	hasOpenBackgroundSubagent,
	type SubagentTreeOptions,
} from '../../shared/subagents/subagentTree';
import type { SubagentDetail, SubagentRecord, SubagentTree } from '../../shared/subagents/types';
import { resolveSessionProjectPath } from '../components/AgentSessionsBrowser/utils/sessionProjectPath';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { selectActiveSession, selectSessionById, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSubagentStore, type SubagentRead } from '../stores/subagentStore';
import { useUIStore } from '../stores/uiStore';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { getActiveTab } from '../utils/tabHelpers';

/** How often a working tab's files are read again, on this machine and over SSH. */
const LOCAL_READ_INTERVAL_MS = 3_000;
const SSH_READ_INTERVAL_MS = 15_000;
/** How long after its last line a subagent without an end may still write one. */
const LATE_FINISH_MS = 60_000;

const NO_SUBAGENTS: SubagentTree = { roots: [], nodes: [], runningCount: 0 };
const NO_RECORDS: SubagentRecord[] = [];

export const subagentsEnabled = (): boolean =>
	useSettingsStore.getState().encoreFeatures.subagents === true;

/** Whether the agent's turns run on another machine's host, which keeps its transcripts. */
export function isHostedAgent(session: Session): boolean {
	return (
		hostedPointer(session, () => useSettingsStore.getState().federationHostedAgents === true) !==
		undefined
	);
}

/** Whether this tab's subagents can be read from the provider's files from here. */
export function readsSubagentFiles(session: Session, tab: AITab): boolean {
	return (
		agentSubagentLineage(session.toolType) === 'transcript' &&
		!!tab.agentSessionId &&
		!!resolveSessionProjectPath(session).projectPathForSessions &&
		!isHostedAgent(session)
	);
}

/** The last read of a tab's files, if it is for the conversation the tab is in now. */
export function currentRead(
	tab: AITab,
	reads: Record<string, SubagentRead>
): SubagentRead | undefined {
	const read = reads[tab.id];
	return read && read.providerSessionId === tab.agentSessionId ? read : undefined;
}

/** A transcript is replaced on every change, so its identity stands for its content. */
const treeCache = new WeakMap<LogEntry[], Required<SubagentTreeOptions> & { tree: SubagentTree }>();

/** The subagents of one tab's current conversation. */
export function tabSubagentTree(
	session: Session,
	tab: AITab,
	reads = useSubagentStore.getState().reads
): SubagentTree {
	if (!agentSubagentLineage(session.toolType)) return NO_SUBAGENTS;
	const turnActive = tab.state === 'busy';
	// A tab that lost its provider session starts over: its subagents went with it.
	if (!tab.agentSessionId && !turnActive && !isHostedAgent(session)) return NO_SUBAGENTS;

	const records = currentRead(tab, reads)?.records ?? NO_RECORDS;
	const cached = treeCache.get(tab.logs);
	if (cached && cached.turnActive === turnActive && cached.records === records) return cached.tree;
	const tree = buildSubagentTree(tab.logs, { turnActive, records });
	treeCache.set(tab.logs, { turnActive, records, tree });
	return tree;
}

/** Subagents running now in the agent's tabs, or in one of them. Idle tabs cost nothing. */
export function runningSubagentCount(
	session: Session | undefined,
	reads: Record<string, SubagentRead>,
	tabId?: string
): number {
	let count = 0;
	for (const tab of session?.aiTabs ?? []) {
		if (tab.state !== 'busy' || (tabId && tab.id !== tabId)) continue;
		count += tabSubagentTree(session!, tab, reads).runningCount;
	}
	return count;
}

/** The active AI tab and its agent. */
export function activeSubagentTab(): { session: Session; tab: AITab } | undefined {
	const session = selectActiveSession(useSessionStore.getState());
	const tab = session ? getActiveTab(session) : undefined;
	return session && tab ? { session, tab } : undefined;
}

const readsInFlight = new Map<string, Promise<void>>();

/** Reads a tab's subagent files again. A failed read keeps the last records and says why. */
export function refreshSubagentRecords(agentId: string, tabId: string): Promise<void> {
	const running = readsInFlight.get(tabId);
	if (running) return running;

	const session = selectSessionById(agentId)(useSessionStore.getState());
	const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
	if (!session || !tab || !readsSubagentFiles(session, tab)) return Promise.resolve();

	const providerSessionId = tab.agentSessionId!;
	const wasIdle = tab.state !== 'busy';
	const read = (async () => {
		const previous = currentRead(tab, useSubagentStore.getState().reads)?.records ?? NO_RECORDS;
		let records = previous;
		let error: string | null = null;
		try {
			records = await window.maestro.agentSessions.listSubagents(
				session.toolType,
				resolveSessionProjectPath(session).projectPathForSessions!,
				providerSessionId,
				session.id
			);
			// The same answer keeps its identity, so nothing that shows it draws again.
			if (JSON.stringify(records) === JSON.stringify(previous)) records = previous;
		} catch (cause) {
			error = ipcErrorMessage(cause, 'The subagent transcripts could not be read');
		}
		const readAt = Date.now();
		useSubagentStore.getState().setRead(tabId, {
			providerSessionId,
			records,
			error,
			readAt,
			settled:
				wasIdle &&
				!error &&
				!records.some(
					(record) => !record.ended && readAt - (record.lastActivityAt ?? 0) < LATE_FINISH_MS
				),
		});
	})().finally(() => readsInFlight.delete(tabId));
	readsInFlight.set(tabId, read);
	return read;
}

/** One subagent's own transcript, or null when there is none to read from here. */
export async function readSubagentDetail(
	session: Session,
	tab: AITab,
	toolCallId: string
): Promise<SubagentDetail | null> {
	if (!readsSubagentFiles(session, tab)) return null;
	return window.maestro.agentSessions.readSubagent(
		session.toolType,
		resolveSessionProjectPath(session).projectPathForSessions!,
		tab.agentSessionId!,
		toolCallId,
		session.id
	);
}

/**
 * Whether a tab's files are due to be read again. Only the files say when a
 * background subagent ends and what a nested one starts, so a working tab is read
 * while it has one of the first, or while the user looks at its subagents.
 */
function isReadDue(session: Session, tab: AITab, onScreen: boolean, now: number): boolean {
	const read = currentRead(tab, useSubagentStore.getState().reads);
	const busy = tab.state === 'busy';
	if (!busy && (!read || read.settled || read.error)) return false;
	if (!readsSubagentFiles(session, tab)) return false;
	const interval = getSessionSshRemoteId(session) ? SSH_READ_INTERVAL_MS : LOCAL_READ_INTERVAL_MS;
	if (read && now - read.readAt < interval) return false;
	if (!busy) return true;
	const tree = tabSubagentTree(session, tab);
	return hasOpenBackgroundSubagent(tree) || (onScreen && tree.nodes.length > 0);
}

/** Reads the files of every tab that is due. Called on a timer while the plugin is on. */
export function readDueSubagentTabs(now = Date.now()): void {
	const { sessions } = useSessionStore.getState();
	const { rightPanelOpen, activeRightTab } = useUIStore.getState();
	const shown =
		rightPanelOpen && activeRightTab === 'subagents' ? activeSubagentTab()?.tab.id : undefined;
	const openTabs = new Set<string>();
	for (const session of sessions) {
		for (const tab of session.aiTabs ?? []) {
			openTabs.add(tab.id);
			if (isReadDue(session, tab, tab.id === shown, now)) {
				void refreshSubagentRecords(session.id, tab.id);
			}
		}
	}
	useSubagentStore.getState().keepOnly(openTabs);
}

/**
 * Show the active tab's subagents in the Right Bar, or say that it has none. The
 * shortcut, the menu and the command palette all come here, so none of them ever
 * does nothing.
 */
export function goToSubagents(): boolean {
	if (!subagentsEnabled()) return false;
	const inGroupChat = !!useGroupChatStore.getState().activeGroupChatId;
	const active = inGroupChat ? undefined : activeSubagentTab();
	if (!active || tabSubagentTree(active.session, active.tab).nodes.length === 0) {
		const unreported = active && !agentSubagentLineage(active.session.toolType);
		notifyCenterFlash({
			message: inGroupChat ? 'A group chat has no Subagents tab' : 'This tab has no subagents',
			detail: unreported ? 'This provider does not report its subagents' : undefined,
			color: 'yellow',
		});
		return false;
	}
	const ui = useUIStore.getState();
	ui.setRightPanelOpen(true);
	ui.setActiveRightTab('subagents');
	ui.setActiveFocus('right');
	return true;
}

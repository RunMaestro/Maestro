/** Reactive reads of a tab's subagents. All of them are idle while the plugin is off. */

import { useEffect } from 'react';
import type { AITab, Session } from '../../types';
import type { SubagentTree } from '../../../shared/subagents/types';
import {
	activeSubagentTab,
	currentRead,
	readDueSubagentTabs,
	readsSubagentFiles,
	refreshSubagentRecords,
	runningSubagentCount,
	tabSubagentTree,
} from '../../services/subagents';
import { selectActiveSession, selectSessionById, useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSubagentStore, type SubagentRead } from '../../stores/subagentStore';
import { getActiveTab } from '../../utils/tabHelpers';

const TICK_MS = 1_000;

export const useSubagentsEnabled = (): boolean =>
	useSettingsStore((s) => s.encoreFeatures.subagents === true);

/** Whether the active AI tab has a subagent to show, running or finished. */
export function useActiveTabHasSubagents(): boolean {
	const enabled = useSubagentsEnabled();
	const reads = useSubagentStore((s) => s.reads);
	return useSessionStore((state) => {
		if (!enabled) return false;
		const session = selectActiveSession(state);
		const tab = session ? getActiveTab(session) : undefined;
		return !!session && !!tab && tabSubagentTree(session, tab, reads).nodes.length > 0;
	});
}

/** The active AI tab with its subagents, for the Right Bar tab. */
export function useActiveTabSubagents():
	| { session: Session; tab: AITab; tree: SubagentTree; read: SubagentRead | undefined }
	| undefined {
	const reads = useSubagentStore((s) => s.reads);
	const session = useSessionStore(selectActiveSession);
	const tab = session ? getActiveTab(session) : undefined;
	if (!session || !tab) return undefined;
	return {
		session,
		tab,
		tree: tabSubagentTree(session, tab, reads),
		read: currentRead(tab, reads),
	};
}

/** Subagents running in an agent, or in one of its tabs. */
export function useRunningSubagentCount(sessionId: string, tabId?: string): number {
	const reads = useSubagentStore((s) => s.reads);
	return useSessionStore((state) =>
		runningSubagentCount(selectSessionById(sessionId)(state), reads, tabId)
	);
}

/**
 * Keeps the file reads current. Mounted once, by `SubagentRecordsHost`, and only
 * while the plugin is on.
 */
export function useSubagentRecordsSync(): void {
	// The active tab is read when it comes up and when its turn starts or ends.
	const activeKey = useSessionStore((state) => {
		const session = selectActiveSession(state);
		const tab = session ? getActiveTab(session) : undefined;
		return tab ? `${tab.id}:${tab.agentSessionId}:${tab.state === 'busy'}` : '';
	});
	useEffect(() => {
		const active = activeSubagentTab();
		if (!active || !readsSubagentFiles(active.session, active.tab)) return;
		const { reads, setRead } = useSubagentStore.getState();
		const read = currentRead(active.tab, reads);
		if (read && active.tab.state === 'busy') {
			// Nothing new to read as a turn starts; its end is what the files must tell.
			setRead(active.tab.id, { ...read, settled: false });
			return;
		}
		if (read?.settled) return;
		void refreshSubagentRecords(active.session.id, active.tab.id);
	}, [activeKey]);

	useEffect(() => {
		const timer = setInterval(() => readDueSubagentTabs(), TICK_MS);
		return () => clearInterval(timer);
	}, []);
}

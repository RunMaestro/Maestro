import type { RightPanelTab, Shortcut } from '../../../types';
import type { QuickAction } from '../types';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { FIXED_SHORTCUTS } from '../../../constants/shortcuts';

interface BuildSearchCommandsArgs {
	setQuickActionOpen: (open: boolean) => void;
	setLeftSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	setRightPanelOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	setActiveRightTab: (tab: RightPanelTab) => void;
	setActiveFocus: (focus: 'sidebar' | 'main' | 'right') => void;
	setSessionFilterOpen: (open: boolean) => void;
	setOutputSearchOpen: (open: boolean) => void;
	setFileTreeFilterOpen: (open: boolean) => void;
	setHistorySearchFilterOpen: (open: boolean) => void;
	/** Open Search, every agent's conversations (modal id `recall`). */
	openRecall: () => void;
	recallShortcut?: Shortcut;
}

export function buildSearchCommands({
	setQuickActionOpen,
	setLeftSidebarOpen,
	setRightPanelOpen,
	setActiveRightTab,
	setActiveFocus,
	setSessionFilterOpen,
	setOutputSearchOpen,
	setFileTreeFilterOpen,
	setHistorySearchFilterOpen,
	openRecall,
	recallShortcut,
}: BuildSearchCommandsArgs): QuickAction[] {
	const studio = selectStudioEnabled(useSettingsStore.getState());
	return [
		{
			id: 'searchAgents',
			label: studio ? 'Search: Threads and Agents' : 'Search: Agents',
			subtext: studio ? 'Filter the sidebar by title' : 'Filter agents in the sidebar',
			// The four in-context find bars are all Cmd+F, scoped by whatever has
			// focus. Naming the chord here is how a user learns that; without it the
			// palette reads as the only way in.
			shortcut: FIXED_SHORTCUTS.filterSessions,
			action: () => {
				setQuickActionOpen(false);
				setLeftSidebarOpen(true);
				setActiveFocus('sidebar');
				setTimeout(() => setSessionFilterOpen(true), 50);
			},
		},
		{
			id: 'searchMessages',
			label: 'Search: Messages (This Tab)',
			subtext: 'Search messages in the current conversation',
			shortcut: FIXED_SHORTCUTS.searchOutput,
			action: () => {
				setQuickActionOpen(false);
				setActiveFocus('main');
				setTimeout(() => setOutputSearchOpen(true), 50);
			},
		},
		{
			id: 'recall',
			label: 'Search',
			subtext: studio
				? 'Search every thread and agent, and jump to the message'
				: "Search every agent's conversations and jump to the message",
			shortcut: recallShortcut,
			action: () => {
				setQuickActionOpen(false);
				openRecall();
			},
		},
		{
			id: 'searchFiles',
			label: 'Search: Files',
			subtext: 'Filter files in the file explorer',
			shortcut: FIXED_SHORTCUTS.filterFiles,
			action: () => {
				setQuickActionOpen(false);
				setRightPanelOpen(true);
				setActiveRightTab('files');
				setActiveFocus('right');
				setTimeout(() => setFileTreeFilterOpen(true), 50);
			},
		},
		{
			id: 'searchHistory',
			label: 'Search: History',
			subtext: 'Search in the history panel',
			shortcut: FIXED_SHORTCUTS.filterHistory,
			action: () => {
				setQuickActionOpen(false);
				setRightPanelOpen(true);
				setActiveRightTab('history');
				setActiveFocus('right');
				setTimeout(() => setHistorySearchFilterOpen(true), 50);
			},
		},
	];
}

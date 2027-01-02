import type { Session } from '../../../types';
import type { QuickAction } from '../types';
import { areUnreadFiltersActive, toggleAllUnreadFilters } from '../../../services/unreadFilters';
import { getSessionSshRemoteId } from '../../../utils/sessionHelpers';
import { sessionNoun } from '../../../utils/sessionNoun';
import { getBasename } from '../../../../shared/formatters';
import { openFolderInFileManager } from '../../../services/fileActions';
import { hostShellAvailable } from '../../../services/hostShell';

interface BuildNavigationCommandsArgs {
	activeSession: Session | undefined;
	activeSessionId: string;
	setQuickActionOpen: (open: boolean) => void;
	setLeftSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	setRightPanelOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	addNewSession: () => void;
	/** Studio only: start a thread in the active one's project. */
	onNewThread?: () => void;
	newThreadFolder?: string;
	deleteSession: (id: string) => void;
	openWizard?: () => void;
	getOpenInLabel: (platform: string) => string;
	platform: string;
	// Shared with the Alt+Cmd+Down keyboard shortcut so both invocation paths
	// use the same sidebar-visible ordering and current-session clear semantics.
	onGoToNextUnread?: () => void;
	// Same callback the second press of Opt+Cmd+Up runs, so the palette entry
	// and the chord walk the same ordering.
	onGoToPreviousUnread?: () => void;
	// Shared with the Cmd+Shift+, / Cmd+Shift+. keyboard shortcuts so both paths
	// walk the same session/tab navigation history.
	onNavBack?: () => void;
	onNavForward?: () => void;
	shortcuts: {
		newInstance?: QuickAction['shortcut'];
		openWizard?: QuickAction['shortcut'];
		toggleSidebar?: QuickAction['shortcut'];
		toggleRightPanel?: QuickAction['shortcut'];
		nextUnreadTab?: QuickAction['shortcut'];
		previousUnreadTab?: QuickAction['shortcut'];
		focusActiveTab?: QuickAction['shortcut'];
		toggleUnreadFilters?: QuickAction['shortcut'];
		killInstance?: QuickAction['shortcut'];
		navBack?: QuickAction['shortcut'];
		navForward?: QuickAction['shortcut'];
	};
}

export function buildNavigationCommands({
	activeSession,
	activeSessionId,
	setQuickActionOpen,
	setLeftSidebarOpen,
	setRightPanelOpen,
	addNewSession,
	onNewThread,
	newThreadFolder,
	deleteSession,
	openWizard,
	getOpenInLabel,
	platform,
	onGoToNextUnread,
	onGoToPreviousUnread,
	onNavBack,
	onNavForward,
	shortcuts,
}: BuildNavigationCommandsArgs): QuickAction[] {
	const commands: QuickAction[] = [
		{
			id: 'new',
			label: 'Create New Agent',
			shortcut: shortcuts.newInstance,
			action: addNewSession,
		},
	];

	if (onNewThread) {
		commands.push({
			id: 'newThread',
			label: 'Start Another Thread',
			subtext: newThreadFolder ? `In ${getBasename(newThreadFolder)}` : undefined,
			action: () => {
				setQuickActionOpen(false);
				onNewThread();
			},
		});
	}

	if (openWizard) {
		commands.push({
			id: 'wizard',
			label: 'New Agent Wizard',
			shortcut: shortcuts.openWizard,
			action: () => {
				openWizard();
				setQuickActionOpen(false);
			},
		});
	}

	commands.push(
		{
			id: 'toggleSidebar',
			label: 'Toggle Sidebar',
			shortcut: shortcuts.toggleSidebar,
			action: () => setLeftSidebarOpen((prev) => !prev),
		},
		{
			id: 'toggleRight',
			label: 'Toggle Right Panel',
			shortcut: shortcuts.toggleRightPanel,
			action: () => setRightPanelOpen((prev) => !prev),
		},
		{
			id: 'nextUnreadTab',
			label: 'Next Unread / Draft Tab',
			shortcut: shortcuts.nextUnreadTab,
			action: () => {
				// Delegate to the shared App.tsx callback so this matches the
				// Alt+Cmd+Down keyboard shortcut exactly (uses sortedSessions -
				// the sidebar's visible order - and the same clear semantics).
				onGoToNextUnread?.();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'previousUnreadTab',
			label: 'Previous Unread / Draft Tab',
			// previousUnreadTab ships unbound, so name the chord that actually
			// reaches it today: Focus Active Tab pressed a second time.
			subtext: 'Walk backwards; also the second press of Focus Active Tab',
			shortcut: shortcuts.previousUnreadTab?.keys?.length
				? shortcuts.previousUnreadTab
				: shortcuts.focusActiveTab,
			action: () => {
				onGoToPreviousUnread?.();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'toggleUnreadFilters',
			// The label names the state this entry PUTS you in, not the state you
			// are in, so hitting it twice reads as a switch flipping back and
			// forth rather than a status line that argues with itself.
			label: areUnreadFiltersActive() ? 'Unread Only: Off' : 'Unread Only: On',
			subtext: 'Filter both the agent list and the tab bar to unread',
			shortcut: shortcuts.toggleUnreadFilters,
			action: () => {
				toggleAllUnreadFilters();
				setQuickActionOpen(false);
			},
		}
	);

	if (onNavBack) {
		commands.push({
			id: 'navBack',
			label: 'Navigate Back',
			shortcut: shortcuts.navBack,
			action: () => {
				onNavBack();
				setQuickActionOpen(false);
			},
		});
	}

	if (onNavForward) {
		commands.push({
			id: 'navForward',
			label: 'Navigate Forward',
			shortcut: shortcuts.navForward,
			action: () => {
				onNavForward();
				setQuickActionOpen(false);
			},
		});
	}

	// The same command in every mode on the desktop. A remote working directory has no location
	// on this computer, so the service shows it in the Files panel and says so. A browser has
	// no file manager on the host to open.
	if (activeSession && hostShellAvailable()) {
		commands.push({
			id: 'openWorkingDirectory',
			label: `${getOpenInLabel(platform)}: Working Directory`,
			subtext: activeSession.projectRoot,
			action: () => {
				void openFolderInFileManager(
					{
						path: activeSession.fullPath || activeSession.projectRoot,
						sshRemoteId: getSessionSshRemoteId(activeSession),
					},
					{ sessionId: activeSession.id }
				);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeSession) {
		commands.push({
			id: 'kill',
			label: `Remove ${sessionNoun(activeSession)}: ${activeSession.name}`,
			shortcut: shortcuts.killInstance,
			action: () => deleteSession(activeSessionId),
		});
	}

	return commands;
}

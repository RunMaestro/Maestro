import type React from 'react';
import { getAgentDisplayName, getAgentLoginCommand } from '../../../../shared/agentMetadata';
import { authHostForTab, startManualReauth } from '../../../stores/authOutageStore';
import { useModalStore } from '../../../stores/modalStore';
import { canExportAgent } from '../../../utils/agentBundles';
import { sessionNoun } from '../../../utils/sessionNoun';
import type { Session } from '../../../types';
import { sessionJumpShortcut } from '../../../utils/sessionJumpSlots';
import { getActiveTab, getRunningJumpTab } from '../../../utils/tabHelpers';
import { getSessionActivityTimestamp } from '../../../utils/studioThreads';
import { getBasename } from '../../../../shared/formatters';
import type { QuickAction } from '../types';
import { alphabetizeKey } from '../utils/quickActionSorting';
import { makeAgentJumpAction, type GetSessionWindow } from './agentJumpAction';

/** Words a user types for a login, none of which are in the command's name. */
const REAUTH_KEYWORDS = ['login', 'log in', 'signin', 'sign in', 'refresh session', 'reauth'];

interface BuildSessionCommandsArgs {
	sessions: Session[];
	setActiveSessionId: (id: string) => void;
	revealJumpTarget: (session: Session) => void;
	/** Multi-window: resolves an agent's owning window so cross-window picks focus
	 * that window instead of stealing the agent. Omitted = single-window behavior. */
	getSessionWindow?: GetSessionWindow;
	/** Agent ID -> Opt+Cmd+# digit, for agents in the Left Bar's first ten slots. */
	jumpSlots?: Map<string, string>;
	/** Names threads plainly, with their folder, and orders them by recency. */
	studio?: boolean;
}

interface BuildSessionManagementCommandsArgs {
	activeSession: Session | undefined;
	activeSessionId: string;
	sessions: Session[];
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	setQuickActionOpen: (open: boolean) => void;
	setRenameInstanceModalOpen: (open: boolean) => void;
	setRenameInstanceValue: (value: string) => void;
	onEditAgent?: (session: Session) => void;
	agentSettingsShortcut?: QuickAction['shortcut'];
	toggleBookmarkShortcut?: QuickAction['shortcut'];
	deleteSession: (id: string) => void;
	killShortcut?: QuickAction['shortcut'];
	openClearBookmarksConfirm: (bookmarkedCount: number) => void;
}

export function buildSessionJumpCommands({
	sessions,
	setActiveSessionId,
	revealJumpTarget,
	getSessionWindow,
	jumpSlots,
	studio = false,
}: BuildSessionCommandsArgs): QuickAction[] {
	return sessions.map((session) => {
		let label: string;
		if (studio) {
			label = session.name;
		} else if (session.parentSessionId) {
			const parentSession = sessions.find((p) => p.id === session.parentSessionId);
			const parentName = parentSession?.name || 'Unknown';
			label = `Jump to ${parentName} subagent: ${session.name}`;
		} else {
			label = `Jump to: ${session.name}`;
		}
		const jumpDigit = jumpSlots?.get(session.id);

		return {
			id: `jump-${session.id}`,
			label,
			// Studio's rows carry the palette's own number and no second one.
			shortcut: jumpDigit && !studio ? sessionJumpShortcut(jumpDigit) : undefined,
			action: makeAgentJumpAction({
				session,
				setActiveSessionId,
				revealJumpTarget,
				getSessionWindow,
				tabId: getRunningJumpTab(session)?.id,
			}),
			subtext: studio
				? `${session.parentSessionId ? 'Worktree' : sessionNoun(session)} in ${getBasename(session.cwd)}`
				: session.state.toUpperCase(),
			bookmarked: !!session.bookmarked,
			...(studio ? { recentAt: getSessionActivityTimestamp(session) } : {}),
			agentSortKey: alphabetizeKey(session.name),
		};
	});
}

export function buildSessionManagementCommands({
	activeSession,
	activeSessionId,
	sessions,
	setSessions,
	setQuickActionOpen,
	setRenameInstanceModalOpen,
	setRenameInstanceValue,
	onEditAgent,
	agentSettingsShortcut,
	toggleBookmarkShortcut,
	deleteSession,
	killShortcut,
	openClearBookmarksConfirm,
}: BuildSessionManagementCommandsArgs): QuickAction[] {
	const commands: QuickAction[] = [];

	if (activeSession) {
		commands.push({
			id: 'rename',
			label: `Rename ${sessionNoun(activeSession)}: ${activeSession.name}`,
			action: () => {
				setRenameInstanceValue(activeSession.name);
				setRenameInstanceModalOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeSession && onEditAgent) {
		commands.push({
			id: 'editAgent',
			label: `Edit ${sessionNoun(activeSession)}: ${activeSession.name}`,
			shortcut: agentSettingsShortcut,
			action: () => {
				onEditAgent(activeSession);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeSession) {
		commands.push({
			id: 'toggleBookmark',
			label: activeSession.bookmarked
				? `Unbookmark: ${activeSession.name}`
				: `Bookmark: ${activeSession.name}`,
			shortcut: toggleBookmarkShortcut,
			action: () => {
				setSessions((prev) =>
					prev.map((session) =>
						session.id === activeSessionId
							? { ...session, bookmarked: !session.bookmarked }
							: session
					)
				);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeSession && canExportAgent(activeSession)) {
		commands.push({
			id: 'exportAgent',
			label: `Export ${sessionNoun(activeSession)}: ${activeSession.name}`,
			subtext: 'Save its settings, playbooks and assets to a bundle',
			action: () => {
				setQuickActionOpen(false);
				useModalStore.getState().openModal('agentExport', { sessionId: activeSession.id });
			},
		});
	}

	commands.push({
		id: 'importAgent',
		label: 'Import Agent...',
		subtext: activeSession?.groupId ? "Into the active agent's group" : 'Add agents from a bundle',
		action: () => {
			setQuickActionOpen(false);
			useModalStore.getState().openModal('agentImport', { groupId: activeSession?.groupId });
		},
	});

	if (sessions.some((session) => session.bookmarked)) {
		commands.push({
			id: 'clearAllBookmarks',
			label: 'Clear All Bookmarks',
			action: () => {
				const bookmarkedCount = sessions.filter((session) => session.bookmarked).length;
				setQuickActionOpen(false);
				openClearBookmarksConfirm(bookmarkedCount);
			},
		});
	}

	// Same login flow the expired-credentials prompt runs, reachable before
	// anything breaks: a token the user knows is about to lapse, an account
	// switch, or a provider that started rejecting turns without saying so.
	// Hidden for a provider with no login of its own (the Terminal agent).
	//
	// The first entry signs in the provider the active tab runs on. A tab can be
	// on another provider than its agent, and only then does the agent's default
	// get an entry of its own. Its label sorts after the first one.
	if (activeSession) {
		const pushReauthCommand = (
			command: Pick<QuickAction, 'id' | 'label' | 'subtext'>,
			host: Session,
			tabId?: string
		) => {
			if (!getAgentLoginCommand(host.toolType, host.customPath)) return;
			commands.push({
				...command,
				keywords: REAUTH_KEYWORDS,
				action: () => {
					const { providerKey } = startManualReauth(activeSession.id, tabId);
					setQuickActionOpen(false);
					if (providerKey) {
						useModalStore.getState().openModal('reauth', { providerKey, startLogin: true });
					}
				},
			});
		};

		const activeTabId = getActiveTab(activeSession)?.id;
		const tabHost = authHostForTab(activeSession, activeTabId);
		const tabIsOnDefault = tabHost.toolType === activeSession.toolType;
		pushReauthCommand(
			{
				id: 'reauthenticateProvider',
				label: `Re-authenticate Provider: ${getAgentDisplayName(tabHost.toolType)}`,
				subtext: tabIsOnDefault
					? `Sign in to the provider ${activeSession.name} runs on`
					: 'Sign in to the provider this tab runs on',
			},
			tabHost,
			activeTabId
		);
		if (!tabIsOnDefault) {
			pushReauthCommand(
				{
					id: 'reauthenticateDefaultProvider',
					label: `Re-authenticate the Agent's Default Provider: ${getAgentDisplayName(activeSession.toolType)}`,
					subtext: `Sign in to the default provider for ${activeSession.name}, which this tab does not use`,
				},
				activeSession
			);
		}
	}

	if (activeSession) {
		commands.push({
			id: 'kill',
			label: `Remove ${sessionNoun(activeSession)}: ${activeSession.name}`,
			shortcut: killShortcut,
			action: () => deleteSession(activeSessionId),
		});
	}

	return commands;
}

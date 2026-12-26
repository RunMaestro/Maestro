/**
 * What drawing the threads that need you above the list does to the list they came from: the
 * rows they leave behind keep their section, and the arrow keys reach them where they stand now.
 */

import { useRef, type PropsWithChildren } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionList } from '../../../../renderer/components/SessionList/SessionList';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useKeyboardNavigation } from '../../../../renderer/hooks/keyboard/useKeyboardNavigation';
import { SidebarNavSync } from '../../../../renderer/hooks/session/SidebarNavSync';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useSidebarNavStore } from '../../../../renderer/stores/sidebarNavStore';
import { useStudioThreadsStore } from '../../../../renderer/stores/studioThreadsStore';
import { useUIStore } from '../../../../renderer/stores/uiStore';
import type { Session } from '../../../../renderer/types';
import { projectFolderKey } from '../../../../renderer/utils/studioThreads';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';
import { resetStores } from '../../../helpers/resetStores';

vi.mock('../../../../renderer/contexts/GitStatusContext', () => ({
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));
vi.mock('../../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({ wizardActiveTabs: new Map() }),
}));

const noop = () => {};

function SidebarKeys({ children }: PropsWithChildren) {
	const ui = useUIStore();
	const session = useSessionStore();
	const settings = useSettingsStore();
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const keys = useKeyboardNavigation({
		selectedSidebarIndex: ui.selectedSidebarIndex,
		setSelectedSidebarIndex: ui.setSelectedSidebarIndex,
		sidebarExtraSelection: ui.sidebarExtraSelection,
		setSidebarExtraSelection: ui.setSidebarExtraSelection,
		activeSessionId: session.activeSessionId,
		setActiveSessionId: session.setActiveSessionId,
		activeFocus: ui.activeFocus,
		setActiveFocus: ui.setActiveFocus,
		groups: session.groups,
		setGroups: session.setGroups,
		bookmarksCollapsed: ui.bookmarksCollapsed,
		setBookmarksCollapsed: ui.setBookmarksCollapsed,
		inputRef,
		terminalOutputRef: { current: null },
		starredSectionCollapsed: settings.starredSessionsCollapsed,
		setStarredSectionCollapsed: settings.setStarredSessionsCollapsed,
		groupChats: [],
		handleOpenGroupChat: noop,
		groupChatsExpanded: false,
		setGroupChatsExpanded: noop,
		groupChatSortAlphabetical: false,
		showUnreadAgentsOnly: false,
		ungroupedCollapsed: false,
		setUngroupedCollapsed: noop,
	});
	return (
		<div
			onKeyDown={(event) => {
				if (keys.handleSidebarNavigation(event.nativeEvent)) return;
				keys.handleEnterToActivate(event.nativeEvent);
			}}
		>
			{children}
		</div>
	);
}

function renderBar(sessions: Session[]) {
	useSessionStore.setState({ sessions, groups: [], sessionsLoaded: true, sessionsReadOk: true });
	const { container } = render(
		<LayerStackProvider>
			<SidebarNavSync />
			<SidebarKeys>
				<SessionList
					theme={mockTheme}
					isLiveMode={false}
					webInterfaceUrl={null}
					toggleGlobalLive={async () => {}}
					restartWebServer={async () => null}
					toggleGroup={noop}
					toggleGroupHidden={noop}
					handleDragStart={noop}
					handleDragOver={noop}
					handleDropOnGroup={noop}
					handleDropOnUngrouped={noop}
					finishRenamingGroup={noop}
					finishRenamingSession={noop}
					startRenamingGroup={noop}
					startRenamingSession={noop}
					showConfirmation={noop}
					createNewGroup={noop}
					setGroupParent={noop}
					addNewSession={noop}
					onEditAgent={noop}
					onNewAgentSession={noop}
					onToggleWorktreeExpanded={noop}
				/>
			</SidebarKeys>
		</LayerStackProvider>
	);
	const bar = container.querySelector<HTMLElement>('[data-panel="left"]')!;
	return {
		rows: () =>
			[...bar.querySelectorAll<HTMLElement>('[data-studio-row]')].map((r) => r.dataset.studioRow),
		press: (key: string) => fireEvent.keyDown(bar, { key }),
	};
}

beforeEach(() => {
	resetStores(useSessionStore, useSettingsStore, useSidebarNavStore, useUIStore);
	useStudioThreadsStore.setState({ projectFolders: [], collapsedProjects: {} });
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
	useUIStore.setState({ leftSidebarOpen: true, activeFocus: 'sidebar' });
});
afterEach(() => localStorage.clear());

it('keeps the worktrees of the only agent when that agent is drawn above, and walks to them', () => {
	const { rows, press } = renderBar([
		createMockSession({
			id: 'parent',
			name: 'Billing',
			state: 'waiting_input',
			worktreesExpanded: false,
		}),
		createMockSession({ id: 'branch', name: 'Fix rounding', parentSessionId: 'parent' }),
	]);
	expect(rows()).toEqual(['parent', 'branch']);
	expect(screen.getByText('Agents')).toBeTruthy();
	press('ArrowDown');
	press('Enter');
	expect(useSessionStore.getState().activeSessionId).toBe('branch');
});

it('walks to a waiting row that its folded parent or project hides below', () => {
	const inProject = { sessionKind: 'conversation' as const, projectRoot: '/work/api' };
	const { rows, press } = renderBar([
		createMockSession({ id: 'parent', name: 'Billing', worktreesExpanded: false }),
		createMockSession({
			id: 'branch',
			name: 'Fix rounding',
			parentSessionId: 'parent',
			state: 'waiting_input',
			createdAt: 1,
		}),
		createMockSession({
			id: 'thread',
			name: 'Rotate keys',
			...inProject,
			state: 'waiting_input',
			createdAt: 2,
		}),
		createMockSession({ id: 'other', name: 'Notes', ...inProject, createdAt: 3 }),
	]);
	expect(rows().slice(0, 2)).toEqual(['branch', 'thread']);
	fireEvent.click(screen.getByRole('button', { name: /^api/ }));
	expect(useStudioThreadsStore.getState().collapsedProjects).toEqual({
		[projectFolderKey('/work/api')]: true,
	});

	const { navigationSections, navIndexMap, navSessions } = useSidebarNavStore.getState();
	const first = navigationSections![0].rows[0] as { navKey: string };
	act(() => useUIStore.setState({ selectedSidebarIndex: navIndexMap.get(first.navKey) ?? -1 }));
	expect(navSessions[useUIStore.getState().selectedSidebarIndex]?.id).toBe('branch');
	press('ArrowDown');
	press('Enter');
	expect(useSessionStore.getState().activeSessionId).toBe('thread');
	press('ArrowUp');
	press('Enter');
	expect(useSessionStore.getState().activeSessionId).toBe('branch');
});

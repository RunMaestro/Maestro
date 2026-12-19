import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionList } from '../../../renderer/components/SessionList/SessionList';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { SidebarNavSync } from '../../../renderer/hooks/session/SidebarNavSync';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useSidebarNavStore } from '../../../renderer/stores/sidebarNavStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { createMockAITab, createMockSession } from '../../helpers';
import { mockTheme } from '../../helpers/mockTheme';
import { resetStores } from '../../helpers/resetStores';

vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

vi.mock('../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({ wizardActiveTabs: new Map() }),
}));

const noop = () => {};

afterEach(() => {
	resetStores(useBatchStore, useSessionStore, useSettingsStore, useSidebarNavStore, useUIStore);
});

function renderInboxSidebar() {
	resetStores(useBatchStore, useSessionStore, useSettingsStore, useSidebarNavStore, useUIStore);

	const unreadReady = createMockSession({
		id: 'unread-ready',
		name: 'PR Review Ready',
		state: 'idle',
		aiTabs: [createMockAITab({ id: 'tab-u1', hasUnread: true })],
	});
	const workingSwarmA = createMockSession({
		id: 'working-a',
		name: 'Swarm Worker A',
		state: 'busy',
		aiTabs: [createMockAITab({ id: 'tab-w1', hasUnread: false })],
	});
	const workingSwarmB = createMockSession({
		id: 'working-b',
		name: 'Swarm Worker B',
		state: 'busy',
		aiTabs: [createMockAITab({ id: 'tab-w2', hasUnread: false })],
	});
	const quietIdle = createMockSession({
		id: 'quiet-idle',
		name: 'Idle Backlog',
		state: 'idle',
		aiTabs: [createMockAITab({ id: 'tab-q1', hasUnread: false })],
	});

	useSessionStore.setState({
		sessions: [unreadReady, workingSwarmA, workingSwarmB, quietIdle],
		groups: [],
		activeSessionId: null,
		sessionsLoaded: true,
		sessionsReadOk: true,
	});
	useUIStore.setState({
		leftSidebarOpen: true,
		showUnreadAgentsOnly: true,
		foldWorkingAgents: false,
		workingSectionCollapsed: true,
	});

	render(
		<LayerStackProvider>
			<SidebarNavSync />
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
			/>
		</LayerStackProvider>
	);

	return { unreadReady, workingSwarmA, workingSwarmB, quietIdle };
}

describe('Inbox-Zero Working Fold in SessionList', () => {
	it('folds busy agents into a collapsed Working drawer and promotes them back on completion', () => {
		renderInboxSidebar();

		// Unread filter is on, Fold working starts off: all 3 attention sessions render inline.
		expect(screen.getByText('PR Review Ready')).toBeTruthy();
		expect(screen.getByText('Swarm Worker A')).toBeTruthy();
		expect(screen.getByText('Swarm Worker B')).toBeTruthy();
		expect(screen.queryByText('Idle Backlog')).toBeNull();

		const foldBtn = screen.getByTestId('fold-working-toggle');
		expect(foldBtn.textContent).toContain('Fold working (2)');
		expect(foldBtn.getAttribute('aria-pressed')).toBe('false');

		// Toggle Fold working ON: busy workers disappear into collapsed Working (2) drawer.
		fireEvent.click(foldBtn);
		expect(foldBtn.getAttribute('aria-pressed')).toBe('true');
		expect(screen.getByText('PR Review Ready')).toBeTruthy();
		expect(screen.queryByText('Swarm Worker A')).toBeNull();
		expect(screen.queryByText('Swarm Worker B')).toBeNull();

		const drawer = screen.getByTestId('working-agents-drawer');
		expect(within(drawer).getByText('Working (2)')).toBeTruthy();

		// Expanding the drawer reveals both working agents.
		fireEvent.click(screen.getByTestId('working-agents-toggle'));
		expect(within(drawer).getByText('Swarm Worker A')).toBeTruthy();
		expect(within(drawer).getByText('Swarm Worker B')).toBeTruthy();

		// Collapse drawer again, then mark Swarm Worker A finished with an unread tab.
		fireEvent.click(screen.getByTestId('working-agents-toggle'));
		expect(screen.queryByText('Swarm Worker A')).toBeNull();

		act(() => {
			useSessionStore.setState((prev) => ({
				sessions: prev.sessions.map((s) =>
					s.id === 'working-a'
						? {
								...s,
								state: 'idle',
								aiTabs: [createMockAITab({ id: 'tab-w1', hasUnread: true })],
							}
						: s
				),
			}));
		});

		// Swarm Worker A immediately pops out of Working into Needs You; Working shrinks to (1).
		expect(screen.getByText('Swarm Worker A')).toBeTruthy();
		expect(
			within(screen.getByTestId('working-agents-drawer')).getByText('Working (1)')
		).toBeTruthy();
	});

	it('shows the Inbox clear state when every remaining attention agent is folded into Working', () => {
		renderInboxSidebar();

		act(() => {
			useSessionStore.setState((prev) => ({
				sessions: prev.sessions.map((s) =>
					s.id === 'unread-ready'
						? { ...s, aiTabs: [createMockAITab({ id: 'tab-u1', hasUnread: false })] }
						: s
				),
			}));
		});

		fireEvent.click(screen.getByTestId('fold-working-toggle'));
		const clearBanner = screen.getByTestId('inbox-zero-clear');
		expect(clearBanner.textContent).toContain('Inbox clear');
		expect(clearBanner.textContent).toContain('2 agents working in background');
		expect(
			within(screen.getByTestId('working-agents-drawer')).getByText('Working (2)')
		).toBeTruthy();
	});
});

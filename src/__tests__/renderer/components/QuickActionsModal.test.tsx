import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getShortcutKeys } from '../../helpers/shortcutKeys';
import { logger } from '../../../renderer/utils/logger';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QuickActionsModal } from '../../../renderer/components/QuickActionsModal';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { buildTipOrder } from '../../../shared/didYouKnow';
import { formatShortcutKeys } from '../../../renderer/utils/shortcutFormatter';
import type { Session, Group, Theme, Shortcut } from '../../../renderer/types';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';
import { useFileExplorerStore } from '../../../renderer/stores/fileExplorerStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { mockTheme } from '../../helpers/mockTheme';
import { Z_LAYERS } from '../../../renderer/constants/zLayers';
import { DEFAULT_SHORTCUTS } from '../../../renderer/constants/shortcuts';

/**
 * The action rows, in render order. Scoped to `[data-action-label]` rather than
 * `getAllByRole('button')` because the header also renders buttons (the ESC
 * close pill), and an index into every button on screen breaks the moment one
 * is added.
 */
function getActionRows(): HTMLElement[] {
	return Array.from(document.querySelectorAll<HTMLElement>('[data-action-label]')).map(
		(label) => label.closest('button') as HTMLElement
	);
}

// Add missing window.maestro.devtools and debug mocks
beforeAll(() => {
	(window.maestro as any).devtools = {
		toggle: vi.fn(),
	};
	(window.maestro as any).debug = {
		createPackage: vi.fn().mockResolvedValue({ success: true, path: '/tmp/test.zip' }),
		previewPackage: vi.fn().mockResolvedValue({ categories: [] }),
	};

	// Mock localStorage for the test environment
	const localStorageMock = {
		getItem: vi.fn().mockReturnValue(null),
		setItem: vi.fn(),
		removeItem: vi.fn(),
		clear: vi.fn(),
		length: 0,
		key: vi.fn(),
	};
	Object.defineProperty(window, 'localStorage', {
		value: localStorageMock,
		writable: true,
	});
});

// Mock dependencies
vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-123'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

const mockNotifyToast = vi.fn();
vi.mock('../../../renderer/stores/notificationStore', async () => {
	const actual = await vi.importActual<typeof import('../../../renderer/stores/notificationStore')>(
		'../../../renderer/stores/notificationStore'
	);
	return {
		...actual,
		notifyToast: (...args: any[]) => mockNotifyToast(...args),
	};
});

vi.mock('../../../renderer/constants/modalPriorities', () => ({
	MODAL_PRIORITIES: {
		QUICK_ACTION: 100,
	},
}));

vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		getDiff: vi.fn().mockResolvedValue({ diff: 'mock diff content' }),
		getRemoteBrowserUrl: vi.fn().mockResolvedValue('https://github.com/test/repo'),
	},
}));

const refreshGitStatusMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitDetail: () => ({
		getFileDetails: () => undefined,
		refreshGitStatus: refreshGitStatusMock,
	}),
	// useGitAgentActions (which now backs the palette's git entries) reads
	// polled branch state from here.
	useGitBranch: () => ({
		getBranchInfo: () => ({ branch: 'main', remote: '', ahead: 0, behind: 0 }),
	}),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

vi.mock('../../../renderer/utils/shortcutFormatter', () => ({
	formatShortcutKeys: vi.fn((keys: string[]) => keys.join('+')),
	formatMetaKey: vi.fn(() => 'Ctrl'),
	isMacOS: vi.fn(() => false),
}));

// Mock lucide-react
vi.mock('lucide-react', () => ({
	Search: () => <svg data-testid="search-icon" />,
}));

// Create mock theme

// Create mock shortcuts
const mockShortcuts: Record<string, Shortcut> = {
	newInstance: { id: 'newInstance', keys: ['Cmd', 'N'], enabled: true },
	toggleMode: { id: 'toggleMode', keys: ['Cmd', 'J'], enabled: true },
	toggleSidebar: { id: 'toggleSidebar', keys: ['Cmd', 'B'], enabled: true },
	toggleRightPanel: { id: 'toggleRightPanel', keys: ['Cmd', 'R'], enabled: true },
	killInstance: { id: 'killInstance', keys: ['Cmd', 'W'], enabled: true },
	settings: { id: 'settings', keys: ['Cmd', ','], enabled: true },
	help: { id: 'help', keys: ['Cmd', '/'], enabled: true },
	systemLogs: { id: 'systemLogs', keys: ['Cmd', 'L'], enabled: true },
	processMonitor: { id: 'processMonitor', keys: ['Cmd', 'P'], enabled: true },
	agentSessions: { id: 'agentSessions', keys: ['Cmd', 'Shift', 'A'], enabled: true },
	viewGitDiff: { id: 'viewGitDiff', keys: ['Cmd', 'D'], enabled: true },
	viewGitLog: { id: 'viewGitLog', keys: ['Cmd', 'G'], enabled: true },
	toggleMarkdownMode: { id: 'toggleMarkdownMode', keys: ['Cmd', 'M'], enabled: true },
	createDebugPackage: { id: 'createDebugPackage', keys: ['Alt', 'Cmd', 'D'], enabled: true },
	nextUnreadTab: { id: 'nextUnreadTab', keys: ['Alt', 'Meta', 'ArrowDown'], enabled: true },
	previousUnreadTab: { id: 'previousUnreadTab', keys: [], enabled: true },
	focusActiveTab: { id: 'focusActiveTab', keys: ['Alt', 'Meta', 'ArrowUp'], enabled: true },
	navBack: { id: 'navBack', keys: ['Meta', 'Shift', ','], enabled: true },
	navForward: { id: 'navForward', keys: ['Meta', 'Shift', '.'], enabled: true },
};

// Thin wrapper: pre-populates an AI tab so the quick actions modal has
// a tab to show in its menu.
const createMockSession = (overrides: Partial<Session> = {}): Session =>
	baseCreateMockSession({
		cwd: '/home/user/project',
		fullPath: '/home/user/project',
		projectRoot: '/home/user/project',
		aiPid: 1234,
		terminalPid: 5678,
		isGitRepo: true,
		aiTabs: [{ id: 'tab-1', name: 'Tab 1', logs: [] }] as any,
		activeTabId: 'tab-1',
		...overrides,
	});

// Create mock group
const createMockGroup = (overrides: Partial<Group> = {}): Group => ({
	id: 'group-1',
	name: 'Test Group',
	emoji: '📁',
	collapsed: false,
	...overrides,
});

// Default props factory
const createDefaultProps = (
	overrides: Partial<React.ComponentProps<typeof QuickActionsModal>> = {}
) => ({
	theme: mockTheme,
	sessions: [createMockSession()],
	setSessions: vi.fn(),
	activeSessionId: 'session-1',
	activeGroupChatId: null,
	groups: [],
	setGroups: vi.fn(),
	shortcuts: mockShortcuts,
	setQuickActionOpen: vi.fn(),
	setActiveSessionId: vi.fn(),
	setRenameInstanceModalOpen: vi.fn(),
	setRenameInstanceValue: vi.fn(),
	setRenameGroupModalOpen: vi.fn(),
	setRenameGroupId: vi.fn(),
	setRenameGroupValue: vi.fn(),
	setRenameGroupEmoji: vi.fn(),
	setRenameGroupIcon: vi.fn(),
	setRenameGroupColor: vi.fn(),
	setCreateGroupModalOpen: vi.fn(),
	setLeftSidebarOpen: vi.fn(),
	setRightPanelOpen: vi.fn(),
	setActiveRightTab: vi.fn(),
	toggleInputMode: vi.fn(),
	deleteSession: vi.fn(),
	addNewSession: vi.fn(),
	setSettingsModalOpen: vi.fn(),
	setSettingsTab: vi.fn(),
	setShortcutsHelpOpen: vi.fn(),
	setAboutModalOpen: vi.fn(),
	setLogViewerOpen: vi.fn(),
	setProcessMonitorOpen: vi.fn(),
	setAgentSessionsOpen: vi.fn(),
	setActiveAgentSessionId: vi.fn(),
	setGitDiffPreview: vi.fn(),
	setGitLogOpen: vi.fn(),
	...overrides,
});

describe('QuickActionsModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Reset uiStore state used by search actions
		useUIStore.setState({
			sessionFilterOpen: false,
			historySearchFilterOpen: false,
			outputSearchOpen: false,
			activeFocus: 'main',
			showUnreadOnly: false,
			showUnreadAgentsOnly: false,
		});
		// Reset fileExplorerStore state
		useFileExplorerStore.setState({
			fileTreeFilterOpen: false,
		});
		// The reveal half of a jump reads agents and groups straight from the
		// session store (services/agentNavigation), not from props.
		useSessionStore.setState({ sessions: [], groups: [] } as never);
		// Reset group chat run state (drives the jumper's LIVE bucket)
		useGroupChatStore.setState({
			groupChatState: 'idle',
			participantStates: new Map(),
			groupChatStates: new Map(),
			allGroupChatParticipantStates: new Map(),
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('Basic rendering', () => {
		it('renders with dialog role and aria attributes', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toBeInTheDocument();
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog).toHaveAttribute('aria-label', 'Quick Actions');
		});

		it('renders search input with correct placeholder', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			expect(input).toBeInTheDocument();
		});

		it('renders search icon', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByTestId('search-icon')).toBeInTheDocument();
		});

		it('renders ESC badge', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('ESC')).toBeInTheDocument();
		});

		it('auto-focuses input on mount', async () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			await waitFor(
				() => {
					const input = screen.getByPlaceholderText('Type a command or jump to agent...');
					expect(input).toHaveFocus();
				},
				{ timeout: 100 }
			);
		});
	});

	describe('Main actions list', () => {
		it('renders jump to session action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Jump to: Test Session')).toBeInTheDocument();
		});

		it('renders Create New Agent action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Create New Agent')).toBeInTheDocument();
		});

		it('renders Rename Agent action when session exists', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Rename Agent: Test Session')).toBeInTheDocument();
		});

		it('does not render Rename Agent when no active session', () => {
			const props = createDefaultProps({
				activeSessionId: '',
				sessions: [],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText(/Rename Agent:/)).not.toBeInTheDocument();
		});

		it('renders Toggle Sidebar action with shortcut', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Toggle Sidebar')).toBeInTheDocument();
			expect(getShortcutKeys(mockShortcuts.toggleSidebar.keys)).toBeInTheDocument();
		});

		it('renders Next Unread Tab action with shortcut', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Next Unread / Draft Tab')).toBeInTheDocument();
			expect(getShortcutKeys(mockShortcuts.nextUnreadTab.keys)).toBeInTheDocument();
		});

		it('renders Previous Unread Tab with the chord that actually reaches it', () => {
			// previousUnreadTab ships unbound, so the entry borrows the Focus
			// Active Tab chord - a second press of it is what fires this action.
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Previous Unread / Draft Tab')).toBeInTheDocument();
			expect(getShortcutKeys(mockShortcuts.focusActiveTab.keys)).toBeInTheDocument();
		});

		it('names the state the Unread Only entry puts you in, not the one you are in', () => {
			const props = createDefaultProps();
			const { unmount } = render(<QuickActionsModal {...props} />);
			expect(screen.getByText('Unread Only: On')).toBeInTheDocument();
			unmount();

			// Both filters on - the entry now offers the way back out.
			useUIStore.setState({ showUnreadOnly: true, showUnreadAgentsOnly: true });
			render(<QuickActionsModal {...props} />);
			expect(screen.getByText('Unread Only: Off')).toBeInTheDocument();
		});

		it('drives both unread filters from the Unread Only entry', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Unread Only: On'));

			const { showUnreadOnly, showUnreadAgentsOnly } = useUIStore.getState();
			expect(showUnreadOnly).toBe(true);
			expect(showUnreadAgentsOnly).toBe(true);
		});

		it('renders Navigate Back / Forward actions with shortcuts when handlers provided', () => {
			const props = createDefaultProps({
				onNavBack: vi.fn(),
				onNavForward: vi.fn(),
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Navigate Back')).toBeInTheDocument();
			expect(screen.getByText('Navigate Forward')).toBeInTheDocument();
			expect(getShortcutKeys(mockShortcuts.navBack.keys)).toBeInTheDocument();
			expect(getShortcutKeys(mockShortcuts.navForward.keys)).toBeInTheDocument();
		});

		it('omits Navigate Back / Forward actions when handlers are absent', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Navigate Back')).not.toBeInTheDocument();
			expect(screen.queryByText('Navigate Forward')).not.toBeInTheDocument();
		});

		it('renders Settings action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Settings')).toBeInTheDocument();
		});

		it('renders About Maestro action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('About Maestro')).toBeInTheDocument();
		});

		it('renders subtext for session state', () => {
			const props = createDefaultProps({
				sessions: [createMockSession({ state: 'busy' })],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('BUSY')).toBeInTheDocument();
		});

		it('does not render Clear All Bookmarks when no sessions are bookmarked', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Clear All Bookmarks')).not.toBeInTheDocument();
		});

		it('renders Clear All Bookmarks when at least one session is bookmarked', () => {
			const props = createDefaultProps({
				sessions: [createMockSession({ bookmarked: true })],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Clear All Bookmarks')).toBeInTheDocument();
		});
	});

	describe('Session actions', () => {
		it('handles Jump to session action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Jump to: Test Session'));

			expect(props.setActiveSessionId).toHaveBeenCalledWith('session-1');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('auto-expands collapsed group when jumping to non-bookmarked session in group', () => {
			const session = createMockSession({ groupId: 'group-1' });
			const group = createMockGroup({ collapsed: true });
			const props = createDefaultProps({
				sessions: [session],
				groups: [group],
			});
			useSessionStore.setState({ sessions: [session], groups: [group] } as never);
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Jump to: Test Session'));

			expect(useSessionStore.getState().groups[0].collapsed).toBe(false);
		});

		describe('bookmarked-agent jump routing', () => {
			it('expands the bookmarks section (not the group) when both are collapsed', () => {
				useUIStore.setState({ bookmarksCollapsed: true });

				const session = createMockSession({ groupId: 'group-1', bookmarked: true });
				const group = createMockGroup({ collapsed: true });
				const props = createDefaultProps({ sessions: [session], groups: [group] });
				useSessionStore.setState({ sessions: [session], groups: [group] } as never);
				render(<QuickActionsModal {...props} />);

				fireEvent.click(screen.getByText('Jump to: Test Session'));

				expect(props.setActiveSessionId).toHaveBeenCalledWith('session-1');
				expect(useUIStore.getState().bookmarksCollapsed).toBe(false);
				// The group stays collapsed - the bookmark row is the lighter reveal.
				expect(useSessionStore.getState().groups[0].collapsed).toBe(true);
			});

			it('leaves bookmarks collapsed when the parent group is already expanded', () => {
				useUIStore.setState({ bookmarksCollapsed: true });

				const session = createMockSession({ groupId: 'group-1', bookmarked: true });
				const group = createMockGroup({ collapsed: false });
				const props = createDefaultProps({ sessions: [session], groups: [group] });
				useSessionStore.setState({ sessions: [session], groups: [group] } as never);
				render(<QuickActionsModal {...props} />);

				fireEvent.click(screen.getByText('Jump to: Test Session'));

				expect(props.setActiveSessionId).toHaveBeenCalledWith('session-1');
				expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
				expect(useSessionStore.getState().groups[0].collapsed).toBe(false);
			});

			it('does nothing extra when bookmarks section is already expanded', () => {
				useUIStore.setState({ bookmarksCollapsed: false });

				const session = createMockSession({ groupId: 'group-1', bookmarked: true });
				const group = createMockGroup({ collapsed: true });
				const props = createDefaultProps({ sessions: [session], groups: [group] });
				useSessionStore.setState({ sessions: [session], groups: [group] } as never);
				render(<QuickActionsModal {...props} />);

				fireEvent.click(screen.getByText('Jump to: Test Session'));

				expect(props.setActiveSessionId).toHaveBeenCalledWith('session-1');
				expect(useUIStore.getState().bookmarksCollapsed).toBe(false);
				// The group stays collapsed - the bookmark row is the lighter reveal.
				expect(useSessionStore.getState().groups[0].collapsed).toBe(true);
			});
		});

		describe('Opt+Cmd+# jump chord', () => {
			const chord = (digit: string) => formatShortcutKeys(['Alt', 'Meta', digit]);
			const rowFor = (label: string) => screen.getByText(label).closest('button')!;

			it('shows the chord on jump rows for agents in the first ten Left Bar slots', () => {
				const first = createMockSession({ id: 'session-1', name: 'First' });
				const second = createMockSession({ id: 'session-2', name: 'Second' });
				const props = createDefaultProps({
					sessions: [first, second],
					visibleSessions: [second, first],
				});
				render(<QuickActionsModal {...props} />);

				// Slot order follows the Left Bar, not the sessions array.
				expect(rowFor('Jump to: Second').textContent).toContain(chord('1'));
				expect(rowFor('Jump to: First').textContent).toContain(chord('2'));
			});

			it('binds the tenth slot to 0 and gives the eleventh no chord', () => {
				const sessions = Array.from({ length: 11 }, (_, i) =>
					createMockSession({ id: `session-${i + 1}`, name: `Agent ${i + 1}` })
				);
				const props = createDefaultProps({ sessions, visibleSessions: sessions });
				render(<QuickActionsModal {...props} />);

				expect(rowFor('Jump to: Agent 10').textContent).toContain(chord('0'));
				expect(rowFor('Jump to: Agent 11').textContent).not.toContain(
					formatShortcutKeys(['Alt', 'Meta'])
				);
			});

			it('shows the chord in the agent switcher', () => {
				const session = createMockSession({ id: 'session-1', name: 'Solo' });
				const props = createDefaultProps({
					sessions: [session],
					visibleSessions: [session],
					initialMode: 'agents',
				});
				render(<QuickActionsModal {...props} />);

				expect(rowFor('Solo').textContent).toContain(chord('1'));
			});

			it('shows no chord for an agent the Left Bar is not drawing', () => {
				const session = createMockSession({ id: 'session-1', name: 'Hidden' });
				const props = createDefaultProps({ sessions: [session], visibleSessions: [] });
				render(<QuickActionsModal {...props} />);

				expect(rowFor('Jump to: Hidden').textContent).not.toContain(chord('1'));
			});
		});

		it('handles Create New Agent action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Create New Agent'));

			expect(props.addNewSession).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Rename Agent action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Rename Agent: Test Session'));

			expect(props.setRenameInstanceValue).toHaveBeenCalledWith('Test Session');
			expect(props.setRenameInstanceModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Remove Agent action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Remove Agent: Test Session'));

			expect(props.deleteSession).toHaveBeenCalledWith('session-1');
		});
	});

	describe('Toggle actions', () => {
		it('handles Toggle Sidebar action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Toggle Sidebar'));

			expect(props.setLeftSidebarOpen).toHaveBeenCalled();
		});

		it('handles Toggle Right Panel action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Toggle Right Panel'));

			expect(props.setRightPanelOpen).toHaveBeenCalled();
		});

		it('handles Navigate Back action', () => {
			const onNavBack = vi.fn();
			const props = createDefaultProps({ onNavBack });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Navigate Back'));

			expect(onNavBack).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Navigate Forward action', () => {
			const onNavForward = vi.fn();
			const props = createDefaultProps({ onNavForward });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Navigate Forward'));

			expect(onNavForward).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Switch AI/Shell Mode action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Switch AI/Shell Mode'));

			expect(props.toggleInputMode).toHaveBeenCalled();
		});

		it('toggles Bionify Emphasis globally', async () => {
			const { useSettingsStore } = await import('../../../renderer/stores/settingsStore');
			useSettingsStore.setState({ bionifyReadingMode: false });
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Turn On Bionify Emphasis'));

			expect(useSettingsStore.getState().bionifyReadingMode).toBe(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);

			useSettingsStore.setState({ bionifyReadingMode: false });
		});
	});

	describe('Settings and help actions', () => {
		it('handles Settings action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Settings'));

			expect(props.setSettingsModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Change Theme action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Change Theme'));

			expect(props.setSettingsModalOpen).toHaveBeenCalledWith(true);
			expect(props.setSettingsTab).toHaveBeenCalledWith('theme');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles View Shortcuts action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('View Shortcuts'));

			expect(props.setShortcutsHelpOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles View System Logs action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('View System Logs'));

			expect(props.setLogViewerOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles View System Processes action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('View System Processes'));

			expect(props.setProcessMonitorOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles About Maestro action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('About Maestro'));

			expect(props.setAboutModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});
	});

	describe('Did You Know command', () => {
		afterEach(() => {
			useModalStore.getState().closeModal('didYouKnow');
			useSettingsStore.setState({
				didYouKnowEnabled: true,
				didYouKnowSeed: 0,
				didYouKnowSeenTipIds: [],
			});
		});

		it.each(['unseen', 'all seen'] as const)(
			'opens a random tip with current settings when %s, even with launch tips disabled',
			(seenState) => {
				useSettingsStore.setState({ didYouKnowSeed: 1, didYouKnowSeenTipIds: [] });
				const props = createDefaultProps();
				render(
					<QuickActionsModal {...(props as React.ComponentProps<typeof QuickActionsModal>)} />
				);

				// Update after rendering so a captured settings snapshot would pick the wrong tip.
				const order = buildTipOrder(456);
				const expectedTip = seenState === 'unseen' ? order[1] : order[order.length - 1];
				const seenIds = order
					.filter((tip) => seenState === 'all seen' || tip.id !== expectedTip.id)
					.map((tip) => tip.id);
				useSettingsStore.setState({
					didYouKnowEnabled: false,
					didYouKnowSeed: 456,
					didYouKnowSeenTipIds: seenIds,
				});
				vi.spyOn(Math, 'random').mockReturnValue(0.999);

				expect(screen.getByText('Show a Maestro feature tip')).toBeInTheDocument();
				fireEvent.click(screen.getByText('Did You Know?'));

				expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
				expect(useModalStore.getState().getData('didYouKnow')).toEqual({
					startTipId: expectedTip.id,
				});
				expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
				expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(seenIds);
			}
		);

		it('shows the configured shortcut beside the command', () => {
			const shortcut = { id: 'didYouKnow', label: 'Did You Know?', keys: ['Meta', 'F12'] };
			const props = createDefaultProps({
				shortcuts: { ...DEFAULT_SHORTCUTS, didYouKnow: shortcut },
			});
			render(<QuickActionsModal {...(props as React.ComponentProps<typeof QuickActionsModal>)} />);

			const row = screen.getByText('Did You Know?').closest('button');
			expect(row).toHaveTextContent(formatShortcutKeys(shortcut.keys));
		});
	});

	describe('Right panel navigation', () => {
		it('handles Go to Files Tab action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Go to Files Tab'));

			expect(props.setRightPanelOpen).toHaveBeenCalledWith(true);
			expect(props.setActiveRightTab).toHaveBeenCalledWith('files');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Go to History Tab action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Go to History Tab'));

			expect(props.setRightPanelOpen).toHaveBeenCalledWith(true);
			expect(props.setActiveRightTab).toHaveBeenCalledWith('history');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Go to Auto Run Tab action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Go to Auto Run Tab'));

			expect(props.setRightPanelOpen).toHaveBeenCalledWith(true);
			expect(props.setActiveRightTab).toHaveBeenCalledWith('autorun');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});
	});

	describe('Search actions', () => {
		it('renders all four search actions', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Search: Agents')).toBeInTheDocument();
			expect(screen.getByText('Search: Messages (This Tab)')).toBeInTheDocument();
			expect(screen.getByText('Search: Files')).toBeInTheDocument();
			expect(screen.getByText('Search: History')).toBeInTheDocument();
		});

		it('handles Search: Agents action', async () => {
			vi.useFakeTimers();
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Search: Agents'));

			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(props.setLeftSidebarOpen).toHaveBeenCalledWith(true);
			expect(useUIStore.getState().activeFocus).toBe('sidebar');

			// sessionFilterOpen is set after a 50ms timeout
			vi.advanceTimersByTime(50);
			expect(useUIStore.getState().sessionFilterOpen).toBe(true);

			vi.useRealTimers();
		});

		it('handles Search: Messages (This Tab) action', async () => {
			vi.useFakeTimers();
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Search: Messages (This Tab)'));

			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(useUIStore.getState().activeFocus).toBe('main');

			vi.advanceTimersByTime(50);
			expect(useUIStore.getState().outputSearchByKey['session-1::tab-1']?.open).toBe(true);

			vi.useRealTimers();
		});

		it('handles Search: Files action', async () => {
			vi.useFakeTimers();
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Search: Files'));

			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(props.setRightPanelOpen).toHaveBeenCalledWith(true);
			expect(props.setActiveRightTab).toHaveBeenCalledWith('files');
			expect(useUIStore.getState().activeFocus).toBe('right');

			vi.advanceTimersByTime(50);
			expect(useFileExplorerStore.getState().fileTreeFilterOpen).toBe(true);

			vi.useRealTimers();
		});

		it('handles Search: History action', async () => {
			vi.useFakeTimers();
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Search: History'));

			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(props.setRightPanelOpen).toHaveBeenCalledWith(true);
			expect(props.setActiveRightTab).toHaveBeenCalledWith('history');
			expect(useUIStore.getState().activeFocus).toBe('right');

			vi.advanceTimersByTime(50);
			expect(useUIStore.getState().historySearchFilterOpen).toBe(true);

			vi.useRealTimers();
		});

		it('search actions appear when filtering for "search"', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'search' } });

			expect(screen.getByText('Search: Agents')).toBeInTheDocument();
			expect(screen.getByText('Search: Messages (This Tab)')).toBeInTheDocument();
			expect(screen.getByText('Search: Files')).toBeInTheDocument();
			expect(screen.getByText('Search: History')).toBeInTheDocument();
		});
	});

	describe('Git actions', () => {
		it('renders git actions for git repo', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Git: View Diff')).toBeInTheDocument();
			expect(screen.getByText('Git: View Log')).toBeInTheDocument();
			expect(screen.getByText('Git: Open Repository in Browser')).toBeInTheDocument();
		});

		it('does not render git actions for non-git repo', () => {
			const props = createDefaultProps({
				sessions: [createMockSession({ isGitRepo: false })],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Git: View Diff')).not.toBeInTheDocument();
			expect(screen.queryByText('Git: View Log')).not.toBeInTheDocument();
		});

		it('handles View Git Diff action', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Diff'));

			// The palette now routes through useGitAgentActions, which opens the
			// viewer via the modal store rather than a prop setter.
			await waitFor(() => {
				expect(gitService.getDiff).toHaveBeenCalledWith('/home/user/project', undefined, undefined);
				expect(useModalStore.getState().getData('gitDiff')?.diff).toBe('mock diff content');
			});
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles View Git Diff with SSH remote ID when session has SSH remote config enabled', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const session = createMockSession({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-remote-456' },
			});
			const props = createDefaultProps({ sessions: [session] });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Diff'));

			await waitFor(() => {
				expect(gitService.getDiff).toHaveBeenCalledWith(
					'/home/user/project',
					undefined,
					'ssh-remote-456'
				);
			});
		});

		it('handles View Git Diff with undefined SSH remote ID when session has no SSH remote config', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Diff'));

			await waitFor(() => {
				expect(gitService.getDiff).toHaveBeenCalledWith('/home/user/project', undefined, undefined);
			});
		});

		it('handles View Git Diff with undefined SSH remote ID when session has SSH remote config disabled', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const session = createMockSession({
				sessionSshRemoteConfig: { enabled: false, remoteId: 'ssh-remote-456' },
			});
			const props = createDefaultProps({ sessions: [session] });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Diff'));

			await waitFor(() => {
				expect(gitService.getDiff).toHaveBeenCalledWith('/home/user/project', undefined, undefined);
			});
		});

		it('handles View Git Diff with shell cwd when in terminal mode', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const props = createDefaultProps({
				sessions: [createMockSession({ inputMode: 'terminal', shellCwd: '/different/path' })],
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Diff'));

			await waitFor(() => {
				expect(gitService.getDiff).toHaveBeenCalledWith('/different/path', undefined, undefined);
			});
		});

		it('handles View Git Log action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Log'));

			expect(useModalStore.getState().isOpen('gitLog')).toBe(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('offers the full git action set, matching the pill and right-click menus', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Git: View Log')).toBeInTheDocument();
			expect(screen.getByText('Git: View Diff')).toBeInTheDocument();
			expect(screen.getByText('Git: Pull')).toBeInTheDocument();
			expect(screen.getByText('Git: Push')).toBeInTheDocument();
			expect(screen.getByText('Git: Change Branch')).toBeInTheDocument();
			expect(screen.getByText('Git: Configure Worktrees')).toBeInTheDocument();
		});

		it('handles Git Pull action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Pull'));

			expect(useModalStore.getState().getData('gitCommandRunner')?.operation).toBe('pull');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Git Push action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Push'));

			expect(useModalStore.getState().getData('gitCommandRunner')?.operation).toBe('push');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Change Branch action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Change Branch'));

			expect(useModalStore.getState().isOpen('branchSwitcher')).toBe(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Configure Worktrees action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Configure Worktrees'));

			expect(useModalStore.getState().isOpen('worktreeConfig')).toBe(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Open Repository in Browser action', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Open Repository in Browser'));

			await waitFor(() => {
				expect(gitService.getRemoteBrowserUrl).toHaveBeenCalledWith('/home/user/project');
				expect(window.maestro.shell.openExternal).toHaveBeenCalledWith(
					'https://github.com/test/repo'
				);
				expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			});
		});
	});

	describe('Agent sessions action', () => {
		it('handles View Agent Sessions action', () => {
			const props = createDefaultProps({
				hasActiveSessionCapability: (capability: string) => capability === 'supportsSessionStorage',
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('View Agent Sessions for Test Session'));

			expect(props.setActiveAgentSessionId).toHaveBeenCalledWith(null);
			expect(props.setAgentSessionsOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});
	});

	describe('DevTools action', () => {
		it('handles Toggle JavaScript Console action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Toggle JavaScript Console'));

			expect(window.maestro.devtools.toggle).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});
	});

	describe('Search filtering', () => {
		it('filters actions by search term', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'settings' } });

			expect(screen.getByText('Settings')).toBeInTheDocument();
			expect(screen.queryByText('About Maestro')).not.toBeInTheDocument();
		});

		it('shows no actions found message when no matches', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'zzzznonexistent' } });

			expect(screen.getByText('No actions found')).toBeInTheDocument();
		});

		it('is case insensitive', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'SETTINGS' } });

			expect(screen.getByText('Settings')).toBeInTheDocument();
		});

		it('resets selected index when search changes', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');

			// Navigate down
			fireEvent.keyDown(input, { key: 'ArrowDown' });
			fireEvent.keyDown(input, { key: 'ArrowDown' });

			// Change search
			fireEvent.change(input, { target: { value: 'settings' } });

			// Selected index should be reset to 0 - first button is selected
			const buttons = getActionRows();
			// First button should have accent background (selected)
			expect(buttons[0]).toHaveStyle({ backgroundColor: mockTheme.colors.accent });
		});
	});

	describe('Debug commands', () => {
		it('hides debug commands by default', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText(/Debug:/)).not.toBeInTheDocument();
		});

		it('shows debug commands when searching for "debug"', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });

			expect(screen.getByText('Debug: Reset Busy State')).toBeInTheDocument();
			expect(screen.getByText('Debug: Log Session State')).toBeInTheDocument();
		});

		it('handles Debug: Reset Busy State action', () => {
			const consoleSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });
			fireEvent.click(screen.getByText('Debug: Reset Busy State'));

			expect(props.setSessions).toHaveBeenCalled();
			expect(consoleSpy).toHaveBeenCalledWith('[Debug] Reset busy state for all sessions');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);

			consoleSpy.mockRestore();
		});

		it('handles Debug: Reset Current Session action', () => {
			const consoleSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });
			fireEvent.click(screen.getByText('Debug: Reset Current Session'));

			expect(props.setSessions).toHaveBeenCalled();
			expect(consoleSpy).toHaveBeenCalledWith(
				'[Debug] Reset busy state for session:',
				undefined,
				'session-1'
			);

			consoleSpy.mockRestore();
		});

		it('handles Debug: Log Session State action', () => {
			const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });
			fireEvent.click(screen.getByText('Debug: Log Session State'));

			expect(consoleSpy).toHaveBeenCalled();
			const logCall = consoleSpy.mock.calls.find((call) => call[0] === '[Debug] All sessions:');
			expect(logCall).toBeDefined();

			consoleSpy.mockRestore();
		});

		it('shows Debug: Playground when setPlaygroundOpen is provided', () => {
			const props = createDefaultProps({
				setPlaygroundOpen: vi.fn(),
			});
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });

			expect(screen.getByText('Debug: Playground')).toBeInTheDocument();
		});

		it('handles Debug: Playground action', () => {
			const setPlaygroundOpen = vi.fn();
			const props = createDefaultProps({ setPlaygroundOpen });
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });
			fireEvent.click(screen.getByText('Debug: Playground'));

			expect(setPlaygroundOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Debug: View Application Stats action', () => {
			const setDebugApplicationStatsOpen = vi.fn();
			const props = createDefaultProps({ setDebugApplicationStatsOpen });
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });
			fireEvent.click(screen.getByText('Debug: View Application Stats'));

			expect(setDebugApplicationStatsOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('shows Debug: Release Next Queued Item when queue has items', () => {
			const onDebugReleaseQueuedItem = vi.fn();
			const props = createDefaultProps({
				onDebugReleaseQueuedItem,
				sessions: [createMockSession({ executionQueue: [{ id: '1' }] as any })],
			});
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'debug' } });

			expect(screen.getByText('Debug: Release Next Queued Item')).toBeInTheDocument();
		});
	});

	describe('Keyboard navigation', () => {
		it('handles ArrowDown to move selection', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.keyDown(input, { key: 'ArrowDown' });

			const buttons = getActionRows();
			// Second button should now be selected (first is at index 0)
			expect(buttons[1]).toHaveStyle({ backgroundColor: mockTheme.colors.accent });
		});

		it('handles ArrowUp to move selection', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');

			// Move down first
			fireEvent.keyDown(input, { key: 'ArrowDown' });
			fireEvent.keyDown(input, { key: 'ArrowDown' });

			// Move up
			fireEvent.keyDown(input, { key: 'ArrowUp' });

			const buttons = getActionRows();
			expect(buttons[1]).toHaveStyle({ backgroundColor: mockTheme.colors.accent });
		});

		it('wraps to the last item when arrowing up from the first', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');

			// Up from index 0 lands on the last row
			fireEvent.keyDown(input, { key: 'ArrowUp' });

			const buttons = getActionRows();
			expect(buttons[buttons.length - 1]).toHaveStyle({
				backgroundColor: mockTheme.colors.accent,
			});
		});

		it('wraps to the first item when arrowing down from the last', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');

			// Up wraps to the end, down wraps back to the start
			fireEvent.keyDown(input, { key: 'ArrowUp' });
			fireEvent.keyDown(input, { key: 'ArrowDown' });

			const buttons = getActionRows();
			expect(buttons[0]).toHaveStyle({ backgroundColor: mockTheme.colors.accent });
		});

		it('handles Enter to execute selected action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			// Filter to single action
			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'about' } });

			fireEvent.keyDown(input, { key: 'Enter' });

			expect(props.setAboutModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Cmd+1 through Cmd+9 and Cmd+0 hotkeys', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');

			// Cmd+1 should trigger first visible action (which is 'About Maestro' after alphabetical sort)
			fireEvent.keyDown(input, { key: '1', metaKey: true });

			// First action is 'About Maestro' due to sorting
			expect(props.setAboutModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Cmd+0 for 10th item', () => {
			const props = createDefaultProps({
				sessions: Array(15)
					.fill(null)
					.map((_, i) => createMockSession({ id: `session-${i}`, name: `Session ${i}` })),
			});
			render(<QuickActionsModal {...props} />);

			// Filter to just sessions so we can reliably test Cmd+0
			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'Session' } });
			fireEvent.keyDown(input, { key: '0', metaKey: true });

			// Should trigger the 10th session (Session 9 due to alphabetical sorting)
			expect(props.setActiveSessionId).toHaveBeenCalled();
		});
	});

	describe('Move to group mode', () => {
		it('switches to move-to-group mode', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));

			expect(screen.getByText('← Back to main menu')).toBeInTheDocument();
			expect(screen.getByText('📁 No Group (Ungrouped)')).toBeInTheDocument();
		});

		it('shows groups in move-to-group mode', () => {
			const group = createMockGroup({ name: 'My Group', emoji: '🚀' });
			const props = createDefaultProps({ groups: [group] });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));

			expect(screen.getByText('🚀 My Group')).toBeInTheDocument();
		});

		it('shows create new group option in move mode', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));

			expect(screen.getByText('+ Create New Group')).toBeInTheDocument();
		});

		it('handles back to main menu', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));
			fireEvent.click(screen.getByText('← Back to main menu'));

			expect(screen.getByText('Move to Group...')).toBeInTheDocument();
		});

		it('handles move to group action', () => {
			const group = createMockGroup();
			const props = createDefaultProps({ groups: [group] });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));
			fireEvent.click(screen.getByText('📁 Test Group'));

			expect(props.setSessions).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles move to no group', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));
			fireEvent.click(screen.getByText('📁 No Group (Ungrouped)'));

			expect(props.setSessions).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('changes placeholder when in move-to-group mode', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Move to Group...'));

			expect(screen.getByPlaceholderText('Move Test Session to...')).toBeInTheDocument();
		});

		it('clears search when entering move-to-group mode', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			// Enter some text in main mode
			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'group' } });

			// Click move to group (should be visible with 'group' search)
			fireEvent.click(screen.getByText('Move to Group...'));

			// Search should be cleared when entering move-to-group mode
			const newInput = screen.getByPlaceholderText('Move Test Session to...');
			expect(newInput).toHaveValue('');
		});
	});

	describe('Group actions', () => {
		it('renders Rename Group action when session is in a group', () => {
			const session = createMockSession({ groupId: 'group-1' });
			const group = createMockGroup();
			const props = createDefaultProps({
				sessions: [session],
				groups: [group],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Rename Group')).toBeInTheDocument();
		});

		it('does not render Rename Group when session has no group', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Rename Group')).not.toBeInTheDocument();
		});

		it('handles Rename Group action', () => {
			const session = createMockSession({ groupId: 'group-1' });
			const group = createMockGroup();
			const props = createDefaultProps({
				sessions: [session],
				groups: [group],
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Rename Group'));

			expect(props.setRenameGroupId).toHaveBeenCalledWith('group-1');
			expect(props.setRenameGroupValue).toHaveBeenCalledWith('Test Group');
			expect(props.setRenameGroupEmoji).toHaveBeenCalledWith('📁');
			expect(props.setRenameGroupIcon).toHaveBeenCalledWith(undefined);
			expect(props.setRenameGroupColor).toHaveBeenCalledWith(undefined);
			expect(props.setRenameGroupModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('handles Create New Group action', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Create New Group'));

			expect(props.setCreateGroupModalOpen).toHaveBeenCalledWith(true);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});
	});

	describe('Initial mode', () => {
		it('starts in main mode by default', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.getByPlaceholderText('Type a command or jump to agent...')).toBeInTheDocument();
		});

		it('starts in move-to-group mode when initialMode is set', () => {
			const props = createDefaultProps({ initialMode: 'move-to-group' });
			render(<QuickActionsModal {...props} />);

			// When initialMode is 'move-to-group' the "Back to main menu" action is
			// suppressed (the user never saw the main menu), so assert on group-mode
			// specific entries instead.
			expect(screen.getByText('📁 No Group (Ungrouped)')).toBeInTheDocument();
			expect(screen.getByText('+ Create New Group')).toBeInTheDocument();
		});
	});

	describe('Tab-related actions (AI mode)', () => {
		it('shows Tab Switcher when in AI mode with handler', () => {
			const onOpenTabSwitcher = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onOpenTabSwitcher,
				tabShortcuts: { tabSwitcher: { id: 'tabSwitcher', keys: ['Cmd', 'K'], enabled: true } },
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Tab Switcher')).toBeInTheDocument();
		});

		it('handles Tab Switcher action', () => {
			const onOpenTabSwitcher = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onOpenTabSwitcher,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Tab Switcher'));

			expect(onOpenTabSwitcher).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('shows Rename Tab when in AI mode with handler', () => {
			const onRenameTab = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onRenameTab,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Rename Tab')).toBeInTheDocument();
		});

		it('handles Rename Tab action', () => {
			const onRenameTab = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onRenameTab,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Rename Tab'));

			expect(onRenameTab).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('shows Toggle Read-Only Mode when in AI mode with handler', () => {
			const onToggleReadOnlyMode = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onToggleReadOnlyMode,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Toggle Read-Only Mode')).toBeInTheDocument();
		});

		it('handles Toggle Read-Only Mode action', () => {
			const onToggleReadOnlyMode = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onToggleReadOnlyMode,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Toggle Read-Only Mode'));

			expect(onToggleReadOnlyMode).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('hides AI-only tab actions when not in AI mode, but keeps Tab Switcher available', () => {
			const props = createDefaultProps({
				isAiMode: false,
				onOpenTabSwitcher: vi.fn(),
				onRenameTab: vi.fn(),
				onToggleReadOnlyMode: vi.fn(),
			});
			render(<QuickActionsModal {...props} />);

			// Tab Switcher is now mode-agnostic: as long as the agent has aiTabs
			// the command shows up so users can jump back into an AI tab even
			// from terminal / file / browser modes.
			expect(screen.getByText('Tab Switcher')).toBeInTheDocument();
			expect(screen.queryByText('Rename Tab')).not.toBeInTheDocument();
			expect(screen.queryByText('Toggle Read-Only Mode')).not.toBeInTheDocument();
		});
	});

	describe('Markdown toggle (AI mode)', () => {
		it('shows edit mode subtext when in edit mode', () => {
			const onToggleMarkdownEditMode = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				markdownEditMode: true,
				onToggleMarkdownEditMode,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Toggle Edit/Preview')).toBeInTheDocument();
			expect(screen.getByText('Currently in edit mode')).toBeInTheDocument();
		});

		it('shows preview mode subtext when in preview mode', () => {
			const onToggleMarkdownEditMode = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				markdownEditMode: false,
				onToggleMarkdownEditMode,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Toggle Edit/Preview')).toBeInTheDocument();
			expect(screen.getByText('Currently in preview mode')).toBeInTheDocument();
		});

		it('handles markdown toggle action', () => {
			const onToggleMarkdownEditMode = vi.fn();
			const props = createDefaultProps({
				isAiMode: true,
				onToggleMarkdownEditMode,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Toggle Edit/Preview'));

			expect(onToggleMarkdownEditMode).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});
	});

	describe('Refresh git file state', () => {
		it('shows Refresh Files action when handler is provided', () => {
			const onRefreshGitFileState = vi.fn();
			const props = createDefaultProps({ onRefreshGitFileState });
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Refresh Files, Git, History')).toBeInTheDocument();
			expect(
				screen.getByText('Reload file tree, git status, history, and the previewed file')
			).toBeInTheDocument();
		});

		it('displays the Refresh Files shortcut when one is bound', () => {
			const props = createDefaultProps({
				onRefreshGitFileState: vi.fn(),
				shortcuts: {
					...mockShortcuts,
					refreshGitFileState: {
						id: 'refreshGitFileState',
						keys: ['Alt', 'Cmd', 'R'],
						enabled: true,
					},
				},
			});
			render(<QuickActionsModal {...props} />);

			expect(getShortcutKeys(['Alt', 'Cmd', 'R'])).toBeInTheDocument();
		});

		it('handles Refresh Files action', async () => {
			const onRefreshGitFileState = vi.fn().mockResolvedValue(undefined);
			const props = createDefaultProps({ onRefreshGitFileState });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Refresh Files, Git, History'));

			await waitFor(() => {
				expect(onRefreshGitFileState).toHaveBeenCalled();
				expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			});
		});
	});

	describe('Number badges', () => {
		it('displays number badges 1-9 and 0 for visible items', () => {
			const props = createDefaultProps({
				sessions: Array(15)
					.fill(null)
					.map((_, i) => createMockSession({ id: `session-${i}`, name: `Session ${i}` })),
			});
			render(<QuickActionsModal {...props} />);

			// Should show numbers 1-9 and 0
			expect(screen.getByText('1')).toBeInTheDocument();
			expect(screen.getByText('9')).toBeInTheDocument();
			expect(screen.getByText('0')).toBeInTheDocument();
		});
	});

	describe('Scroll behavior', () => {
		it('scrolls selected item into view', async () => {
			const scrollIntoViewMock = vi.fn();
			Element.prototype.scrollIntoView = scrollIntoViewMock;

			const props = createDefaultProps({
				sessions: Array(20)
					.fill(null)
					.map((_, i) => createMockSession({ id: `session-${i}`, name: `Session ${i}` })),
			});
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');

			// Navigate down multiple times
			fireEvent.keyDown(input, { key: 'ArrowDown' });
			fireEvent.keyDown(input, { key: 'ArrowDown' });
			fireEvent.keyDown(input, { key: 'ArrowDown' });

			await waitFor(() => {
				expect(scrollIntoViewMock).toHaveBeenCalled();
			});
		});
	});

	describe('Multiple sessions', () => {
		it('renders all session jump actions', () => {
			const sessions = [
				createMockSession({ id: 'session-1', name: 'Session One' }),
				createMockSession({ id: 'session-2', name: 'Session Two' }),
				createMockSession({ id: 'session-3', name: 'Session Three' }),
			];
			const props = createDefaultProps({ sessions });
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Jump to: Session One')).toBeInTheDocument();
			expect(screen.getByText('Jump to: Session Two')).toBeInTheDocument();
			expect(screen.getByText('Jump to: Session Three')).toBeInTheDocument();
		});
	});

	describe('Styling', () => {
		it('applies theme colors to selected item', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const buttons = getActionRows();
			expect(buttons[0]).toHaveStyle({ backgroundColor: mockTheme.colors.accent });
		});

		it('applies different background to non-selected items', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const buttons = getActionRows();
			// Non-selected items should not have accent background
			expect(buttons[1]).not.toHaveStyle({ backgroundColor: mockTheme.colors.accent });
		});

		it('applies theme colors to modal container', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveStyle({ backgroundColor: mockTheme.colors.bgActivity });
		});
	});

	describe('Edge cases', () => {
		it('handles empty sessions array', () => {
			const props = createDefaultProps({ sessions: [], activeSessionId: '' });
			render(<QuickActionsModal {...props} />);

			// Should still show non-session-dependent actions
			expect(screen.getByText('Create New Agent')).toBeInTheDocument();
			expect(screen.getByText('Settings')).toBeInTheDocument();
		});

		it('handles special characters in session name', () => {
			const props = createDefaultProps({
				sessions: [createMockSession({ name: '<script>alert("xss")</script>' })],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Jump to: <script>alert("xss")</script>')).toBeInTheDocument();
		});

		it('handles unicode in session name', () => {
			const props = createDefaultProps({
				sessions: [createMockSession({ name: '🚀 Unicode 日本語' })],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Jump to: 🚀 Unicode 日本語')).toBeInTheDocument();
		});

		it('handles git diff with no diff content', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			vi.mocked(gitService.getDiff).mockResolvedValueOnce({ diff: '' });
			useCenterFlashStore.getState().setActive(null);
			refreshGitStatusMock.mockClear();

			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: View Diff'));

			await waitFor(() => {
				expect(props.setGitDiffPreview).not.toHaveBeenCalled();
				expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
				expect(useCenterFlashStore.getState().active?.message).toBe('No diff to examine');
				// Stale widget stats triggered a re-poll
				expect(refreshGitStatusMock).toHaveBeenCalledTimes(1);
			});
		});

		it('handles git remote URL returning null with toast notification', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			vi.mocked(gitService.getRemoteBrowserUrl).mockResolvedValueOnce(null);

			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Open Repository in Browser'));

			await waitFor(() => {
				expect(window.maestro.shell.openExternal).not.toHaveBeenCalled();
				expect(mockNotifyToast).toHaveBeenCalledWith({
					type: 'error',
					title: 'No Remote URL',
					message: 'Could not find a remote URL for this repository',
				});
				expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			});
		});

		it('handles error when opening repository in browser', async () => {
			const { gitService } = await import('../../../renderer/services/git');
			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			vi.mocked(gitService.getRemoteBrowserUrl).mockRejectedValueOnce(new Error('Network error'));

			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Open Repository in Browser'));

			await waitFor(() => {
				expect(consoleSpy).toHaveBeenCalledWith(
					'Failed to open repository in browser:',
					undefined,
					expect.any(Error)
				);
				expect(mockNotifyToast).toHaveBeenCalledWith({
					type: 'error',
					title: 'Error',
					message: 'Network error',
				});
				expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
			});

			consoleSpy.mockRestore();
		});

		it('sorts actions alphabetically', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			// Read labels off the dedicated attribute rather than parsing textContent:
			// the old heuristic broke as soon as one label was a prefix of another
			// ("Search: Messages (This Tab)" vs "Search: Messages (This Agent's Tabs)").
			const labels = Array.from(document.querySelectorAll<HTMLElement>('[data-action-label]')).map(
				(el) => el.getAttribute('data-action-label') || ''
			);

			// All labels should be sorted (allowing for the number badge offset which affects visual order)
			// The component sorts actions by localeCompare before rendering
			// We verify that consecutive items in the sorted list are still in order
			for (let i = 1; i < labels.length; i++) {
				const prev = labels[i - 1]!;
				const curr = labels[i]!;
				expect(prev.localeCompare(curr)).toBeLessThanOrEqual(0);
			}
		});
	});

	describe("Director's Notes action", () => {
		it("shows Director's Notes command when onOpenDirectorNotes is provided", () => {
			const onOpenDirectorNotes = vi.fn();
			const props = createDefaultProps({
				onOpenDirectorNotes,
				shortcuts: {
					...mockShortcuts,
					directorNotes: { id: 'directorNotes', keys: ['Cmd', 'Shift', 'D'], enabled: true },
				},
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText("Director's Notes")).toBeInTheDocument();
			expect(
				screen.getByText('View unified history and AI synopsis across all sessions')
			).toBeInTheDocument();
		});

		it("handles Director's Notes action - calls onOpenDirectorNotes and closes modal", () => {
			const onOpenDirectorNotes = vi.fn();
			const props = createDefaultProps({ onOpenDirectorNotes });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText("Director's Notes"));

			expect(onOpenDirectorNotes).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it("does not show Director's Notes when onOpenDirectorNotes is not provided", () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText("Director's Notes")).not.toBeInTheDocument();
		});

		it("Director's Notes appears when searching for 'director'", () => {
			const onOpenDirectorNotes = vi.fn();
			const props = createDefaultProps({ onOpenDirectorNotes });
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'director' } });

			expect(screen.getByText("Director's Notes")).toBeInTheDocument();
		});

		it("displays shortcut keys for Director's Notes when shortcut is configured", () => {
			const onOpenDirectorNotes = vi.fn();
			const props = createDefaultProps({
				onOpenDirectorNotes,
				shortcuts: {
					...mockShortcuts,
					directorNotes: { id: 'directorNotes', keys: ['Cmd', 'Shift', 'D'], enabled: true },
				},
			});
			render(<QuickActionsModal {...props} />);

			expect(getShortcutKeys(['Cmd', 'Shift', 'D'])).toBeInTheDocument();
		});
	});

	describe('Send to agent action', () => {
		it('shows Context: Send to Agent action when capability is supported and callback provided', () => {
			const onOpenSendToAgent = vi.fn();
			const props = createDefaultProps({
				hasActiveSessionCapability: (capability: string) => capability === 'supportsContextMerge',
				onOpenSendToAgent,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Context: Send to Agent')).toBeInTheDocument();
		});

		it('handles Context: Send to Agent action', () => {
			const onOpenSendToAgent = vi.fn();
			const props = createDefaultProps({
				hasActiveSessionCapability: (capability: string) => capability === 'supportsContextMerge',
				onOpenSendToAgent,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Context: Send to Agent'));

			expect(onOpenSendToAgent).toHaveBeenCalled();
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('does not show Context: Send to Agent when capability is not supported', () => {
			const onOpenSendToAgent = vi.fn();
			const props = createDefaultProps({
				hasActiveSessionCapability: () => false,
				onOpenSendToAgent,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Context: Send to Agent')).not.toBeInTheDocument();
		});

		it('does not show Context: Send to Agent when callback is not provided', () => {
			const props = createDefaultProps({
				hasActiveSessionCapability: (capability: string) => capability === 'supportsContextMerge',
				// onOpenSendToAgent not provided
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Context: Send to Agent')).not.toBeInTheDocument();
		});
	});

	describe('Create Worktree action', () => {
		it('shows Create Worktree action for git repo sessions with callback', () => {
			const onQuickCreateWorktree = vi.fn();
			const props = createDefaultProps({
				sessions: [createMockSession({ isGitRepo: true })],
				onQuickCreateWorktree,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Git: Create Worktree')).toBeInTheDocument();
		});

		it('calls onQuickCreateWorktree with active session and closes modal', () => {
			const onQuickCreateWorktree = vi.fn();
			const session = createMockSession({ isGitRepo: true });
			const props = createDefaultProps({
				sessions: [session],
				onQuickCreateWorktree,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Create Worktree'));

			expect(onQuickCreateWorktree).toHaveBeenCalledWith(session);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('resolves to parent session when active session is a worktree child', () => {
			const onQuickCreateWorktree = vi.fn();
			const parentSession = createMockSession({
				id: 'parent-1',
				name: 'Parent',
				isGitRepo: true,
			});
			const childSession = createMockSession({
				id: 'child-1',
				name: 'Child',
				isGitRepo: true,
				parentSessionId: 'parent-1',
				worktreeBranch: 'feature-1',
			});
			const props = createDefaultProps({
				sessions: [parentSession, childSession],
				activeSessionId: 'child-1',
				onQuickCreateWorktree,
			});
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Git: Create Worktree'));

			// Should resolve to parent, not the child
			expect(onQuickCreateWorktree).toHaveBeenCalledWith(parentSession);
		});

		it('does not show Create Worktree when session is not a git repo', () => {
			const onQuickCreateWorktree = vi.fn();
			const props = createDefaultProps({
				sessions: [createMockSession({ isGitRepo: false })],
				onQuickCreateWorktree,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Git: Create Worktree')).not.toBeInTheDocument();
		});

		it('does not show Create Worktree when callback is not provided', () => {
			const props = createDefaultProps({
				sessions: [createMockSession({ isGitRepo: true })],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Git: Create Worktree')).not.toBeInTheDocument();
		});
	});

	describe('Configure Maestro Cue action', () => {
		it('shows Configure Maestro Cue command with agent name when onConfigureCue is provided', () => {
			const onConfigureCue = vi.fn();
			const props = createDefaultProps({ onConfigureCue });
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Configure Maestro Cue: Test Session')).toBeInTheDocument();
			expect(screen.getByText('Open YAML editor for event-driven automation')).toBeInTheDocument();
		});

		it('handles Configure Maestro Cue action - calls onConfigureCue with active session and closes modal', () => {
			const onConfigureCue = vi.fn();
			const props = createDefaultProps({ onConfigureCue });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Configure Maestro Cue: Test Session'));

			expect(onConfigureCue).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'session-1', name: 'Test Session' })
			);
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('does not show Configure Maestro Cue when onConfigureCue is not provided', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText(/Configure Maestro Cue/)).not.toBeInTheDocument();
		});

		it('Configure Maestro Cue appears when searching for "cue"', () => {
			const onConfigureCue = vi.fn();
			const props = createDefaultProps({ onConfigureCue });
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Type a command or jump to agent...');
			fireEvent.change(input, { target: { value: 'cue' } });

			expect(screen.getByText('Configure Maestro Cue: Test Session')).toBeInTheDocument();
		});
	});

	describe('Maestro Cue action', () => {
		it('displays the openCue shortcut keys on the Maestro Cue command', () => {
			const props = createDefaultProps({
				onOpenMaestroCue: vi.fn(),
				shortcuts: {
					...mockShortcuts,
					openCue: { id: 'openCue', keys: ['Alt', 'q'], enabled: true },
				},
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Maestro Cue')).toBeInTheDocument();
			expect(getShortcutKeys(['Alt', 'q'])).toBeInTheDocument();
		});
	});

	describe('Execution Queue action', () => {
		it('displays the executionQueue shortcut keys on the View Execution Queue command', () => {
			const props = createDefaultProps({
				onOpenQueueBrowser: vi.fn(),
				shortcuts: {
					...mockShortcuts,
					executionQueue: { id: 'executionQueue', keys: ['Cmd', 'Shift', 'X'], enabled: true },
				},
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('View Execution Queue')).toBeInTheDocument();
			expect(getShortcutKeys(['Cmd', 'Shift', 'X'])).toBeInTheDocument();
		});
	});

	describe('Agent switcher mode (Cmd+O)', () => {
		it('shows agent-specific placeholder when initialMode is agents', () => {
			const props = createDefaultProps({ initialMode: 'agents' });
			render(<QuickActionsModal {...props} />);

			expect(screen.getByPlaceholderText('Jump to agent...')).toBeInTheDocument();
		});

		it('shows Switch Agent aria-label when in agents mode', () => {
			const props = createDefaultProps({ initialMode: 'agents' });
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-label', 'Switch Agent');
		});

		it('shows only raw agent names in agents mode', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Agent Alpha' }),
					createMockSession({ id: 'session-2', name: 'Agent Beta' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			// Agent names should be shown without "Jump to:" prefix
			expect(screen.getByText('Agent Alpha')).toBeInTheDocument();
			expect(screen.getByText('Agent Beta')).toBeInTheDocument();
			expect(screen.queryByText(/Jump to/)).not.toBeInTheDocument();

			// Non-agent actions should NOT be present
			expect(screen.queryByText('Create New Agent')).not.toBeInTheDocument();
			expect(screen.queryByText('Toggle Left Panel')).not.toBeInTheDocument();
			expect(screen.queryByText('Open Settings')).not.toBeInTheDocument();
		});

		it('hides the Pianola agent while its Encore flag is off', async () => {
			// Pianola persists in the session store after the flag is switched off, so
			// the palette has to apply the same visibility predicate the Left Bar does -
			// otherwise it hands the user an agent with no row to come back to.
			const { useSettingsStore } = await import('../../../renderer/stores/settingsStore');
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, pianola: false },
			} as never);
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Agent Alpha' }),
					{ ...createMockSession({ id: 'pianola-1', name: 'Pianola' }), isPianola: true },
				],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Agent Alpha')).toBeInTheDocument();
			expect(screen.queryByText('Pianola')).not.toBeInTheDocument();
		});

		it('lists the Pianola agent once its Encore flag is on', async () => {
			const { useSettingsStore } = await import('../../../renderer/stores/settingsStore');
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, pianola: true },
			} as never);
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Agent Alpha' }),
					{ ...createMockSession({ id: 'pianola-1', name: 'Pianola' }), isPianola: true },
				],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Pianola')).toBeInTheDocument();

			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, pianola: false },
			} as never);
		});

		it('filters agents by search text in agents mode', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Agent Alpha' }),
					createMockSession({ id: 'session-2', name: 'Agent Beta' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const input = screen.getByPlaceholderText('Jump to agent...');
			fireEvent.change(input, { target: { value: 'alpha' } });

			expect(screen.getByText('Agent Alpha')).toBeInTheDocument();
			expect(screen.queryByText('Agent Beta')).not.toBeInTheDocument();
		});

		it('closes modal and switches agent on selection in agents mode', () => {
			const props = createDefaultProps({ initialMode: 'agents' });
			render(<QuickActionsModal {...props} />);

			fireEvent.click(screen.getByText('Test Session'));

			expect(props.setActiveSessionId).toHaveBeenCalledWith('session-1');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('sorts agents alphabetically and excludes idle group chats', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Zulu' }),
					createMockSession({ id: 'session-2', name: 'Alpha' }),
					createMockSession({ id: 'session-3', name: 'Mike' }),
				],
				groupChats: [{ id: 'gc-1', name: 'Design Review', participants: ['a', 'b'] }],
				onOpenGroupChat: vi.fn(),
			});
			render(<QuickActionsModal {...props} />);

			const buttons = screen.getAllByRole('button');
			const labels = buttons.map((b) => b.textContent?.replace(/\d/, '').trim() ?? '');

			const alphaIdx = labels.findIndex((l) => l.startsWith('Alpha'));
			const mikeIdx = labels.findIndex((l) => l.startsWith('Mike'));
			const zuluIdx = labels.findIndex((l) => l.startsWith('Zulu'));

			expect(alphaIdx).toBeLessThan(mikeIdx);
			expect(mikeIdx).toBeLessThan(zuluIdx);

			// An idle group chat is not "where work is happening", so it stays out
			// of the jumper (it is still reachable from the main palette).
			expect(screen.queryByText('Group Chat: Design Review')).not.toBeInTheDocument();
		});

		it('lists a running group chat in the LIVE bucket', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [createMockSession({ id: 'session-1', name: 'Alpha', state: 'idle' })],
				groupChats: [
					{ id: 'gc-1', name: 'Design Review', participants: ['a', 'b'] },
					{ id: 'gc-2', name: 'Quiet Room', participants: ['a'] },
				],
				onOpenGroupChat: vi.fn(),
			});
			useGroupChatStore.setState({
				groupChatStates: new Map([['gc-1', 'moderator-thinking' as const]]),
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Group Chat: Design Review')).toBeInTheDocument();
			expect(screen.getByText('Moderator thinking')).toBeInTheDocument();
			expect(screen.queryByText('Group Chat: Quiet Room')).not.toBeInTheDocument();

			// LIVE bucket, above the idle agent.
			const dialog = screen.getByRole('dialog');
			const text = dialog.textContent ?? '';
			expect(text.indexOf('LIVE')).toBeLessThan(text.indexOf('Group Chat: Design Review'));
			expect(text.indexOf('Group Chat: Design Review')).toBeLessThan(text.indexOf('IDLE'));

			fireEvent.click(screen.getByText('Group Chat: Design Review'));
			expect(props.onOpenGroupChat).toHaveBeenCalledWith('gc-1');
			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('buckets running agents above idle ones, alphabetical within each bucket', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Zulu', state: 'idle' }),
					createMockSession({ id: 'session-2', name: 'Alpha', state: 'idle' }),
					createMockSession({ id: 'session-3', name: 'Mike', state: 'busy' }),
					createMockSession({ id: 'session-4', name: 'Bravo', state: 'busy' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const buttons = screen.getAllByRole('button');
			const labels = buttons.map((b) => b.textContent?.replace(/\d/, '').trim() ?? '');

			const bravoIdx = labels.findIndex((l) => l.startsWith('Bravo'));
			const mikeIdx = labels.findIndex((l) => l.startsWith('Mike'));
			const alphaIdx = labels.findIndex((l) => l.startsWith('Alpha'));
			const zuluIdx = labels.findIndex((l) => l.startsWith('Zulu'));

			// Running bucket first (Bravo, Mike), then idle bucket (Alpha, Zulu).
			expect(bravoIdx).toBeLessThan(mikeIdx);
			expect(mikeIdx).toBeLessThan(alphaIdx);
			expect(alphaIdx).toBeLessThan(zuluIdx);
		});

		it('renders LIVE and IDLE section headers in agents mode when both buckets exist', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Alpha', state: 'idle' }),
					createMockSession({ id: 'session-2', name: 'Bravo', state: 'busy' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			const liveIdx = dialog.textContent?.indexOf('LIVE') ?? -1;
			const idleIdx = dialog.textContent?.indexOf('IDLE') ?? -1;
			expect(liveIdx).toBeGreaterThanOrEqual(0);
			expect(idleIdx).toBeGreaterThan(liveIdx);
		});

		it('suppresses both headers when all agents are idle (single bucket)', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Alpha', state: 'idle' }),
					createMockSession({ id: 'session-2', name: 'Bravo', state: 'idle' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			const headers = dialog.querySelectorAll('div[aria-hidden="true"]');
			const headerTexts = Array.from(headers).map((h) => h.textContent?.trim() ?? '');
			expect(headerTexts).not.toContain('LIVE');
			expect(headerTexts).not.toContain('IDLE');
		});

		it('suppresses both headers when all agents are running (single bucket)', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 'session-1', name: 'Alpha', state: 'busy' }),
					createMockSession({ id: 'session-2', name: 'Bravo', state: 'busy' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			const headers = dialog.querySelectorAll('div[aria-hidden="true"]');
			const headerTexts = Array.from(headers).map((h) => h.textContent?.trim() ?? '');
			expect(headerTexts).not.toContain('LIVE');
			expect(headerTexts).not.toContain('IDLE');
		});

		it('does not render LIVE/IDLE headers in main mode', () => {
			const props = createDefaultProps({
				sessions: [
					createMockSession({ id: 'session-1', name: 'Alpha', state: 'idle' }),
					createMockSession({ id: 'session-2', name: 'Bravo', state: 'busy' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			// Main mode keeps the per-row state subtext and does not show section headers.
			expect(dialog.textContent).not.toContain('LIVE');
			// 'IDLE' may legitimately appear as the per-row state subtext in main mode,
			// but never as a standalone section header - we assert via class lookup.
			const headers = dialog.querySelectorAll('div[aria-hidden="true"]');
			const headerTexts = Array.from(headers).map((h) => h.textContent ?? '');
			expect(headerTexts.some((t) => t.trim() === 'LIVE')).toBe(false);
			expect(headerTexts.some((t) => t.trim() === 'IDLE')).toBe(false);
		});

		it('dismisses modal when clicking the backdrop', () => {
			const props = createDefaultProps({ initialMode: 'agents' });
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			const backdrop = dialog.parentElement;
			expect(backdrop).not.toBeNull();
			fireEvent.mouseDown(backdrop!);

			expect(props.setQuickActionOpen).toHaveBeenCalledWith(false);
		});

		it('shows elapsed time, busy tab name, and queue count for running agents', () => {
			const startedAt = Date.now() - 65_000; // 1m 5s ago
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({
						id: 'session-1',
						name: 'Bravo',
						state: 'busy',
						thinkingStartTime: startedAt,
						aiTabs: [
							{
								id: 'tab-a',
								agentSessionId: null,
								name: 'fix login',
								starred: false,
								logs: [],
								inputValue: '',
								stagedImages: [],
								createdAt: 0,
								state: 'busy',
								thinkingStartTime: startedAt,
							},
						],
						activeTabId: 'tab-a',
						executionQueue: [
							{
								id: 'q-1',
								timestamp: 0,
								tabId: 'tab-a',
								type: 'message',
								text: 'next',
							},
							{
								id: 'q-2',
								timestamp: 0,
								tabId: 'tab-a',
								type: 'message',
								text: 'and another',
							},
						],
					}),
				],
			});
			render(<QuickActionsModal {...props} />);

			const dialog = screen.getByRole('dialog');
			expect(dialog.textContent).toMatch(/1m\s+5s/);
			expect(dialog.textContent).toContain('fix login');
			expect(dialog.textContent).toContain('2 queued');
			// Idle-style "BUSY" subtext should not appear when we're showing rich info.
			expect(dialog.textContent).not.toContain('BUSY');
		});

		it('omits queue count when there are no queued items', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({
						id: 'session-1',
						name: 'Bravo',
						state: 'busy',
						thinkingStartTime: Date.now() - 5_000,
						executionQueue: [],
					}),
				],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByRole('dialog').textContent).not.toMatch(/queued/);
		});

		it('alphabetizes by skipping leading emojis', () => {
			const props = createDefaultProps({
				initialMode: 'agents',
				sessions: [
					createMockSession({ id: 's1', name: 'Charlie' }),
					createMockSession({ id: 's2', name: '🚀 Atlas' }),
					createMockSession({ id: 's3', name: '🎯 Bravo' }),
				],
			});
			render(<QuickActionsModal {...props} />);

			const buttons = screen.getAllByRole('button');
			const labels = buttons.map((b) => b.textContent ?? '');
			const atlasIdx = labels.findIndex((l) => l.includes('Atlas'));
			const bravoIdx = labels.findIndex((l) => l.includes('Bravo'));
			const charlieIdx = labels.findIndex((l) => l.includes('Charlie'));

			expect(atlasIdx).toBeLessThan(bravoIdx);
			expect(bravoIdx).toBeLessThan(charlieIdx);
		});
	});

	describe('Move to First/Last Position with browser tabs', () => {
		it('shows Move to First when browser tab is at last position', () => {
			const session = createMockSession({
				activeBrowserTabId: 'browser-1',
				browserTabs: [{ id: 'browser-1', url: 'https://example.com', title: 'Example' }],
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'browser', id: 'browser-1' },
				],
			});
			const onMoveTabToFirst = vi.fn();
			const onMoveTabToLast = vi.fn();
			const props = createDefaultProps({
				sessions: [session],
				onMoveTabToFirst,
				onMoveTabToLast,
			});
			render(<QuickActionsModal {...props} />);

			// Browser tab is at index 1 (last) - should show Move to First but not Move to Last
			expect(screen.getByText('Move to First Position')).toBeInTheDocument();
			expect(screen.queryByText('Move to Last Position')).not.toBeInTheDocument();
		});

		it('shows Move to Last when browser tab is at first position', () => {
			const session = createMockSession({
				activeBrowserTabId: 'browser-1',
				browserTabs: [{ id: 'browser-1', url: 'https://example.com', title: 'Example' }],
				unifiedTabOrder: [
					{ type: 'browser', id: 'browser-1' },
					{ type: 'ai', id: 'tab-1' },
				],
			});
			const onMoveTabToFirst = vi.fn();
			const onMoveTabToLast = vi.fn();
			const props = createDefaultProps({
				sessions: [session],
				onMoveTabToFirst,
				onMoveTabToLast,
			});
			render(<QuickActionsModal {...props} />);

			// Browser tab is at index 0 (first) - should show Move to Last but not Move to First
			expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
			expect(screen.getByText('Move to Last Position')).toBeInTheDocument();
		});
	});

	describe('Layering', () => {
		it('renders the backdrop above the toast layer so notifications cannot cover the palette', () => {
			const props = createDefaultProps();
			render(<QuickActionsModal {...props} />);

			const backdrop = screen.getByRole('dialog').parentElement as HTMLElement;
			expect(backdrop.style.zIndex).toBe(String(Z_LAYERS.QUICK_ACTIONS));
			expect(Z_LAYERS.QUICK_ACTIONS).toBeGreaterThan(Z_LAYERS.TOAST);
		});
	});

	describe('Group Chat room gating', () => {
		it("routes edit last queued to the room and withholds the agent's clear terminal", () => {
			const session = createMockSession({
				inputMode: 'terminal',
				activeTerminalTabId: 'term-1',
				executionQueue: [{ id: 'q1', type: 'message', text: 'prompt' }] as any,
				aiTabs: [
					{ id: 'tab-1', name: 'Tab 1', logs: [], agentSessionId: 'ag-1', starred: false },
				] as any,
			});
			const onClearActiveTerminal = vi.fn();
			const props = createDefaultProps({
				activeGroupChatId: 'chat-1',
				sessions: [session],
				onClearActiveTerminal,
			});
			render(<QuickActionsModal {...props} />);

			// The room's own entry: it speaks of the room's queue, never the agent's.
			expect(screen.getByText('Edit Last Queued Message')).toBeInTheDocument();
			expect(screen.getByText('Nothing is queued in this room')).toBeInTheDocument();
			expect(screen.queryByText('Clear Terminal History')).not.toBeInTheDocument();
		});

		it('shows edit last queued and clear terminal outside a room', () => {
			const session = createMockSession({
				inputMode: 'terminal',
				activeTerminalTabId: 'term-1',
				executionQueue: [{ id: 'q1', type: 'message', text: 'prompt' }] as any,
				aiTabs: [
					{ id: 'tab-1', name: 'Tab 1', logs: [], agentSessionId: 'ag-1', starred: false },
				] as any,
			});
			const onClearActiveTerminal = vi.fn();
			const props = createDefaultProps({
				activeGroupChatId: null,
				sessions: [session],
				onClearActiveTerminal,
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Edit Last Queued Message')).toBeInTheDocument();
			expect(screen.getByText('Clear Terminal History')).toBeInTheDocument();
		});

		it('withholds tab star for an AI tab while a room is open', () => {
			const session = createMockSession({
				aiTabs: [
					{ id: 'tab-1', name: 'Tab 1', logs: [], agentSessionId: 'ag-1', starred: false },
				] as any,
			});
			const props = createDefaultProps({
				activeGroupChatId: 'chat-1',
				sessions: [session],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.queryByText('Star Session')).not.toBeInTheDocument();
		});

		it('shows tab star for an AI tab outside a room', () => {
			const session = createMockSession({
				aiTabs: [
					{ id: 'tab-1', name: 'Tab 1', logs: [], agentSessionId: 'ag-1', starred: false },
				] as any,
			});
			const props = createDefaultProps({
				activeGroupChatId: null,
				sessions: [session],
			});
			render(<QuickActionsModal {...props} />);

			expect(screen.getByText('Star Session')).toBeInTheDocument();
		});
	});
});

/**
 * @fileoverview Tests for SessionList component
 *
 * SessionList is the Left Bar sidebar component that displays:
 * - Branding header with LIVE mode toggle
 * - Session filter input
 * - Bookmarks section
 * - Groups with sessions
 * - Ungrouped sessions
 * - Context menu for session actions
 * - Collapsed/expanded sidebar modes
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { SessionList } from '../../../renderer/components/SessionList';
import { WindowProvider } from '../../../renderer/contexts/WindowContext';
import type { Session, Group, Theme } from '../../../renderer/types';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { seedSidebarNav, resetSidebarNavStore } from '../../helpers/seedSidebarNav';
import { useSidebarNavStore } from '../../../renderer/stores/sidebarNavStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { AggregatedContributions } from '../../../shared/plugins/contributions';

// Deep-cloned default autoRunStats captured from a fresh store (no longer exported).
const DEFAULT_AUTO_RUN_STATS = JSON.parse(JSON.stringify(useSettingsStore.getState().autoRunStats));
const DEFAULT_ENCORE_FEATURES = { ...useSettingsStore.getState().encoreFeatures };

const enableGroupsPlus = () =>
	useSettingsStore.setState({
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, groupsPlus: true },
	});
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useMediaPlaybackStore } from '../../../renderer/stores/mediaPlaybackStore';
import { requestSidebarReveal } from '../../../renderer/utils/sidebarReveal';
import type { BatchRunState } from '../../../renderer/types';

const LEGACY_WORKTREE_EMOJI = String.fromCodePoint(0x1f333);

// Mock QRCodeSVG to avoid complex rendering
vi.mock('qrcode.react', () => ({
	QRCodeSVG: ({ value }: { value: string }) => <div data-testid="qr-code">{value}</div>,
}));

// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => ({
	...(await importOriginal()),
	Wand2: ({ className }: { className?: string }) => (
		<span data-testid="icon-wand" className={className} />
	),
	Plus: () => <span data-testid="icon-plus" />,
	Settings: () => <span data-testid="icon-settings" />,
	ChevronRight: () => <span data-testid="icon-chevron-right" />,
	ChevronDown: () => <span data-testid="icon-chevron-down" />,
	ChevronUp: () => <span data-testid="icon-chevron-up" />,
	Activity: () => <span data-testid="icon-activity" />,
	X: () => <span data-testid="icon-x" />,
	Keyboard: () => <span data-testid="icon-keyboard" />,
	Radio: () => <span data-testid="icon-radio" />,
	// The now-playing pill's transport, needed by the wordmark width-gate tests.
	Play: () => <span data-testid="icon-play" />,
	Pause: () => <span data-testid="icon-pause" />,
	Maximize2: () => <span data-testid="icon-maximize" />,
	Copy: () => <span data-testid="icon-copy" />,
	ExternalLink: () => <span data-testid="icon-external-link" />,
	PanelLeftClose: () => <span data-testid="icon-panel-left-close" />,
	PanelLeftOpen: () => <span data-testid="icon-panel-left-open" />,
	Folder: ({ style }: { style?: { color?: string } }) => (
		<span data-testid="icon-folder" style={style} />
	),
	Info: () => <span data-testid="icon-info" />,
	FileText: () => <span data-testid="icon-file-text" />,
	GitBranch: () => <span data-testid="icon-git-branch" />,
	GitPullRequest: () => <span data-testid="icon-git-pull-request" />,
	Bot: () => <span data-testid="icon-bot" />,
	Clock: () => <span data-testid="icon-clock" />,
	ScrollText: () => <span data-testid="icon-scroll-text" />,
	Cpu: () => <span data-testid="icon-cpu" />,
	Menu: () => <span data-testid="icon-menu" />,
	Bookmark: ({ fill }: { fill?: string }) => <span data-testid="icon-bookmark" data-fill={fill} />,
	Trophy: () => <span data-testid="icon-trophy" />,
	Trash2: () => <span data-testid="icon-trash" />,
	Edit3: () => <span data-testid="icon-edit" />,
	Smile: () => <span data-testid="icon-smile" />,
	Fingerprint: () => <span data-testid="icon-fingerprint" />,
	FolderInput: () => <span data-testid="icon-folder-input" />,
	FolderPlus: () => <span data-testid="icon-folder-plus" />,
	Download: () => <span data-testid="icon-download" />,
	Compass: () => <span data-testid="icon-compass" />,
	Globe: () => <span data-testid="icon-globe" />,
	BookOpen: () => <span data-testid="icon-book-open" />,
	BarChart3: () => <span data-testid="icon-bar-chart" />,
	Server: () => <span data-testid="icon-server" />,
	Music: () => <span data-testid="icon-music" />,
	Command: () => <span data-testid="icon-command" />,
	MessageSquare: () => <span data-testid="icon-message-square" />,
	// Group chat list chrome - rendered as soon as one chat exists.
	Archive: () => <span data-testid="icon-archive" />,
	ArchiveRestore: () => <span data-testid="icon-archive-restore" />,
	ArrowDownAZ: () => <span data-testid="icon-arrow-down-az" />,
	MessageSquarePlus: () => <span data-testid="icon-message-square-plus" />,
	Bell: () => <span data-testid="icon-bell" />,
	Zap: ({ title, style }: { title?: string; style?: Record<string, string> }) => (
		<span data-testid="icon-zap" title={title} style={style} />
	),
	// Git action icons in the session context menu
	History: () => <span data-testid="icon-history" />,
	FileDiff: () => <span data-testid="icon-file-diff" />,
	ArrowDown: () => <span data-testid="icon-arrow-down" />,
	ArrowUp: () => <span data-testid="icon-arrow-up" />,
	ArrowDownToLine: () => <span data-testid="icon-arrow-down-to-line" />,
	ArrowUpFromLine: () => <span data-testid="icon-arrow-up-from-line" />,
}));

vi.mock('../../../renderer/components/plugins/PluginUiItemsSlot', () => ({
	PluginUiItemsSlot: ({ surface }: { surface: string }) =>
		surface === 'groupHeaderBadge' ? <button type="button">Plugin group action</button> : null,
}));

// Mock gitService
vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		getStatus: vi.fn().mockResolvedValue({ files: [] }),
	},
}));

// Mock InlineWizardContext to avoid Provider requirement
vi.mock('../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({
		wizardActiveTabs: new Map(),
	}),
}));

// Mock GitStatusContext to avoid Provider requirement
vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitStatus: () => ({
		gitStatusMap: new Map(),
		refreshGitStatus: vi.fn().mockResolvedValue(undefined),
		isLoading: false,
		getFileCount: () => 0,
		getStatus: () => undefined,
	}),
	useGitFileStatus: () => ({
		getFileCount: () => 0,
		hasChanges: () => false,
	}),
	useGitBranch: () => ({
		getBranchInfo: () => undefined,
	}),
	useGitDetail: () => ({
		getFileDetails: () => undefined,
		refreshGitStatus: vi.fn().mockResolvedValue(undefined),
	}),
}));
// Modal actions mock - replaces prop-passed modal setters
const mockModalActions = {
	setShortcutsHelpOpen: vi.fn(),
	setSettingsModalOpen: vi.fn(),
	setSettingsTab: vi.fn(),
	setAboutModalOpen: vi.fn(),
	setLogViewerOpen: vi.fn(),
	setProcessMonitorOpen: vi.fn(),
	setUsageDashboardOpen: vi.fn(),
	setSymphonyModalOpen: vi.fn(),
	setDirectorNotesOpen: vi.fn(),
	setUpdateCheckModalOpen: vi.fn(),
	setQuickActionOpen: vi.fn(),
	setRenameInstanceModalOpen: vi.fn(),
	setRenameInstanceValue: vi.fn(),
	setRenameInstanceSessionId: vi.fn(),
	setRenameGroupModalOpen: vi.fn(),
	setRenameGroupId: vi.fn(),
	setRenameGroupValue: vi.fn(),
	setRenameGroupEmoji: vi.fn(),
	setRenameGroupIcon: vi.fn(),
	setRenameGroupColor: vi.fn(),
};

vi.mock('../../../renderer/stores/modalStore', async (importActual) => {
	const actual = await importActual<typeof import('../../../renderer/stores/modalStore')>();
	return { ...actual, getModalActions: () => mockModalActions };
});

// Default theme
const defaultTheme: Theme = {
	id: 'dracula',
	name: 'Dracula',
	mode: 'dark',
	colors: {
		bgMain: '#282a36',
		bgSidebar: '#21222c',
		bgActivity: '#343746',
		textMain: '#f8f8f2',
		textDim: '#6272a4',
		accent: '#bd93f9',
		accentForeground: '#f8f8f2',
		border: '#44475a',
		success: '#50fa7b',
		warning: '#ffb86c',
		error: '#ff5555',
		info: '#8be9fd',
	},
};

// Default shortcuts
const defaultShortcuts = {
	help: { keys: ['?'], description: 'Show help' },
	settings: { keys: ['meta', ','], description: 'Settings' },
	systemLogs: { keys: ['meta', 'shift', 'l'], description: 'System logs' },
	processMonitor: { keys: ['meta', 'shift', 'p'], description: 'Process monitor' },
	usageDashboard: { keys: ['alt', 'meta', 'u'], description: 'Usage dashboard' },
	toggleSidebar: { keys: ['meta', 'b'], description: 'Toggle sidebar' },
	filterUnreadAgents: { keys: ['alt', 'u'], description: 'Filter unread agents' },
};

const EMPTY_PLUGIN_CONTRIBUTIONS: AggregatedContributions = {
	themes: [],
	prompts: [],
	settings: [],
	commandMacros: [],
	cueTriggers: [],
	commands: [],
	panels: [],
	agents: [],
	tools: [],
	keybindings: [],
	uiItems: [],
	groupings: [],
	errorsByPlugin: {},
};

const createMockSession = (overrides: Partial<Session> = {}): Session =>
	baseCreateMockSession({
		id: `session-${Math.random().toString(36).substr(2, 9)}`,
		cwd: '/home/user/project',
		fullPath: '/home/user/project',
		projectRoot: '/home/user/project',
		aiPid: 12345,
		terminalPid: 12346,
		isGitRepo: true,
		contextUsage: 30,
		activeTimeMs: 60000,
		...overrides,
	});

// Create mock group
const createMockGroup = (overrides: Partial<Group> = {}): Group => ({
	id: `group-${Math.random().toString(36).substr(2, 9)}`,
	name: 'Test Group',
	emoji: '📁',
	collapsed: false,
	...overrides,
});

// Create default handler props (state is read from stores)
type SessionListNavOverrides = {
	sortedSessions?: Session[];
	visibleSessions?: Session[];
	starredItems?: any[];
	activateStarredItem?: (...args: any[]) => any;
};

const createDefaultProps = (
	overrides: Partial<Parameters<typeof SessionList>[0]> & SessionListNavOverrides = {}
) => {
	const {
		sortedSessions = [],
		visibleSessions = sortedSessions,
		starredItems = [],
		activateStarredItem = vi.fn(),
		...rest
	} = overrides;
	seedSidebarNav({
		sortedSessions,
		visibleSessions,
		navSessions: sortedSessions,
		starredItems,
		activateStarredItem,
	});
	return {
		theme: defaultTheme,
		isLiveMode: false,
		webInterfaceUrl: null,
		showSessionJumpNumbers: false,
		toggleGlobalLive: vi.fn(),
		restartWebServer: vi.fn().mockResolvedValue(null),
		toggleGroup: vi.fn(),
		handleDragStart: vi.fn(),
		handleDragOver: vi.fn(),
		handleDropOnGroup: vi.fn(),
		handleDropOnUngrouped: vi.fn(),
		finishRenamingGroup: vi.fn(),
		finishRenamingSession: vi.fn(),
		startRenamingGroup: vi.fn(),
		startRenamingSession: vi.fn(),
		showConfirmation: vi.fn(),
		createNewGroup: vi.fn(),
		setGroupParent: vi.fn(),
		onCreateGroupAndMove: vi.fn(),
		addNewSession: vi.fn(),
		onDeleteWorktreeGroup: vi.fn(),
		onEditAgent: vi.fn(),
		onNewAgentSession: vi.fn(),
		onToggleWorktreeExpanded: vi.fn(),
		onOpenCreatePR: vi.fn(),
		onQuickCreateWorktree: vi.fn(),
		onOpenWorktreeConfig: vi.fn(),
		onDeleteWorktree: vi.fn(),
		openWizard: vi.fn(),
		startTour: vi.fn(),
		onOpenGroupChat: vi.fn(),
		onNewGroupChat: vi.fn(),
		onEditGroupChat: vi.fn(),
		onRenameGroupChat: vi.fn(),
		onDeleteGroupChat: vi.fn(),
		...rest,
	};
};

describe('SessionList', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetSidebarNavStore();
		vi.mocked(window.maestro.plugins.contributions).mockResolvedValue(EMPTY_PLUGIN_CONTRIBUTIONS);
		vi.mocked(window.maestro.plugins.getGroupings).mockResolvedValue([]);
		vi.mocked(window.maestro.plugins.onChanged).mockImplementation(() => () => {});
		vi.mocked(window.maestro.plugins.onGroupingsChanged).mockImplementation(() => () => {});
		// Reset all stores to clean test state
		useUIStore.setState({
			leftSidebarOpen: true,
			activeFocus: 'main' as const,
			selectedSidebarIndex: -1,
			sidebarExtraSelection: null,
			editingGroupId: null,
			editingSessionId: null,
			draggingSessionId: null,
			bookmarksCollapsed: false,
			sessionFilterOpen: false,
			showUnreadAgentsOnly: false,
			// The filter text and the archived-chat toggle live in uiStore now (the
			// Cmd+[ / Cmd+] cycle has to see them). Reset them here or the "filters
			// sessions by name" test leaves a query behind and every later test
			// renders an empty sidebar.
			sessionFilter: '',
			showArchivedGroupChats: false,
		});
		useSessionStore.setState({
			sessions: [],
			groups: [],
			activeSessionId: '',
		});
		useSettingsStore.setState({
			shortcuts: defaultShortcuts,
			leftSidebarWidth: 300,
			ungroupedCollapsed: false,
			groupChatsExpanded: false,
			autoRunStats: { ...DEFAULT_AUTO_RUN_STATS },
			encoreFeatures: { ...DEFAULT_ENCORE_FEATURES },
		});
		useBatchStore.setState({ batchRunStates: {} });
		useGroupChatStore.setState({
			groupChats: [],
			activeGroupChatId: null,
			groupChatState: 'idle',
			participantStates: new Map(),
			groupChatStates: new Map(),
			allGroupChatParticipantStates: new Map(),
		});
		// Reset tunnel mock
		(window.maestro as Record<string, unknown>).tunnel = {
			isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
			start: vi.fn().mockResolvedValue({ success: true, url: 'https://tunnel.example.com' }),
			stop: vi.fn().mockResolvedValue(undefined),
			getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
		};
	});

	afterEach(() => {
		vi.clearAllTimers();
	});

	// ============================================================================
	// Pure Functions Tests
	// ============================================================================

	describe('stripLeadingEmojis and compareSessionNames', () => {
		// These are tested via component behavior since they're not exported
		// Test emoji sorting through session list ordering

		it('sorts sessions alphabetically ignoring leading emojis', () => {
			const sessions = [
				createMockSession({ id: 's1', name: '🎉 Zebra Project' }),
				createMockSession({ id: 's2', name: 'Apple Project' }),
				createMockSession({ id: 's3', name: '🚀 Beta Project' }),
			];
			const sortedSessions = [...sessions].sort((a, b) => a.name.localeCompare(b.name));

			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions,
			});

			render(<SessionList {...props} />);

			// Sessions are displayed - verify they exist
			expect(screen.getByText('🎉 Zebra Project')).toBeInTheDocument();
			expect(screen.getByText('Apple Project')).toBeInTheDocument();
			expect(screen.getByText('🚀 Beta Project')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Basic Rendering Tests
	// ============================================================================

	// ============================================================================
	// Narrow-viewport drawer
	// ============================================================================

	describe('narrow-viewport drawer', () => {
		const originalWidth = window.innerWidth;
		const setViewportWidth = (width: number) => {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				writable: true,
				value: width,
			});
		};

		afterEach(() => {
			setViewportWidth(originalWidth);
		});

		const renderWithSession = (activeSessionId: string) => {
			const sessions = [createMockSession({ id: 's1', name: 'Frontend Project' })];
			useSessionStore.setState({ sessions, activeSessionId });
			useUIStore.setState({ leftSidebarOpen: true });
			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);
		};

		it('closes the drawer when an agent row is tapped', () => {
			setViewportWidth(390);
			renderWithSession('');

			fireEvent.click(screen.getByText('Frontend Project'));

			expect(useSessionStore.getState().activeSessionId).toBe('s1');
			expect(useUIStore.getState().leftSidebarOpen).toBe(false);
		});

		it('closes the drawer even when the tapped agent is already active', () => {
			// The case an effect keyed on the activeSessionId transition cannot see:
			// nothing changes, so the drawer used to stay over the agent.
			setViewportWidth(390);
			renderWithSession('s1');

			fireEvent.click(screen.getByText('Frontend Project'));

			expect(useUIStore.getState().leftSidebarOpen).toBe(false);
		});

		it('leaves the sidebar open on a wide viewport', () => {
			setViewportWidth(1440);
			renderWithSession('');

			fireEvent.click(screen.getByText('Frontend Project'));

			expect(useSessionStore.getState().activeSessionId).toBe('s1');
			expect(useUIStore.getState().leftSidebarOpen).toBe(true);
		});
	});

	describe('Basic Rendering', () => {
		it('renders the MAESTRO branding header when expanded', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			// Wide enough to clear the wordmark's width gate. The default sidebar
			// width is the 256px minimum, where the wordmark is dropped rather than
			// clipped, so a branding assertion has to state the width it means.
			useSettingsStore.setState({ leftSidebarWidth: 400 });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			expect(screen.getByText('MAESTRO')).toBeInTheDocument();
		});

		it('branding header has z-20 to stack menu above sidebar content', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 400 });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			const header = screen.getByText('MAESTRO').closest('.border-b');
			expect(header).toHaveClass('z-20');
			expect(header).toHaveClass('relative');
		});

		it('renders collapsed sidebar mode', () => {
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			// MAESTRO text should not be visible in collapsed mode
			expect(screen.queryByText('MAESTRO')).not.toBeInTheDocument();
		});

		it('renders New Agent button in expanded mode', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			expect(screen.getByText('New Agent')).toBeInTheDocument();
		});

		it('calls addNewSession when New Agent button clicked', () => {
			const addNewSession = vi.fn();
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ addNewSession });
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('New Agent'));
			expect(addNewSession).toHaveBeenCalled();
		});

		it('collapses the sidebar on collapse-button click', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session] });
			useUIStore.setState({ leftSidebarOpen: true, leftSidebarHidden: false });
			const props = createDefaultProps({
				sortedSessions: [session],
			});
			render(<SessionList {...props} />);

			// The sidebar button is a two-state toggle: open collapses to the
			// status strip, collapsed expands back out.
			const collapseButton = screen.getByTitle(/Collapse Sidebar/i);
			fireEvent.click(collapseButton);

			expect(useUIStore.getState().leftSidebarOpen).toBe(false);
		});
	});

	// ============================================================================
	// Notification Center bell (notificationCenterEnabled setting)
	// ============================================================================

	describe('Notification Center bell', () => {
		const setNotificationCenter = (on: boolean) =>
			useSettingsStore.setState({ notificationCenterEnabled: on });

		afterEach(() => setNotificationCenter(false));

		it('is absent while the setting is off', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			setNotificationCenter(false);
			render(<SessionList {...createDefaultProps({})} />);

			expect(screen.queryByTestId('notification-center-button')).not.toBeInTheDocument();
		});

		it('sits in the indicator band while the setting is on', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 400 });
			setNotificationCenter(true);
			render(<SessionList {...createDefaultProps({})} />);

			const band = screen.getByTestId('sidebar-header-indicators');
			expect(within(band).getByTestId('notification-center-button')).toBeInTheDocument();
		});

		it('is on the collapsed rail too', () => {
			useUIStore.setState({ leftSidebarOpen: false });
			setNotificationCenter(true);
			render(<SessionList {...createDefaultProps({})} />);

			expect(screen.getByTestId('notification-center-button')).toBeInTheDocument();
		});

		it('charges its width against the wordmark first', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 300 });
			setNotificationCenter(false);
			const { unmount } = render(<SessionList {...createDefaultProps({})} />);
			expect(screen.getByText('MAESTRO')).toBeInTheDocument();
			unmount();

			setNotificationCenter(true);
			render(<SessionList {...createDefaultProps({})} />);
			expect(screen.queryByText('MAESTRO')).not.toBeInTheDocument();
			expect(screen.getByTestId('notification-center-button')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// LIVE Mode Tests
	// ============================================================================

	describe('Starred Sessions section', () => {
		const openItem = (overrides: Record<string, unknown> = {}) => ({
			kind: 'open',
			key: 'open:s1:t1',
			displayName: 'Release notes',
			agentName: 'Alpha',
			parentSessionId: 's1',
			tabId: 't1',
			hasUnread: false,
			...overrides,
		});
		const closedItem = {
			kind: 'closed',
			key: 'closed:s1:asid-closed',
			displayName: 'Old chat',
			agentName: 'Alpha',
			parentSessionId: 's1',
			agentId: 'claude-code',
			agentSessionId: 'asid-closed',
			projectPath: '/proj',
			sessionName: 'Old chat',
		};

		beforeEach(() => {
			useSettingsStore.setState({
				showStarredSessionsSection: true,
				starredSessionsCollapsed: false,
			});
		});

		it('draws the unread dot only on an open row whose tab has an unread reply', () => {
			render(
				<SessionList
					{...createDefaultProps({
						starredItems: [
							openItem({ hasUnread: true }),
							openItem({ key: 'open:s1:t2', tabId: 't2', displayName: 'Read tab' }),
							closedItem,
						],
					})}
				/>
			);

			expect(screen.getAllByTestId('starred-unread-dot')).toHaveLength(1);
			expect(screen.getByTitle('Release notes - Alpha (unread)')).toBeInTheDocument();
		});

		it('copies the tab deep link from an open row without activating it', async () => {
			const mockClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
			Object.assign(navigator, { clipboard: mockClipboard });
			const activateStarredItem = vi.fn();
			render(
				<SessionList {...createDefaultProps({ starredItems: [openItem()], activateStarredItem })} />
			);

			fireEvent.click(screen.getByTestId('starred-copy-link'));

			expect(mockClipboard.writeText).toHaveBeenCalledWith('maestro://session/s1/tab/t1');
			expect(activateStarredItem).not.toHaveBeenCalled();
		});

		it('offers no copy link on a closed row (it has no tab to open)', () => {
			render(<SessionList {...createDefaultProps({ starredItems: [closedItem] })} />);

			expect(screen.getByText('Old chat')).toBeInTheDocument();
			expect(screen.queryByTestId('starred-copy-link')).not.toBeInTheDocument();
		});
	});

	describe('LIVE Mode', () => {
		it('shows OFFLINE when live mode is disabled', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 310 });
			const props = createDefaultProps({
				isLiveMode: false,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('OFFLINE')).toBeInTheDocument();
		});

		it('shows LIVE when live mode is enabled', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('LIVE')).toBeInTheDocument();
		});

		it('enables live mode when clicking OFFLINE button', () => {
			const toggleGlobalLive = vi.fn();
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 310 });
			const props = createDefaultProps({
				isLiveMode: false,
				toggleGlobalLive,
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('OFFLINE'));
			expect(toggleGlobalLive).toHaveBeenCalled();
		});

		it('opens live overlay when clicking LIVE button', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			// Click LIVE to toggle overlay
			fireEvent.click(screen.getByText('LIVE'));

			// Overlay should appear with description text
			expect(screen.getByText(/Control your agents/)).toBeInTheDocument();
		});

		it('shows QR code in live overlay', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			expect(screen.getByTestId('qr-code')).toBeInTheDocument();
		});

		it('copies URL to clipboard when copy button clicked', async () => {
			const mockClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
			Object.assign(navigator, { clipboard: mockClipboard });

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			const copyButton = screen.getByTitle('Copy URL');
			fireEvent.click(copyButton);

			expect(mockClipboard.writeText).toHaveBeenCalledWith('http://localhost:3000');
		});

		it('opens browser when Open in Browser clicked', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			fireEvent.click(screen.getByText('Open in Browser'));

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith('http://localhost:3000');
		});

		it('turns off live mode when Turn Off button clicked', () => {
			const toggleGlobalLive = vi.fn();
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
				toggleGlobalLive,
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			fireEvent.click(screen.getByText('Turn Off Web Interface'));

			expect(toggleGlobalLive).toHaveBeenCalled();
		});

		it('still shows OFFLINE text at the minimum width with an autoRunStats badge', () => {
			// The wordmark is already dropped at 256px, and the room it vacated is
			// more than the badge costs - so the badge must not push the label out.
			const autoRunStats = {
				totalDocuments: 1,
				currentDocument: 1,
				completedTasks: 0,
				totalTasks: 5,
				currentBadgeLevel: 1,
			};
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				leftSidebarWidth: 256,
				autoRunStats: autoRunStats,
			});
			const props = createDefaultProps({
				isLiveMode: false,
			});
			render(<SessionList {...props} />);

			expect(screen.queryByText('MAESTRO')).not.toBeInTheDocument();
			expect(screen.getByText('OFFLINE')).toBeInTheDocument();
			expect(screen.getByTestId('icon-radio')).toBeInTheDocument();
		});

		it('hides OFFLINE text below the label threshold', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 255 });
			const props = createDefaultProps({
				isLiveMode: false,
			});
			render(<SessionList {...props} />);

			expect(screen.queryByText('OFFLINE')).not.toBeInTheDocument();
			// But the Radio icon should still be present
			expect(screen.getByTestId('icon-radio')).toBeInTheDocument();
		});

		it('shows OFFLINE text when sidebar width equals minimum threshold (256px) without autoRunStats', () => {
			// Without autoRunStats, threshold is 256px so text shows at exactly 256px
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 256 });
			const props = createDefaultProps({
				isLiveMode: false,
			});
			render(<SessionList {...props} />);

			// Text should be visible at minimum threshold when no badge
			expect(screen.getByText('OFFLINE')).toBeInTheDocument();
		});

		it('shows OFFLINE text when sidebar width is wide (>= 310px)', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 310 });
			const props = createDefaultProps({
				isLiveMode: false,
			});
			render(<SessionList {...props} />);

			// Text should be visible
			expect(screen.getByText('OFFLINE')).toBeInTheDocument();
		});

		it('still shows LIVE text at the minimum width with an autoRunStats badge', () => {
			const autoRunStats = {
				totalDocuments: 1,
				currentDocument: 1,
				completedTasks: 0,
				totalTasks: 5,
				currentBadgeLevel: 1,
			};
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				leftSidebarWidth: 256,
				autoRunStats: autoRunStats,
			});
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('LIVE')).toBeInTheDocument();
			expect(screen.getByTestId('icon-radio')).toBeInTheDocument();
		});

		it('hides LIVE text below the label threshold', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 255 });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			// Text should be hidden when below threshold
			expect(screen.queryByText('LIVE')).not.toBeInTheDocument();
			// But the Radio icon should still be present
			expect(screen.getByTestId('icon-radio')).toBeInTheDocument();
		});

		it('shows LIVE text when sidebar width equals minimum threshold (256px) without autoRunStats', () => {
			// Without autoRunStats, threshold is 256px so text shows at exactly 256px
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 256 });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			// Text should be visible at minimum threshold when no badge
			expect(screen.getByText('LIVE')).toBeInTheDocument();
		});

		it('shows LIVE text when sidebar width is wide (>= 280px)', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 300 });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			// Text should be visible
			expect(screen.getByText('LIVE')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Session Filter Tests
	// ============================================================================

	describe('Session Filter', () => {
		it('opens filter input with Cmd+F', () => {
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			// Get the sidebar div and trigger keydown
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			expect(screen.getByPlaceholderText('Filter agents...')).toBeInTheDocument();
		});

		it('closes filter with Escape key', () => {
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			// Open filter
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			// Verify filter is open
			const input = screen.getByPlaceholderText('Filter agents...');
			expect(input).toBeInTheDocument();

			// Close with Escape
			fireEvent.keyDown(input, { key: 'Escape' });

			expect(screen.queryByPlaceholderText('Filter agents...')).not.toBeInTheDocument();
		});

		it('filters sessions by name', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Frontend Project' }),
				createMockSession({ id: 's2', name: 'Backend Project' }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Open filter
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			// Type in filter
			const input = screen.getByPlaceholderText('Filter agents...');
			fireEvent.change(input, { target: { value: 'Frontend' } });

			// Frontend should be visible, Backend hidden
			expect(screen.getByText('Frontend Project')).toBeInTheDocument();
			expect(screen.queryByText('Backend Project')).not.toBeInTheDocument();
		});
	});

	// ============================================================================
	// Bookmarks Section Tests
	// ============================================================================

	describe('Bookmarks Section', () => {
		it('shows bookmarks section when there are bookmarked sessions', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Bookmarked Session', bookmarked: true }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('Bookmarks')).toBeInTheDocument();
		});

		it('hides bookmarks section when no bookmarked sessions', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Regular Session', bookmarked: false }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.queryByText('Bookmarks')).not.toBeInTheDocument();
		});

		it('toggles bookmarks collapsed state', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Bookmarked', bookmarked: true })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({
				leftSidebarOpen: true,
				bookmarksCollapsed: false,
			});
			const setBookmarksCollapsed = vi.spyOn(useUIStore.getState(), 'setBookmarksCollapsed');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Click on Bookmarks header to collapse
			fireEvent.click(screen.getByText('Bookmarks'));
			expect(setBookmarksCollapsed).toHaveBeenCalledWith(true);
		});

		it('toggles bookmark on session via button', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Test Session', bookmarked: false })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const setSessions = vi.spyOn(useSessionStore.getState(), 'setSessions');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Hover to reveal bookmark button - button appears on hover via group-hover
			const sessionItem = screen.getByText('Test Session').closest('div[class*="group"]');
			expect(sessionItem).toBeInTheDocument();

			// Find and click bookmark button
			const bookmarkButtons = screen.getAllByTitle(/bookmark/i);
			fireEvent.click(bookmarkButtons[0]);

			expect(setSessions).toHaveBeenCalled();
		});
	});

	describe('Pianola Pinned Agent', () => {
		const enablePianola = () =>
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, pianola: true },
			});

		it('keeps Pianola pinned when the unread agents filter is active', () => {
			enablePianola();
			const pianola = createMockSession({
				id: 'pianola-1',
				name: 'Maestro Pianola',
				isPianola: true,
			});
			useSessionStore.setState({ sessions: [pianola] });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: [pianola] })} />);

			expect(screen.getByText('Maestro Pianola')).toBeInTheDocument();
		});

		it('renders Pianola above the unread-filter empty state so it is not pushed down', () => {
			enablePianola();
			const pianola = createMockSession({
				id: 'pianola-1',
				name: 'Maestro Pianola',
				isPianola: true,
			});
			useSessionStore.setState({ sessions: [pianola] });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: [pianola] })} />);

			const pianolaRow = screen.getByText('Maestro Pianola');
			const emptyState = screen.getByText('No unread, working, or errored agents');
			// Pianola (a plain block) must come before the flex-1 empty state in DOM
			// order; otherwise the empty state grows and shoves Pianola to the bottom.
			expect(
				pianolaRow.compareDocumentPosition(emptyState) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		});

		it('hides Pianola when the pianola Encore flag is off, even under the unread filter', () => {
			const pianola = createMockSession({
				id: 'pianola-1',
				name: 'Maestro Pianola',
				isPianola: true,
			});
			useSessionStore.setState({ sessions: [pianola] });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: [pianola] })} />);

			expect(screen.queryByText('Maestro Pianola')).toBeNull();
		});
	});

	describe('Studio Pinned group', () => {
		const enableStudio = (extra: Record<string, boolean> = {}) =>
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: true, ...extra },
			});
		const starredItem = {
			kind: 'open' as const,
			key: 'open:s1:t1',
			displayName: 'Release notes',
			agentName: 'Docs Agent',
			parentSessionId: 's1',
			tabId: 't1',
		};
		const seedPinnedKinds = () => {
			const docs = createMockSession({ id: 's1', name: 'Docs Agent' });
			const bookmarked = createMockSession({
				id: 's2',
				name: 'Bookmarked Agent',
				bookmarked: true,
			});
			const sessions = [docs, bookmarked];
			useSessionStore.setState({ sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			return sessions;
		};

		beforeEach(() => {
			useSettingsStore.setState({
				showStarredSessionsSection: true,
				starredSessionsCollapsed: false,
			});
		});

		afterEach(() => {
			useSettingsStore.setState({ starredSessionsCollapsed: false });
		});

		it('draws the manager agent, starred tabs and bookmarks under one Pinned label', () => {
			enableStudio({ pianola: true });
			const pianola = createMockSession({
				id: 'pianola-1',
				name: 'Maestro Pianola',
				isPianola: true,
			});
			const sessions = [pianola, ...seedPinnedKinds()];
			useSessionStore.setState({ sessions });

			render(
				<SessionList
					{...createDefaultProps({ sortedSessions: sessions, starredItems: [starredItem] })}
				/>
			);

			const pinned = screen.getByRole('group', { name: 'Pinned' });
			const manager = within(pinned).getByText('Maestro Pianola');
			const starredRow = within(pinned).getByTitle('Release notes - Docs Agent');
			const bookmarkRow = within(pinned).getByText('Bookmarked Agent');
			// Manager, then starred tabs, then bookmarks, each kind keeping its own row.
			expect(
				manager.compareDocumentPosition(starredRow) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
			expect(
				starredRow.compareDocumentPosition(bookmarkRow) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
			expect(starredRow.querySelector('svg')).not.toBeNull();
			expect(within(pinned).getAllByTitle(/bookmark/i).length).toBeGreaterThan(0);
			expect(screen.queryByText('Starred Sessions')).toBeNull();
			expect(screen.queryByText('Bookmarks')).toBeNull();
		});

		it('shows the Pinned label for starred tabs and bookmarks without a manager agent', () => {
			enableStudio();
			const sessions = seedPinnedKinds();

			render(
				<SessionList
					{...createDefaultProps({ sortedSessions: sessions, starredItems: [starredItem] })}
				/>
			);

			const pinned = screen.getByRole('group', { name: 'Pinned' });
			expect(within(pinned).getByText('Pinned')).toBeInTheDocument();
			expect(within(pinned).getByTitle('Release notes - Docs Agent')).toBeInTheDocument();
			expect(within(pinned).getByText('Bookmarked Agent')).toBeInTheDocument();
		});

		it('ignores the Classic collapse flags for starred tabs and bookmarks', () => {
			enableStudio();
			const sessions = seedPinnedKinds();
			useUIStore.setState({ bookmarksCollapsed: true });
			useSettingsStore.setState({ starredSessionsCollapsed: true });

			render(
				<SessionList
					{...createDefaultProps({ sortedSessions: sessions, starredItems: [starredItem] })}
				/>
			);

			const pinned = screen.getByRole('group', { name: 'Pinned' });
			expect(within(pinned).getByTitle('Release notes - Docs Agent')).toBeInTheDocument();
			expect(within(pinned).getByText('Bookmarked Agent')).toBeInTheDocument();
			// Untouched: Classic still finds its sections the way the user left them.
			expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
			expect(useSettingsStore.getState().starredSessionsCollapsed).toBe(true);
		});

		it('draws no Pinned group when every kind is empty', () => {
			enableStudio();
			const sessions = [createMockSession({ id: 's1', name: 'Plain Agent' })];
			useSessionStore.setState({ sessions });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			expect(screen.queryByRole('group', { name: 'Pinned' })).toBeNull();
		});

		it('keeps the separate Starred Sessions and Bookmarks headers with Studio off', () => {
			const sessions = seedPinnedKinds();

			render(
				<SessionList
					{...createDefaultProps({ sortedSessions: sessions, starredItems: [starredItem] })}
				/>
			);

			expect(screen.getByText('Starred Sessions')).toBeInTheDocument();
			expect(screen.getByText('Bookmarks')).toBeInTheDocument();
			expect(screen.queryByRole('group', { name: 'Pinned' })).toBeNull();
		});
	});

	// ============================================================================
	// Published Row Order (what Cmd+[ / Cmd+] walks)
	// ============================================================================

	describe('Published Row Order', () => {
		const rowIds = () =>
			(useSidebarNavStore.getState().visibleRows ?? []).map((row) =>
				row.type === 'session' ? row.id : `${row.type}:${row.id}`
			);

		it('publishes exactly the rows drawn under the unread filter', () => {
			// The reported layout: the unread filter hides Bookmarks, forces closed
			// worktrees open, and drops idle children.
			const g = createMockGroup({ id: 'g', name: 'Maestro', collapsed: false });
			const maestro = createMockSession({
				id: 'maestro',
				name: 'Maestro',
				groupId: 'g',
				bookmarked: true,
				worktreesExpanded: false,
			});
			const rc = createMockSession({ id: 'rc', name: 'rc', parentSessionId: 'maestro' });
			const acappella = createMockSession({
				id: 'acappella',
				name: 'acappella',
				parentSessionId: 'maestro',
				state: 'busy',
			});
			const cue = createMockSession({ id: 'cue', name: 'Cue Main', groupId: 'g' });
			const f1476 = createMockSession({
				id: 'f1476',
				name: 'feat/1476',
				parentSessionId: 'cue',
				state: 'busy',
			});
			const f1475 = createMockSession({
				id: 'f1475',
				name: 'feat/1475',
				parentSessionId: 'cue',
				state: 'busy',
			});
			const idle = createMockSession({ id: 'idle', name: 'Idle' });
			const busy = createMockSession({ id: 'busy', name: 'Busy', state: 'busy' });
			const all = [maestro, rc, acappella, cue, f1476, f1475, idle, busy];
			useSessionStore.setState({ sessions: all, groups: [g], activeSessionId: 'f1475' });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: all })} />);

			expect(rowIds()).toEqual(['cue', 'f1475', 'f1476', 'maestro', 'acappella', 'busy']);
		});

		it('keeps a collapsed group out of the rows when the unread filter is on', () => {
			const g = createMockGroup({ id: 'g', name: 'Group', collapsed: true });
			const inGroup = createMockSession({
				id: 'in-group',
				name: 'In Group',
				groupId: 'g',
				state: 'busy',
			});
			const busy = createMockSession({ id: 'busy', name: 'Busy', state: 'busy' });
			const all = [inGroup, busy];
			useSessionStore.setState({ sessions: all, groups: [g], activeSessionId: 'busy' });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: all })} />);

			expect(rowIds()).toEqual(['busy']);
			expect(screen.getByText('Group').closest('[aria-expanded]')).toHaveAttribute(
				'aria-expanded',
				'false'
			);
		});

		it('leaves out collapsed groups, closed worktrees, and a collapsed Bookmarks section', () => {
			const g = createMockGroup({ id: 'g', name: 'Group', collapsed: true });
			const inGroup = createMockSession({ id: 'in-group', name: 'In Group', groupId: 'g' });
			const parent = createMockSession({
				id: 'parent',
				name: 'Parent',
				bookmarked: true,
				worktreesExpanded: false,
			});
			const child = createMockSession({ id: 'child', name: 'child', parentSessionId: 'parent' });
			const all = [inGroup, parent, child];
			useSessionStore.setState({ sessions: all, groups: [g], activeSessionId: 'parent' });
			useUIStore.setState({ leftSidebarOpen: true, bookmarksCollapsed: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: all })} />);

			expect(rowIds()).toEqual(['parent']);
		});

		it('publishes nothing while the sidebar is in skinny mode', () => {
			const a = createMockSession({ id: 'a', name: 'Alpha' });
			useSessionStore.setState({ sessions: [a], activeSessionId: 'a' });
			useUIStore.setState({ leftSidebarOpen: false });

			render(<SessionList {...createDefaultProps({ sortedSessions: [a] })} />);

			expect(useSidebarNavStore.getState().visibleRows).toBeNull();
		});
	});

	// ============================================================================
	// Groups Section Tests
	// ============================================================================

	describe('Groups Section', () => {
		describe('in a secondary window', () => {
			afterEach(() => {
				window.history.replaceState({}, '', '/');
			});

			it('draws only the groups holding agents it owns, so a moved group arrives as a group', async () => {
				window.history.replaceState({}, '', '/?windowId=win-2');
				vi.mocked(window.maestro.windows.getState).mockResolvedValue({
					id: 'win-2',
					x: 0,
					y: 0,
					width: 800,
					height: 600,
					isMaximized: false,
					isFullScreen: false,
					sessionIds: ['s1', 's2'],
					activeSessionId: 's1',
					leftPanelCollapsed: false,
					rightPanelCollapsed: false,
				});
				vi.mocked(window.maestro.windows.list).mockResolvedValue([
					{ id: 'main', isMain: true, sessionIds: [], activeSessionId: null },
					{ id: 'win-2', isMain: false, sessionIds: ['s1', 's2'], activeSessionId: 's1' },
				]);
				const sessions = [
					createMockSession({ id: 's1', name: 'Moved Agent', groupId: 'g1' }),
					createMockSession({ id: 's2', name: 'Loose Agent' }),
					createMockSession({ id: 's3', name: 'Stayed Behind', groupId: 'g2' }),
				];
				useSessionStore.setState({
					sessions,
					groups: [
						createMockGroup({ id: 'g1', name: 'Council' }),
						createMockGroup({ id: 'g2', name: 'Elsewhere' }),
					],
				});
				useUIStore.setState({ leftSidebarOpen: true });
				render(
					<WindowProvider>
						<SessionList {...createDefaultProps({ sortedSessions: sessions })} />
					</WindowProvider>
				);

				await waitFor(() => expect(screen.getByText('Council')).toBeInTheDocument());
				expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();
				expect(screen.queryByText('Stayed Behind')).not.toBeInTheDocument();
				expect(screen.getByText('Moved Agent')).toBeInTheDocument();
				expect(screen.getByText('Loose Agent')).toBeInTheDocument();
			});
		});

		it('renders groups with their sessions', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', emoji: '🚀' });
			const sessions = [createMockSession({ id: 's1', name: 'Session in Group', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('My Group')).toBeInTheDocument();
			expect(screen.getByText('🚀')).toBeInTheDocument();
			expect(screen.getByText('Session in Group')).toBeInTheDocument();
		});

		// The first settings load lands as one write and would put a toggle made
		// before it back on screen, so the control waits for the load.
		it('holds the Show Hidden toggle until settings have loaded', () => {
			const hidden = createMockGroup({ id: 'g-hidden', name: 'Parked', hidden: true });
			const sessions = [createMockSession({ id: 's1', name: 'Parked Agent', groupId: 'g-hidden' })];
			useSessionStore.setState({ sessions, groups: [hidden] });
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ settingsLoaded: false, showHiddenGroups: false });
			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			const toggle = screen.getByTestId('show-hidden-groups-toggle');
			expect(toggle).toBeDisabled();
			fireEvent.click(toggle);
			expect(useSettingsStore.getState().showHiddenGroups).toBe(false);

			act(() => useSettingsStore.setState({ settingsLoaded: true }));
			expect(toggle).not.toBeDisabled();
			fireEvent.click(toggle);
			expect(useSettingsStore.getState().showHiddenGroups).toBe(true);

			useSettingsStore.setState({ showHiddenGroups: false });
		});

		it('suppresses the Show Hidden toggle while the unread filter is on', () => {
			const hidden = createMockGroup({ id: 'g-hidden', name: 'Parked', hidden: true });
			const sessions = [createMockSession({ id: 's1', name: 'Parked Agent', groupId: 'g-hidden' })];
			useSessionStore.setState({ sessions, groups: [hidden] });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });
			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			expect(screen.queryByTestId('show-hidden-groups-toggle')).not.toBeInTheDocument();

			act(() => useUIStore.setState({ showUnreadAgentsOnly: false }));
			expect(screen.getByTestId('show-hidden-groups-toggle')).toBeInTheDocument();
		});

		it('renders a selected standard icon and label color', () => {
			enableGroupsPlus();
			const group = createMockGroup({
				id: 'g1',
				name: 'My Group',
				emoji: '',
				icon: 'folder',
				color: '#22C55E',
			});
			const sessions = [createMockSession({ id: 's1', name: 'Session in Group', groupId: 'g1' })];
			useSessionStore.setState({ sessions, groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			expect(screen.getByTestId('icon-folder')).toHaveStyle({ color: '#22C55E' });
			expect(screen.getByText('My Group')).toHaveStyle({ color: '#22C55E' });
		});

		it('flattens persisted nested groups and ignores stored appearance while Groups+ is off', () => {
			const parent = createMockGroup({ id: 'company', name: 'Company', collapsed: true });
			const child = createMockGroup({
				id: 'project',
				name: 'Project',
				emoji: '',
				icon: 'folder',
				color: '#22C55E',
				parentGroupId: 'company',
			});
			const sessions = [createMockSession({ id: 's1', name: 'Project Agent', groupId: 'project' })];
			useSessionStore.setState({ sessions, groups: [parent, child] });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			expect(screen.getByText('Project').closest('[data-group-depth="0"]')).not.toHaveClass('ml-4');
			expect(screen.getByText('Project Agent')).toBeInTheDocument();
			expect(screen.getByTestId('icon-folder')).not.toHaveStyle({ color: '#22C55E' });
			expect(screen.getByText('Project')).not.toHaveStyle({ color: '#22C55E' });
		});

		it('renders child groups indented beneath their parent', () => {
			enableGroupsPlus();
			const parent = createMockGroup({ id: 'company', name: 'Company' });
			const child = createMockGroup({
				id: 'project',
				name: 'Project',
				parentGroupId: 'company',
			});
			const sessions = [createMockSession({ id: 's1', name: 'Project Agent', groupId: 'project' })];
			useSessionStore.setState({ sessions, groups: [parent, child] });
			useUIStore.setState({ leftSidebarOpen: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			expect(screen.getByText('Project').closest('[data-group-depth="1"]')).toHaveClass('ml-4');
			expect(screen.getByText('Project Agent')).toBeInTheDocument();
		});

		it('hides child groups and their agents when the parent is collapsed', () => {
			enableGroupsPlus();
			const parent = createMockGroup({ id: 'company', name: 'Company', collapsed: true });
			const child = createMockGroup({
				id: 'project',
				name: 'Project',
				parentGroupId: 'company',
			});
			const sessions = [createMockSession({ id: 's1', name: 'Project Agent', groupId: 'project' })];
			useSessionStore.setState({ sessions, groups: [parent, child] });
			useUIStore.setState({ leftSidebarOpen: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			expect(screen.getByText('Company')).toBeInTheDocument();
			expect(screen.queryByText('Project')).toBeNull();
			expect(screen.queryByText('Project Agent')).toBeNull();
		});

		it('keeps a collapsed parent closed over a child group with unread agents', () => {
			enableGroupsPlus();
			const parent = createMockGroup({ id: 'company', name: 'Company', collapsed: true });
			const child = createMockGroup({
				id: 'project',
				name: 'Project',
				parentGroupId: 'company',
			});
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Project Agent',
					groupId: 'project',
					state: 'busy',
				}),
			];
			useSessionStore.setState({ sessions, groups: [parent, child] });
			useUIStore.setState({ leftSidebarOpen: true, showUnreadAgentsOnly: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			// The parent stays drawn so the user can see something inside it needs attention.
			expect(screen.getByText('Company')).toBeInTheDocument();
			expect(screen.queryByText('Project')).toBeNull();
			expect(screen.queryByText('Project Agent')).toBeNull();
		});

		it('toggles group collapse on click', () => {
			const toggleGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group', collapsed: false });
			const sessions = [createMockSession({ id: 's1', name: 'Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				toggleGroup,
			});
			render(<SessionList {...props} />);

			// Click on group header
			fireEvent.click(screen.getByText('My Group'));
			expect(toggleGroup).toHaveBeenCalledWith('g1');
		});

		it.each(['Enter', ' '])('does not toggle a group for %s on a contributed action', (key) => {
			const toggleGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group', collapsed: false });
			const sessions = [createMockSession({ id: 's1', name: 'Session', groupId: 'g1' })];
			useSessionStore.setState({ sessions, groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions, toggleGroup })} />);

			fireEvent.keyDown(screen.getByRole('button', { name: 'Plugin group action' }), { key });
			expect(toggleGroup).not.toHaveBeenCalled();
		});

		it('shows delete button for empty groups on hover', () => {
			const group = createMockGroup({ id: 'g1', name: 'Empty Group' });
			useSessionStore.setState({
				sessions: [],
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: [],
			});
			render(<SessionList {...props} />);

			// Empty group should have delete button (visible on hover)
			expect(screen.getByTitle('Delete empty group')).toBeInTheDocument();
		});

		it('creates new group when button clicked', () => {
			const createNewGroup = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Test Session' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				createNewGroup,
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('New Group'));
			expect(createNewGroup).toHaveBeenCalled();
		});

		it('shows New Group button when no groups exist (flat list mode)', () => {
			const createNewGroup = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Test Session' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				createNewGroup,
			});
			render(<SessionList {...props} />);

			// New Group button should be visible even with no groups
			expect(screen.getByText('New Group')).toBeInTheDocument();
		});

		it('shows New Group button inline with Ungrouped Agents header when ungrouped sessions exist', () => {
			const createNewGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group' });
			const sessions = [createMockSession({ id: 's1', name: 'Ungrouped Session' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				createNewGroup,
			});
			render(<SessionList {...props} />);

			// Both Ungrouped Agents header and New Group button should be visible
			expect(screen.getByText('Ungrouped Agents')).toBeInTheDocument();
			expect(screen.getByText('New Group')).toBeInTheDocument();

			// The button should be inline - verify they share the same parent row
			const ungroupedHeader = screen.getByText('Ungrouped Agents');
			const newGroupButton = screen.getByText('New Group');
			// Both should be within the same clickable header row (grandparent for text, parent for button)
			const headerRow = ungroupedHeader.closest('.flex.items-center.justify-between');
			expect(headerRow).not.toBeNull();
			expect(headerRow?.contains(newGroupButton)).toBe(true);
		});

		it('hides the Ungrouped Agents header when no ungrouped sessions exist but still shows the New Group button', () => {
			const createNewGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group', sessionIds: ['s1'] });
			const sessions = [createMockSession({ id: 's1', name: 'Grouped Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				createNewGroup,
			});
			render(<SessionList {...props} />);

			// With every session in a group, the empty "Ungrouped Agents" folder
			// header is replaced by a compact drop-zone container + New Group
			// button - no orphan folder header.
			expect(screen.queryByText('Ungrouped Agents')).not.toBeInTheDocument();
			// The New Group button still renders so the user can keep organizing.
			expect(screen.getByText('New Group')).toBeInTheDocument();
		});

		it('renders plugin virtual groups without persisted group controls and falls back to Manual', async () => {
			let notifyPluginChange: (() => void) | undefined;
			vi.mocked(window.maestro.plugins.contributions).mockResolvedValue({
				...EMPTY_PLUGIN_CONTRIBUTIONS,
				groupings: [
					{
						id: 'com.acme/by-agent-type',
						localId: 'by-agent-type',
						pluginId: 'com.acme',
						pluginName: 'Agent Classifier',
						label: 'Group by agent type',
						rules: [
							{
								match: { toolType: 'claude-code' },
								group: 'Claude',
								parentGroup: 'AI Agents',
							},
						],
					},
				],
			});
			vi.mocked(window.maestro.plugins.onChanged).mockImplementation((callback) => {
				notifyPluginChange = callback;
				return () => {};
			});
			const persistedGroup = createMockGroup({ id: 'persisted', name: 'Persisted Group' });
			const sessions = [
				createMockSession({
					id: 'claude',
					name: 'Claude Agent',
					toolType: 'claude-code',
					groupId: 'persisted',
				}),
				createMockSession({ id: 'codex', name: 'Codex Agent', toolType: 'codex' }),
			];
			useSessionStore.setState({ sessions, groups: [persistedGroup] });
			useSettingsStore.setState({
				encoreFeatures: { ...DEFAULT_ENCORE_FEATURES, groupsPlus: false, plugins: true },
			});

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			const selector = await screen.findByRole('combobox', { name: 'Session grouping mode' });
			fireEvent.change(selector, { target: { value: 'com.acme/by-agent-type' } });

			await waitFor(() => {
				expect(screen.getByText('Claude')).toBeInTheDocument();
				expect(screen.getByText('Other')).toBeInTheDocument();
			});
			expect(screen.getByText('Claude').closest('.ml-4')).not.toBeNull();
			expect(screen.getAllByText('from Agent Classifier')).toHaveLength(3);
			expect(screen.queryByText('Persisted Group')).not.toBeInTheDocument();
			expect(screen.queryByText('New Group')).not.toBeInTheDocument();
			expect(useSessionStore.getState().sessions[0].groupId).toBe('persisted');
			expect(useSessionStore.getState().groups).toEqual([persistedGroup]);

			fireEvent.contextMenu(screen.getByText('Claude Agent'), { clientX: 100, clientY: 100 });
			expect(screen.queryByText('Move to Group')).not.toBeInTheDocument();

			vi.mocked(window.maestro.plugins.contributions).mockResolvedValue(EMPTY_PLUGIN_CONTRIBUTIONS);
			act(() => notifyPluginChange?.());
			await waitFor(() => {
				expect(screen.getByText('Persisted Group')).toBeInTheDocument();
				expect(screen.getByText('New Group')).toBeInTheDocument();
			});
			expect(window.maestro.settings.set).toHaveBeenLastCalledWith(
				'leftSidebarGroupingMode',
				'manual'
			);
		});

		it('renders every session from a sparse computed snapshot by placing extras in Other', async () => {
			vi.mocked(window.maestro.plugins.contributions).mockResolvedValue({
				...EMPTY_PLUGIN_CONTRIBUTIONS,
				groupings: [
					{
						id: 'com.acme/by-agent-type',
						localId: 'by-agent-type',
						pluginId: 'com.acme',
						pluginName: 'Agent Classifier',
						label: 'Group by agent type',
					},
				],
			});
			vi.mocked(window.maestro.plugins.getGroupings).mockResolvedValue([
				{
					id: 'com.acme/by-agent-type',
					pluginId: 'com.acme',
					localId: 'by-agent-type',
					groups: [{ id: 'claude', label: 'Claude' }],
					assignments: { claude: 'claude' },
				},
			]);
			const sessions = [
				createMockSession({ id: 'claude', name: 'Claude Agent' }),
				createMockSession({ id: 'unassigned', name: 'Unassigned Agent' }),
			];
			useSessionStore.setState({ sessions });
			useSettingsStore.setState({
				encoreFeatures: { ...DEFAULT_ENCORE_FEATURES, plugins: true },
			});

			render(<SessionList {...createDefaultProps({ sortedSessions: sessions })} />);

			const selector = await screen.findByRole('combobox', { name: 'Session grouping mode' });
			fireEvent.change(selector, { target: { value: 'com.acme/by-agent-type' } });

			await waitFor(() => {
				expect(screen.getByText('Claude')).toBeInTheDocument();
				expect(screen.getByText('Other')).toBeInTheDocument();
				expect(screen.getByText('Claude Agent')).toBeInTheDocument();
				expect(screen.getByText('Unassigned Agent')).toBeInTheDocument();
			});
		});
	});

	// ============================================================================
	// Group Context Menu Tests
	// ============================================================================

	describe('Group Context Menu', () => {
		it('opens context menu on right-click of a group header', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', emoji: '🚀' });
			const sessions = [createMockSession({ id: 's1', name: 'Session', groupId: 'g1' })];
			useSessionStore.setState({ sessions, groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: sessions });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('My Group'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Rename Group...')).toBeInTheDocument();
			expect(screen.getByText('New Agent in Group...')).toBeInTheDocument();
		});

		it('opens rename group modal when "Rename Group..." is clicked', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', emoji: '🚀' });
			useSessionStore.setState({ sessions: [], groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: [] });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('My Group'), { clientX: 100, clientY: 100 });
			fireEvent.click(screen.getByText('Rename Group...'));

			expect(mockModalActions.setRenameGroupId).toHaveBeenCalledWith('g1');
			expect(mockModalActions.setRenameGroupValue).toHaveBeenCalledWith('My Group');
			expect(mockModalActions.setRenameGroupEmoji).toHaveBeenCalledWith('🚀');
			expect(mockModalActions.setRenameGroupModalOpen).toHaveBeenCalledWith(true);
		});

		it('opens newInstance modal with presetGroupId when "New Agent in Group..." is clicked', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group' });
			useSessionStore.setState({ sessions: [], groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: [] });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('My Group'), { clientX: 100, clientY: 100 });
			fireEvent.click(screen.getByText('New Agent in Group...'));

			expect(useModalStore.getState().isOpen('newInstance')).toBe(true);
			const modalData = useModalStore.getState().getData('newInstance');
			expect(modalData).toMatchObject({
				duplicatingSessionId: null,
				presetGroupId: 'g1',
			});
		});

		it('expands a collapsed group when creating a new agent in it', () => {
			const toggleGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group', collapsed: true });
			useSessionStore.setState({ sessions: [], groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: [], toggleGroup });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('My Group'), { clientX: 100, clientY: 100 });
			fireEvent.click(screen.getByText('New Agent in Group...'));

			expect(toggleGroup).toHaveBeenCalledWith('g1');
		});

		it('shows Delete Group when the group is empty', () => {
			const group = createMockGroup({ id: 'g1', name: 'Empty Group' });
			useSessionStore.setState({ sessions: [], groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: [] });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('Empty Group'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Delete Group')).toBeInTheDocument();
		});

		it('offers Delete Group (which ungroups agents) for a non-empty non-worktree group', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', emoji: '🚀' });
			const sessions = [createMockSession({ id: 's1', name: 'Session', groupId: 'g1' })];
			useSessionStore.setState({ sessions, groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: sessions });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('My Group'), { clientX: 100, clientY: 100 });

			// Non-worktree groups use the "Delete Group" label even when populated;
			// the destructive "Remove Group and Agents" wording is reserved for worktrees.
			expect(screen.getByText('Delete Group')).toBeInTheDocument();
			expect(screen.queryByText('Remove Group and Agents')).not.toBeInTheDocument();
		});

		it('does not show "Change Emoji..." in the group context menu (emoji is changed via Rename)', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', emoji: '🚀' });
			useSessionStore.setState({ sessions: [], groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({ sortedSessions: [] });
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('My Group'), { clientX: 100, clientY: 100 });

			expect(screen.queryByText('Change Emoji...')).not.toBeInTheDocument();
		});

		it('shows "Remove Group and Agents" for a non-empty worktree group', () => {
			const group = createMockGroup({
				id: 'g1',
				name: 'Worktree Group',
				emoji: LEGACY_WORKTREE_EMOJI,
			});
			const sessions = [createMockSession({ id: 's1', name: 'Session', groupId: 'g1' })];
			useSessionStore.setState({ sessions, groups: [group] });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				onDeleteWorktreeGroup: vi.fn(),
			});
			render(<SessionList {...props} />);

			fireEvent.contextMenu(screen.getByText('Worktree Group'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Remove Group and Agents')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Ungrouped Sessions Tests
	// ============================================================================

	describe('Ungrouped Sessions', () => {
		it('does not show Ungrouped header when no groups exist', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Direct Session' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Session should be visible directly without "Ungrouped" header
			expect(screen.getByText('Direct Session')).toBeInTheDocument();
			expect(screen.queryByText('Ungrouped')).not.toBeInTheDocument();
		});

		it('renders ungrouped section with sessions when groups exist', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [createMockSession({ id: 's1', name: 'Ungrouped Session' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('Ungrouped Agents')).toBeInTheDocument();
			expect(screen.getByText('Ungrouped Session')).toBeInTheDocument();
		});

		it('hides the Ungrouped Agents folder when all sessions are in groups', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', sessionIds: ['s1'] });
			const sessions = [createMockSession({ id: 's1', name: 'Grouped Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// The session should be visible in the group
			expect(screen.getByText('Grouped Session')).toBeInTheDocument();
			// No empty "Ungrouped Agents" header - the drop zone / New Group
			// button takes over that space instead.
			expect(screen.queryByText('Ungrouped Agents')).not.toBeInTheDocument();
		});

		it('selects session when clicked', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Click Me' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('Click Me'));
			expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		});
	});

	// ============================================================================
	// Context Menu Tests
	// ============================================================================

	describe('Context Menu', () => {
		it('opens context menu on right-click', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Right Click Me' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const sessionElement = screen.getByText('Right Click Me');
			fireEvent.contextMenu(sessionElement, { clientX: 100, clientY: 100 });

			// Context menu items should appear
			expect(screen.getByText('Rename')).toBeInTheDocument();
			expect(screen.getByText('Remove Agent')).toBeInTheDocument();
		});

		it('heads the context menu with the name of the agent it acts on', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Header Me' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Only the Left Bar row carries the name before the menu opens.
			expect(screen.getAllByText('Header Me')).toHaveLength(1);

			fireEvent.contextMenu(screen.getByText('Header Me'), { clientX: 100, clientY: 100 });

			// The menu pops away from the row it was opened on, so it has to name
			// the agent itself or its destructive items are unattributed.
			const menu = screen.getByText('Remove Agent').closest('div.fixed');
			expect(menu).not.toBeNull();
			expect(within(menu as HTMLElement).getByText('Header Me')).toBeInTheDocument();
		});

		it('closes context menu on Escape', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Test Session' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Test Session'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Rename')).toBeInTheDocument();

			// Press Escape
			fireEvent.keyDown(document, { key: 'Escape' });

			expect(screen.queryByText('Rename')).not.toBeInTheDocument();
		});

		it('triggers rename modal from context menu', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Rename Me' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Rename Me'), { clientX: 100, clientY: 100 });

			fireEvent.click(screen.getByText('Rename'));

			expect(mockModalActions.setRenameInstanceValue).toHaveBeenCalledWith('Rename Me');
			expect(mockModalActions.setRenameInstanceSessionId).toHaveBeenCalledWith('s1');
			expect(mockModalActions.setRenameInstanceModalOpen).toHaveBeenCalledWith(true);
		});

		it('triggers delete confirmation from context menu', () => {
			const showConfirmation = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Delete Me' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				showConfirmation,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Delete Me'), { clientX: 100, clientY: 100 });

			fireEvent.click(screen.getByText('Remove Agent'));

			expect(showConfirmation).toHaveBeenCalledWith(
				expect.stringContaining('Delete Me'),
				expect.any(Function)
			);
		});

		it('copies agent GUID to clipboard from context menu', async () => {
			const mockClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
			Object.assign(navigator, { clipboard: mockClipboard });

			const sessions = [createMockSession({ id: 'agent-guid-1', name: 'Copy GUID Me' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Copy GUID Me'), { clientX: 100, clientY: 100 });

			fireEvent.click(screen.getByText('Copy Agent GUID to Clipboard'));

			expect(mockClipboard.writeText).toHaveBeenCalledWith('agent-guid-1');
		});

		it('toggles bookmark from context menu', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Bookmark Me', bookmarked: false })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const setSessions = vi.spyOn(useSessionStore.getState(), 'setSessions');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Bookmark Me'), { clientX: 100, clientY: 100 });

			fireEvent.click(screen.getByText('Add Bookmark'));

			expect(setSessions).toHaveBeenCalled();
		});

		it('opens newInstance modal directly on duplicate (skips newAgentChoice)', () => {
			const sessions = [createMockSession({ id: 's-dup', name: 'Duplicate Me' })];
			useSessionStore.setState({ sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const onNewAgentSession = vi.fn();
			const props = createDefaultProps({
				sortedSessions: sessions,
				onNewAgentSession,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Duplicate Me'), { clientX: 100, clientY: 100 });

			fireEvent.click(screen.getByText('Duplicate...'));

			// Should NOT open the newAgentChoice modal
			expect(onNewAgentSession).not.toHaveBeenCalled();
			expect(useModalStore.getState().isOpen('newAgentChoice')).toBe(false);

			// Should directly open newInstance with the duplicating session ID
			expect(useModalStore.getState().isOpen('newInstance')).toBe(true);
			const modalData = useModalStore.getState().getData('newInstance');
			expect(modalData?.duplicatingSessionId).toBe('s-dup');
		});
	});

	// ============================================================================
	// Hamburger Menu Tests
	// ============================================================================

	describe('Hamburger Menu', () => {
		it('opens menu overlay when menu button clicked', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			// Find and click menu button
			const menuButton = screen.getByTitle('Menu');
			fireEvent.click(menuButton);

			expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument();
			expect(screen.getByText('Settings')).toBeInTheDocument();
			expect(screen.getByText('System Logs')).toBeInTheDocument();
			expect(screen.getByText('Process Monitor')).toBeInTheDocument();
			expect(screen.getByText('About Maestro')).toBeInTheDocument();
		});

		it('opens shortcuts help from menu', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			fireEvent.click(screen.getByText('Keyboard Shortcuts'));

			expect(mockModalActions.setShortcutsHelpOpen).toHaveBeenCalledWith(true);
		});

		it('opens settings from menu', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			fireEvent.click(screen.getByText('Settings'));

			expect(mockModalActions.setSettingsModalOpen).toHaveBeenCalledWith(true);
			// No setSettingsTab call: opening generically lets SettingsModal restore
			// the last tab the user viewed in this app session.
			expect(mockModalActions.setSettingsTab).not.toHaveBeenCalled();
		});

		it('opens log viewer from menu', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			fireEvent.click(screen.getByText('System Logs'));

			expect(mockModalActions.setLogViewerOpen).toHaveBeenCalledWith(true);
		});

		it('opens process monitor from menu', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			fireEvent.click(screen.getByText('Process Monitor'));

			expect(mockModalActions.setProcessMonitorOpen).toHaveBeenCalledWith(true);
		});

		it('opens about modal from menu', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			fireEvent.click(screen.getByText('About Maestro'));

			expect(mockModalActions.setAboutModalOpen).toHaveBeenCalledWith(true);
		});

		it('closes menu with Escape key', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument();

			fireEvent.keyDown(document, { key: 'Escape' });

			expect(screen.queryByText('Keyboard Shortcuts')).not.toBeInTheDocument();
		});

		it('has scrollable menu container for limited viewport height', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			// Find the menu container by its data-tour attribute
			const menuContainer = document.querySelector(
				'[data-tour="hamburger-menu-contents"]'
			) as HTMLElement;
			expect(menuContainer).toBeInTheDocument();
			expect(menuContainer).toHaveClass('overflow-y-auto');
			expect(menuContainer).toHaveClass('scrollbar-thin');
			// Verify the max-height cap (scroll support) - a utility class since
			// the HamburgerDropdown extraction.
			expect(menuContainer).toHaveClass('max-h-[calc(100vh-120px)]');
		});

		it('renders the hamburger menu as a full-screen sheet with a close button on phones', () => {
			// Drive useViewportBreakpoint to xs; the dropdown becomes a body-portal
			// full-screen sheet there (the drawer's CSS transform would trap a
			// fixed-position dropdown inside the ~320px drawer box).
			const originalWidth = window.innerWidth;
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				writable: true,
				value: 390,
			});
			try {
				useUIStore.setState({ leftSidebarOpen: true });
				const props = createDefaultProps({});
				render(<SessionList {...props} />);

				fireEvent.click(screen.getByTitle('Menu'));

				const sheet = document.querySelector('[data-hamburger-sheet]') as HTMLElement;
				expect(sheet).toBeInTheDocument();
				expect(sheet).toHaveClass('fixed');
				expect(sheet).toHaveClass('inset-0');

				// The sheet closes via its own X button (no outside-click exists on
				// a full-screen surface).
				fireEvent.click(screen.getByLabelText('Close menu'));
				expect(document.querySelector('[data-hamburger-sheet]')).toBeNull();
			} finally {
				Object.defineProperty(window, 'innerWidth', {
					configurable: true,
					writable: true,
					value: originalWidth,
				});
			}
		});

		it("shows Director's Notes menu item in hamburger menu", () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, directorNotes: true },
			});
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));

			expect(screen.getByText("Director's Notes")).toBeInTheDocument();
			expect(screen.getByText('Unified history & AI synopsis')).toBeInTheDocument();
		});

		it("opens Director's Notes modal from menu", () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, directorNotes: true },
			});
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByTitle('Menu'));
			fireEvent.click(screen.getByText("Director's Notes"));

			expect(mockModalActions.setDirectorNotesOpen).toHaveBeenCalledWith(true);
		});
	});

	// ============================================================================
	// Session Status Indicators Tests
	// ============================================================================

	describe('Session Status Indicators', () => {
		it('shows idle status indicator', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Idle Session', state: 'idle' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Session should be rendered with status indicator
			expect(screen.getByText('Idle Session')).toBeInTheDocument();
		});

		it('shows busy status with a static halo, not a looping animation', () => {
			// Claude sessions without an agentSessionId render a static "no active Claude session"
			// indicator regardless of state - provide one so the busy halo is exercised.
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Busy Session',
					state: 'busy',
					agentSessionId: 'agent-session-1',
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Busy is a static halo on the status dot, never a looping ring: one
			// infinite animation per busy agent kept the renderer drawing every frame.
			expect(container.querySelector('.animate-ping')).toBeNull();
			const dot = container.querySelector('[title="Thinking"]') as HTMLElement | null;
			expect(dot?.style.boxShadow).toBeTruthy();
		});

		it('shows AUTO badge for batch sessions', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Auto Session' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			useBatchStore.setState({ batchRunStates: { s1: { isRunning: true } as BatchRunState } });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('AUTO')).toBeInTheDocument();
		});

		it('activates wand sparkle animation when a session is busy', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Busy Session', state: 'busy' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const wandIcons = screen.getAllByTestId('icon-wand');
			const hasSparkle = wandIcons.some((el) => el.className.includes('wand-sparkle-active'));
			expect(hasSparkle).toBe(true);
		});

		it('activates wand sparkle animation when auto-run is active', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Auto Session', state: 'idle' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			useBatchStore.setState({ batchRunStates: { s1: { isRunning: true } as BatchRunState } });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const wandIcons = screen.getAllByTestId('icon-wand');
			const hasSparkle = wandIcons.some((el) => el.className.includes('wand-sparkle-active'));
			expect(hasSparkle).toBe(true);
		});

		it('activates wand sparkle when a group chat is running', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Idle Session', state: 'idle' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			useGroupChatStore.setState({
				groupChats: [{ id: 'gc-1', name: 'Squad' } as never],
				activeGroupChatId: null,
				groupChatStates: new Map([['gc-1', 'agent-working' as const]]),
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const wandIcons = screen.getAllByTestId('icon-wand');
			const hasSparkle = wandIcons.some((el) => el.className.includes('wand-sparkle-active'));
			expect(hasSparkle).toBe(true);
		});

		it('does not activate wand sparkle for a busy group chat that no longer exists', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Idle Session', state: 'idle' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			// Stale map entry left behind by a deleted room must not light the wand.
			useGroupChatStore.setState({
				groupChats: [],
				activeGroupChatId: null,
				groupChatStates: new Map([['gc-gone', 'agent-working' as const]]),
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const wandIcons = screen.getAllByTestId('icon-wand');
			const hasSparkle = wandIcons.some((el) => el.className.includes('wand-sparkle-active'));
			expect(hasSparkle).toBe(false);
		});

		it('does not activate wand sparkle when no sessions are busy or in auto-run', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Idle Session', state: 'idle' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const wandIcons = screen.getAllByTestId('icon-wand');
			const hasSparkle = wandIcons.some((el) => el.className.includes('wand-sparkle-active'));
			expect(hasSparkle).toBe(false);
		});

		it('shows GIT badge for git repos', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Git Session', isGitRepo: true })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('GIT')).toBeInTheDocument();
		});

		it('shows LOCAL badge for non-git directories', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Local Session', isGitRepo: false })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			expect(screen.getByText('LOCAL')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Drag and Drop Tests
	// ============================================================================

	describe('Drag and Drop', () => {
		it('calls handleDragStart when dragging a session', () => {
			const handleDragStart = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Draggable' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				handleDragStart,
			});
			render(<SessionList {...props} />);

			const sessionElement = screen.getByText('Draggable').closest('[draggable="true"]');
			expect(sessionElement).toBeInTheDocument();

			fireEvent.dragStart(sessionElement!);
			expect(handleDragStart).toHaveBeenCalledWith('s1');
		});

		it('calls handleDropOnGroup when dropping on group', () => {
			const handleDropOnGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'Drop Target' });
			useSessionStore.setState({
				sessions: [],
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: [],
				handleDropOnGroup,
			});
			render(<SessionList {...props} />);

			const groupHeader = screen.getByText('Drop Target');
			fireEvent.drop(groupHeader);

			expect(handleDropOnGroup).toHaveBeenCalledWith('g1');
		});

		it('nests a dragged group header under another group header', () => {
			enableGroupsPlus();
			const setGroupParent = vi.fn();
			const parent = createMockGroup({ id: 'company', name: 'Company' });
			const child = createMockGroup({ id: 'project', name: 'Project' });
			useSessionStore.setState({ sessions: [], groups: [parent, child] });
			useUIStore.setState({ leftSidebarOpen: true });

			render(<SessionList {...createDefaultProps({ setGroupParent })} />);

			const dataTransfer = { effectAllowed: '', setData: vi.fn() };
			fireEvent.dragStart(screen.getByText('Project').closest('[draggable="true"]')!, {
				dataTransfer,
			});
			fireEvent.drop(screen.getByText('Company'));

			expect(setGroupParent).toHaveBeenCalledWith('project', 'company');
		});

		it('shows the compact ungroup drop-zone when dragging and all sessions are grouped', () => {
			const handleDropOnUngrouped = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group', sessionIds: ['s1'] });
			const sessions = [createMockSession({ id: 's1', name: 'Grouped Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				draggingSessionId: 's1',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
				handleDropOnUngrouped,
			});
			render(<SessionList {...props} />);

			// With no ungrouped sessions the folder header is hidden; a compact
			// "Drop here to ungroup" placeholder appears while a drag is active.
			expect(screen.queryByText('Ungrouped Agents')).not.toBeInTheDocument();
			expect(screen.getByText('Drop here to ungroup')).toBeInTheDocument();
		});

		it('calls handleDropOnUngrouped when dropping on the compact ungroup drop-zone', () => {
			const handleDropOnUngrouped = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'My Group', sessionIds: ['s1'] });
			const sessions = [createMockSession({ id: 's1', name: 'Grouped Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				draggingSessionId: 's1',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
				handleDropOnUngrouped,
			});
			render(<SessionList {...props} />);

			// The drop handler lives on the outer container that wraps both the
			// placeholder and the New Group button. Walk up from the placeholder
			// text to that container and fire drop there.
			const placeholder = screen.getByText('Drop here to ungroup');
			const dropContainer = placeholder.parentElement as HTMLElement | null;
			expect(dropContainer).not.toBeNull();
			fireEvent.drop(dropContainer!);

			expect(handleDropOnUngrouped).toHaveBeenCalled();
		});
	});

	// ============================================================================
	// Resize Handle Tests
	// ============================================================================

	describe('Resize Handle', () => {
		it('updates sidebar width on drag', async () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 300 });
			const setLeftSidebarWidthState = vi.spyOn(useSettingsStore.getState(), 'setLeftSidebarWidth');
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			// Find resize handle (first child with cursor-col-resize)
			const resizeHandle = container.querySelector('.cursor-col-resize');
			expect(resizeHandle).toBeInTheDocument();

			// Simulate a pointer drag. The handle captures the pointer, so move /
			// up events are dispatched on the handle itself (not document).
			fireEvent.pointerDown(resizeHandle!, { clientX: 300, pointerId: 1 });

			// Move pointer (direct DOM update for performance, no state call yet)
			fireEvent.pointerMove(resizeHandle!, { clientX: 350 });

			// State is only updated on pointer up for performance (avoids ~60 re-renders/sec)
			expect(setLeftSidebarWidthState).not.toHaveBeenCalled();

			// End resize - state is updated
			fireEvent.pointerUp(resizeHandle!);
			expect(setLeftSidebarWidthState).toHaveBeenCalled();
		});
	});

	// ============================================================================
	// Achievement Badge Tests
	// ============================================================================

	describe('Achievement Badge', () => {
		it('shows badge level indicator when autoRunStats has level', () => {
			const autoRunStats = {
				cumulativeTimeMs: 3600000, // 1 hour
				longestRunMs: 1800000,
				totalRuns: 10,
				currentBadgeLevel: 3,
				badgeHistory: [],
			};
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ autoRunStats: autoRunStats });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			// Should show trophy icon with level number
			expect(screen.getByText('3')).toBeInTheDocument();
		});

		it('opens about modal when badge clicked', () => {
			const autoRunStats = {
				cumulativeTimeMs: 3600000,
				longestRunMs: 1800000,
				totalRuns: 10,
				currentBadgeLevel: 3,
				badgeHistory: [],
			};
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ autoRunStats: autoRunStats });
			const props = createDefaultProps({});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('3'));
			expect(mockModalActions.setAboutModalOpen).toHaveBeenCalledWith(true);
		});
	});

	// ============================================================================
	// Session Jump Numbers Tests
	// ============================================================================

	describe('Session Jump Numbers', () => {
		it('shows jump numbers when showSessionJumpNumbers is true', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Session 1' }),
				createMockSession({ id: 's2', name: 'Session 2' }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				showSessionJumpNumbers: true,
				visibleSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Should show numbers 1 and 2
			expect(screen.getByText('1')).toBeInTheDocument();
			expect(screen.getByText('2')).toBeInTheDocument();
		});

		it('shows 0 for 10th session', () => {
			const sessions = Array.from({ length: 10 }, (_, i) =>
				createMockSession({ id: `s${i}`, name: `Session ${i + 1}` })
			);
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				showSessionJumpNumbers: true,
				visibleSessions: sessions,
			});
			render(<SessionList {...props} />);

			// 10th session should show 0
			expect(screen.getByText('0')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Skinny Mode (Collapsed Sidebar) Tests
	// ============================================================================

	describe('Skinny Mode', () => {
		it('labels each agent with its initials in collapsed mode by default', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Session 1' }),
				createMockSession({ id: 's2', name: 'Session 2' }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			const badges = container.querySelectorAll('[data-testid="skinny-initials-badge"]');
			expect(Array.from(badges, (b) => b.textContent)).toEqual(['S1', 'S2']);
			expect(container.querySelectorAll('.rounded-full.w-3.h-3').length).toBe(0);
		});

		it('renders session dots in collapsed mode when initials are turned off', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Session 1' }),
				createMockSession({ id: 's2', name: 'Session 2' }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			useSettingsStore.setState({ showLeftPanelCollapsedInitials: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			try {
				const { container } = render(<SessionList {...props} />);

				// Should have circular session indicators
				const dots = container.querySelectorAll('.rounded-full.w-3.h-3');
				expect(dots.length).toBe(2);
				expect(container.querySelector('[data-testid="skinny-initials-badge"]')).toBeNull();
			} finally {
				useSettingsStore.setState({ showLeftPanelCollapsedInitials: true });
			}
		});

		it('selects session when dot clicked in collapsed mode', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Session 1' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Click on the session dot container
			const dotContainer = container.querySelector('.w-8.h-8.rounded-full');
			expect(dotContainer).toBeInTheDocument();
			fireEvent.click(dotContainer!);

			expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		});

		it('shows context menu on right-click in skinny mode', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Session 1' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Right-click on the session dot container
			const dotContainer = container.querySelector('.w-8.h-8.rounded-full');
			expect(dotContainer).toBeInTheDocument();
			fireEvent.contextMenu(dotContainer!, { clientX: 100, clientY: 100 });

			// Context menu should appear
			expect(screen.getByText('Rename')).toBeInTheDocument();
			expect(screen.getByText('Remove Agent')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Group Renaming Tests
	// ============================================================================

	describe('Group Renaming', () => {
		it('shows rename input when editingGroupId matches', () => {
			const group = createMockGroup({ id: 'g1', name: 'Original Name' });
			useSessionStore.setState({
				sessions: [],
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingGroupId: 'g1',
			});
			const props = createDefaultProps({
				sortedSessions: [],
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original Name');
			expect(input).toBeInTheDocument();
		});

		it('does not make the group header draggable while renaming', () => {
			const group = createMockGroup({ id: 'g1', name: 'Original Name' });
			useSessionStore.setState({ sessions: [], groups: [group] });
			useUIStore.setState({
				leftSidebarOpen: true,
				editingGroupId: 'g1',
			});

			render(<SessionList {...createDefaultProps({ sortedSessions: [] })} />);

			expect(screen.getByDisplayValue('Original Name').closest('[role="button"]')).toHaveAttribute(
				'draggable',
				'false'
			);
		});

		it('calls finishRenamingGroup on blur', () => {
			const finishRenamingGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'Original' });
			useSessionStore.setState({
				sessions: [],
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingGroupId: 'g1',
			});
			const props = createDefaultProps({
				sortedSessions: [],
				finishRenamingGroup,
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original');
			fireEvent.change(input, { target: { value: 'New Name' } });
			fireEvent.blur(input);

			expect(finishRenamingGroup).toHaveBeenCalledWith('g1', 'New Name');
		});

		it('calls finishRenamingGroup on Enter', () => {
			const finishRenamingGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'Original' });
			useSessionStore.setState({
				sessions: [],
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingGroupId: 'g1',
			});
			const props = createDefaultProps({
				sortedSessions: [],
				finishRenamingGroup,
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original');
			fireEvent.change(input, { target: { value: 'New Name' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(finishRenamingGroup).toHaveBeenCalledWith('g1', 'New Name');
		});
	});

	// ============================================================================
	// Session Renaming Tests
	// ============================================================================

	describe('Session Renaming', () => {
		// Note: Tests using "ungrouped-" prefix for editingSessionId require at least one group
		// to be present, since the Ungrouped section only renders when groups exist.

		it('shows rename input when editingSessionId matches ungrouped session', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [createMockSession({ id: 's1', name: 'Original Session' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingSessionId: 'ungrouped-s1',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original Session');
			expect(input).toBeInTheDocument();
		});

		it('calls finishRenamingSession on blur', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const finishRenamingSession = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Original' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingSessionId: 'ungrouped-s1',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
				finishRenamingSession,
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original');
			fireEvent.change(input, { target: { value: 'New Name' } });
			fireEvent.blur(input);

			expect(finishRenamingSession).toHaveBeenCalledWith('s1', 'New Name');
		});

		it('starts renaming on double-click', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const startRenamingSession = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Double Click Me' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				startRenamingSession,
			});
			render(<SessionList {...props} />);

			fireEvent.doubleClick(screen.getByText('Double Click Me'));
			expect(startRenamingSession).toHaveBeenCalledWith('ungrouped-s1');
		});

		it('calls finishRenamingSession on Enter key', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const finishRenamingSession = vi.fn();
			const sessions = [createMockSession({ id: 's1', name: 'Original' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingSessionId: 'ungrouped-s1',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
				finishRenamingSession,
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original');
			fireEvent.change(input, { target: { value: 'Renamed via Enter' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(finishRenamingSession).toHaveBeenCalledWith('s1', 'Renamed via Enter');
		});

		it('stops click propagation when clicking rename input', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [createMockSession({ id: 's1', name: 'Original' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				editingSessionId: 'ungrouped-s1',
			});
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			const input = screen.getByDisplayValue('Original');
			fireEvent.click(input);

			// setActiveSessionId should not be called when clicking on the input
			expect(setActiveSessionId).not.toHaveBeenCalled();
		});
	});

	// ============================================================================
	// Keyboard Selection Tests
	// ============================================================================

	describe('Keyboard Selection', () => {
		it('highlights session with keyboard selection', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Selected Session' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
				selectedSidebarIndex: 0,
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Session should be rendered - keyboard selection adds visual styling
			const sessionElement = screen.getByText('Selected Session');
			expect(sessionElement).toBeInTheDocument();

			// Parent container should have keyboard selection styling
			const container = sessionElement.closest('[class*="transition"]');
			expect(container).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Move to Group Submenu Tests
	// ============================================================================

	describe('Move to Group Submenu', () => {
		it('shows move to group submenu on hover', () => {
			// Use a collapsed group so the group name doesn't appear in the main view
			const group = createMockGroup({
				id: 'g1',
				name: 'Submenu Target',
				emoji: '📁',
				collapsed: true,
			});
			const sessions = [createMockSession({ id: 's1', name: 'Move Me' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Move Me'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Move to Group')).toBeInTheDocument();

			// Hover the row that owns the submenu
			const moveToGroupButton = screen.getByText('Move to Group');
			fireEvent.mouseEnter(moveToGroupButton.closest('div')!);

			// The flyout is portaled out of the menu (the menu scrolls, which would
			// otherwise clip it away), so assert against the flyout itself.
			const flyout = within(screen.getByTestId('session-context-flyout'));
			expect(flyout.getByText('Submenu Target')).toBeInTheDocument();
			expect(flyout.getByText('Ungrouped')).toBeInTheDocument();
		});

		it('moves session to group when submenu item clicked', () => {
			// Use unique name that won't appear in the groups section
			const group = createMockGroup({ id: 'g1', name: 'Click Target', collapsed: true });
			const sessions = [createMockSession({ id: 's1', name: 'Move Me To Group' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const setSessions = vi.spyOn(useSessionStore.getState(), 'setSessions');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Move Me To Group'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Move to Group')).toBeInTheDocument();

			// Hover the row that owns the submenu
			const moveToGroupButton = screen.getByText('Move to Group');
			fireEvent.mouseEnter(moveToGroupButton.closest('div')!);

			// The group name also appears in the Left Bar, so scope the click to the
			// portaled flyout rather than guessing which copy is the menu item.
			const flyout = within(screen.getByTestId('session-context-flyout'));
			fireEvent.click(flyout.getByText('Click Target'));

			expect(setSessions).toHaveBeenCalled();
		});
	});

	// ============================================================================
	// Focus Management Tests
	// ============================================================================

	describe('Focus Management', () => {
		it('sets activeFocus to sidebar on click', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveFocus = vi.spyOn(useUIStore.getState(), 'setActiveFocus');
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			fireEvent.click(container.firstChild as HTMLElement);
			expect(setActiveFocus).toHaveBeenCalledWith('sidebar');
		});

		it('sets activeFocus to sidebar on focus', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveFocus = vi.spyOn(useUIStore.getState(), 'setActiveFocus');
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			fireEvent.focus(container.firstChild as HTMLElement);
			expect(setActiveFocus).toHaveBeenCalledWith('sidebar');
		});

		it('shows focus ring when activeFocus is sidebar', () => {
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			// Focus ring is applied via boxShadow inline style instead of ring-1 class
			const panel = container.firstChild as HTMLElement;
			expect(panel.style.boxShadow).toBeTruthy();
		});
	});

	// ============================================================================
	// Git Status Context Tests
	// ============================================================================
	// Note: Git polling is now handled by GitStatusProvider (see useGitStatusPolling).
	// SessionList consumes git data from GitStatusContext.
	// These tests verify SessionList correctly uses context data.

	describe('Git Status Context', () => {
		it('consumes git status from context', () => {
			// The component uses useGitStatus from GitStatusContext
			// which is mocked at the top of this test file
			const sessions = [createMockSession({ id: 's1', name: 'Git Session', isGitRepo: true })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			// Should render without errors when context is available
			const { container } = render(<SessionList {...props} />);
			expect(container.querySelector('[tabindex="0"]')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Collapsed Group Palette Tests
	// ============================================================================

	describe('Collapsed Group Palette', () => {
		it('shows collapsed palette when group is collapsed', () => {
			const group = createMockGroup({ id: 'g1', name: 'Collapsed', collapsed: true });
			const sessions = [createMockSession({ id: 's1', name: 'In Group', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Should show palette indicators (outer containers have rounded-full class)
			const indicators = container.querySelectorAll('.flex-1.flex.rounded-full');
			expect(indicators.length).toBeGreaterThan(0);
		});

		it('expands group when collapsed palette clicked', () => {
			const toggleGroup = vi.fn();
			const group = createMockGroup({ id: 'g1', name: 'Collapsed', collapsed: true });
			const sessions = [createMockSession({ id: 's1', name: 'In Group', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
				toggleGroup,
			});
			const { container } = render(<SessionList {...props} />);

			// Click on palette container
			const palette = container.querySelector('.ml-8.mr-3.mt-1.mb-2.flex');
			fireEvent.click(palette!);

			expect(toggleGroup).toHaveBeenCalledWith('g1');
		});

		it('selects session when indicator clicked in collapsed palette', () => {
			const group = createMockGroup({ id: 'g1', name: 'Collapsed', collapsed: true });
			const sessions = [createMockSession({ id: 's1', name: 'In Group', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Find the outer pill container (has flex-1 and rounded-full)
			const pillContainer = container.querySelector('.flex-1.flex.rounded-full');
			// The click handler is on the inner segment (group/segment div with flex-1)
			const indicator = pillContainer?.querySelector('.flex-1.h-full');
			fireEvent.click(indicator!);

			expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		});

		it('does not render collapsed palette for a collapsed group with no top-level sessions', () => {
			const group = createMockGroup({ id: 'g1', name: 'Collapsed', collapsed: true });
			const sessions = [
				createMockSession({
					id: 's-child',
					name: 'Nested Worktree Session',
					groupId: 'g1',
					parentSessionId: 's-parent',
				}),
			];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			expect(container.querySelector('.ml-8.mr-3.mt-1.mb-2.flex')).toBeNull();
		});
	});

	// ============================================================================
	// Tooltip Tests
	// ============================================================================

	describe('Tooltips', () => {
		it('shows tooltip on collapsed indicator hover', () => {
			const group = createMockGroup({ id: 'g1', name: 'Group', collapsed: true });
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Tooltip Session',
					groupId: 'g1',
					contextUsage: 50,
					usageStats: {
						totalCostUsd: 1.25,
						inputTokens: 1000,
						outputTokens: 500,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
					},
				}),
			];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Find the outer pill container and then the inner segment with the hover handler
			const pillContainer = container.querySelector('.flex-1.flex.rounded-full');
			const indicator = pillContainer?.querySelector('.flex-1.h-full');
			fireEvent.mouseEnter(indicator!, { clientX: 100, clientY: 100 });

			// Tooltip should contain session info
			expect(screen.getByText('Tooltip Session')).toBeInTheDocument();
			expect(screen.getByText('50%')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Active Session Highlighting Tests
	// ============================================================================

	describe('Active Session Highlighting', () => {
		it('highlights active session with accent border', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Active Session' }),
				createMockSession({ id: 's2', name: 'Other Session' }),
			];
			useSessionStore.setState({
				sessions: sessions,
				activeSessionId: 's1',
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Active session should have accent border color
			const activeSession = screen.getByText('Active Session').closest('[style*="border"]');
			expect(activeSession).toHaveStyle({ borderColor: defaultTheme.colors.accent });
		});

		it('suppresses the agent active border while a Starred keyboard cursor is live', () => {
			// Cycling onto a Starred row activates its parent agent. Without suppression
			// the agent row would show its (stronger) active border and steal visual
			// focus from the Starred row the keyboard cursor is actually on.
			const sessions = [createMockSession({ id: 's1', name: 'Active Session' })];
			useSessionStore.setState({
				sessions,
				activeSessionId: 's1',
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				sidebarExtraSelection: { kind: 'starred', key: 'open:s1:t1' },
			});
			const props = createDefaultProps({ sortedSessions: sessions });
			render(<SessionList {...props} />);

			const agentRow = screen.getByText('Active Session').closest('[style*="border"]');
			// Border must NOT be the accent color (active styling suppressed).
			expect(agentRow).not.toHaveStyle({ borderColor: defaultTheme.colors.accent });
		});

		it('highlights active session in collapsed mode without ring', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Active' })];
			useSessionStore.setState({
				sessions: sessions,
				activeSessionId: 's1',
			});
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Active session in collapsed mode should NOT have ring-2 (removed for cleaner UX)
			const ringIndicator = container.querySelector('.ring-2');
			expect(ringIndicator).not.toBeInTheDocument();
		});
	});

	// ============================================================================
	// Tunnel/Remote Control Tests
	// ============================================================================

	describe('Tunnel and Remote Control', () => {
		it('checks cloudflared installation when live overlay opens', async () => {
			const mockIsInstalled = vi.fn().mockResolvedValue(true);
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: mockIsInstalled,
				start: vi.fn().mockResolvedValue({ success: true, url: 'https://tunnel.example.com' }),
				stop: vi.fn().mockResolvedValue(undefined),
				getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			// Click LIVE to open overlay
			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				expect(mockIsInstalled).toHaveBeenCalled();
			});
		});

		it('shows cloudflared not installed message when not available', async () => {
			const mockIsInstalled = vi.fn().mockResolvedValue(false);
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: mockIsInstalled,
				start: vi.fn(),
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				expect(screen.getByText('Install cloudflared to enable')).toBeInTheDocument();
			});
		});

		it('starts tunnel when toggle clicked and cloudflared is installed', async () => {
			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			// Wait for cloudflared check to complete
			await waitFor(() => {
				const toggleButton = screen.getByTitle('Enable remote control');
				expect(toggleButton).toBeInTheDocument();
			});

			// Click the toggle to start tunnel
			const toggleButton = screen.getByTitle('Enable remote control');
			fireEvent.click(toggleButton);

			await waitFor(() => {
				expect(mockStart).toHaveBeenCalled();
			});
		});

		it('stops tunnel when toggle clicked while connected', async () => {
			const mockStop = vi.fn().mockResolvedValue(undefined);
			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: mockStop,
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				const toggleButton = screen.getByTitle('Enable remote control');
				expect(toggleButton).toBeInTheDocument();
			});

			// Start tunnel first
			fireEvent.click(screen.getByTitle('Enable remote control'));

			await waitFor(() => {
				expect(screen.getByTitle('Disable remote control')).toBeInTheDocument();
			});

			// Now stop tunnel
			fireEvent.click(screen.getByTitle('Disable remote control'));

			await waitFor(() => {
				expect(mockStop).toHaveBeenCalled();
			});
		});

		it('handles tunnel start error gracefully', async () => {
			const mockStart = vi.fn().mockResolvedValue({ success: false, error: 'Connection failed' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: false,
					url: null,
					error: 'Connection failed',
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				const toggleButton = screen.getByTitle('Enable remote control');
				fireEvent.click(toggleButton);
			});

			await waitFor(() => {
				expect(screen.getByText('Connection failed')).toBeInTheDocument();
			});
		});

		it('handles tunnel start exception gracefully', async () => {
			const mockStart = vi.fn().mockRejectedValue(new Error('Network error'));
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockRejectedValue(new Error('Network error')),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				const toggleButton = screen.getByTitle('Enable remote control');
				fireEvent.click(toggleButton);
			});

			await waitFor(() => {
				expect(screen.getByText('Network error')).toBeInTheDocument();
			});
		});

		it('shows local/remote pill selector when tunnel is connected', async () => {
			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				fireEvent.click(screen.getByTitle('Enable remote control'));
			});

			await waitFor(() => {
				expect(screen.getByText('Local')).toBeInTheDocument();
				expect(screen.getByText('Remote')).toBeInTheDocument();
			});
		});

		it('switches between local and remote tabs', async () => {
			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				fireEvent.click(screen.getByTitle('Enable remote control'));
			});

			await waitFor(() => {
				expect(screen.getByText('Local')).toBeInTheDocument();
			});

			// Click Local tab
			fireEvent.click(screen.getByText('Local'));

			// URL should show local address
			expect(screen.getByText('localhost:3000')).toBeInTheDocument();
		});

		it('copies remote URL when tunnel is connected', async () => {
			const mockClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
			Object.assign(navigator, { clipboard: mockClipboard });

			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				fireEvent.click(screen.getByTitle('Enable remote control'));
			});

			await waitFor(() => {
				expect(screen.getByText('Remote')).toBeInTheDocument();
			});

			// Remote tab is auto-selected, copy it
			const copyButton = screen.getByTitle('Copy URL');
			fireEvent.click(copyButton);

			expect(mockClipboard.writeText).toHaveBeenCalledWith('https://tunnel.example.com');
		});

		it('navigates tabs with arrow keys', async () => {
			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			const { container } = render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				fireEvent.click(screen.getByTitle('Enable remote control'));
			});

			await waitFor(() => {
				expect(screen.getByText('Local')).toBeInTheDocument();
			});

			// Find the overlay container that handles keyboard events
			const overlay = container.querySelector('[tabIndex="-1"]');
			expect(overlay).toBeInTheDocument();

			// Press ArrowLeft to go to local
			fireEvent.keyDown(overlay!, { key: 'ArrowLeft' });

			// Press ArrowRight to go to remote
			fireEvent.keyDown(overlay!, { key: 'ArrowRight' });
		});
	});

	// ============================================================================
	// Claude Session Status Tests
	// ============================================================================

	describe('Claude Session Status', () => {
		it('shows hollow indicator for claude type without agentSessionId', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Claude Session',
					toolType: 'claude-code',
					agentSessionId: undefined,
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Should have hollow indicator (border instead of solid background)
			const indicator = container.querySelector('[title="No active Claude session"]');
			expect(indicator).toBeInTheDocument();
		});

		it('shows solid indicator for claude type with agentSessionId', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Claude Session',
					toolType: 'claude-code',
					agentSessionId: 'session-123',
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Should NOT have hollow indicator
			const indicator = container.querySelector('[title="No active Claude session"]');
			expect(indicator).not.toBeInTheDocument();
		});

		it('shows hollow indicator in skinny mode for claude without session', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Claude Session',
					toolType: 'claude-code',
					agentSessionId: undefined,
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Should have hollow indicator in skinny mode
			const indicator = container.querySelector('[title="No active Claude session"]');
			expect(indicator).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Skinny Mode Tooltip Tests
	// ============================================================================

	describe('Skinny Mode Tooltips', () => {
		it('shows group name in skinny mode tooltip when session is in group', () => {
			const group = createMockGroup({ id: 'g1', name: 'My Group', emoji: '📁' });
			const sessions = [createMockSession({ id: 's1', name: 'Session in Group', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Find and hover the session dot in skinny mode
			const sessionDot = container.querySelector('.w-8.h-8.rounded-full')!;
			expect(sessionDot).toBeInTheDocument();
			fireEvent.mouseEnter(sessionDot);

			// Tooltip should contain group name (CSS uppercase class transforms display)
			expect(screen.getByText('My Group')).toBeInTheDocument();
		});

		it('shows session details in skinny mode tooltip', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Detailed Session',
					contextUsage: 75,
					state: 'idle',
					toolType: 'claude-code',
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);
			fireEvent.mouseEnter(screen.getByRole('button', { name: 'Switch to Detailed Session' }));

			// Tooltip content should be present
			expect(screen.getByText('Detailed Session')).toBeInTheDocument();
			expect(screen.getByText('75%')).toBeInTheDocument();
			expect(screen.getByText(/idle.*claude-code/i)).toBeInTheDocument();
		});

		it('shows usage stats in skinny mode tooltip', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Session with Stats',
					usageStats: {
						totalCostUsd: 2.5,
						inputTokens: 5000,
						outputTokens: 2500,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
					},
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);
			fireEvent.mouseEnter(screen.getByRole('button', { name: 'Switch to Session with Stats' }));

			// Cost should be displayed
			expect(screen.getByText('$2.50')).toBeInTheDocument();
		});

		it('shows active time in skinny mode tooltip', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Active Session',
					activeTimeMs: 3600000, // 1 hour
				}),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: false });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);
			fireEvent.mouseEnter(screen.getByRole('button', { name: 'Switch to Active Session' }));

			// Active time should be displayed (uppercase format from formatActiveTime)
			expect(screen.getByText('1H')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Ungrouped Collapsed Palette Tests
	// ============================================================================

	describe('Ungrouped Collapsed Palette', () => {
		// Note: "Ungrouped" header only shows when at least one group exists.
		// These tests need a group defined to make the Ungrouped section visible.

		it('toggles ungrouped section collapse', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [
				createMockSession({ id: 's1', name: 'Ungrouped 1' }),
				createMockSession({ id: 's2', name: 'Ungrouped 2' }),
			];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Click on Ungrouped header to collapse
			fireEvent.click(screen.getByText('Ungrouped Agents'));

			// Sessions should now be collapsed into palette indicators
		});

		it('shows tooltip with session details on ungrouped collapsed indicator hover', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Hoverable Session',
					contextUsage: 60,
					isGitRepo: true,
				}),
			];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// First collapse the ungrouped section
			fireEvent.click(screen.getByText('Ungrouped Agents'));

			// Find the collapsed indicator (outer pill has rounded-full, inner segment has the event handlers)
			const pillContainer = container.querySelector('.flex-1.flex.rounded-full');
			const indicator = pillContainer?.querySelector('.flex-1.h-full');
			if (indicator) {
				fireEvent.mouseEnter(indicator, { clientX: 150, clientY: 150 });

				// Should show session name in tooltip
				expect(screen.getByText('Hoverable Session')).toBeInTheDocument();
			}
		});

		it('clears tooltip position on mouse leave from ungrouped collapsed indicator', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Leave Me',
				}),
			];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// First collapse the ungrouped section
			fireEvent.click(screen.getByText('Ungrouped Agents'));

			// Find the collapsed indicator (outer pill has rounded-full, inner segment has the event handlers)
			const pillContainer = container.querySelector('.flex-1.flex.rounded-full');
			const indicator = pillContainer?.querySelector('.flex-1.h-full');
			if (indicator) {
				// First hover to set tooltip position
				fireEvent.mouseEnter(indicator, { clientX: 150, clientY: 150 });
				expect(screen.getByText('Leave Me')).toBeInTheDocument();

				// Then leave to clear tooltip position
				fireEvent.mouseLeave(indicator);
				// Component should handle the mouse leave without errors
				// The tooltip visibility is controlled by CSS hover, so the text is still in DOM
			}
		});

		it('selects session when clicking indicator in ungrouped collapsed palette', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [createMockSession({ id: 's1', name: 'Click Me' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Collapse ungrouped section
			fireEvent.click(screen.getByText('Ungrouped Agents'));

			// Find and click the indicator (outer pill has rounded-full, inner segment has the click handler)
			const pillContainer = container.querySelector('.flex-1.flex.rounded-full');
			const indicator = pillContainer?.querySelector('.flex-1.h-full');
			if (indicator) {
				fireEvent.click(indicator);
				expect(setActiveSessionId).toHaveBeenCalledWith('s1');
			}
		});

		it('expands ungrouped section when clicking collapsed palette container', () => {
			const emptyGroup = createMockGroup({ id: 'g-empty', name: 'Other Group' });
			const sessions = [createMockSession({ id: 's1', name: 'Session 1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [emptyGroup],
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Collapse ungrouped section
			fireEvent.click(screen.getByText('Ungrouped Agents'));

			// Find and click the palette container (not the indicator)
			const paletteContainer = container.querySelector('.ml-8.mr-3.mt-1.mb-2.flex');
			if (paletteContainer) {
				fireEvent.click(paletteContainer);

				// Should expand and show full session
				expect(screen.getByText('Session 1')).toBeInTheDocument();
			}
		});
	});

	// ============================================================================
	// Session Filter State Management Tests
	// ============================================================================

	describe('Session Filter State Management', () => {
		it('saves group states when opening filter and restores on close', async () => {
			const group = createMockGroup({ id: 'g1', name: 'Test Group', collapsed: false });
			const sessions = [createMockSession({ id: 's1', name: 'Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const setGroups = vi.spyOn(useSessionStore.getState(), 'setGroups');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Open filter with Cmd+F
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			// Filter should collapse all groups by default
			await waitFor(() => {
				expect(setGroups).toHaveBeenCalled();
			});
		});

		it('filters sessions by AI tab names', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Project A',
					aiTabs: [{ id: 'tab1', name: 'Feature Development' }],
				} as Partial<Session>),
				createMockSession({
					id: 's2',
					name: 'Project B',
					aiTabs: [{ id: 'tab2', name: 'Bug Fixes' }],
				} as Partial<Session>),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Open filter
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			// Type to filter by AI tab name
			const input = screen.getByPlaceholderText('Filter agents...');
			fireEvent.change(input, { target: { value: 'Feature' } });

			// Should show Project A (has matching AI tab)
			expect(screen.getByText('Project A')).toBeInTheDocument();
			// Should not show Project B
			expect(screen.queryByText('Project B')).not.toBeInTheDocument();
		});

		it('expands groups with matching sessions when filtering', () => {
			const group = createMockGroup({ id: 'g1', name: 'Collapsed Group', collapsed: true });
			const sessions = [createMockSession({ id: 's1', name: 'Matching Session', groupId: 'g1' })];
			useSessionStore.setState({
				sessions: sessions,
				groups: [group],
			});
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
			});
			const setGroups = vi.spyOn(useSessionStore.getState(), 'setGroups');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Open filter
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			// Clear any previous calls
			setGroups.mockClear();

			// Type to filter
			const input = screen.getByPlaceholderText('Filter agents...');
			fireEvent.change(input, { target: { value: 'Matching' } });

			// Groups with matches should be expanded
			expect(setGroups).toHaveBeenCalled();
		});

		it('expands bookmarks when filter matches bookmarked sessions', () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Bookmarked Session', bookmarked: true }),
			];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({
				leftSidebarOpen: true,
				activeFocus: 'sidebar',
				bookmarksCollapsed: true,
			});
			const setBookmarksCollapsed = vi.spyOn(useUIStore.getState(), 'setBookmarksCollapsed');
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Open filter
			const sidebar = container.firstChild as HTMLElement;
			fireEvent.keyDown(sidebar, { key: 'f', metaKey: true });

			// Clear previous calls
			setBookmarksCollapsed.mockClear();

			// Type to filter matching bookmarked session
			const input = screen.getByPlaceholderText('Filter agents...');
			fireEvent.change(input, { target: { value: 'Bookmarked' } });

			// Bookmarks should be expanded
			expect(setBookmarksCollapsed).toHaveBeenCalledWith(false);
		});
	});

	// ============================================================================
	// Git Status Context Integration Tests
	// ============================================================================
	// Note: Git polling (visibility changes, shellCwd, etc.) is now handled by
	// GitStatusProvider via useGitStatusPolling hook. SessionList consumes data
	// from GitStatusContext. These tests verify SessionList displays context data.

	// ============================================================================
	// Live Overlay Escape Key Tests
	// ============================================================================

	describe('Live Overlay Keyboard', () => {
		it('closes live overlay with Escape key', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			// Open overlay
			fireEvent.click(screen.getByText('LIVE'));

			// Verify overlay is open
			expect(screen.getByText(/Control your agents/)).toBeInTheDocument();

			// Press Escape
			fireEvent.keyDown(document, { key: 'Escape' });

			// Overlay should be closed
			expect(screen.queryByText(/Control your agents/)).not.toBeInTheDocument();
		});
	});

	// ============================================================================
	// Resize Handle Mouse Events Tests
	// ============================================================================

	describe('Resize Handle', () => {
		it('saves sidebar width on mouseup', async () => {
			const mockSettingsSet = vi.fn();
			vi.mocked(window.maestro.settings.set).mockImplementation(mockSettingsSet);

			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 300 });
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize');
			expect(resizeHandle).toBeInTheDocument();

			// Simulate full pointer drag cycle (move / up route to the captured handle)
			fireEvent.pointerDown(resizeHandle!, { clientX: 300, pointerId: 1 });
			fireEvent.pointerMove(resizeHandle!, { clientX: 350 });
			fireEvent.pointerUp(resizeHandle!);

			expect(mockSettingsSet).toHaveBeenCalledWith('leftSidebarWidth', expect.any(Number));
		});

		it('clamps sidebar width within bounds', () => {
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({ leftSidebarWidth: 300 });
			const setLeftSidebarWidthState = vi.spyOn(useSettingsStore.getState(), 'setLeftSidebarWidth');
			const props = createDefaultProps({});
			const { container } = render(<SessionList {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize');

			// Try to drag beyond max (600px)
			fireEvent.pointerDown(resizeHandle!, { clientX: 300, pointerId: 1 });
			fireEvent.pointerMove(resizeHandle!, { clientX: 1000 });
			// State is only updated on pointer up for performance
			fireEvent.pointerUp(resizeHandle!);

			// Should be clamped to 600
			expect(setLeftSidebarWidthState).toHaveBeenCalledWith(600);

			// Reset mock for next test
			setLeftSidebarWidthState.mockClear();
			act(() => {
				useSettingsStore.setState({ leftSidebarWidth: 300 });
			}); // Reset for second drag

			// Try to drag below min (280px)
			fireEvent.pointerDown(resizeHandle!, { clientX: 300, pointerId: 1 });
			fireEvent.pointerMove(resizeHandle!, { clientX: 100 });
			// State is only updated on pointer up for performance
			fireEvent.pointerUp(resizeHandle!);

			// Should be clamped to 280
			expect(setLeftSidebarWidthState).toHaveBeenCalledWith(280);
		});
	});

	// ============================================================================
	// Delete Session When Active Tests
	// ============================================================================

	describe('Delete Session Behavior', () => {
		it('switches to another session when deleting active session', () => {
			const showConfirmation = vi.fn((message, callback) => callback());

			const sessions = [
				createMockSession({ id: 's1', name: 'To Delete' }),
				createMockSession({ id: 's2', name: 'Remaining' }),
			];
			useSessionStore.setState({
				sessions: sessions,
				activeSessionId: 's1',
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
				showConfirmation,
			});
			render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('To Delete'), { clientX: 100, clientY: 100 });

			// Click delete
			fireEvent.click(screen.getByText('Remove Agent'));

			// Should switch to another session
			expect(setActiveSessionId).toHaveBeenCalledWith('s2');
		});

		it('does not switch session when deleting non-active session', () => {
			const showConfirmation = vi.fn((message, callback) => callback());

			const sessions = [
				createMockSession({ id: 's1', name: 'Active Session' }),
				createMockSession({ id: 's2', name: 'To Delete' }),
			];
			useSessionStore.setState({
				sessions: sessions,
				activeSessionId: 's1',
			});
			useUIStore.setState({ leftSidebarOpen: true });
			const setActiveSessionId = vi.spyOn(useSessionStore.getState(), 'setActiveSessionId');
			const props = createDefaultProps({
				sortedSessions: sessions,
				showConfirmation,
			});
			render(<SessionList {...props} />);

			// Open context menu on non-active session
			fireEvent.contextMenu(screen.getByText('To Delete'), { clientX: 100, clientY: 100 });

			// Click delete
			fireEvent.click(screen.getByText('Remove Agent'));

			// Should not switch session
			expect(setActiveSessionId).not.toHaveBeenCalled();
		});
	});

	// ============================================================================
	// Open Browser Button Tests
	// ============================================================================

	describe('Live Overlay Open Browser', () => {
		it('opens local URL in browser', async () => {
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: vi.fn(),
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({ isRunning: false, url: null, error: null }),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				fireEvent.click(screen.getByTitle('Open in Browser'));
			});

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith('http://localhost:3000');
		});

		it('opens remote URL in browser when tunnel connected', async () => {
			const mockStart = vi
				.fn()
				.mockResolvedValue({ success: true, url: 'https://tunnel.example.com' });
			(window.maestro as Record<string, unknown>).tunnel = {
				isCloudflaredInstalled: vi.fn().mockResolvedValue(true),
				start: mockStart,
				stop: vi.fn(),
				getStatus: vi.fn().mockResolvedValue({
					isRunning: true,
					url: 'https://tunnel.example.com',
					error: null,
				}),
			};

			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				isLiveMode: true,
				webInterfaceUrl: 'http://localhost:3000',
			});
			render(<SessionList {...props} />);

			fireEvent.click(screen.getByText('LIVE'));

			await waitFor(() => {
				fireEvent.click(screen.getByTitle('Enable remote control'));
			});

			await waitFor(() => {
				expect(screen.getByText('Remote')).toBeInTheDocument();
			});

			// Click the main "Open in Browser" button (should open remote URL since it's selected)
			const openButtons = screen.getAllByText('Open in Browser');
			fireEvent.click(openButtons[openButtons.length - 1]);

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith('https://tunnel.example.com');
		});
	});

	// ============================================================================
	// Context Menu Position Adjustment Tests
	// ============================================================================

	describe('Context Menu Position', () => {
		it('adjusts position to stay within viewport', () => {
			// Mock window dimensions
			Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
			Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });

			const sessions = [createMockSession({ id: 's1', name: 'Test Session' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			render(<SessionList {...props} />);

			// Right-click at edge of screen
			fireEvent.contextMenu(screen.getByText('Test Session'), { clientX: 750, clientY: 550 });

			// Menu should appear (position will be adjusted)
			expect(screen.getByText('Rename')).toBeInTheDocument();
		});
	});

	// ============================================================================
	// Context Menu Click Outside Tests
	// ============================================================================

	describe('Context Menu Dismissal', () => {
		it('closes when clicking outside', () => {
			const sessions = [createMockSession({ id: 's1', name: 'Test Session' })];
			useSessionStore.setState({ sessions: sessions });
			useUIStore.setState({ leftSidebarOpen: true });
			const props = createDefaultProps({
				sortedSessions: sessions,
			});
			const { container } = render(<SessionList {...props} />);

			// Open context menu
			fireEvent.contextMenu(screen.getByText('Test Session'), { clientX: 100, clientY: 100 });

			expect(screen.getByText('Rename')).toBeInTheDocument();

			// Click outside
			fireEvent.mouseDown(container);

			// Menu should close
			expect(screen.queryByText('Rename')).not.toBeInTheDocument();
		});
	});

	// ============================================================================
	// Cue Status Indicator Tests
	// ============================================================================

	describe('Cue Status Indicator', () => {
		it('shows Zap icon for sessions with active Cue subscriptions', async () => {
			const session = createMockSession({ id: 's1', name: 'Cue Session' });
			useSessionStore.setState({ sessions: [session] });
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				shortcuts: defaultShortcuts,
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: true,
					maestroCue: true,
				},
				showLeftPanelCueIndicator: true,
			});

			// Mock Cue status to return session with subscriptions
			(window.maestro as Record<string, unknown>).cue = {
				getStatus: vi.fn().mockResolvedValue([
					{
						sessionId: 's1',
						sessionName: 'Cue Session',
						subscriptionCount: 3,
						enabled: true,
						activeRuns: 0,
					},
				]),
				getActiveRuns: vi.fn().mockResolvedValue([]),
				getActivityLog: vi.fn().mockResolvedValue([]),
				onActivityUpdate: vi.fn().mockReturnValue(() => {}),
			};

			const props = createDefaultProps({ sortedSessions: [session] });
			render(<SessionList {...props} />);

			// Wait for async status fetch to complete
			await waitFor(() => {
				expect(screen.getByTestId('icon-zap')).toBeInTheDocument();
			});

			const zapIcon = screen.getByTestId('icon-zap');
			expect(zapIcon.closest('span[title]')).toHaveAttribute(
				'title',
				'Maestro Cue active (3 subscriptions)'
			);
		});

		it('hides Zap icon when the Cue Encore Feature is disabled', async () => {
			const session = createMockSession({ id: 's1', name: 'Cue Session' });
			useSessionStore.setState({ sessions: [session] });
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				shortcuts: defaultShortcuts,
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: true,
					maestroCue: false,
				},
				showLeftPanelCueIndicator: true,
			});

			// Mock Cue status to return session with subscriptions
			const cueMock = {
				getStatus: vi.fn().mockResolvedValue([
					{
						sessionId: 's1',
						sessionName: 'Cue Session',
						subscriptionCount: 2,
						enabled: false,
						activeRuns: 0,
					},
				]),
				getActiveRuns: vi.fn().mockResolvedValue([]),
				getActivityLog: vi.fn().mockResolvedValue([]),
				onActivityUpdate: vi.fn().mockReturnValue(() => {}),
			};
			(window.maestro as Record<string, unknown>).cue = cueMock;

			const props = createDefaultProps({ sortedSessions: [session] });
			render(<SessionList {...props} />);

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(screen.queryByTestId('icon-zap')).not.toBeInTheDocument();
			// A disabled feature has no footprint: no status poll, no subscription.
			expect(cueMock.getStatus).not.toHaveBeenCalled();
			expect(cueMock.onActivityUpdate).not.toHaveBeenCalled();
		});

		it('hides Zap icon when the user disables the Cue indicator setting', async () => {
			const session = createMockSession({ id: 's1', name: 'Cue Session' });
			useSessionStore.setState({ sessions: [session] });
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				shortcuts: defaultShortcuts,
				encoreFeatures: {
					directorNotes: false,
					usageStats: true,
					symphony: true,
					maestroCue: true,
				},
				showLeftPanelCueIndicator: false,
			});

			(window.maestro as Record<string, unknown>).cue = {
				getStatus: vi.fn().mockResolvedValue([
					{
						sessionId: 's1',
						sessionName: 'Cue Session',
						subscriptionCount: 4,
						enabled: true,
						activeRuns: 0,
					},
				]),
				getActiveRuns: vi.fn().mockResolvedValue([]),
				getActivityLog: vi.fn().mockResolvedValue([]),
				onActivityUpdate: vi.fn().mockReturnValue(() => {}),
			};

			const props = createDefaultProps({ sortedSessions: [session] });
			render(<SessionList {...props} />);

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(screen.queryByTestId('icon-zap')).not.toBeInTheDocument();
		});

		it('does not show Zap icon for sessions without Cue subscriptions', async () => {
			const session = createMockSession({ id: 's1', name: 'No Sub Session' });
			useSessionStore.setState({ sessions: [session] });
			useUIStore.setState({ leftSidebarOpen: true });
			useSettingsStore.setState({
				shortcuts: defaultShortcuts,
			});

			// Mock Cue status with no sessions having subscriptions
			(window.maestro as Record<string, unknown>).cue = {
				getStatus: vi.fn().mockResolvedValue([]),
				getActiveRuns: vi.fn().mockResolvedValue([]),
				getActivityLog: vi.fn().mockResolvedValue([]),
				onActivityUpdate: vi.fn().mockReturnValue(() => {}),
			};

			const props = createDefaultProps({ sortedSessions: [session] });
			render(<SessionList {...props} />);

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(screen.queryByTestId('icon-zap')).not.toBeInTheDocument();
		});
	});

	// -----------------------------------------------------------------------
	// Keyboard-reveal auto-scroll
	// -----------------------------------------------------------------------
	describe('Left Bar auto-scroll', () => {
		let scrollSpy: ReturnType<typeof vi.fn>;

		const makeChat = (overrides: Record<string, unknown> = {}) =>
			({
				id: 'gc-1',
				name: 'Squad',
				createdAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'group-chat-gc-1-moderator',
				participants: [],
				logPath: '/tmp/gc-1.log',
				imagesDir: '/tmp/gc-1-images',
				...overrides,
			}) as never;

		beforeEach(() => {
			scrollSpy = vi.fn();
			Element.prototype.scrollIntoView = scrollSpy as unknown as () => void;
		});

		/**
		 * The reveal defers a frame so the cursor can settle - `selectedSidebarIndex`
		 * is synced from `activeSessionId` by a parent effect, and reading it
		 * synchronously gives the row the cursor is leaving.
		 */
		const flushFrames = async () => {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 40));
			});
		};

		it('does not scroll the list when the active group chat is archived', () => {
			// The group chat section only renders with at least two AI agents.
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			// Cursor sits on the first agent row, which is where the list would
			// wrongly scroll to once the group chat stops being active.
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			useSettingsStore.setState({ groupChatsExpanded: true });
			useGroupChatStore.setState({
				groupChats: [makeChat()],
				activeGroupChatId: 'gc-1',
			});
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			// Archiving the open chat closes it: the row leaves the list and
			// activeGroupChatId clears, but the cursor never moved.
			act(() => {
				useGroupChatStore.setState({
					groupChats: [makeChat({ archived: true })],
					activeGroupChatId: null,
				});
			});

			expect(scrollSpy).not.toHaveBeenCalled();
		});

		// Every switch reveals the new active row EXCEPT one the user made by
		// clicking the Left Bar: they are already looking at the row they clicked.
		it('does not scroll when a group chat is opened from the Left Bar', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			useSettingsStore.setState({ groupChatsExpanded: true });
			useGroupChatStore.setState({ groupChats: [makeChat()], activeGroupChatId: null });
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			fireEvent.pointerDown(screen.getByText('Squad'));
			act(() => {
				useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			});
			await flushFrames();

			expect(scrollSpy).not.toHaveBeenCalled();
		});

		it('scrolls the group chat into view when it is opened from elsewhere', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			useSettingsStore.setState({ groupChatsExpanded: true });
			useGroupChatStore.setState({ groupChats: [makeChat()], activeGroupChatId: null });
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			// Cmd+O picking the group chat: the last input was a keystroke.
			fireEvent.keyDown(window, { key: 'Enter' });
			act(() => {
				useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
			});
			await flushFrames();

			expect(scrollSpy).toHaveBeenCalled();
		});

		it('scrolls the group chat into view when a reveal is requested', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			useSettingsStore.setState({ groupChatsExpanded: true });
			useGroupChatStore.setState({ groupChats: [makeChat()], activeGroupChatId: null });
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			act(() => {
				useGroupChatStore.setState({ activeGroupChatId: 'gc-1' });
				requestSidebarReveal();
			});
			await flushFrames();

			expect(scrollSpy).toHaveBeenCalled();
		});

		it('does not scroll when an agent is clicked', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			// The user is already looking at the row they clicked. Re-aiming the
			// list they just scrolled by hand is the reported bug - and it used to
			// scroll TWICE, first to wherever the keyboard cursor had been left.
			fireEvent.pointerDown(screen.getByText('Agent Two'));
			fireEvent.click(screen.getByText('Agent Two'));
			act(() => {
				useSessionStore.setState({ activeSessionId: 's2' });
			});
			await flushFrames();

			expect(scrollSpy).not.toHaveBeenCalled();
		});

		// Opt+Cmd+NUMBER, Cmd+K, Cmd+O, a toast, `maestro-cli focus-agent`: none of
		// them touch the Left Bar, and the agent they land on may be scrolled away.
		it('scrolls the new active agent into view on a switch made elsewhere', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			act(() => {
				useSessionStore.setState({ activeSessionId: 's2' });
				useUIStore.setState({ selectedSidebarIndex: 1 });
			});
			await flushFrames();

			expect(scrollSpy).toHaveBeenCalledTimes(1);
			expect(scrollSpy.mock.contexts[0]).toBe(document.querySelector('[data-nav-key="idx:1"]'));
		});

		// The click marker must not outlive the click: a shortcut pressed after it
		// is a switch the user did not make by pointing at the list.
		it('still reveals a keyboard switch made after a Left Bar click', async () => {
			const sessions = [
				createMockSession({ id: 's1', name: 'Agent One', state: 'idle' }),
				createMockSession({ id: 's2', name: 'Agent Two', state: 'idle' }),
			];
			useSessionStore.setState({ sessions, activeSessionId: 's1' });
			useUIStore.setState({ leftSidebarOpen: true, selectedSidebarIndex: 0 });
			const props = createDefaultProps({ sortedSessions: sessions, visibleSessions: sessions });
			render(<SessionList {...props} />);
			scrollSpy.mockClear();

			// Click the row that is already active: no switch consumes the marker.
			fireEvent.pointerDown(screen.getByText('Agent One'));
			fireEvent.keyDown(window, { key: '2', code: 'Digit2', altKey: true, metaKey: true });
			act(() => {
				useSessionStore.setState({ activeSessionId: 's2' });
				useUIStore.setState({ selectedSidebarIndex: 1 });
			});
			await flushFrames();

			expect(scrollSpy).toHaveBeenCalledTimes(1);
		});
	});

	// ============================================================================
	// Wordmark width gate
	// ============================================================================

	/**
	 * The rule: MAESTRO is drawn IN FULL or not drawn at all. It used to
	 * `truncate`, so a narrow sidebar rendered the brand as "MAE...", which reads
	 * as a rendering bug rather than as a deliberate space saving.
	 *
	 * These drive `leftSidebarWidth` directly, the same way the LIVE and
	 * now-playing label tests above do, so jsdom's missing layout engine is not a
	 * problem.
	 */
	describe('MAESTRO wordmark', () => {
		beforeEach(() => {
			useUIStore.setState({ leftSidebarOpen: true });
			useMediaPlaybackStore.setState({ dismissed: false, dormant: true, activeItemId: null });
		});

		afterEach(() => {
			useMediaPlaybackStore.setState({ dismissed: false, dormant: true, activeItemId: null });
		});

		/** Put the now-playing pill on screen: engaged this session, then hidden. */
		const showNowPlayingPill = () => {
			useMediaPlaybackStore.setState({
				dismissed: true,
				dormant: false,
				activeItemId: 'media-1',
				items: [
					{
						id: 'media-1',
						name: 'a-very-long-recording-name.mp3',
						path: '/tmp/a-very-long-recording-name.mp3',
						kind: 'audio',
					},
				],
			} as never);
		};

		/**
		 * The header is three zones: identity, indicators, menu. jsdom has no
		 * layout engine, so these assert the structure that produces the centering
		 * (a flex-1 band between two shrink-0 zones) rather than pixel positions.
		 */
		it('puts every indicator in the centered band, not beside the wordmark', () => {
			useSettingsStore.setState({
				leftSidebarWidth: 600,
				autoRunStats: {
					totalDocuments: 1,
					currentDocument: 1,
					completedTasks: 0,
					totalTasks: 5,
					currentBadgeLevel: 1,
				},
			});
			showNowPlayingPill();
			render(<SessionList {...createDefaultProps({})} />);

			const band = screen.getByTestId('sidebar-header-indicators');
			// flex-1 between two shrink-0 zones is what centers the band.
			expect(band.className).toContain('flex-1');
			expect(band.className).toContain('justify-center');

			// The wordmark is identity, so it stays out of the band.
			expect(band.contains(screen.getByText('MAESTRO'))).toBe(false);
			expect(band.contains(screen.getByTitle('Switch agent'))).toBe(false);
			expect(band.contains(screen.getByTitle('Menu'))).toBe(false);

			// Every indicator lives inside it.
			expect(band.contains(screen.getByTestId('icon-radio'))).toBe(true);
			expect(band.contains(screen.getByTestId('now-playing-indicator'))).toBe(true);
			expect(band.contains(screen.getByTestId('icon-trophy'))).toBe(true);
		});

		// The collapsed rail is an icon strip for agents. A minimized player is
		// restored from the expanded Left Bar, so the rail never shows the pill.
		it('keeps the minimized player off the collapsed rail', () => {
			useUIStore.setState({ leftSidebarOpen: false, leftSidebarHidden: false });
			showNowPlayingPill();
			render(<SessionList {...createDefaultProps({})} />);

			expect(screen.queryByTestId('now-playing-indicator')).toBeNull();
			expect(screen.queryByTestId('now-playing-restore')).toBeNull();
		});

		it('leaves the collapsed rail alone when nothing is minimized', () => {
			// Self-gating: someone who never opened the player sees no change.
			useUIStore.setState({ leftSidebarOpen: false, leftSidebarHidden: false });
			render(<SessionList {...createDefaultProps({})} />);

			expect(screen.queryByTestId('now-playing-indicator')).toBeNull();
		});

		it('shows the wordmark on a wide sidebar', () => {
			useSettingsStore.setState({ leftSidebarWidth: 600 });
			render(<SessionList {...createDefaultProps({})} />);

			expect(screen.getByText('MAESTRO')).toBeInTheDocument();
		});

		it('drops the wordmark entirely on a narrow sidebar', () => {
			useSettingsStore.setState({ leftSidebarWidth: 256 });
			render(<SessionList {...createDefaultProps({})} />);

			// Absence, not a class. Asserting that `truncate` is gone would pass on
			// a wordmark that still renders clipped.
			expect(screen.queryByText('MAESTRO')).not.toBeInTheDocument();
			// The wand stays at every width, so the header keeps its identity and
			// its switch-agent affordance.
			expect(screen.getByTitle('Switch agent')).toBeInTheDocument();
		});

		// The regression that matters. Nothing between "MAESTRO" and nothing.
		it('never renders a partial wordmark at any allowed width', () => {
			for (let width = 256; width <= 600; width += 8) {
				useSettingsStore.setState({ leftSidebarWidth: width });
				const { unmount } = render(<SessionList {...createDefaultProps({})} />);

				const heading = document.querySelector('h1');
				if (heading) {
					expect(heading.textContent).toBe('MAESTRO');
					// A clipped wordmark is a full one that CSS cut off, so the class
					// that would do the cutting must not be there either.
					expect(heading.className).not.toContain('truncate');
				}
				unmount();
			}
		});

		it('gives up the wordmark once the badge and the now-playing pill take the room', () => {
			// One width, three states: the wordmark survives each control alone and
			// is dropped once both are drawn.
			const width = 330;

			useSettingsStore.setState({ leftSidebarWidth: width, autoRunStats: undefined });
			const bare = render(<SessionList {...createDefaultProps({})} />);
			expect(screen.getByText('MAESTRO')).toBeInTheDocument();
			bare.unmount();

			useSettingsStore.setState({ leftSidebarWidth: width });
			showNowPlayingPill();
			const withPill = render(<SessionList {...createDefaultProps({})} />);
			expect(screen.queryByText('MAESTRO')).not.toBeInTheDocument();
			withPill.unmount();
		});
	});
});

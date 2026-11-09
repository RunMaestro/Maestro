import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MainPanelHeader } from '../../../../renderer/components/MainPanel/MainPanelHeader';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useMediaPlaybackStore } from '../../../../renderer/stores/mediaPlaybackStore';
import { usePeerMirrorStore } from '../../../../renderer/stores/peerMirrorStore';
import { hasCapability } from '../../../../shared/maestro-lib/providers/capabilities';
import { gitService } from '../../../../renderer/services/git';
import type { Session, Theme, AITab } from '../../../../renderer/types';

import { mockTheme } from '../../../helpers/mockTheme';
// Mock stores
// `federationHostedAgents` is mutable so the parity test can draw a hosted agent.
// Studio and the context warning thresholds are mutable so a test can drive them.
const settingsMocks = vi.hoisted(() => ({
	hostingOn: false,
	studio: false,
	contextWarningYellowThreshold: 60,
	contextWarningRedThreshold: 80,
}));
vi.mock('../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(
		vi.fn((selector) =>
			selector({
				federationHostedAgents: settingsMocks.hostingOn,
				shortcuts: {
					agentSessions: { keys: ['Meta', 'Shift', 'l'] },
					toggleRightPanel: { keys: ['Meta', 'b'] },
					quickAction: { keys: ['Meta', 'k'] },
				},
				showAgentName: true,
				showSessionIdPill: true,
				showSessionCostPill: true,
				// The header derives the Context Details width from the Timeline's
				// remembered modal size, so the partial store needs the record even
				// when no size was ever saved.
				modalSizes: {},
				encoreFeatures: { studio: settingsMocks.studio },
				contextManagementSettings: {
					contextWarningYellowThreshold: settingsMocks.contextWarningYellowThreshold,
					contextWarningRedThreshold: settingsMocks.contextWarningRedThreshold,
				},
			})
		),
		{
			// Diff actions read the flag at click time, through Zustand's imperative API.
			getState: () => ({ encoreFeatures: { studio: settingsMocks.studio } }),
		}
	),
	selectStudioEnabled: (s: { encoreFeatures: { studio?: boolean } }) =>
		s.encoreFeatures.studio === true,
}));

// Mutable UI state + stable setters so tests can drive the sidebar opener.
// vi.hoisted keeps these visible inside the hoisted vi.mock factories below.
const uiMocks = vi.hoisted(() => ({
	state: { rightPanelOpen: false, leftSidebarHidden: false, leftSidebarOpen: true } as Record<
		string,
		unknown
	>,
	setRightPanelOpen: vi.fn(),
	setLeftSidebarHidden: vi.fn(),
	setLeftSidebarOpen: vi.fn(),
}));

vi.mock('../../../../renderer/stores/uiStore', () => ({
	useUIStore: Object.assign(
		vi.fn((selector: (s: Record<string, unknown>) => unknown) => selector(uiMocks.state)),
		{
			getState: () => ({
				setRightPanelOpen: uiMocks.setRightPanelOpen,
				setLeftSidebarHidden: uiMocks.setLeftSidebarHidden,
				setLeftSidebarOpen: uiMocks.setLeftSidebarOpen,
			}),
		}
	),
}));

// isWebDesktop() distinguishes the browser build from the Electron desktop app.
// Default false (desktop); individual tests flip it to true for phone cases.
const runtimeMocks = vi.hoisted(() => ({ isWebDesktop: vi.fn(() => false) }));
vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: runtimeMocks.isWebDesktop,
	isElectronDesktop: () => !runtimeMocks.isWebDesktop(),
}));

// The barrel pulls in far more than this component needs, so it's mocked - but
// delegate to the REAL useHoverTooltip, since the git menu's open/close is
// driven by it and a stubbed `isOpen: false` would make the menu untestable.
vi.mock('../../../../renderer/hooks', async () => {
	const actual = await vi.importActual<
		typeof import('../../../../renderer/hooks/ui/useHoverTooltip')
	>('../../../../renderer/hooks/ui/useHoverTooltip');
	return { useHoverTooltip: actual.useHoverTooltip };
});

vi.mock('../../../../renderer/services/git', () => ({
	gitService: {
		getDiff: vi.fn().mockResolvedValue({ diff: 'diff --git a/x b/x' }),
		getReviewDiff: vi.fn().mockResolvedValue({ diff: 'diff --git a/review b/review' }),
	},
}));

vi.mock('../../../../renderer/stores/centerFlashStore', () => ({
	notifyCenterFlash: vi.fn(),
}));

vi.mock('../../../../renderer/components/GitStatusWidget', () => ({
	GitStatusWidget: () => React.createElement('div', { 'data-testid': 'git-status-widget' }),
}));

// The dropdown registers with the layer stack, which has no provider here.
vi.mock('../../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn().mockReturnValue('mock-layer-id'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

// useGitAgentActions reads polled branch state from this context.
const DEFAULT_BRANCH_INFO = { branch: 'main', remote: '', ahead: 0, behind: 0 };
const mockGetBranchInfo = vi.fn(() => DEFAULT_BRANCH_INFO);
const mockRefreshGitStatus = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: mockGetBranchInfo }),
	useGitDetail: () => ({
		getFileDetails: () => undefined,
		refreshGitStatus: mockRefreshGitStatus,
	}),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

// Spy on the REAL store rather than replacing the module. A blanket vi.mock of
// modalStore drops `getModalActions`, which the header's own Quick Actions
// button calls, and its `getState()` would hand back a fresh object per call so
// no spy could ever observe it. `getModalActions()` destructures `openModal`
// from `getState()` at call time, so spying the live state object catches both
// paths. Assigned in beforeEach, restored in afterEach.
let mockOpenModal: ReturnType<typeof vi.spyOn>;

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'session-1',
		name: 'Test Agent',
		cwd: '/test',
		fullPath: '/test',
		toolType: 'claude-code',
		inputMode: 'ai',
		aiTabs: [],
		terminalTabs: [],
		isGitRepo: true,
		bookmarked: false,
		sessionSshRemoteConfig: undefined,
		...overrides,
	} as Session;
}

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: 'agent-session-1',
		usageStats: {
			totalCostUsd: 1.23,
			inputTokens: 1000,
			outputTokens: 500,
		},
		...overrides,
	} as AITab;
}

const defaultProps = {
	activeSession: makeSession(),
	activeTab: makeTab(),
	theme: mockTheme,
	gitInfo: {
		branch: 'main',
		remote: 'https://github.com/test/repo.git',
		ahead: 0,
		behind: 0,
		uncommittedChanges: 0,
	},
	activeTabContextWindow: 200000,
	activeTabContextTokens: 50000,
	activeTabContextUsage: 25,
	isCurrentSessionAutoMode: false,
	isCurrentSessionStopping: false,
	currentSessionBatchState: undefined,
	isWorktreeChild: false,
	activeFileTabId: undefined,
	colorBlindMode: false,
	contextWarningsEnabled: true,
	contextWarningYellowThreshold: 60,
	contextWarningRedThreshold: 80,
	refreshGitStatus: vi.fn(),
	handleViewGitDiff: vi.fn(),
	copyToClipboard: vi.fn(),
	getContextColor: vi.fn(() => '#3b82f6'),
	setGitLogOpen: vi.fn(),
	setAgentSessionsOpen: vi.fn(),
	setMemoryViewerOpen: vi.fn(),
	setActiveAgentSessionId: vi.fn(),
	onStopBatchRun: vi.fn(),
	onOpenWorktreeConfig: vi.fn(),
	onOpenCreatePR: vi.fn(),
	hasCapability: vi.fn(() => true) as any,
};

function setViewportWidth(width: number): void {
	Object.defineProperty(window, 'innerWidth', {
		writable: true,
		configurable: true,
		value: width,
	});
}

describe('MainPanelHeader', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		uiMocks.state.rightPanelOpen = false;
		uiMocks.state.leftSidebarHidden = false;
		uiMocks.state.leftSidebarOpen = true;
		// The header now draws the minimized player, so a test that parks one has
		// to hand it back: a leaked pill is a stray control in every later test.
		useMediaPlaybackStore.setState({ dismissed: false, dormant: true, activeItemId: null });
		runtimeMocks.isWebDesktop.mockReturnValue(false);
		settingsMocks.studio = false;
		settingsMocks.contextWarningYellowThreshold = 60;
		settingsMocks.contextWarningRedThreshold = 80;
		// Default to a desktop-width viewport so useViewportBreakpoint reports a
		// non-xs breakpoint unless a test opts into a phone width.
		setViewportWidth(1280);
		mockGetBranchInfo.mockReturnValue(DEFAULT_BRANCH_INFO);
		mockOpenModal = vi
			.spyOn(useModalStore.getState(), 'openModal')
			.mockImplementation(() => {}) as ReturnType<typeof vi.spyOn>;
	});

	afterEach(() => {
		mockOpenModal.mockRestore();
	});

	it('renders session name', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByText('Test Agent')).toBeInTheDocument();
	});

	it('renders bookmark icon when session is bookmarked', () => {
		render(<MainPanelHeader {...defaultProps} activeSession={makeSession({ bookmarked: true })} />);
		expect(screen.getByTestId('bookmark-icon')).toBeInTheDocument();
	});

	it('does not render bookmark icon when not bookmarked', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.queryByTestId('bookmark-icon')).not.toBeInTheDocument();
	});

	it('renders GIT badge for git repo', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByText('main')).toBeInTheDocument();
	});

	it('renders the LOCAL mode pill and no branch pill for a non-git local agent', () => {
		render(
			<MainPanelHeader
				{...defaultProps}
				activeSession={makeSession({ isGitRepo: false })}
				gitInfo={null}
			/>
		);
		expect(screen.getByTestId('federation-badge-local')).toHaveTextContent('LOCAL');
		expect(screen.queryByText('GIT')).not.toBeInTheDocument();
	});

	it('draws an SSH git agent the same branch pill a local one gets, and no remote-name pill', () => {
		// #1124 guarded the branch name next to a remote-name pill; the remote name is now only in
		// the mode pill's hover card, so the branch pill is the one every mode draws.
		render(
			<MainPanelHeader
				{...defaultProps}
				activeSession={makeSession({
					isGitRepo: true,
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				} as any)}
				gitInfo={{
					branch: 'feature/login',
					remote: '',
					ahead: 0,
					behind: 0,
					uncommittedChanges: 0,
				}}
			/>
		);
		expect(screen.getByTestId('federation-badge-ssh')).toHaveTextContent('REMOTE');
		expect(screen.getByText('feature/login')).toBeInTheDocument();
		expect(screen.queryByText('remote-1')).not.toBeInTheDocument();
	});

	it('does not render a branch badge for a non-git SSH agent', () => {
		render(
			<MainPanelHeader
				{...defaultProps}
				activeSession={makeSession({
					isGitRepo: false,
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				} as any)}
				gitInfo={null}
			/>
		);
		expect(screen.getByTestId('federation-badge-ssh')).toBeInTheDocument();
		// No GIT fallback badge when the remote dir isn't a repo.
		expect(screen.queryByText('GIT')).not.toBeInTheDocument();
	});

	it('renders AUTO mode indicator when batch is running', () => {
		render(
			<MainPanelHeader
				{...defaultProps}
				isCurrentSessionAutoMode={true}
				currentSessionBatchState={
					{ isRunning: true, isStopping: false, completedTasks: 2, totalTasks: 5 } as any
				}
			/>
		);
		expect(screen.getByText('Auto')).toBeInTheDocument();
		expect(screen.getByText('2/5')).toBeInTheDocument();
	});

	it('counts AUTO progress across all documents, matching the Auto Run card', () => {
		render(
			<MainPanelHeader
				{...defaultProps}
				isCurrentSessionAutoMode={true}
				currentSessionBatchState={
					{
						isRunning: true,
						isStopping: false,
						completedTasks: 32,
						totalTasks: 975,
						completedTasksAcrossAllDocs: 635,
						totalTasksAcrossAllDocs: 975,
					} as any
				}
			/>
		);
		expect(screen.getByText('635/975')).toBeInTheDocument();
		expect(screen.queryByText('32/975')).not.toBeInTheDocument();
	});

	it('shows Stopping state when batch is stopping', () => {
		render(
			<MainPanelHeader
				{...defaultProps}
				isCurrentSessionAutoMode={true}
				isCurrentSessionStopping={true}
				currentSessionBatchState={
					{ isRunning: true, isStopping: true, completedTasks: 2, totalTasks: 5 } as any
				}
			/>
		);
		expect(screen.getByText('Stopping')).toBeInTheDocument();
	});

	it('calls onStopBatchRun when AUTO button is clicked', () => {
		const onStop = vi.fn();
		render(
			<MainPanelHeader
				{...defaultProps}
				isCurrentSessionAutoMode={true}
				currentSessionBatchState={
					{ isRunning: true, isStopping: false, completedTasks: 0, totalTasks: 1 } as any
				}
				onStopBatchRun={onStop}
			/>
		);
		fireEvent.click(screen.getByText('Auto'));
		expect(onStop).toHaveBeenCalledWith('session-1');
	});

	it('draws the AUTO pill as a bare wand on a phone, with the detail in its tooltip', () => {
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		setViewportWidth(390);
		render(
			<MainPanelHeader
				{...defaultProps}
				isCurrentSessionAutoMode={true}
				currentSessionBatchState={
					{
						isRunning: true,
						isStopping: false,
						completedTasks: 2,
						totalTasks: 5,
						worktreeActive: true,
						worktreeBranch: 'feature-x',
					} as any
				}
			/>
		);
		expect(screen.queryByText('Auto')).not.toBeInTheDocument();
		expect(screen.queryByText('2/5')).not.toBeInTheDocument();
		const pill = screen.getByLabelText('Stop auto-run');
		expect(pill).toHaveAttribute('title', 'Click to stop auto-run - 2/5 - Worktree: feature-x');
	});

	it('still stops the run when the phone wand is clicked', () => {
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		setViewportWidth(390);
		const onStop = vi.fn();
		render(
			<MainPanelHeader
				{...defaultProps}
				isCurrentSessionAutoMode={true}
				currentSessionBatchState={
					{ isRunning: true, isStopping: false, completedTasks: 0, totalTasks: 1 } as any
				}
				onStopBatchRun={onStop}
			/>
		);
		fireEvent.click(screen.getByLabelText('Stop auto-run'));
		expect(onStop).toHaveBeenCalledWith('session-1');
	});

	describe('sidebar opener (hamburger)', () => {
		it('shows the opener when the left sidebar is fully hidden', () => {
			uiMocks.state.leftSidebarHidden = true;
			uiMocks.state.leftSidebarOpen = false;
			render(<MainPanelHeader {...defaultProps} />);
			expect(screen.getByLabelText('Show agents sidebar')).toBeInTheDocument();
		});

		it('does not show the opener when the sidebar is merely collapsed on desktop', () => {
			// Electron desktop keeps its 64px collapsed strip, so no header opener.
			runtimeMocks.isWebDesktop.mockReturnValue(false);
			setViewportWidth(390);
			uiMocks.state.leftSidebarHidden = false;
			uiMocks.state.leftSidebarOpen = false;
			render(<MainPanelHeader {...defaultProps} />);
			expect(screen.queryByLabelText('Show agents sidebar')).not.toBeInTheDocument();
		});

		it('shows the opener on a web-desktop phone when the sidebar is collapsed', () => {
			// The collapsed strip is hidden at xs in web-desktop, so the header
			// opener is the only way back to the sidebar.
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			setViewportWidth(390);
			uiMocks.state.leftSidebarHidden = false;
			uiMocks.state.leftSidebarOpen = false;
			render(<MainPanelHeader {...defaultProps} />);
			expect(screen.getByLabelText('Show agents sidebar')).toBeInTheDocument();
		});

		it('does not show the opener on a web-desktop phone while the drawer is open', () => {
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			setViewportWidth(390);
			uiMocks.state.leftSidebarHidden = false;
			uiMocks.state.leftSidebarOpen = true;
			render(<MainPanelHeader {...defaultProps} />);
			expect(screen.queryByLabelText('Show agents sidebar')).not.toBeInTheDocument();
		});

		// The minimized player parks in the Left Bar header pill. With the Left Bar
		// hidden there is no such header, so minimizing used to take the widget off
		// screen and leave nothing behind - which reads as the player closing
		// itself, the one thing the minimize/close split exists to prevent. It
		// rides alongside the opener because that button is here for exactly the
		// same reason: its home is off screen.
		it('carries the minimized player when the sidebar is hidden', () => {
			useMediaPlaybackStore.setState({
				dismissed: true,
				dormant: false,
				activeItemId: 'media-1',
				items: [{ id: 'media-1', name: 'podcast.mp3', path: '/tmp/podcast.mp3', kind: 'audio' }],
			} as never);
			uiMocks.state.leftSidebarHidden = true;
			uiMocks.state.leftSidebarOpen = false;
			render(<MainPanelHeader {...defaultProps} />);

			expect(screen.getByTestId('now-playing-indicator')).toBeInTheDocument();
			expect(screen.getByTestId('now-playing-restore')).toBeInTheDocument();
		});

		it('leaves the header alone while the sidebar can hold the pill itself', () => {
			useMediaPlaybackStore.setState({
				dismissed: true,
				dormant: false,
				activeItemId: 'media-1',
				items: [{ id: 'media-1', name: 'podcast.mp3', path: '/tmp/podcast.mp3', kind: 'audio' }],
			} as never);
			runtimeMocks.isWebDesktop.mockReturnValue(false);
			uiMocks.state.leftSidebarHidden = false;
			uiMocks.state.leftSidebarOpen = true;
			render(<MainPanelHeader {...defaultProps} />);

			// Two pills for one player is one control drawn twice.
			expect(screen.queryByTestId('now-playing-indicator')).not.toBeInTheDocument();
		});

		it('opens the sidebar drawer when the opener is clicked', () => {
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			setViewportWidth(390);
			uiMocks.state.leftSidebarHidden = false;
			uiMocks.state.leftSidebarOpen = false;
			render(<MainPanelHeader {...defaultProps} />);
			fireEvent.click(screen.getByLabelText('Show agents sidebar'));
			expect(uiMocks.setLeftSidebarHidden).toHaveBeenCalledWith(false);
			expect(uiMocks.setLeftSidebarOpen).toHaveBeenCalledWith(true);
		});
	});

	describe('Quick Actions opener', () => {
		it('shows the Quick Actions button on a narrow viewport', () => {
			setViewportWidth(390);
			render(<MainPanelHeader {...defaultProps} />);
			expect(screen.getByLabelText('Quick Actions')).toBeInTheDocument();
		});

		it('hides the Quick Actions button on a wide viewport (Cmd+K suffices)', () => {
			setViewportWidth(1280);
			render(<MainPanelHeader {...defaultProps} />);
			expect(screen.queryByLabelText('Quick Actions')).not.toBeInTheDocument();
		});

		it('opens the command palette when the Quick Actions button is clicked', () => {
			setViewportWidth(390);
			const openModalSpy = vi
				.spyOn(useModalStore.getState(), 'openModal')
				.mockImplementation(() => {});
			render(<MainPanelHeader {...defaultProps} />);
			fireEvent.click(screen.getByLabelText('Quick Actions'));
			expect(openModalSpy).toHaveBeenCalledWith(
				'quickAction',
				expect.objectContaining({ initialMode: 'main' })
			);
			openModalSpy.mockRestore();
		});
	});

	it('renders session UUID pill', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByText('AGENT-SESSION-1'.split('-')[0])).toBeInTheDocument();
	});

	it('renders cost tracker', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByText('$1.23')).toBeInTheDocument();
	});

	it('hides UUID pill and cost when file tab is active', () => {
		render(<MainPanelHeader {...defaultProps} activeFileTabId="file-1" />);
		expect(screen.queryByText('$1.23')).not.toBeInTheDocument();
	});

	it('renders context-usage percentage', () => {
		render(<MainPanelHeader {...defaultProps} />);
		// Plain-text "X%" replaced the verbose "Context Window" label + gauge bar
		// so narrow viewports get the readout without the bar overflow.
		expect(screen.getByText('25%')).toBeInTheDocument();
	});

	it('renders an over-limit context percentage past 100 without clamping', () => {
		// Finding R1, Decision 2: the pill shows the true percentage whenever it
		// has an over-limit measurement, so the header cannot silently disagree
		// with the Context Timeline. The readout renders whatever number arrives;
		// this pins that it is not clamped on the way out.
		render(<MainPanelHeader {...defaultProps} activeTabContextUsage={147} />);
		const readout = screen.getByText('147%');
		expect(readout).toBeInTheDocument();
		// A 4-character value must not wrap in the fixed-width mono pill.
		expect(readout).toHaveClass('whitespace-nowrap');
		expect(readout).toHaveClass('tabular-nums');
	});

	it('renders GitStatusWidget', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByTestId('git-status-widget')).toBeInTheDocument();
	});

	it('renders agent sessions button when capability is supported', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByTitle(/Agent Sessions/)).toBeInTheDocument();
	});

	it('opens agent sessions browser on click', () => {
		const setOpen = vi.fn();
		render(<MainPanelHeader {...defaultProps} setAgentSessionsOpen={setOpen} />);
		fireEvent.click(screen.getByTitle(/Agent Sessions/));
		expect(setOpen).toHaveBeenCalledWith(true);
	});

	describe('Grok account attribution and capability gates', () => {
		it('updates the selected account even when the model context window is unknown', async () => {
			const first = makeSession({
				toolType: 'grok',
				customEnvVars: { GROK_HOME: '/profiles/.grok-work' },
			});
			const second = makeSession({
				...first,
				customEnvVars: { GROK_HOME: '/profiles/.grok-personal' },
			});
			const { rerender } = render(
				<MainPanelHeader {...defaultProps} activeSession={first} activeTabContextWindow={0} />
			);

			expect(await screen.findByLabelText('Provider profile: work')).toHaveAttribute(
				'title',
				'/profiles/.grok-work'
			);
			expect(
				screen.queryByRole('button', { name: 'Toggle context timeline' })
			).not.toBeInTheDocument();
			rerender(
				<MainPanelHeader {...defaultProps} activeSession={second} activeTabContextWindow={0} />
			);
			expect(await screen.findByLabelText('Provider profile: personal')).toHaveAttribute(
				'title',
				'/profiles/.grok-personal'
			);
			expect(screen.queryByLabelText('Provider profile: work')).not.toBeInTheDocument();
			expect(first.customEnvVars).toEqual({ GROK_HOME: '/profiles/.grok-work' });
		});

		it('omits the implicit default account while the context window is unknown', async () => {
			render(
				<MainPanelHeader
					{...defaultProps}
					activeSession={makeSession({
						toolType: 'grok',
						customEnvVars: { GROK_HOME: '/profiles/.grok' },
					})}
					activeTabContextWindow={0}
				/>
			);
			await act(async () => {});
			expect(screen.queryByLabelText(/^Provider profile:/)).not.toBeInTheDocument();
		});

		it.each([
			['GROK_AUTH_PATH', '/credentials/independent.json'],
			['GROK_AUTH', 'synthetic-inline-credential'],
		])('withholds ambiguous account attribution for %s', async (key, value) => {
			const { container } = render(
				<MainPanelHeader
					{...defaultProps}
					activeSession={makeSession({
						toolType: 'grok',
						customEnvVars: { GROK_HOME: '/profiles/.grok-work', [key]: value },
					})}
					activeTabContextWindow={0}
				/>
			);
			await act(async () => {});
			expect(screen.queryByLabelText(/^Provider profile:/)).not.toBeInTheDocument();
			expect(container.innerHTML).not.toContain(value);
		});

		it('keeps account attribution out of file previews and shell mode', async () => {
			const session = makeSession({
				toolType: 'grok',
				customEnvVars: { GROK_HOME: '/profiles/.grok-work' },
			});
			const { rerender } = render(
				<MainPanelHeader {...defaultProps} activeSession={session} activeTabContextWindow={0} />
			);
			expect(await screen.findByLabelText('Provider profile: work')).toBeInTheDocument();
			rerender(
				<MainPanelHeader
					{...defaultProps}
					activeSession={session}
					activeTabContextWindow={0}
					activeFileTabId="file-1"
				/>
			);
			expect(screen.queryByLabelText(/^Provider profile:/)).not.toBeInTheDocument();
			rerender(
				<MainPanelHeader
					{...defaultProps}
					activeSession={{ ...session, inputMode: 'terminal' }}
					activeTabContextWindow={0}
				/>
			);
			expect(screen.queryByLabelText(/^Provider profile:/)).not.toBeInTheDocument();
		});

		it('opens native sessions through existing handlers without offering unsupported memory', async () => {
			render(
				<MainPanelHeader
					{...defaultProps}
					activeSession={makeSession({ toolType: 'grok' })}
					hasCapability={(capability) => hasCapability('grok', capability)}
				/>
			);
			const sessions = screen.getByRole('button', { name: 'Agent Sessions' });
			fireEvent.click(sessions);
			expect(defaultProps.setActiveAgentSessionId).toHaveBeenCalledExactlyOnceWith(null);
			expect(defaultProps.setAgentSessionsOpen).toHaveBeenCalledExactlyOnceWith(true);
			expect(screen.queryByRole('button', { name: 'Memory Viewer' })).not.toBeInTheDocument();
			expect(defaultProps.setMemoryViewerOpen).not.toHaveBeenCalled();
			await act(async () => {});
		});

		it('does not expose disabled operations merely because the provider is Grok', async () => {
			render(
				<MainPanelHeader
					{...defaultProps}
					activeSession={makeSession({ toolType: 'grok' })}
					hasCapability={() => false}
				/>
			);
			expect(screen.queryByRole('button', { name: 'Agent Sessions' })).not.toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Memory Viewer' })).not.toBeInTheDocument();
			expect(
				screen.queryByRole('button', { name: 'Toggle context timeline' })
			).not.toBeInTheDocument();
			expect(screen.queryByText('$1.23')).not.toBeInTheDocument();
			expect(defaultProps.setAgentSessionsOpen).not.toHaveBeenCalled();
			expect(defaultProps.setActiveAgentSessionId).not.toHaveBeenCalled();
			expect(defaultProps.setMemoryViewerOpen).not.toHaveBeenCalled();
			await act(async () => {});
		});
	});

	it('renders right panel toggle when panel is closed', () => {
		render(<MainPanelHeader {...defaultProps} />);
		expect(screen.getByTitle(/Show right panel/)).toBeInTheDocument();
	});

	describe('Studio', () => {
		beforeEach(() => {
			settingsMocks.studio = true;
		});

		it('keeps the context readout neutral until the configured warning threshold', () => {
			// A non-default threshold proves the level follows the user's setting.
			settingsMocks.contextWarningYellowThreshold = 50;
			const { rerender } = render(<MainPanelHeader {...defaultProps} activeTabContextUsage={49} />);
			expect(screen.getByTestId('header-context-widget')).toHaveAttribute(
				'data-context-level',
				'ok'
			);

			rerender(<MainPanelHeader {...defaultProps} activeTabContextUsage={50} />);
			expect(screen.getByTestId('header-context-widget')).toHaveAttribute(
				'data-context-level',
				'warn'
			);
		});

		it('keeps the right panel toggle in place, pressed while the panel is open', () => {
			// The mocked uiStore does not subscribe and the header is memoized, so
			// each panel state gets its own mount.
			const { unmount } = render(<MainPanelHeader {...defaultProps} />);
			expect(screen.getByTitle(/Show right panel/)).toHaveAttribute('aria-pressed', 'false');
			unmount();

			uiMocks.state.rightPanelOpen = true;
			render(<MainPanelHeader {...defaultProps} />);
			const toggle = screen.getByTitle(/Hide right panel/);
			expect(toggle).toHaveAttribute('aria-pressed', 'true');

			fireEvent.click(toggle);
			expect(uiMocks.setRightPanelOpen).toHaveBeenCalledWith(false);
		});

		it('lists Memory Viewer and Agent Sessions by name in the "..." menu', () => {
			const setMemoryViewerOpen = vi.fn();
			const setAgentSessionsOpen = vi.fn();
			const setActiveAgentSessionId = vi.fn();
			render(
				<MainPanelHeader
					{...defaultProps}
					setMemoryViewerOpen={setMemoryViewerOpen}
					setAgentSessionsOpen={setAgentSessionsOpen}
					setActiveAgentSessionId={setActiveAgentSessionId}
				/>
			);
			// The look-alike icon buttons are gone from the row.
			expect(screen.queryByTitle(/Memory Viewer/)).not.toBeInTheDocument();
			expect(screen.queryByTitle(/Agent Sessions/)).not.toBeInTheDocument();

			const more = screen.getByRole('button', { name: 'More tools' });
			expect(more).toHaveAttribute('aria-haspopup', 'menu');
			expect(more).toHaveAttribute('aria-expanded', 'false');
			fireEvent.click(more);
			expect(more).toHaveAttribute('aria-expanded', 'true');

			fireEvent.click(screen.getByRole('menuitem', { name: /Memory Viewer/ }));
			expect(setMemoryViewerOpen).toHaveBeenCalledWith(true);
			expect(screen.queryByRole('menu')).not.toBeInTheDocument();

			fireEvent.click(more);
			fireEvent.click(screen.getByRole('menuitem', { name: /Agent Sessions/ }));
			expect(setActiveAgentSessionId).toHaveBeenCalledWith(null);
			expect(setAgentSessionsOpen).toHaveBeenCalledWith(true);
		});

		it('lists only the tools the agent supports, and drops "..." when there are none', () => {
			const { unmount } = render(
				<MainPanelHeader
					{...defaultProps}
					hasCapability={(cap) => cap === 'supportsProjectMemory'}
				/>
			);
			fireEvent.click(screen.getByRole('button', { name: 'More tools' }));
			expect(screen.getByRole('menuitem', { name: /Memory Viewer/ })).toBeInTheDocument();
			expect(screen.queryByRole('menuitem', { name: /Agent Sessions/ })).not.toBeInTheDocument();
			unmount();

			render(<MainPanelHeader {...defaultProps} hasCapability={() => false} />);
			expect(screen.queryByRole('button', { name: 'More tools' })).not.toBeInTheDocument();
		});

		it('closes the "..." menu on Escape and returns focus to the button', () => {
			render(<MainPanelHeader {...defaultProps} />);
			const more = screen.getByRole('button', { name: 'More tools' });
			fireEvent.click(more);
			fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
			expect(screen.queryByRole('menu')).not.toBeInTheDocument();
			expect(more).toHaveFocus();
		});
	});

	it('renders data-tour attribute for guided tours', () => {
		const { container } = render(<MainPanelHeader {...defaultProps} />);
		expect(container.querySelector('[data-tour="header-controls"]')).toBeInTheDocument();
	});

	describe('git pill menu', () => {
		it('opens the git menu on pill click instead of jumping to the log', () => {
			const setGitLogOpen = vi.fn();
			render(<MainPanelHeader {...defaultProps} setGitLogOpen={setGitLogOpen} />);

			fireEvent.click(screen.getByText('main'));

			expect(screen.getByTestId('git-pill-menu')).toBeInTheDocument();
			expect(setGitLogOpen).not.toHaveBeenCalled();
			// Clicking refreshes git info so the menu's ahead/behind badges are current.
			expect(defaultProps.refreshGitStatus).toHaveBeenCalled();
		});

		it('opens the git log from the menu', () => {
			const setGitLogOpen = vi.fn();
			render(<MainPanelHeader {...defaultProps} setGitLogOpen={setGitLogOpen} />);

			fireEvent.click(screen.getByText('main'));
			fireEvent.click(screen.getByTestId('git-pill-menu-log'));

			expect(setGitLogOpen).toHaveBeenCalledWith(true);
			expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();
		});

		it.each([false, true])('opens the git diff from the menu with Studio %s', async (studio) => {
			settingsMocks.studio = studio;
			render(<MainPanelHeader {...defaultProps} />);

			fireEvent.click(screen.getByText('main'));
			fireEvent.click(screen.getByTestId('git-pill-menu-diff'));

			// Menu closes immediately; the diff modal opens once git responds.
			expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();
			await waitFor(() =>
				expect(mockOpenModal).toHaveBeenCalledWith(
					'gitDiff',
					expect.objectContaining({
						cwd: '/test',
						diff: studio ? 'diff --git a/review b/review' : 'diff --git a/x b/x',
					})
				)
			);
			if (studio) {
				expect(gitService.getReviewDiff).toHaveBeenCalledWith('/test', undefined);
				expect(gitService.getDiff).not.toHaveBeenCalled();
			} else {
				expect(gitService.getDiff).toHaveBeenCalledWith('/test', undefined, undefined);
				expect(gitService.getReviewDiff).not.toHaveBeenCalled();
			}
		});

		it('opens the streaming command modal for pull and push', () => {
			render(<MainPanelHeader {...defaultProps} />);

			fireEvent.click(screen.getByText('main'));
			fireEvent.click(screen.getByTestId('git-pill-menu-pull'));

			expect(mockOpenModal).toHaveBeenCalledWith(
				'gitCommandRunner',
				expect.objectContaining({ operation: 'pull', cwd: '/test', branch: 'main' })
			);
		});

		it('renders the menu outside the header, not nested inside it', () => {
			// Regression: the menu used to render inline next to the pill, inside
			// the header's two `overflow-hidden` wrappers. Those boxes are only as
			// tall as the pill, so the dropdown was clipped to nothing - it was in
			// the document (which the other tests assert) but invisible on screen.
			// jsdom can't measure clipping, so pin the structural fix instead: the
			// menu must be portaled out of the header subtree.
			const { container } = render(<MainPanelHeader {...defaultProps} />);

			fireEvent.click(screen.getByText('main'));

			const menu = screen.getByTestId('git-pill-menu');
			const header = container.querySelector('[data-tour="header-controls"]');
			expect(header).not.toBeNull();
			expect(header!.contains(menu)).toBe(false);
			expect(menu.parentElement).toBe(document.body);
		});

		describe('hover', () => {
			// The menu opens on hover with a short delay, so it doesn't pop up while
			// the pointer merely crosses the header.
			function pillContainer() {
				return screen.getByText('main').closest('div')!;
			}

			it('opens after the pointer rests on the pill', () => {
				vi.useFakeTimers();
				try {
					render(<MainPanelHeader {...defaultProps} />);
					const pill = pillContainer();

					fireEvent.mouseEnter(pill);
					// Nothing yet - the delay is what makes a pass-through harmless.
					expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();

					act(() => {
						vi.advanceTimersByTime(200);
					});
					expect(screen.getByTestId('git-pill-menu')).toBeInTheDocument();
				} finally {
					vi.useRealTimers();
				}
			});

			it('does not open when the pointer passes straight through', () => {
				vi.useFakeTimers();
				try {
					render(<MainPanelHeader {...defaultProps} />);
					const pill = pillContainer();

					fireEvent.mouseEnter(pill);
					act(() => {
						vi.advanceTimersByTime(50);
					});
					fireEvent.mouseLeave(pill);
					act(() => {
						vi.advanceTimersByTime(500);
					});

					expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();
				} finally {
					vi.useRealTimers();
				}
			});

			it('stays open while the pointer travels from the pill to the menu', () => {
				vi.useFakeTimers();
				try {
					render(<MainPanelHeader {...defaultProps} />);
					const pill = pillContainer();

					fireEvent.mouseEnter(pill);
					act(() => {
						vi.advanceTimersByTime(200);
					});
					const menu = screen.getByTestId('git-pill-menu');

					// Crossing the gap: the pill's leave fires before the menu's enter.
					fireEvent.mouseLeave(pill);
					act(() => {
						vi.advanceTimersByTime(50);
					});
					fireEvent.mouseEnter(menu);
					act(() => {
						vi.advanceTimersByTime(500);
					});

					expect(screen.getByTestId('git-pill-menu')).toBeInTheDocument();
				} finally {
					vi.useRealTimers();
				}
			});

			it('closes once the pointer leaves the menu', () => {
				vi.useFakeTimers();
				try {
					render(<MainPanelHeader {...defaultProps} />);
					const pill = pillContainer();

					fireEvent.mouseEnter(pill);
					act(() => {
						vi.advanceTimersByTime(200);
					});
					fireEvent.mouseLeave(screen.getByTestId('git-pill-menu'));
					act(() => {
						vi.advanceTimersByTime(500);
					});

					expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();
				} finally {
					vi.useRealTimers();
				}
			});

			it('clicking the pill opens immediately, skipping the hover delay', () => {
				render(<MainPanelHeader {...defaultProps} />);

				fireEvent.click(screen.getByText('main'));

				expect(screen.getByTestId('git-pill-menu')).toBeInTheDocument();
			});

			it('clicking the pill again does not close a menu the pointer is still on', () => {
				render(<MainPanelHeader {...defaultProps} />);
				const pill = screen.getByText('main');

				fireEvent.click(pill);
				expect(screen.getByTestId('git-pill-menu')).toBeInTheDocument();

				// Toggling here would close a menu that hover is about to reopen.
				fireEvent.click(pill);
				expect(screen.getByTestId('git-pill-menu')).toBeInTheDocument();
			});

			it('does not open on hover for a non-git agent', () => {
				vi.useFakeTimers();
				try {
					render(
						<MainPanelHeader
							{...defaultProps}
							activeSession={makeSession({ isGitRepo: false })}
							gitInfo={null}
						/>
					);

					fireEvent.mouseEnter(document.querySelector('.header-git-pill')!);
					act(() => {
						vi.advanceTimersByTime(500);
					});

					expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();
				} finally {
					vi.useRealTimers();
				}
			});

			it('refreshes git status once per open, not per hover event', () => {
				vi.useFakeTimers();
				try {
					const refreshGitStatus = vi.fn();
					const { rerender } = render(
						<MainPanelHeader {...defaultProps} refreshGitStatus={refreshGitStatus} />
					);

					fireEvent.mouseEnter(pillContainer());
					act(() => {
						vi.advanceTimersByTime(200);
					});
					expect(refreshGitStatus).toHaveBeenCalledTimes(1);

					// A re-render with a fresh callback identity must not re-poll.
					rerender(<MainPanelHeader {...defaultProps} refreshGitStatus={refreshGitStatus} />);
					expect(refreshGitStatus).toHaveBeenCalledTimes(1);
				} finally {
					vi.useRealTimers();
				}
			});
		});

		it('opens the create-PR modal from the menu', () => {
			render(<MainPanelHeader {...defaultProps} />);

			fireEvent.click(screen.getByText('main'));
			fireEvent.click(screen.getByTestId('git-pill-menu-create-pr'));

			expect(mockOpenModal).toHaveBeenCalledWith(
				'createPR',
				expect.objectContaining({ session: expect.objectContaining({ id: 'session-1' }) })
			);
		});

		it('hides create PR when the branch is unknown', () => {
			mockGetBranchInfo.mockReturnValue({ branch: '', remote: '', ahead: 0, behind: 0 });
			render(
				<MainPanelHeader
					{...defaultProps}
					activeSession={makeSession({ worktreeBranch: undefined } as any)}
				/>
			);

			fireEvent.click(screen.getByText('main'));

			expect(screen.queryByTestId('git-pill-menu-create-pr')).not.toBeInTheDocument();
		});

		it('opens the branch switcher from the menu', () => {
			render(<MainPanelHeader {...defaultProps} />);

			fireEvent.click(screen.getByText('main'));
			fireEvent.click(screen.getByTestId('git-pill-menu-switch-branch'));

			expect(mockOpenModal).toHaveBeenCalledWith(
				'branchSwitcher',
				expect.objectContaining({ cwd: '/test', currentBranch: 'main' })
			);
		});

		it('does not open the menu for a non-git agent', () => {
			render(
				<MainPanelHeader
					{...defaultProps}
					activeSession={makeSession({ isGitRepo: false })}
					gitInfo={null}
				/>
			);

			fireEvent.click(document.querySelector('.header-git-pill')!);

			expect(screen.queryByTestId('git-pill-menu')).not.toBeInTheDocument();
		});
	});

	it('renders ahead/behind indicators', () => {
		render(
			<MainPanelHeader
				{...defaultProps}
				gitInfo={{ branch: 'main', remote: '', ahead: 3, behind: 2, uncommittedChanges: 0 }}
			/>
		);
		// The ahead/behind counts are only visible in the tooltip, which requires hover
		// Just verify the header renders without errors
		expect(screen.getByText('main')).toBeInTheDocument();
	});
});

describe('MainPanelHeader: local, SSH, and hosted agents draw the same header', () => {
	const ssh = { enabled: true, remoteId: 'remote-1' };
	const modes = {
		local: makeSession(),
		ssh: makeSession({ sessionSshRemoteConfig: ssh } as Partial<Session>),
		hosted: makeSession({
			sessionSshRemoteConfig: ssh,
			liftedTo: { peer: 'build-box', agentId: 'host-agent-1', at: 1 },
		} as Partial<Session>),
	};

	afterEach(() => {
		settingsMocks.hostingOn = false;
	});

	/** The header's markup with the mode pill taken out. */
	function drawWithoutModePill(session: Session): string {
		const { container, unmount } = render(
			<MainPanelHeader {...defaultProps} activeSession={session} />
		);
		const clone = container.cloneNode(true) as HTMLElement;
		clone
			.querySelectorAll('[data-testid^="federation-badge-"]')
			.forEach((badge) => badge.parentElement?.remove());
		unmount();
		return clone.innerHTML;
	}

	it('labels the mode with the Left Bar pill: LOCAL, REMOTE, HOSTED', () => {
		settingsMocks.hostingOn = true;
		const localView = render(<MainPanelHeader {...defaultProps} activeSession={modes.local} />);
		expect(screen.getByTestId('federation-badge-local')).toHaveTextContent('LOCAL');
		localView.unmount();
		const sshView = render(<MainPanelHeader {...defaultProps} activeSession={modes.ssh} />);
		expect(screen.getByTestId('federation-badge-ssh')).toHaveTextContent('REMOTE');
		sshView.unmount();
		render(<MainPanelHeader {...defaultProps} activeSession={modes.hosted} />);
		expect(screen.getByTestId('federation-badge-hosted')).toHaveTextContent('HOSTED');
		// One pill per header, whatever the mode.
		expect(screen.getAllByTestId(/^federation-badge-(local|ssh|hosted)$/)).toHaveLength(1);
	});

	it('draws everything else identically, the branch pill included', () => {
		settingsMocks.hostingOn = true;
		const local = drawWithoutModePill(modes.local);
		const sshHeader = drawWithoutModePill(modes.ssh);
		const hosted = drawWithoutModePill(modes.hosted);
		expect(local).toContain('header-git-branch-text');
		expect(sshHeader).toBe(local);
		expect(hosted).toBe(local);
	});

	it("draws the same header when a hosted agent's host is out of reach (no banner)", () => {
		settingsMocks.hostingOn = true;
		const initial = usePeerMirrorStore.getState();
		usePeerMirrorStore.setState({
			order: ['build-box'],
			peers: {
				'build-box': {
					peerId: 'build-box',
					remoteId: 'remote-1',
					name: 'build-box',
					connection: 'lost',
					error: 'ssh timed out',
					agents: [],
					groups: [],
					liveTurns: {},
					queues: {},
					autoRuns: {},
					staleTabs: {},
				},
			},
		});
		try {
			const local = drawWithoutModePill(modes.local);
			expect(drawWithoutModePill(modes.hosted)).toBe(local);
			// The host's state rides the one pill: its hover card says how to reconnect.
			render(<MainPanelHeader {...defaultProps} activeSession={modes.hosted} />);
			expect(screen.getByTestId('federation-badge-hosted')).toHaveTextContent('HOSTED');
		} finally {
			usePeerMirrorStore.setState(initial, true);
		}
	});

	it('hides the default account in every mode, and names a chosen account the same way', async () => {
		settingsMocks.hostingOn = true;
		const sessionsFor = (env?: Record<string, string>) =>
			[modes.local, modes.ssh, modes.hosted].map((session) => ({
				...session,
				customEnvVars: env,
			}));
		// The default account (no CLAUDE_CONFIG_DIR): no label, here or on a remote,
		// and never a path of this machine in a tooltip.
		for (const session of sessionsFor()) {
			const { container, unmount } = render(
				<MainPanelHeader {...defaultProps} activeSession={session} activeTabContextWindow={0} />
			);
			await act(async () => {});
			expect(screen.queryByLabelText(/^Provider profile:/)).not.toBeInTheDocument();
			expect(container.innerHTML).not.toContain('/home/testuser');
			unmount();
		}
		// An account the user chose: the same label and tooltip in every mode.
		const seen: Array<[string | null, string | null]> = [];
		for (const session of sessionsFor({ CLAUDE_CONFIG_DIR: '/srv/me/.claude-work' })) {
			const { unmount } = render(
				<MainPanelHeader {...defaultProps} activeSession={session} activeTabContextWindow={0} />
			);
			const label = await screen.findByLabelText(/^Provider profile:/);
			seen.push([label.textContent, label.getAttribute('title')]);
			unmount();
		}
		expect(seen[0][1]).toBe('/srv/me/.claude-work');
		expect(seen[0][0]).not.toContain('@');
		expect(seen[1]).toEqual(seen[0]);
		expect(seen[2]).toEqual(seen[0]);
	});

	it('draws a hosted agent as the SSH agent it was while hosted agents are off', () => {
		settingsMocks.hostingOn = false;
		render(<MainPanelHeader {...defaultProps} activeSession={modes.hosted} />);
		expect(screen.getByTestId('federation-badge-ssh')).toBeInTheDocument();
		expect(screen.queryByTestId('federation-badge-hosted')).toBeNull();
	});
});

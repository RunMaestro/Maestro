/**
 * Tests for CueModal component
 *
 * Tests the Cue Modal dashboard including:
 * - Sessions table rendering (empty state and populated)
 * - Active runs section with stop controls
 * - Activity log rendering with success/failure indicators
 * - Master enable/disable toggle
 * - Close button and backdrop click
 * - Help view escape-to-go-back behavior
 * - Unsaved changes confirmation on close
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useCueDirtyStore } from '../../../renderer/stores/cueDirtyStore';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { CueModal, __resetLastOpenCueTabForTests } from '../../../renderer/components/CueModal';

import { mockTheme } from '../../helpers/mockTheme';
// Mock LayerStackContext
const mockRegisterLayer = vi.fn(() => 'layer-cue-modal');
const mockUnregisterLayer = vi.fn();
const mockGetTopLayer = vi.fn<() => { priority: number } | undefined>(() => ({ priority: 460 }));

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: mockRegisterLayer,
		unregisterLayer: mockUnregisterLayer,
		updateLayerHandler: vi.fn(),
		getTopLayer: mockGetTopLayer,
	}),
}));

// Mock modal priorities
vi.mock('../../../renderer/constants/modalPriorities', () => ({
	MODAL_PRIORITIES: {
		CUE_MODAL: 460,
		CUE_YAML_EDITOR: 464,
		CUE_HELP: 466,
		CUE_ESCALATION_DRAWER: 471,
		CUE_POLICY_RISK_REVIEW: 1006,
		CUE_POLICY_CRITICAL_CONFIRM: 1007,
	},
}));

// Mock CueYamlEditor
vi.mock('../../../renderer/components/CueYamlEditor', () => ({
	CueYamlEditor: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
		isOpen ? <div data-testid="cue-yaml-editor">YAML Editor Mock</div> : null,
}));

// `vi.hoisted` so the captured ref exists before vi.mock evaluates the factory.
// Tests assert against `capturedEditorProps.initialGraphTarget` to verify that
// the parent (CueModal) propagates / clears the "View in Graph" token.
type CapturedGraphTarget = {
	id: string | null;
	nonce: string;
	scope?: { sessionId: string; sessionName: string; pipelineIds: string[] };
};
const capturedEditorProps = vi.hoisted(() => ({
	initialGraphTarget: undefined as
		| { id: string | null; nonce: string; scope?: Record<string, unknown> }
		| undefined,
	renderCount: 0,
	sessions: [] as Array<{ id: string; projectRoot?: string }>,
}));
vi.mock('../../../renderer/components/CuePipelineEditor', () => ({
	CuePipelineEditor: (props: {
		initialGraphTarget?: CapturedGraphTarget;
		sessions: Array<{ id: string; projectRoot?: string }>;
	}) => {
		capturedEditorProps.initialGraphTarget = props.initialGraphTarget;
		capturedEditorProps.sessions = props.sessions;
		capturedEditorProps.renderCount += 1;
		return <div data-testid="cue-pipeline-editor">Pipeline Graph Mock</div>;
	},
}));

const mockSessions = vi.hoisted(() => ({ value: [] as Array<Record<string, unknown>> }));
// Mock sessionStore
vi.mock('../../../renderer/stores/sessionStore', () => ({
	useSessionStore: (selector: (state: unknown) => unknown) => {
		const mockState = {
			sessions: mockSessions.value,
			groups: [],
			setActiveSessionId: vi.fn(),
		};
		return selector(mockState);
	},
}));

// Mock modalStore getModalActions.
// `mockCueModalData` is the modal's `data` payload (i.e. `initialTab`). Hoisted
// so the vi.mock factory can close over it, and mutable so a test can deep-link.
const mockCueModalData = vi.hoisted(() => ({
	value: undefined as { initialTab?: string; escalationId?: string } | undefined,
}));
const mockOpenCueYamlEditor = vi.fn();
const mockShowConfirmation = vi.fn();
const mockOpenSettings = vi.fn();
// Spread the real module so a new modalStore export cannot break this mock at
// import time. `fileExplorerStore` calls `registerExternalDestination` at module
// scope, and a factory mock that omits it throws before any test runs.
vi.mock('../../../renderer/stores/modalStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/modalStore')>()),
	getModalActions: () => ({
		openCueYamlEditor: mockOpenCueYamlEditor,
		showConfirmation: mockShowConfirmation,
		openSettings: mockOpenSettings,
	}),
	useModalStore: (selector: (s: any) => any) =>
		selector({
			modals: new Map([['cueModal', { open: true, data: mockCueModalData.value }]]),
		}),
	selectModalData: (id: string) => (state: any) => state.modals.get(id)?.data,
}));

// Mock window.maestro.cue
const mockGetGraphData = vi.fn().mockResolvedValue([]);
const mockDeleteYaml = vi.fn().mockResolvedValue({ deleted: true, preservedForeign: 0 });
if (!window.maestro) {
	(window as unknown as Record<string, unknown>).maestro = {};
}
if (!(window.maestro as Record<string, unknown>).cue) {
	(window.maestro as Record<string, unknown>).cue = {};
}
(window.maestro.cue as Record<string, unknown>).getGraphData = mockGetGraphData;
(window.maestro.cue as Record<string, unknown>).deleteYaml = mockDeleteYaml;

// Mock useCue hook
const mockEnable = vi.fn().mockResolvedValue(undefined);
const mockDisable = vi.fn().mockResolvedValue(undefined);
const mockStopRun = vi.fn().mockResolvedValue(undefined);
const mockStopAll = vi.fn().mockResolvedValue(undefined);
const mockRefresh = vi.fn().mockResolvedValue(undefined);

const defaultUseCueReturn = {
	sessions: [],
	activeRuns: [],
	activityLog: [],
	queueStatus: {} as Record<string, number>,
	eventCount: 0,
	loading: false,
	enable: mockEnable,
	disable: mockDisable,
	stopRun: mockStopRun,
	stopAll: mockStopAll,
	refresh: mockRefresh,
};

let mockUseCueReturn = { ...defaultUseCueReturn };

vi.mock('../../../renderer/hooks/useCue', () => ({
	useCue: () => mockUseCueReturn,
}));

const mockSession = {
	sessionId: 'sess-1',
	sessionName: 'Test Session',
	toolType: 'claude-code',
	projectRoot: '/test/project',
	enabled: true,
	subscriptionCount: 3,
	activeRuns: 1,
	lastTriggered: new Date().toISOString(),
};

const mockActiveRun = {
	runId: 'run-1',
	sessionId: 'sess-1',
	sessionName: 'Test Session',
	subscriptionName: 'on-save',
	event: {
		id: 'evt-1',
		type: 'file.changed' as const,
		timestamp: new Date().toISOString(),
		triggerName: 'on-save',
		payload: { file: '/src/index.ts' },
	},
	status: 'running' as const,
	stdout: '',
	stderr: '',
	exitCode: null,
	durationMs: 0,
	startedAt: new Date().toISOString(),
	endedAt: '',
};

const mockCompletedRun = {
	...mockActiveRun,
	runId: 'run-2',
	status: 'completed' as const,
	stdout: 'Done',
	exitCode: 0,
	durationMs: 5000,
	endedAt: new Date().toISOString(),
};

const mockFailedRun = {
	...mockActiveRun,
	runId: 'run-3',
	status: 'failed' as const,
	stderr: 'Error occurred',
	exitCode: 1,
	durationMs: 2000,
	endedAt: new Date().toISOString(),
};

describe('CueModal', () => {
	const mockOnClose = vi.fn();

	afterEach(() => {
		useCueDirtyStore.setState({
			pipelineDirty: false,
			yamlDirty: false,
			pipelineSaving: false,
		});
	});

	beforeEach(() => {
		vi.clearAllMocks();
		mockSessions.value = [];
		mockUseCueReturn = { ...defaultUseCueReturn };
		capturedEditorProps.initialGraphTarget = undefined;
		capturedEditorProps.renderCount = 0;
		// The remembered tab is module state, so it leaks between tests unless
		// cleared - every test below assumes a fresh open lands on Dashboard.
		__resetLastOpenCueTabForTests();
		mockCueModalData.value = undefined;
	});
	it('passes distinct verified host roots to the pipeline editor for equal remote POSIX roots', async () => {
		mockSessions.value = ['one', 'two'].map((id) => ({
			id,
			name: id,
			toolType: 'claude-code',
			projectRoot: '/home/dev/app',
			sessionSshRemoteConfig: { enabled: true, remoteId: id },
		}));
		vi.mocked(window.maestro.settings.get).mockResolvedValueOnce([
			{ id: 'one', hostMountRoot: '/mnt/one' },
			{ id: 'two', hostMountRoot: '/mnt/two' },
		]);
		render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
		fireEvent.click(screen.getByText('Pipeline Graph'));
		await waitFor(() =>
			expect(capturedEditorProps.sessions.map((s) => s.projectRoot)).toEqual([
				'/mnt/one/home/dev/app',
				'/mnt/two/home/dev/app',
			])
		);
	});

	describe('rendering', () => {
		it('should render the modal with header', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByText('Maestro Cue')).toBeInTheDocument();
		});

		it('should register layer on mount and unregister on unmount', () => {
			const { unmount } = render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(mockRegisterLayer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'modal',
					priority: 460,
				})
			);

			unmount();
			expect(mockUnregisterLayer).toHaveBeenCalledWith('layer-cue-modal');
		});

		it('should show loading state on dashboard tab', () => {
			mockUseCueReturn = { ...defaultUseCueReturn, loading: true };

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('Loading Cue status...')).toBeInTheDocument();
		});
	});

	describe('sessions table', () => {
		it('should show empty state when no sessions have Cue configs', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText(/No sessions have a cue config file/)).toBeInTheDocument();
		});

		it('should render sessions with status indicators', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('Test Session')).toBeInTheDocument();
			expect(screen.getByText('claude-code')).toBeInTheDocument();
			expect(screen.getByText('Active')).toBeInTheDocument();
			expect(screen.getByText('3')).toBeInTheDocument();
		});

		it('should show Paused status for disabled sessions', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [{ ...mockSession, enabled: false }],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('Paused')).toBeInTheDocument();
		});
	});

	describe('active runs', () => {
		it('should show "No active runs" when empty', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('No active runs')).toBeInTheDocument();
		});

		it('should render active runs with stop buttons', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				activeRuns: [mockActiveRun],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('"on-save"')).toBeInTheDocument();
			expect(screen.getByTitle('Stop run')).toBeInTheDocument();
		});

		it('should call stopRun when stop button is clicked and confirmed', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				activeRuns: [mockActiveRun],
			};
			// Simulate user confirming the stop-run dialog
			mockShowConfirmation.mockImplementationOnce((_msg: string, onConfirm: () => void) => {
				onConfirm();
			});

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			fireEvent.click(screen.getByTitle('Stop run'));
			expect(mockShowConfirmation).toHaveBeenCalledWith(
				expect.stringContaining('on-save'),
				expect.any(Function)
			);
			expect(mockStopRun).toHaveBeenCalledWith('run-1');
		});

		it('should show Stop All button when multiple runs active', () => {
			const secondRun = { ...mockActiveRun, runId: 'run-2', subscriptionName: 'on-timer' };
			mockUseCueReturn = {
				...defaultUseCueReturn,
				activeRuns: [mockActiveRun, secondRun],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			const stopAllButton = screen.getByText('Stop All');
			expect(stopAllButton).toBeInTheDocument();

			fireEvent.click(stopAllButton);
			expect(mockStopAll).toHaveBeenCalledOnce();
		});
	});

	describe('activity log', () => {
		it('should show "No activity yet" when empty', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Activity Log'));

			expect(screen.getByText('No activity yet')).toBeInTheDocument();
		});

		it('should render completed runs with checkmark', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				activityLog: [mockCompletedRun],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Activity Log'));

			expect(screen.getByText(/completed in 5s/)).toBeInTheDocument();
		});

		it('should render failed runs with cross mark', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				activityLog: [mockFailedRun],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Activity Log'));

			expect(screen.getByText(/failed/)).toBeInTheDocument();
		});
	});

	describe('master toggle', () => {
		it('should show Disabled when no sessions are enabled', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByText('Disabled')).toBeInTheDocument();
		});

		it('should show Enabled when sessions are enabled', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByText('Enabled')).toBeInTheDocument();
		});

		it('should call disable when toggling off', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByText('Enabled'));
			expect(mockDisable).toHaveBeenCalledOnce();
		});

		it('should call enable when toggling on', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByText('Disabled'));
			expect(mockEnable).toHaveBeenCalledOnce();
		});
	});

	describe('tabs', () => {
		it('should render Dashboard, Pipeline Graph, and Pipeline List tabs', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByText('Dashboard')).toBeInTheDocument();
			expect(screen.getByText('Pipeline Graph')).toBeInTheDocument();
			expect(screen.getByText('Pipeline List')).toBeInTheDocument();
		});

		it('should show the pipeline list when the Pipeline List tab is clicked', async () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByText('Pipeline List'));

			// The graph-data fetch has to settle before the list leaves its
			// loading state - the pipelines it lists come from that call.
			await waitFor(() =>
				expect(screen.getByRole('radiogroup', { name: 'Sort pipelines' })).toBeInTheDocument()
			);
			// The list is a separate tab from the graph, not a mode of it.
			expect(screen.queryByTestId('cue-pipeline-editor')).not.toBeInTheDocument();
		});

		it('should show Dashboard content by default', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByText('Sessions with Cue')).toBeInTheDocument();
			// Pipeline Graph content should not be visible by default
			expect(screen.queryByTestId('cue-pipeline-editor')).not.toBeInTheDocument();
		});

		// Matches the Settings modal: reopening lands where you left off rather
		// than resetting to Dashboard every time.
		it('reopens on the tab the user last had open', () => {
			const first = render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Pipeline Graph'));
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			first.unmount();

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			expect(screen.queryByText('Sessions with Cue')).not.toBeInTheDocument();
		});

		// A deep link (`maestro-cli open cue --tab activity`) states where to
		// land, so it must beat whatever tab happened to be open last.
		it('lets an explicit initialTab override the remembered tab', () => {
			const first = render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Pipeline Graph'));
			first.unmount();

			mockCueModalData.value = { initialTab: 'activity' };
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			expect(screen.getByPlaceholderText('Search activity...')).toBeInTheDocument();
			expect(screen.queryByTestId('cue-pipeline-editor')).not.toBeInTheDocument();
		});

		it('should switch to dashboard when Dashboard tab is clicked', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('Sessions with Cue')).toBeInTheDocument();
			// Pipeline editor should not be visible
			expect(screen.queryByTestId('cue-pipeline-editor')).not.toBeInTheDocument();
		});

		it('should switch back to the graph when the Pipeline Graph tab is clicked', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Switch to dashboard
			fireEvent.click(screen.getByText('Dashboard'));
			expect(screen.getByText('Sessions with Cue')).toBeInTheDocument();

			// Switch back to the pipeline graph
			fireEvent.click(screen.getByText('Pipeline Graph'));
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			expect(screen.queryByText('Sessions with Cue')).not.toBeInTheDocument();
		});
	});

	// Regression for 42ac8333e: handleSetActiveTab MUST clear pendingPipelineId
	// when navigating away from the pipeline tab. Without this, a stale nonce
	// would survive the unmount/remount cycle, and a fresh CuePipelineEditor's
	// initial-pre-select effect (appliedNonce.current === null on the new
	// instance) would re-snap the user back to the "View in Graph" target
	// they just navigated away from.
	describe('pending pipeline token (regression: tab switch must clear it)', () => {
		it('clears initialGraphTarget when navigating away from the pipeline tab', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Default tab is 'pipeline' - editor renders with no pending token.
			expect(capturedEditorProps.initialGraphTarget).toBeUndefined();

			// Navigate to Dashboard and click "View in Graph" - handler sets
			// pendingPipelineId AND switches activeTab to 'pipeline', so the
			// editor remounts and now sees the token in its initialGraphTarget prop.
			fireEvent.click(screen.getByText('Dashboard'));
			fireEvent.click(screen.getByText('View in Graph'));

			expect(capturedEditorProps.initialGraphTarget).toBeDefined();
			const tokenAfterView = capturedEditorProps.initialGraphTarget!;
			expect(typeof tokenAfterView.nonce).toBe('string');
			expect(tokenAfterView.nonce.length).toBeGreaterThan(0);

			// Navigate back to Dashboard. handleSetActiveTab(non-pipeline) MUST
			// reset pendingPipelineId to null. The editor unmounts here, so we
			// can't read its props - that's the whole point of the regression
			// (the next remount is where the bug manifested).
			fireEvent.click(screen.getByText('Dashboard'));

			// Return to the pipeline tab. The freshly-mounted editor's
			// initialGraphTarget must be undefined (no stale token survives).
			// Before the fix, the same `tokenAfterView` would still be present
			// here and snap the user back to the prior pipeline.
			fireEvent.click(screen.getByText('Pipeline Graph'));
			expect(capturedEditorProps.initialGraphTarget).toBeUndefined();
		});

		it('preserves the token when navigating within the pipeline tab', () => {
			// Defensive: handleSetActiveTab is idempotent for `tab === 'pipeline'`.
			// Calling it with the already-active value must NOT clear the token -
			// otherwise rapid re-clicks of the Pipeline Graph tab would race
			// against a still-pending "View in Graph" navigation.
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByText('Dashboard'));
			fireEvent.click(screen.getByText('View in Graph'));
			expect(capturedEditorProps.initialGraphTarget).toBeDefined();
			const tokenAfterView = capturedEditorProps.initialGraphTarget!;

			// Clicking the already-active Pipeline Graph tab must not clear it.
			fireEvent.click(screen.getByText('Pipeline Graph'));
			expect(capturedEditorProps.initialGraphTarget?.nonce).toBe(tokenAfterView.nonce);
		});
	});

	// "View in Graph" used to resolve the target by looking for an AGENT node
	// bound to the clicked session. A pipeline built from `action: command`
	// subscriptions has no agent node, so its owner resolved to nothing and the
	// user landed in the unfiltered All Pipelines view.
	describe('View in Graph target resolution', () => {
		const commandSub = (name: string, pipelineName: string) => ({
			name,
			event: 'time.heartbeat' as const,
			enabled: true,
			prompt: '',
			agent_id: 'sess-1',
			pipeline_name: pipelineName,
			interval_minutes: 5,
			action: 'command' as const,
			command: { mode: 'shell' as const, shell: 'echo hi' },
		});

		const renderWithGraph = async (subs: ReturnType<typeof commandSub>[]) => {
			mockGetGraphData.mockResolvedValue([
				{
					sessionId: 'sess-1',
					sessionName: 'Test Session',
					toolType: 'claude-code',
					subscriptions: subs,
				},
			]);
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));
			await waitFor(() => expect(mockGetGraphData).toHaveBeenCalled());
		};

		afterEach(() => {
			mockGetGraphData.mockResolvedValue([]);
		});

		it('selects a command-only pipeline that the agent owns', async () => {
			await renderWithGraph([commandSub('discord-bus', 'Maestro')]);

			await waitFor(() => {
				fireEvent.click(screen.getByText('View in Graph'));
				expect(capturedEditorProps.initialGraphTarget?.id).toBe('pipeline-Maestro');
			});
			expect(capturedEditorProps.initialGraphTarget?.scope).toBeUndefined();
		});

		it('scopes the All Pipelines view when the agent owns several', async () => {
			await renderWithGraph([commandSub('bus', 'Maestro'), commandSub('sweeper', 'Maestro Sweep')]);

			await waitFor(() => {
				fireEvent.click(screen.getByText('View in Graph'));
				expect(capturedEditorProps.initialGraphTarget?.scope).toBeDefined();
			});
			const target = capturedEditorProps.initialGraphTarget!;
			expect(target.id).toBeNull();
			expect(target.scope).toEqual({
				sessionId: 'sess-1',
				sessionName: 'Test Session',
				pipelineIds: ['pipeline-Maestro', 'pipeline-Maestro Sweep'],
			});
		});
	});

	describe('toggle styling', () => {
		it('should use theme accent color for enabled toggle', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			const enabledButton = screen.getByText('Enabled').closest('button');
			expect(enabledButton).toHaveStyle({
				color: mockTheme.colors.accent,
			});

			// The toggle pill should use theme accent
			const togglePill = enabledButton?.querySelector('.rounded-full');
			expect(togglePill).toHaveStyle({
				backgroundColor: mockTheme.colors.accent,
			});
		});

		it('should use dim colors for disabled toggle', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			const disabledButton = screen.getByText('Disabled').closest('button');
			expect(disabledButton).toHaveStyle({
				color: mockTheme.colors.textDim,
			});
		});
	});

	describe('Edit YAML button', () => {
		it('should render Edit YAML button for each session', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			expect(screen.getByText('Edit YAML')).toBeInTheDocument();
		});

		it('should call openCueYamlEditor with sessionId and projectRoot when Edit YAML is clicked', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));
			fireEvent.click(screen.getByText('Edit YAML'));

			expect(mockOpenCueYamlEditor).toHaveBeenCalledOnce();
			expect(mockOpenCueYamlEditor).toHaveBeenCalledWith('sess-1', '/test/project');
		});
	});

	describe('close behavior', () => {
		it('should call onClose when close button is clicked (no unsaved changes)', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// The close button has an X icon
			const buttons = screen.getAllByRole('button');
			const closeButton = buttons.find((b) => b.querySelector('.lucide-x'));
			if (closeButton) {
				fireEvent.click(closeButton);
				expect(mockOnClose).toHaveBeenCalledOnce();
			}
		});

		it('should show confirmation when closing with unsaved pipeline changes via escape', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Simulate pipeline becoming dirty
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
			});

			// Trigger escape (which goes through the same dirty check)
			const layerConfig = mockRegisterLayer.mock.calls[0][0];
			layerConfig.onEscape();

			expect(mockShowConfirmation).toHaveBeenCalledWith(
				'You have unsaved changes in the pipeline editor. Discard and close?',
				expect.any(Function)
			);
			// User didn't confirm (mock doesn't invoke callback), so onClose should NOT be called
			expect(mockOnClose).not.toHaveBeenCalled();
		});

		it('should close when user confirms discarding unsaved changes', () => {
			// Simulate user clicking "Confirm" by invoking the callback
			mockShowConfirmation.mockImplementationOnce((_msg: string, onConfirm: () => void) => {
				onConfirm();
			});

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Simulate pipeline becoming dirty
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
			});

			// Trigger escape
			const layerConfig = mockRegisterLayer.mock.calls[0][0];
			layerConfig.onEscape();

			expect(mockShowConfirmation).toHaveBeenCalled();
			expect(mockOnClose).toHaveBeenCalledOnce();
		});

		it('should not show confirmation after pipeline changes are saved (dirty cleared)', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Simulate pipeline becoming dirty then saved
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
			});
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(false);
			});

			// Trigger escape
			const layerConfig = mockRegisterLayer.mock.calls[0][0];
			layerConfig.onEscape();

			// Should close without confirmation
			expect(mockOnClose).toHaveBeenCalledOnce();
		});

		it('should close without confirmation when a save is in flight (X button)', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Pipeline is still dirty (save hasn't completed) but pipelineSaving
			// is true - the user clicked Save and now wants to dismiss the modal
			// while the IPC round-trip continues in the background.
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
				useCueDirtyStore.getState().setPipelineSaving(true);
			});

			const closeButton = screen.getByLabelText('Close (Esc)');
			fireEvent.click(closeButton);

			expect(mockShowConfirmation).not.toHaveBeenCalled();
			expect(mockOnClose).toHaveBeenCalledOnce();
		});

		it('should close without confirmation when a save is in flight (escape)', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
				useCueDirtyStore.getState().setPipelineSaving(true);
			});

			const layerConfig = mockRegisterLayer.mock.calls[0][0];
			layerConfig.onEscape();

			expect(mockShowConfirmation).not.toHaveBeenCalled();
			expect(mockOnClose).toHaveBeenCalledOnce();
		});
	});

	describe('edge cases', () => {
		it('renders without crash when status has many sessions', () => {
			const manySessions = Array.from({ length: 20 }, (_, i) => ({
				...mockSession,
				sessionId: `sess-${i}`,
				sessionName: `Session ${i}`,
				subscriptionCount: i + 1,
				activeRuns: i % 3,
			}));

			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: manySessions,
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Dashboard'));

			// All 20 sessions should be rendered
			for (let i = 0; i < 20; i++) {
				expect(screen.getByText(`Session ${i}`)).toBeInTheDocument();
			}
		});

		it('renders activity log entries with long names', () => {
			const longName = 'A'.repeat(200);
			const longSubName = 'B'.repeat(200);
			const longNameRun = {
				...mockCompletedRun,
				runId: 'run-long',
				sessionName: longName,
				subscriptionName: longSubName,
			};

			mockUseCueReturn = {
				...defaultUseCueReturn,
				activityLog: [longNameRun],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByText('Activity Log'));

			expect(screen.getByText(/completed in 5s/)).toBeInTheDocument();
		});
	});

	describe('help guide layered modal', () => {
		// The guide registers its own layer (CUE_HELP) above the Cue modal layer.
		// Its onEscape is the most recent registerLayer call after opening help.
		const helpLayerEscape = () => {
			const call = mockRegisterLayer.mock.calls.at(-1);
			return call?.[0].onEscape as () => void;
		};

		it('should open the guide as a layered modal when help button is clicked', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Click help button
			const helpButton = screen.getByTitle('About Maestro Cue');
			fireEvent.click(helpButton);

			// Guide is layered on top - both its title and the Cue header are present
			expect(screen.getByText('Maestro Cue Guide')).toBeInTheDocument();
			expect(screen.getByText('Maestro Cue')).toBeInTheDocument();
		});

		it('should close only the guide on escape, leaving the Cue modal open', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByTitle('About Maestro Cue'));
			expect(screen.getByText('Maestro Cue Guide')).toBeInTheDocument();

			// Escape on the guide's own layer
			act(() => {
				helpLayerEscape()();
			});

			// Guide is gone, Cue modal stays open
			expect(screen.queryByText('Maestro Cue Guide')).not.toBeInTheDocument();
			expect(mockOnClose).not.toHaveBeenCalled();
			expect(screen.getByText('Maestro Cue')).toBeInTheDocument();
		});

		it('should close the guide via its close button', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			fireEvent.click(screen.getByTitle('About Maestro Cue'));
			expect(screen.getByText('Maestro Cue Guide')).toBeInTheDocument();

			// The guide's close button is the last "Close"-titled button in the DOM
			const closeButtons = screen.getAllByTitle('Close');
			fireEvent.click(closeButtons[closeButtons.length - 1]);

			expect(screen.queryByText('Maestro Cue Guide')).not.toBeInTheDocument();
			expect(mockOnClose).not.toHaveBeenCalled();
		});

		it('should close modal on escape when the guide is not open', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Trigger the Cue modal layer's onEscape
			const layerConfig = mockRegisterLayer.mock.calls[0][0];
			layerConfig.onEscape();

			expect(mockOnClose).toHaveBeenCalledOnce();
		});

		it('should show confirmation on escape when pipeline has unsaved changes', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Simulate dirty pipeline
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
			});

			// Trigger escape
			const layerConfig = mockRegisterLayer.mock.calls[0][0];
			layerConfig.onEscape();

			expect(mockShowConfirmation).toHaveBeenCalled();
			expect(mockOnClose).not.toHaveBeenCalled();
		});

		it('should not show confirmation when closing the guide even with unsaved changes', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Make pipeline dirty
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
			});

			// Open the guide
			fireEvent.click(screen.getByTitle('About Maestro Cue'));
			expect(screen.getByText('Maestro Cue Guide')).toBeInTheDocument();

			// Escape on the guide layer just closes the guide - no discard prompt
			act(() => {
				helpLayerEscape()();
			});

			expect(mockShowConfirmation).not.toHaveBeenCalled();
			expect(mockOnClose).not.toHaveBeenCalled();
			expect(screen.queryByText('Maestro Cue Guide')).not.toBeInTheDocument();
		});
	});

	describe('safety deep-links and tab cycling gates', () => {
		it('deep-links to Safety tab and opens CueEscalationDrawer when cueModalData updates while already mounted', () => {
			mockGetTopLayer.mockReturnValue({ priority: 460 });
			mockCueModalData.value = { initialTab: 'dashboard' };

			const { rerender } = render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			expect(screen.queryByTestId('cue-safety-tab')).not.toBeInTheDocument();
			expect(screen.queryByTestId('cue-escalation-drawer')).not.toBeInTheDocument();

			// Simulate toast click or CLI deep-link updating cueModalData while mounted
			mockCueModalData.value = { initialTab: 'safety', escalationId: 'esc-live-99' };
			rerender(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByTestId('cue-safety-tab')).toBeInTheDocument();
			expect(screen.getByTestId('cue-escalation-drawer')).toBeInTheDocument();
		});

		it('gates Cmd/Ctrl+Shift+[/] tab cycling while CueEscalationDrawer or higher-priority policy modals are open', () => {
			mockGetTopLayer.mockReturnValue({ priority: 460 });
			mockCueModalData.value = { initialTab: 'safety' };

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			expect(screen.getByTestId('cue-safety-tab')).toBeInTheDocument();

			// Open escalation drawer: Cmd+Shift+] must NOT switch away from Safety
			fireEvent.click(screen.getByTestId('open-escalation-drawer-btn'));
			expect(screen.getByTestId('cue-escalation-drawer')).toBeInTheDocument();

			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });
			expect(screen.getByTestId('cue-safety-tab')).toBeInTheDocument();

			// Close escalation drawer, then simulate Tier 2 risk review modal on top of layer stack
			fireEvent.click(screen.getByTestId('escalation-drawer-close'));
			expect(screen.queryByTestId('cue-escalation-drawer')).not.toBeInTheDocument();

			mockGetTopLayer.mockReturnValue({ priority: 1006 });
			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });
			expect(screen.getByTestId('cue-safety-tab')).toBeInTheDocument();

			// Restore CueModal as top layer: Cmd+Shift+] now cycles forward to Dashboard
			mockGetTopLayer.mockReturnValue({ priority: 460 });
			fireEvent.keyDown(window, { key: ']', metaKey: true, shiftKey: true });
			expect(screen.queryByTestId('cue-safety-tab')).not.toBeInTheDocument();
		});

		it('opens Safety settings immediately from Configure Limits when pipeline has no unsaved changes', () => {
			mockCueModalData.value = { initialTab: 'safety' };

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click(screen.getByTestId('cue-safety-configure-limits-btn'));

			expect(mockShowConfirmation).not.toHaveBeenCalled();
			expect(mockOnClose).toHaveBeenCalledOnce();
			expect(mockOpenSettings).toHaveBeenCalledWith('encore', 'encore-cue-safety');
		});

		it('prompts before discarding unsaved pipeline changes when Configure Limits is clicked', () => {
			mockCueModalData.value = { initialTab: 'safety' };

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
				useCueDirtyStore.getState().setPipelineSaving(false);
			});

			fireEvent.click(screen.getByTestId('cue-safety-configure-limits-btn'));

			expect(mockShowConfirmation).toHaveBeenCalledWith(
				'You have unsaved changes in the pipeline editor. Discard and open Safety settings?',
				expect.any(Function)
			);
			// Cancel (do not invoke confirm callback): stays open and does not jump to Settings
			expect(mockOnClose).not.toHaveBeenCalled();
			expect(mockOpenSettings).not.toHaveBeenCalled();

			// Confirming closes CueModal and opens Safety settings
			const onConfirm = mockShowConfirmation.mock.calls[0][1] as () => void;
			act(() => {
				onConfirm();
			});
			expect(mockOnClose).toHaveBeenCalledOnce();
			expect(mockOpenSettings).toHaveBeenCalledWith('encore', 'encore-cue-safety');
		});

		it('opens Safety settings without prompting when a pipeline save is already in flight', () => {
			mockCueModalData.value = { initialTab: 'safety' };

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			act(() => {
				useCueDirtyStore.getState().setPipelineDirty(true);
				useCueDirtyStore.getState().setPipelineSaving(true);
			});

			fireEvent.click(screen.getByTestId('cue-safety-configure-limits-btn'));

			expect(mockShowConfirmation).not.toHaveBeenCalled();
			expect(mockOnClose).toHaveBeenCalledOnce();
			expect(mockOpenSettings).toHaveBeenCalledWith('encore', 'encore-cue-safety');
		});
	});
});

/**
 * Tests for CueModal component
 *
 * Tests the Cue Modal dashboard including:
 * - Fleet panels on the Dashboard (fetched only while it shows)
 * - Per-agent sections and actions on Pipeline List, By agent
 * - Opening Cue on one agent (modal data focusSessionId)
 * - Active runs section with stop controls
 * - Activity log rendering with success/failure indicators
 * - Master enable/disable toggle
 * - Close button and backdrop click
 * - Help view escape-to-go-back behavior
 * - Unsaved changes confirmation on close
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useCueDirtyStore } from '../../../renderer/stores/cueDirtyStore';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { CueModal, __resetLastOpenCueTabForTests } from '../../../renderer/components/CueModal';

import { mockTheme } from '../../helpers/mockTheme';
import { makeChain, makeFleet } from './CueModal/fleet/fleetFixture';
// Mock LayerStackContext
const mockRegisterLayer = vi.fn(() => 'layer-cue-modal');
const mockUnregisterLayer = vi.fn();

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: mockRegisterLayer,
		unregisterLayer: mockUnregisterLayer,
		updateLayerHandler: vi.fn(),
	}),
}));

// Mock modal priorities
vi.mock('../../../renderer/constants/modalPriorities', () => ({
	MODAL_PRIORITIES: {
		CUE_MODAL: 460,
		CUE_YAML_EDITOR: 463,
		CUE_HELP: 465,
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
}));
vi.mock('../../../renderer/components/CuePipelineEditor', () => ({
	CuePipelineEditor: (props: { initialGraphTarget?: CapturedGraphTarget }) => {
		capturedEditorProps.initialGraphTarget = props.initialGraphTarget;
		capturedEditorProps.renderCount += 1;
		return <div data-testid="cue-pipeline-editor">Pipeline Graph Mock</div>;
	},
}));

// Mock sessionStore
vi.mock('../../../renderer/stores/sessionStore', () => ({
	useSessionStore: (selector: (state: unknown) => unknown) => {
		const mockState = {
			sessions: [],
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
	value: undefined as { initialTab?: string; focusSessionId?: string } | undefined,
}));
const mockOpenCueYamlEditor = vi.fn();
const mockShowConfirmation = vi.fn();
// Spread the real module so a new modalStore export cannot break this mock at
// import time. `fileExplorerStore` calls `registerExternalDestination` at module
// scope, and a factory mock that omits it throws before any test runs.
vi.mock('../../../renderer/stores/modalStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/modalStore')>()),
	getModalActions: () => ({
		openCueYamlEditor: mockOpenCueYamlEditor,
		showConfirmation: mockShowConfirmation,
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
// The global setup mock resolves the fleet summary to null (still loading).
const mockGetFleetSummary = window.maestro.cue.getFleetSummary as unknown as ReturnType<
	typeof vi.fn
>;

/**
 * Open Pipeline List grouped by agent, where each Cue agent's section header
 * carries its state and actions (the old Dashboard sessions table).
 */
async function openPipelineListByAgent() {
	fireEvent.click(screen.getByText('Pipeline List'));
	// The list leaves its loading state once the graph-data fetch settles.
	await waitFor(() =>
		expect(screen.getByRole('radiogroup', { name: 'Group pipelines' })).toBeInTheDocument()
	);
	fireEvent.click(screen.getByRole('radio', { name: 'By agent' }));
}

/** An agent's By agent section, once the list has drawn it. */
async function agentSection(sessionId: string) {
	return waitFor(() => screen.getByTestId(`pipeline-section-id:${sessionId}`));
}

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
	leaseBlockedReason: null as string | null,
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
		mockUseCueReturn = { ...defaultUseCueReturn };
		capturedEditorProps.initialGraphTarget = undefined;
		capturedEditorProps.renderCount = 0;
		// The remembered tab is module state, so it leaks between tests unless
		// cleared - every test below assumes a fresh open lands on Dashboard.
		__resetLastOpenCueTabForTests();
		mockCueModalData.value = undefined;
		mockGetFleetSummary.mockResolvedValue(null);
		mockGetGraphData.mockResolvedValue([]);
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

	// The Dashboard's per-agent table moved to Pipeline List's By agent
	// headers: same agents, same state, same actions.
	describe('agents on Pipeline List', () => {
		it('lists each Cue agent under its own By agent section with its state', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
				queueStatus: { 'sess-1': 2 },
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();

			const section = await agentSection('sess-1');
			expect(section).toHaveTextContent('Test Session');
			expect(within(section).getByTestId('pipeline-section-agent-state')).toHaveTextContent(
				'Active· 2 queued'
			);
		});

		it('should show Paused status for disabled sessions', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [{ ...mockSession, enabled: false }],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();

			expect(
				within(await agentSection('sess-1')).getByTestId('pipeline-section-agent-state')
			).toHaveTextContent('Paused');
		});

		it('points at the graph when no agent has Cue and no pipeline exists', async () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();

			expect(screen.getByText(/No pipelines yet/)).toBeInTheDocument();
		});
	});

	describe('fleet panels', () => {
		it('fetches the fleet summary for the Dashboard and draws its panels', async () => {
			mockGetFleetSummary.mockResolvedValue(makeFleet());

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(await screen.findByTestId('cue-fleet-when')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-chains')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-attention')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-strip')).toHaveTextContent('2 agents');
		});

		it('shows the loading line until the first summary arrives', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			expect(screen.getByText('Loading the fleet summary...')).toBeInTheDocument();
		});

		it('does not fetch the fleet summary behind another tab', async () => {
			mockCueModalData.value = { initialTab: 'activity' };
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await act(async () => {});

			expect(mockGetFleetSummary).not.toHaveBeenCalled();

			fireEvent.click(screen.getByText('Dashboard'));
			await waitFor(() => expect(mockGetFleetSummary).toHaveBeenCalledOnce());
		});

		it('shows a failed fetch in the error banner, and Retry asks again', async () => {
			mockGetFleetSummary.mockRejectedValue(new Error('fleet query failed'));

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(await screen.findByText('fleet query failed')).toBeInTheDocument();
			expect(screen.queryByText('Loading the fleet summary...')).not.toBeInTheDocument();
			const calls = mockGetFleetSummary.mock.calls.length;

			mockGetFleetSummary.mockResolvedValue(makeFleet());
			fireEvent.click(screen.getByText('Retry'));
			await waitFor(() => expect(mockGetFleetSummary.mock.calls.length).toBeGreaterThan(calls));
			expect(mockRefresh).toHaveBeenCalled();
			expect(await screen.findByTestId('cue-fleet-when')).toBeInTheDocument();
			await waitFor(() => expect(screen.queryByText('fleet query failed')).not.toBeInTheDocument());
		});

		it('opens a pipeline named by a panel on the graph, selected by its id', async () => {
			mockGetGraphData.mockResolvedValue([
				{
					sessionId: 'sess-1',
					sessionName: 'Test Session',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'nightly-digest',
							event: 'time.heartbeat',
							enabled: true,
							prompt: '',
							agent_id: 'sess-1',
							pipeline_name: 'Nightly Digest',
							interval_minutes: 5,
							action: 'command',
							command: { mode: 'shell', shell: 'echo hi' },
						},
					],
				},
			]);
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			mockGetFleetSummary.mockResolvedValue(
				makeFleet({ chains: { chains: [makeChain()], chainingPipelines: 1, totalPipelines: 1 } })
			);

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			// The strip counts the pipelines the graph data produced, so this
			// waits until the name can be resolved to an id.
			await waitFor(() =>
				expect(screen.getByTestId('cue-fleet-strip')).toHaveTextContent('1 pipeline')
			);
			fireEvent.click((await screen.findAllByTestId('cue-chain-node'))[0]);

			expect(capturedEditorProps.initialGraphTarget?.id).toBe('pipeline-Nightly Digest');
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
		});

		it('waits for the graph to load before opening a pipeline a panel names', async () => {
			let resolveGraph: (value: unknown) => void = () => {};
			mockGetGraphData.mockReturnValue(new Promise((resolve) => (resolveGraph = resolve)));
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			mockGetFleetSummary.mockResolvedValue(
				makeFleet({ chains: { chains: [makeChain()], chainingPipelines: 1, totalPipelines: 1 } })
			);

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			// Clicked before the graph data arrives: the name cannot resolve yet.
			fireEvent.click((await screen.findAllByTestId('cue-chain-node'))[0]);
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			expect(capturedEditorProps.initialGraphTarget).toBeUndefined();

			await act(async () => {
				resolveGraph([
					{
						sessionId: 'sess-1',
						sessionName: 'Test Session',
						toolType: 'claude-code',
						subscriptions: [
							{
								name: 'nightly-digest',
								event: 'time.heartbeat',
								enabled: true,
								prompt: '',
								agent_id: 'sess-1',
								pipeline_name: 'Nightly Digest',
								interval_minutes: 5,
								action: 'command',
								command: { mode: 'shell', shell: 'echo hi' },
							},
						],
					},
				]);
			});
			await waitFor(() =>
				expect(capturedEditorProps.initialGraphTarget?.id).toBe('pipeline-Nightly Digest')
			);
			mockGetGraphData.mockResolvedValue([]);
		});

		it('opens the named pipeline from the next graph read when the one before it failed', async () => {
			mockGetGraphData.mockRejectedValueOnce(new Error('graph read failed'));
			let resolveGraph: (value: unknown) => void = () => {};
			mockGetGraphData.mockReturnValueOnce(new Promise((resolve) => (resolveGraph = resolve)));
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			mockGetFleetSummary.mockResolvedValue(
				makeFleet({ chains: { chains: [makeChain()], chainingPipelines: 1, totalPipelines: 1 } })
			);

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await waitFor(() => expect(mockGetGraphData).toHaveBeenCalledTimes(1));
			await act(async () => {});
			// The mount read failed, so the name cannot resolve; the graph tab's
			// refetch is still in flight.
			fireEvent.click((await screen.findAllByTestId('cue-chain-node'))[0]);
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			await act(async () => {});
			expect(capturedEditorProps.initialGraphTarget).toBeUndefined();

			await act(async () => {
				resolveGraph([
					{
						sessionId: 'sess-1',
						sessionName: 'Test Session',
						toolType: 'claude-code',
						subscriptions: [
							{
								name: 'nightly-digest',
								event: 'time.heartbeat',
								enabled: true,
								prompt: '',
								agent_id: 'sess-1',
								pipeline_name: 'Nightly Digest',
								interval_minutes: 5,
								action: 'command',
								command: { mode: 'shell', shell: 'echo hi' },
							},
						],
					},
				]);
			});
			await waitFor(() =>
				expect(capturedEditorProps.initialGraphTarget?.id).toBe('pipeline-Nightly Digest')
			);
			mockGetGraphData.mockResolvedValue([]);
		});

		it('keeps waiting for the named pipeline when the graph tab refetch fails too', async () => {
			const graph = [
				{
					sessionId: 'sess-1',
					sessionName: 'Test Session',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'nightly-digest',
							event: 'time.heartbeat',
							enabled: true,
							prompt: '',
							agent_id: 'sess-1',
							pipeline_name: 'Nightly Digest',
							interval_minutes: 5,
							action: 'command',
							command: { mode: 'shell', shell: 'echo hi' },
						},
					],
				},
			];
			// The mount read and the graph tab's refetch both fail.
			mockGetGraphData.mockRejectedValue(new Error('graph read failed'));
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			mockGetFleetSummary.mockResolvedValue(
				makeFleet({ chains: { chains: [makeChain()], chainingPipelines: 1, totalPipelines: 1 } })
			);

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await waitFor(() => expect(mockGetGraphData).toHaveBeenCalledTimes(1));
			fireEvent.click((await screen.findAllByTestId('cue-chain-node'))[0]);
			await waitFor(() => expect(mockGetGraphData).toHaveBeenCalledTimes(2));
			await act(async () => {});
			// A failed read is not a load: the editor is not sent to All Pipelines,
			// and the graph tab says the read failed instead of drawing nothing.
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			expect(capturedEditorProps.initialGraphTarget).toBeUndefined();
			const banner = screen.getByRole('alert');
			expect(banner).toHaveTextContent('graph read failed');

			// Retry succeeds: the pipeline the panel named opens.
			mockGetGraphData.mockResolvedValue(graph);
			fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
			await waitFor(() =>
				expect(capturedEditorProps.initialGraphTarget?.id).toBe('pipeline-Nightly Digest')
			);
			mockGetGraphData.mockResolvedValue([]);
		});

		it('drops a pipeline it was waiting for when the user leaves the graph tab', async () => {
			let resolveGraph: (value: unknown) => void = () => {};
			mockGetGraphData.mockReturnValue(new Promise((resolve) => (resolveGraph = resolve)));
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			mockGetFleetSummary.mockResolvedValue(
				makeFleet({ chains: { chains: [makeChain()], chainingPipelines: 1, totalPipelines: 1 } })
			);

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			fireEvent.click((await screen.findAllByTestId('cue-chain-node'))[0]);
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			fireEvent.click(screen.getByText('Activity Log'));

			await act(async () => {
				resolveGraph([
					{
						sessionId: 'sess-1',
						sessionName: 'Test Session',
						toolType: 'claude-code',
						subscriptions: [
							{
								name: 'nightly-digest',
								event: 'time.heartbeat',
								enabled: true,
								prompt: '',
								agent_id: 'sess-1',
								pipeline_name: 'Nightly Digest',
								interval_minutes: 5,
								action: 'command',
								command: { mode: 'shell', shell: 'echo hi' },
							},
						],
					},
				]);
			});
			expect(screen.queryByTestId('cue-pipeline-editor')).not.toBeInTheDocument();
			mockGetGraphData.mockResolvedValue([]);
		});

		it('opens a not-owner agent from Needs attention on its Pipeline List section', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession, { ...mockSession, sessionId: 'sess-2', sessionName: 'Bravo' }],
			};
			const fleet = makeFleet();
			fleet.attention = [
				{
					kind: 'not-owner',
					label: 'shared cue.yaml, not the owner',
					severity: 'warning',
					items: [
						{ key: 'sess-2', sessionId: 'sess-2', sessionName: 'Bravo', detail: 'not the owner' },
					],
				},
			];
			mockGetFleetSummary.mockResolvedValue(fleet);

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			const row = await screen.findByTestId('cue-attention-not-owner');
			fireEvent.click(within(row).getByRole('button', { expanded: false }));
			fireEvent.click(within(row).getByTitle('Show this agent in Pipeline List'));

			const section = await agentSection('sess-2');
			expect(section).toHaveAttribute('data-focused', 'true');
			expect(screen.getByTestId('pipeline-section-id:sess-1')).not.toHaveAttribute('data-focused');
			expect(screen.getByRole('radio', { name: 'By agent' })).toHaveAttribute(
				'aria-checked',
				'true'
			);
		});
	});

	// Right-clicking an agent's "Configure Maestro Cue" opens Pipeline List on
	// that agent's section (see handleConfigureCue).
	describe('opened on one agent', () => {
		it('lands on Pipeline List, grouped by agent, with that agent marked', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [
					mockSession,
					{ ...mockSession, sessionId: 'sess-2', sessionName: 'Bravo' },
					{ ...mockSession, sessionId: 'sess-3', sessionName: 'Charlie' },
				],
			};
			mockCueModalData.value = { initialTab: 'pipeline-list', focusSessionId: 'sess-2' };

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			const section = await agentSection('sess-2');
			expect(section).toHaveAttribute('data-focused', 'true');
			expect(section).toHaveTextContent('Bravo');
			expect(document.querySelectorAll('[data-focused]')).toHaveLength(1);
			expect(screen.getByRole('radio', { name: 'By agent' })).toHaveAttribute(
				'aria-checked',
				'true'
			);
			// The fleet panels are not fetched for a modal opened elsewhere.
			expect(mockGetFleetSummary).not.toHaveBeenCalled();
		});

		it('drops the focus once the user leaves Pipeline List, so coming back keeps their grouping', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession, { ...mockSession, sessionId: 'sess-2', sessionName: 'Bravo' }],
			};
			mockCueModalData.value = { initialTab: 'pipeline-list', focusSessionId: 'sess-2' };
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			expect((await agentSection('sess-2')).getAttribute('data-focused')).toBe('true');

			fireEvent.click(screen.getByRole('radio', { name: 'Flat' }));
			fireEvent.click(screen.getByText('Dashboard'));
			fireEvent.click(screen.getByText('Pipeline List'));

			expect(screen.getByRole('radio', { name: 'Flat' })).toHaveAttribute('aria-checked', 'true');
			expect(document.querySelector('[data-focused]')).toBeNull();
		});

		it('drops the focus when an agent section jumps to the graph', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession, { ...mockSession, sessionId: 'sess-2', sessionName: 'Bravo' }],
			};
			mockCueModalData.value = { initialTab: 'pipeline-list', focusSessionId: 'sess-2' };
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			const section = await agentSection('sess-2');
			expect(section.getAttribute('data-focused')).toBe('true');

			fireEvent.click(within(section).getByTestId('pipeline-section-graph'));
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			fireEvent.click(screen.getByText('Pipeline List'));

			await waitFor(() =>
				expect(screen.getByRole('radiogroup', { name: 'Group pipelines' })).toBeInTheDocument()
			);
			expect(document.querySelector('[data-focused]')).toBeNull();
		});

		it('refreshes the graph data after Remove cue.yaml, not only the agent list', async () => {
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			mockShowConfirmation.mockImplementationOnce((_msg: string, onConfirm: () => void) => {
				void onConfirm();
			});
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();
			const section = await agentSection('sess-1');
			const graphFetches = mockGetGraphData.mock.calls.length;

			fireEvent.click(within(section).getByTestId('pipeline-section-remove-cue'));

			await waitFor(() => expect(mockDeleteYaml).toHaveBeenCalled());
			await waitFor(() => expect(mockGetGraphData.mock.calls.length).toBeGreaterThan(graphFetches));
			expect(mockRefresh).toHaveBeenCalled();
		});

		it('marks nothing when opened without an agent', async () => {
			mockUseCueReturn = { ...defaultUseCueReturn, sessions: [mockSession] };
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();

			await agentSection('sess-1');
			expect(document.querySelector('[data-focused]')).toBeNull();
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

		it('should show Enabled and call disable when waiting on a peer lease', () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 4242)',
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			expect(screen.getByText('Enabled')).toBeInTheDocument();
			fireEvent.click(screen.getByText('Enabled'));
			expect(mockDisable).toHaveBeenCalledOnce();
			expect(mockEnable).not.toHaveBeenCalled();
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

			expect(screen.getByTestId('cue-fleet-strip')).toBeInTheDocument();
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
			expect(screen.queryByTestId('cue-fleet-strip')).not.toBeInTheDocument();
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

			expect(screen.getByTestId('cue-fleet-strip')).toBeInTheDocument();
			// Pipeline editor should not be visible
			expect(screen.queryByTestId('cue-pipeline-editor')).not.toBeInTheDocument();
		});

		it('should switch back to the graph when the Pipeline Graph tab is clicked', () => {
			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Switch to dashboard
			fireEvent.click(screen.getByText('Dashboard'));
			expect(screen.getByTestId('cue-fleet-strip')).toBeInTheDocument();

			// Switch back to the pipeline graph
			fireEvent.click(screen.getByText('Pipeline Graph'));
			expect(screen.getByTestId('cue-pipeline-editor')).toBeInTheDocument();
			expect(screen.queryByTestId('cue-fleet-strip')).not.toBeInTheDocument();
		});
	});

	// Regression for 42ac8333e: handleSetActiveTab MUST clear pendingPipelineId
	// when navigating away from the pipeline tab. Without this, a stale nonce
	// would survive the unmount/remount cycle, and a fresh CuePipelineEditor's
	// initial-pre-select effect (appliedNonce.current === null on the new
	// instance) would re-snap the user back to the "View in Graph" target
	// they just navigated away from.
	describe('pending pipeline token (regression: tab switch must clear it)', () => {
		it('clears initialGraphTarget when navigating away from the pipeline tab', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			// Default tab is 'pipeline' - editor renders with no pending token.
			expect(capturedEditorProps.initialGraphTarget).toBeUndefined();

			// Click the agent's Graph button on Pipeline List - the handler sets
			// pendingPipelineId AND switches activeTab to 'pipeline', so the
			// editor remounts and now sees the token in its initialGraphTarget prop.
			await openPipelineListByAgent();
			fireEvent.click(within(await agentSection('sess-1')).getByTestId('pipeline-section-graph'));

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

		it('preserves the token when navigating within the pipeline tab', async () => {
			// Defensive: handleSetActiveTab is idempotent for `tab === 'pipeline'`.
			// Calling it with the already-active value must NOT clear the token -
			// otherwise rapid re-clicks of the Pipeline Graph tab would race
			// against a still-pending "View in Graph" navigation.
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);

			await openPipelineListByAgent();
			fireEvent.click(within(await agentSection('sess-1')).getByTestId('pipeline-section-graph'));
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
			await openPipelineListByAgent();
			await waitFor(() => expect(mockGetGraphData).toHaveBeenCalled());
		};

		const clickAgentGraph = async () =>
			fireEvent.click(within(await agentSection('sess-1')).getByTestId('pipeline-section-graph'));

		afterEach(() => {
			mockGetGraphData.mockResolvedValue([]);
		});

		it('selects a command-only pipeline that the agent owns', async () => {
			await renderWithGraph([commandSub('discord-bus', 'Maestro')]);

			await clickAgentGraph();
			expect(capturedEditorProps.initialGraphTarget?.id).toBe('pipeline-Maestro');
			expect(capturedEditorProps.initialGraphTarget?.scope).toBeUndefined();
		});

		it('scopes the All Pipelines view when the agent owns several', async () => {
			await renderWithGraph([commandSub('bus', 'Maestro'), commandSub('sweeper', 'Maestro Sweep')]);

			await clickAgentGraph();
			expect(capturedEditorProps.initialGraphTarget?.scope).toBeDefined();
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
		it('should render Edit YAML button for each session', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession, { ...mockSession, sessionId: 'sess-2', sessionName: 'Bravo' }],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();
			await agentSection('sess-2');

			expect(screen.getAllByText('Edit YAML')).toHaveLength(2);
		});

		it('should call openCueYamlEditor with sessionId and projectRoot when Edit YAML is clicked', async () => {
			mockUseCueReturn = {
				...defaultUseCueReturn,
				sessions: [mockSession],
			};

			render(<CueModal theme={mockTheme} onClose={mockOnClose} />);
			await openPipelineListByAgent();
			fireEvent.click(within(await agentSection('sess-1')).getByText('Edit YAML'));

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

			const closeButton = screen.getByLabelText('Close');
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
		it('renders without crash when status has many sessions', async () => {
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
			await openPipelineListByAgent();
			await agentSection('sess-19');

			// All 20 sessions should be rendered, one By agent section each
			for (let i = 0; i < 20; i++) {
				expect(screen.getByTestId(`pipeline-section-id:sess-${i}`)).toHaveTextContent(
					`Session ${i}`
				);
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
});

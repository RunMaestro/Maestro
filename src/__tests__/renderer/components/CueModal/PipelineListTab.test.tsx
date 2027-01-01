/**
 * Tests for PipelineListTab - the Cue Pipeline List tab.
 *
 * Covers what the list promises the user: a prose description of each
 * pipeline, a health badge, search + filter + sort, the row actions,
 * suspending pipelines one at a time or by owning agent / Left Bar group, and
 * the By agent headers that carry each agent's Cue state and actions.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react';
import { PipelineListTab } from '../../../../renderer/components/CueModal/PipelineListTab';

const mockRenamePipeline = vi.hoisted(() => vi.fn());
const mockSetPipelinesEnabled = vi.hoisted(() => vi.fn());
vi.mock('../../../../renderer/services/cue', () => ({
	cueService: {
		renamePipeline: mockRenamePipeline,
		setPipelinesEnabled: mockSetPipelinesEnabled,
	},
}));
const mockNotifyToast = vi.hoisted(() => vi.fn());
vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: mockNotifyToast,
}));

// The rename claims Escape by registering a layer that outranks CUE_MODAL -
// an input-local keydown handler could never win, because the layer stack
// listens on window at capture. Capture the registration so the tests can
// assert BOTH that it is enabled only during a rename and what it does.
const layerRegistration = vi.hoisted(() => ({
	priority: undefined as number | undefined,
	onEscape: undefined as (() => void) | undefined,
	options: undefined as { enabled?: boolean } | undefined,
}));
vi.mock('../../../../renderer/hooks/ui/useModalLayer', () => ({
	useModalLayer: (
		priority: number,
		_ariaLabel: string | undefined,
		onEscape: () => void,
		options?: { enabled?: boolean }
	) => {
		layerRegistration.priority = priority;
		layerRegistration.onEscape = onEscape;
		layerRegistration.options = options;
	},
}));

/** Fire Escape the way the layer stack would - via the registered handler. */
function pressEscape() {
	if (!layerRegistration.options?.enabled) {
		throw new Error('the rename layer is not enabled, so Escape would close the Cue modal');
	}
	act(() => layerRegistration.onEscape!());
}
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import type { Theme } from '../../../../renderer/types';
import type { CuePipeline, PipelineNode } from '../../../../shared/cue-pipeline-types';
import type {
	CueGraphSession,
	CueRunResult,
	CueSessionStatus,
	CueSubscription,
} from '../../../../shared/cue/contracts';

const theme = {
	colors: {
		border: '#333',
		textMain: '#fff',
		textDim: '#888',
		bgActivity: '#111',
		bgMain: '#222',
		accent: '#06b6d4',
		error: '#ff0000',
		warning: '#eab308',
		success: '#22c55e',
	},
} as unknown as Theme;

function trigger(id: string, subscriptionName: string, extras: Record<string, unknown> = {}) {
	return {
		id,
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: {
			eventType: 'time.scheduled',
			label: 'Scheduled',
			config: { schedule_times: ['09:00'] },
			subscriptionName,
			...extras,
		},
	} as PipelineNode;
}

function agent(id: string, sessionName: string) {
	return {
		id,
		type: 'agent',
		position: { x: 0, y: 0 },
		// inputPrompt is what keeps the fixture VALID - validatePipelines flags a
		// trigger-fed agent with no prompt, which would mask every other status.
		data: {
			sessionId: `${sessionName}-id`,
			sessionName,
			toolType: 'claude-code',
			inputPrompt: 'go',
		},
	} as PipelineNode;
}

function makePipeline(name: string, id = name, color = '#06b6d4'): CuePipeline {
	return {
		id,
		name,
		color,
		nodes: [trigger(`${id}-t`, name), agent(`${id}-a`, 'rc')],
		edges: [{ id: `${id}-e`, source: `${id}-t`, target: `${id}-a`, mode: 'pass' }],
	};
}

function makeRun(overrides: Partial<CueRunResult> = {}): CueRunResult {
	return {
		runId: 'r1',
		sessionId: 's1',
		sessionName: 'rc',
		subscriptionName: 'Daily Digest',
		event: { type: 'time.scheduled', payload: {} },
		status: 'completed',
		stdout: '',
		stderr: '',
		exitCode: 0,
		durationMs: 12_000,
		startedAt: '2026-08-20T09:00:00.000Z',
		endedAt: '2026-08-20T09:00:12.000Z',
		...overrides,
	} as CueRunResult;
}

function makeMultiTrigger(): CuePipeline {
	return {
		id: 'multi',
		name: 'Multi',
		color: '#06b6d4',
		nodes: [
			trigger('t1', 'Multi'),
			trigger('t2', 'Multi-chain-2', { eventType: 'app.startup', config: {} }),
			agent('a1', 'rc'),
		],
		edges: [
			{ id: 'e1', source: 't1', target: 'a1', mode: 'pass' },
			{ id: 'e2', source: 't2', target: 'a1', mode: 'pass' },
		],
	};
}

const onViewInGraph = vi.fn();
const onTriggerSubscription = vi.fn();
const onRetry = vi.fn();
const onPipelinesChanged = vi.fn();
const onEditYaml = vi.fn();
const onRemoveCue = vi.fn();
const onViewAgentInGraph = vi.fn();

function renderList(overrides: Partial<React.ComponentProps<typeof PipelineListTab>> = {}) {
	return render(
		<PipelineListTab
			theme={theme}
			pipelines={[makePipeline('Daily Digest')]}
			graphSessions={[]}
			agents={[]}
			groups={[]}
			activeRuns={[]}
			activityLog={[]}
			loading={false}
			error={null}
			onRetry={onRetry}
			onViewInGraph={onViewInGraph}
			onTriggerSubscription={onTriggerSubscription}
			onPipelinesChanged={onPipelinesChanged}
			cueAgents={[]}
			queueStatus={{}}
			onEditYaml={onEditYaml}
			onRemoveCue={onRemoveCue}
			onViewAgentInGraph={onViewAgentInGraph}
			{...overrides}
		/>
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	mockRenamePipeline.mockResolvedValue({
		renamed: true,
		subscriptionsUpdated: 2,
		filesWritten: ['/p/.maestro/cue.yaml'],
		warnings: [],
	});
	mockSetPipelinesEnabled.mockResolvedValue({
		subscriptionsUpdated: 2,
		rootsWritten: ['/p'],
		warnings: [],
	});
});

/** One agent's graph entry holding one subscription per pipeline name. */
function graphFor(
	sessionId: string,
	sessionName: string,
	pipelines: Array<{ name: string; enabled?: boolean }>
) {
	return {
		sessionId,
		sessionName,
		toolType: 'claude-code',
		subscriptions: pipelines.map(({ name, enabled = true }) => ({
			name,
			event: 'time.scheduled',
			enabled,
			prompt: 'go',
			schedule_times: ['09:00'],
		})),
	};
}

describe('PipelineListTab', () => {
	it('describes each pipeline in prose, not just by name', () => {
		renderList();
		expect(screen.getByText('Daily Digest')).toBeInTheDocument();
		expect(screen.getByText('Scheduled (09:00) → rc')).toBeInTheDocument();
	});

	// A pipeline that groups dozens of independent chains must not print all of
	// their names inline - that is what drowned the other rows on screen.
	it('summarizes a wide pipeline with counts instead of every node name', () => {
		const nodes = [trigger('t1', 'Wide')];
		const edges = [];
		for (let i = 0; i < 8; i++) {
			nodes.push(agent(`a${i}`, `Agent${i}`));
			edges.push({ id: `e${i}`, source: 't1', target: `a${i}`, mode: 'pass' as const });
		}
		renderList({ pipelines: [{ id: 'wide', name: 'Wide', color: '#06b6d4', nodes, edges }] });
		expect(screen.getByText('Scheduled (09:00) → 8 agents')).toBeInTheDocument();
		expect(screen.queryByText(/Agent7/)).not.toBeInTheDocument();
	});

	it('shows a health badge derived from the run history', () => {
		renderList({ activityLog: [makeRun({ status: 'failed', exitCode: 1 })] });
		expect(screen.getByText('Failing')).toBeInTheDocument();
	});

	it('shows Running while a run is in flight', () => {
		renderList({ activeRuns: [makeRun({ status: 'running' })] });
		// Scoped to the row - the filter bar also has a "Running" segment.
		const row = screen.getByTestId('pipeline-list-row-Daily Digest');
		expect(within(row).getByText('Running')).toBeInTheDocument();
		expect(within(row).getByText('1 run in flight')).toBeInTheDocument();
	});

	it('reports a pipeline whose subscriptions are all switched off as suspended', () => {
		renderList({
			graphSessions: [
				{
					sessionId: 's1',
					sessionName: 'rc',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'Daily Digest',
							event: 'time.scheduled',
							enabled: false,
							prompt: 'go',
							schedule_times: ['09:00'],
						},
					],
				},
			] as never,
		});
		const row = screen.getByTestId('pipeline-list-row-Daily Digest');
		expect(within(row).getByText('Suspended')).toBeInTheDocument();
		expect(within(row).getByRole('button', { name: /Resume/ })).toBeInTheDocument();
	});

	it('surfaces config validation errors on the row', () => {
		// A pipeline with a trigger but no agent fails validatePipelines.
		const broken: CuePipeline = {
			id: 'broken',
			name: 'Broken',
			color: '#ef4444',
			nodes: [trigger('bt', 'Broken')],
			edges: [],
		};
		renderList({ pipelines: [broken] });
		expect(screen.getByText('Needs attention')).toBeInTheDocument();
		expect(screen.getByText(/needs at least one agent or command/)).toBeInTheDocument();
	});

	it('filters by search text', () => {
		renderList({ pipelines: [makePipeline('Daily Digest'), makePipeline('Cyber Stocks')] });
		fireEvent.change(screen.getByPlaceholderText('Search pipelines...'), {
			target: { value: 'cyber' },
		});
		expect(screen.getByText('Cyber Stocks')).toBeInTheDocument();
		expect(screen.queryByText('Daily Digest')).not.toBeInTheDocument();
	});

	it('filters by health status', () => {
		const broken: CuePipeline = {
			id: 'broken',
			name: 'Broken',
			color: '#ef4444',
			nodes: [trigger('bt', 'Broken')],
			edges: [],
		};
		renderList({ pipelines: [makePipeline('Daily Digest'), broken] });
		fireEvent.click(
			within(screen.getByTestId('pipeline-list-filter')).getByTestId(
				'pipeline-list-filter-attention'
			)
		);
		expect(screen.getByText('Broken')).toBeInTheDocument();
		expect(screen.queryByText('Daily Digest')).not.toBeInTheDocument();
	});

	// The pipeline someone just built is the one they are debugging, so it must
	// not sit under 49 older ones. One the engine has not dated yet is newer still.
	it('sorts the most recently created pipeline first by default', () => {
		const names = ['Alpha Old', 'Beta New', 'Gamma Undated'];
		renderList({
			pipelines: names.map((name) => makePipeline(name)),
			graphSessions: [
				{
					...graphFor(
						's1',
						'rc',
						names.map((name) => ({ name }))
					),
					pipelineFirstSeenAt: { 'Alpha Old': 1_000, 'Beta New': 2_000 },
				},
			] as CueGraphSession[],
		});
		expect(
			screen.getAllByTestId(/^pipeline-list-row-/).map((row) => row.getAttribute('data-testid'))
		).toEqual([
			'pipeline-list-row-Gamma Undated',
			'pipeline-list-row-Beta New',
			'pipeline-list-row-Alpha Old',
		]);
	});

	// The Health sort exists so the rows a human must act on are not buried
	// under a couple dozen healthy ones.
	it('sorts problems above healthy pipelines by health', () => {
		const broken: CuePipeline = {
			id: 'broken',
			name: 'Zebra Broken',
			color: '#ef4444',
			nodes: [trigger('bt', 'Zebra Broken')],
			edges: [],
		};
		renderList({
			pipelines: [makePipeline('Alpha Healthy'), broken],
			activityLog: [makeRun({ subscriptionName: 'Alpha Healthy' })],
		});
		fireEvent.click(
			within(screen.getByTestId('pipeline-list-sort')).getByTestId('pipeline-list-sort-health')
		);
		const rows = screen.getAllByTestId(/^pipeline-list-row-/);
		expect(rows[0]).toHaveAttribute('data-testid', 'pipeline-list-row-broken');
	});

	it('Run now fires the pipeline when it has exactly one trigger', () => {
		renderList();
		fireEvent.click(screen.getByText('Run now'));
		expect(onTriggerSubscription).toHaveBeenCalledOnce();
		expect(onTriggerSubscription).toHaveBeenCalledWith('Daily Digest');
	});

	// A row-level Run on a multi-trigger pipeline is both ambiguous (which
	// event is being simulated? the triggers carry different prompts) and
	// dangerous - the real 39-trigger pipeline would fire 39 agent runs.
	it('replaces row-level Run now with a per-trigger Run when there are several triggers', () => {
		renderList({ pipelines: [makeMultiTrigger()] });
		expect(screen.queryByText('Run now')).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: 'Multi details' }));
		const detail = screen.getByTestId('pipeline-list-detail-multi');
		const runButtons = within(detail).getAllByText('Run');
		expect(runButtons).toHaveLength(2);

		fireEvent.click(runButtons[1]);
		expect(onTriggerSubscription).toHaveBeenCalledOnce();
		expect(onTriggerSubscription).toHaveBeenCalledWith('Multi-chain-2');
	});

	// Never-saved pipelines have no subscription on disk, so there is nothing
	// the engine could fire - the button must not offer a no-op.
	it('hides Run now when no trigger has a subscription name', () => {
		const unsaved: CuePipeline = {
			id: 'unsaved',
			name: 'Unsaved',
			color: '#06b6d4',
			nodes: [
				{
					id: 't1',
					type: 'trigger',
					position: { x: 0, y: 0 },
					data: { eventType: 'app.startup', label: 'Startup', config: {} },
				} as PipelineNode,
				agent('a1', 'rc'),
			],
			edges: [{ id: 'e1', source: 't1', target: 'a1', mode: 'pass' }],
		};
		renderList({ pipelines: [unsaved] });
		expect(screen.queryByText('Run now')).not.toBeInTheDocument();
	});

	it('Graph jumps to the graph tab with this pipeline selected', () => {
		renderList();
		fireEvent.click(screen.getByText('Graph'));
		expect(onViewInGraph).toHaveBeenCalledWith('Daily Digest');
	});

	// Row actions live inside the expand target, so their clicks must not also
	// toggle the row open underneath the user.
	it('row action clicks do not toggle the row open', () => {
		renderList();
		fireEvent.click(screen.getByText('Graph'));
		expect(screen.queryByTestId('pipeline-list-detail-Daily Digest')).not.toBeInTheDocument();
		fireEvent.click(screen.getByText('Run now'));
		expect(screen.queryByTestId('pipeline-list-detail-Daily Digest')).not.toBeInTheDocument();
	});

	describe('expansion', () => {
		it('hides the trigger and step detail until the row is expanded', () => {
			renderList();
			expect(screen.queryByTestId('pipeline-list-detail-Daily Digest')).not.toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: 'Daily Digest details' }));
			const detail = screen.getByTestId('pipeline-list-detail-Daily Digest');
			expect(within(detail).getByText('Triggers (1)')).toBeInTheDocument();
			expect(within(detail).getByText('Steps (1)')).toBeInTheDocument();
			// The subscription name is the thing you actually need when debugging.
			expect(within(detail).getByText('Daily Digest')).toBeInTheDocument();
		});

		it('collapses again on a second click', () => {
			renderList();
			const toggle = screen.getByRole('button', { name: 'Daily Digest details' });
			fireEvent.click(toggle);
			expect(screen.getByTestId('pipeline-list-detail-Daily Digest')).toBeInTheDocument();
			fireEvent.click(toggle);
			expect(screen.queryByTestId('pipeline-list-detail-Daily Digest')).not.toBeInTheDocument();
		});

		it('expands from the keyboard', () => {
			renderList();
			const toggle = screen.getByRole('button', { name: 'Daily Digest details' });
			expect(toggle).toHaveAttribute('aria-expanded', 'false');
			fireEvent.keyDown(toggle, { key: 'Enter' });
			expect(toggle).toHaveAttribute('aria-expanded', 'true');
		});

		// Expanding one row to compare it against another is the whole point.
		it('keeps several rows open at once', () => {
			renderList({ pipelines: [makePipeline('Daily Digest'), makePipeline('Cyber Stocks')] });
			fireEvent.click(screen.getByRole('button', { name: 'Daily Digest details' }));
			fireEvent.click(screen.getByRole('button', { name: 'Cyber Stocks details' }));
			expect(screen.getByTestId('pipeline-list-detail-Daily Digest')).toBeInTheDocument();
			expect(screen.getByTestId('pipeline-list-detail-Cyber Stocks')).toBeInTheDocument();
		});

		it('lists every node of a wide pipeline once expanded', () => {
			const nodes = [trigger('t1', 'Wide')];
			const edges = [];
			for (let i = 0; i < 8; i++) {
				nodes.push(agent(`a${i}`, `Agent${i}`));
				edges.push({ id: `e${i}`, source: 't1', target: `a${i}`, mode: 'pass' as const });
			}
			renderList({ pipelines: [{ id: 'wide', name: 'Wide', color: '#06b6d4', nodes, edges }] });
			fireEvent.click(screen.getByRole('button', { name: 'Wide details' }));
			const detail = screen.getByTestId('pipeline-list-detail-wide');
			expect(within(detail).getByText('Steps (8)')).toBeInTheDocument();
			expect(within(detail).getByText('Agent7')).toBeInTheDocument();
		});
	});

	// The real complaint this answers: a fan-out pipeline renders "ODIN Market"
	// six times and nothing on screen says which is which. The prompt does.
	describe('prompt introspection', () => {
		function makeFanOut(): CuePipeline {
			return {
				id: 'fanout',
				name: 'ODIN Weekly',
				color: '#06b6d4',
				nodes: [
					trigger('t1', 'ODIN Weekly'),
					agent('a1', 'ODIN Market'),
					agent('a2', 'ODIN Market'),
				],
				edges: [
					{
						id: 'e1',
						source: 't1',
						target: 'a1',
						mode: 'pass',
						prompt: 'Review the options flow for unusual volume.',
					},
					{
						id: 'e2',
						source: 't1',
						target: 'a2',
						mode: 'pass',
						prompt: 'Summarize this week ticker sentiment.',
					},
				],
			};
		}

		it('shows each step prompt so identically-named agents can be told apart', () => {
			renderList({ pipelines: [makeFanOut()] });
			fireEvent.click(screen.getByRole('button', { name: 'ODIN Weekly details' }));
			const detail = screen.getByTestId('pipeline-list-detail-fanout');

			// Both steps carry the same agent name...
			expect(within(detail).getAllByText('ODIN Market')).toHaveLength(2);
			// ...and the prompts are what distinguish them.
			expect(
				within(detail).getByText('Review the options flow for unusual volume.')
			).toBeInTheDocument();
			expect(within(detail).getByText('Summarize this week ticker sentiment.')).toBeInTheDocument();
		});

		it('renders the prompt as a single collapsed line', () => {
			renderList({
				pipelines: [
					{
						...makeFanOut(),
						edges: [
							{
								id: 'e1',
								source: 't1',
								target: 'a1',
								mode: 'pass',
								prompt: 'First line.\n\n   Second line.',
							},
						],
					},
				],
			});
			fireEvent.click(screen.getByRole('button', { name: 'ODIN Weekly details' }));
			const detail = screen.getByTestId('pipeline-list-detail-fanout');
			expect(within(detail).getByText('First line. Second line.')).toBeInTheDocument();
		});

		it('marks a step fed by several distinct prompts', () => {
			renderList({
				pipelines: [
					{
						id: 'multi',
						name: 'Multi',
						color: '#06b6d4',
						nodes: [
							trigger('t1', 'Multi'),
							trigger('t2', 'Multi-chain-2', { eventType: 'app.startup', config: {} }),
							agent('a1', 'rc'),
						],
						edges: [
							{ id: 'e1', source: 't1', target: 'a1', mode: 'pass', prompt: 'morning run' },
							{ id: 'e2', source: 't2', target: 'a1', mode: 'pass', prompt: 'boot run' },
						],
					},
				],
			});
			fireEvent.click(screen.getByRole('button', { name: 'Multi details' }));
			const detail = screen.getByTestId('pipeline-list-detail-multi');
			// The badge is what says "this preview is one of several".
			expect(within(detail).getByText('×2')).toBeInTheDocument();
		});

		it('renders nothing extra when a step has no prompt', () => {
			renderList();
			fireEvent.click(screen.getByRole('button', { name: 'Daily Digest details' }));
			const detail = screen.getByTestId('pipeline-list-detail-Daily Digest');
			expect(within(detail).queryByText('×2')).not.toBeInTheDocument();
		});

		// Agent names repeat in a fan-out, so the prompt is the only text that can
		// narrow the list to the pipeline you actually mean.
		it('search matches prompt text', () => {
			renderList({ pipelines: [makeFanOut(), makePipeline('Daily Digest')] });
			fireEvent.change(screen.getByPlaceholderText('Search pipelines...'), {
				target: { value: 'unusual volume' },
			});
			expect(screen.getByText('ODIN Weekly')).toBeInTheDocument();
			expect(screen.queryByText('Daily Digest')).not.toBeInTheDocument();
		});
	});

	describe('rename', () => {
		function startRename(name = 'Daily Digest') {
			fireEvent.click(screen.getByRole('button', { name: `Rename ${name}` }));
			return screen.getByTestId('pipeline-rename-input');
		}

		it('opens an editor seeded with the current name', () => {
			renderList();
			expect(startRename()).toHaveValue('Daily Digest');
		});

		it('commits on Enter and refetches once the write lands', async () => {
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'Morning Digest' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			await waitFor(() =>
				expect(mockRenamePipeline).toHaveBeenCalledWith('Daily Digest', 'Morning Digest')
			);
			await waitFor(() => expect(onPipelinesChanged).toHaveBeenCalledOnce());
		});

		it('commits on blur, because clicking away from typed text means keep it', async () => {
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'Renamed' } });
			fireEvent.blur(input);

			await waitFor(() =>
				expect(mockRenamePipeline).toHaveBeenCalledWith('Daily Digest', 'Renamed')
			);
		});

		it('cancels on Escape without writing', () => {
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'Discarded' } });
			pressEscape();

			expect(mockRenamePipeline).not.toHaveBeenCalled();
			expect(screen.queryByTestId('pipeline-rename-input')).not.toBeInTheDocument();
			expect(screen.getByText('Daily Digest')).toBeInTheDocument();
		});

		// Escape must reach the rename, not the Cue modal underneath it. The
		// layer stack listens on window at capture, so this only works if the
		// rename registers a layer that OUTRANKS the modal - hence asserting the
		// registration itself, not just that some handler ran.
		it('claims Escape from the Cue modal only while a rename is open', () => {
			renderList();
			expect(layerRegistration.options?.enabled).toBe(false);

			startRename();
			expect(layerRegistration.options?.enabled).toBe(true);
			expect(layerRegistration.priority).toBeGreaterThan(MODAL_PRIORITIES.CUE_MODAL);

			pressEscape();
			expect(layerRegistration.options?.enabled).toBe(false);
		});

		it('treats an unchanged name as a cancel, not a write', () => {
			renderList();
			const input = startRename();
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(mockRenamePipeline).not.toHaveBeenCalled();
			expect(screen.queryByTestId('pipeline-rename-input')).not.toBeInTheDocument();
		});

		// Rejected in the field rather than after a round-trip, so the bad text
		// stays put and the user can see what they typed.
		it('refuses an empty name and keeps the editor open', () => {
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: '   ' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(mockRenamePipeline).not.toHaveBeenCalled();
			expect(screen.getByText('A pipeline needs a name')).toBeInTheDocument();
			expect(screen.getByTestId('pipeline-rename-input')).toBeInTheDocument();
		});

		it('refuses a name another pipeline already has', () => {
			renderList({ pipelines: [makePipeline('Daily Digest'), makePipeline('Cyber Stocks')] });
			const input = startRename();
			fireEvent.change(input, { target: { value: 'cyber stocks' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(mockRenamePipeline).not.toHaveBeenCalled();
			expect(screen.getByText('Another pipeline already has that name')).toBeInTheDocument();
		});

		// The row's own name is excluded from the clash set, so re-casing works.
		it('allows changing only the casing of the existing name', async () => {
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'DAILY DIGEST' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			await waitFor(() =>
				expect(mockRenamePipeline).toHaveBeenCalledWith('Daily Digest', 'DAILY DIGEST')
			);
		});

		// The row is a button that Space/Enter toggles - typing must not drive it.
		it('does not toggle the row while typing in the editor', () => {
			renderList();
			const input = startRename();
			fireEvent.keyDown(input, { key: ' ' });
			expect(screen.queryByTestId('pipeline-list-detail-Daily Digest')).not.toBeInTheDocument();
		});

		it('does not expand the row when the rename button is clicked', () => {
			renderList();
			startRename();
			expect(screen.queryByTestId('pipeline-list-detail-Daily Digest')).not.toBeInTheDocument();
		});

		it('reports a backend refusal instead of pretending it worked', async () => {
			mockRenamePipeline.mockResolvedValue({
				renamed: false,
				subscriptionsUpdated: 0,
				filesWritten: [],
				reason: 'no subscriptions found for pipeline "Daily Digest"',
				warnings: [],
			});
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'Nope' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			await waitFor(() =>
				expect(mockNotifyToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
			);
			expect(onPipelinesChanged).not.toHaveBeenCalled();
		});

		// A warning means the YAML rename DID land - reporting it as a failure
		// would send the user looking for a change that is already on disk.
		it('still refreshes when the write succeeded with warnings', async () => {
			mockRenamePipeline.mockResolvedValue({
				renamed: true,
				subscriptionsUpdated: 1,
				filesWritten: ['/p/.maestro/cue.yaml'],
				warnings: ['pipeline renamed, but saved node positions could not be moved: disk full'],
			});
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'Renamed' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			await waitFor(() => expect(onPipelinesChanged).toHaveBeenCalledOnce());
			expect(mockNotifyToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
		});

		it('surfaces a thrown IPC failure as an error toast', async () => {
			mockRenamePipeline.mockRejectedValue(new Error('IPC exploded'));
			renderList();
			const input = startRename();
			fireEvent.change(input, { target: { value: 'Renamed' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			await waitFor(() =>
				expect(mockNotifyToast).toHaveBeenCalledWith(
					expect.objectContaining({ type: 'error', message: 'IPC exploded' })
				)
			);
			expect(onPipelinesChanged).not.toHaveBeenCalled();
		});
	});

	it('renders an empty state that points at the graph tab', () => {
		renderList({ pipelines: [] });
		expect(screen.getByText(/No pipelines yet/)).toBeInTheDocument();
	});

	it('offers a retry when the fetch failed', () => {
		renderList({ error: 'boom' });
		fireEvent.click(screen.getByText('Retry'));
		expect(onRetry).toHaveBeenCalledOnce();
	});
});

describe('PipelineListTab suspend and resume', () => {
	const groups = [
		{ id: 'g-sans', name: 'SANS', emoji: '🎓', collapsed: false },
		{ id: 'g-obs', name: 'Obsidian', emoji: '', collapsed: false },
	];
	const agents = [
		{ id: 'bench', groupId: 'g-sans' },
		{ id: 'ped', groupId: 'g-obs' },
		{ id: 'loose' },
	];
	const graphSessions = [
		graphFor('bench', 'Bench Lab', [{ name: 'Bench' }, { name: 'Recon', enabled: false }]),
		graphFor('ped', 'Pedsidian', [{ name: 'Tasks' }]),
		graphFor('loose', 'Loose Agent', [{ name: 'Stray' }]),
	] as never;
	const pipelines = ['Bench', 'Recon', 'Tasks', 'Stray'].map((name) => makePipeline(name));

	function renderSuspendable(
		overrides: Partial<React.ComponentProps<typeof PipelineListTab>> = {}
	) {
		return renderList({ pipelines, graphSessions, agents, groups, ...overrides });
	}

	function rowButton(pipelineName: string, label: RegExp) {
		return within(screen.getByTestId(`pipeline-list-row-${pipelineName}`)).getByRole('button', {
			name: label,
		});
	}

	it('suspends one running pipeline from its row and refreshes the list', async () => {
		renderSuspendable();
		fireEvent.click(rowButton('Bench', /Suspend/));

		expect(mockSetPipelinesEnabled).toHaveBeenCalledWith(['Bench'], false);
		await waitFor(() => expect(onPipelinesChanged).toHaveBeenCalledOnce());
		expect(mockNotifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'success', title: 'Suspended "Bench"' })
		);
	});

	it('offers Resume on a suspended pipeline', async () => {
		renderSuspendable();
		fireEvent.click(rowButton('Recon', /Resume/));
		expect(mockSetPipelinesEnabled).toHaveBeenCalledWith(['Recon'], true);
		await waitFor(() => expect(onPipelinesChanged).toHaveBeenCalledOnce());
	});

	it('shows no switch for a pipeline with nothing on disk', () => {
		renderList({ pipelines: [makePipeline('Unsaved')], graphSessions, agents, groups });
		expect(
			within(screen.getByTestId('pipeline-list-row-Unsaved')).queryByRole('button', {
				name: /Suspend|Resume/,
			})
		).not.toBeInTheDocument();
	});

	it('reports a failed switch without refreshing', async () => {
		mockSetPipelinesEnabled.mockRejectedValueOnce(new Error('disk full'));
		renderSuspendable();
		fireEvent.click(rowButton('Tasks', /Suspend/));
		await waitFor(() =>
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'error', message: 'disk full' })
			)
		);
		expect(onPipelinesChanged).not.toHaveBeenCalled();
	});

	it('groups rows by owning agent and suspends a whole section', async () => {
		renderSuspendable();
		fireEvent.click(within(screen.getByTestId('pipeline-list-group')).getByText('By agent'));

		const section = screen.getByTestId('pipeline-section-id:bench');
		expect(within(section).getByText('Bench Lab')).toBeInTheDocument();
		expect(within(section).getByText('2 pipelines')).toBeInTheDocument();

		fireEvent.click(within(section).getByRole('button', { name: /Suspend all/ }));
		// Recon is already suspended, so only Bench needs switching off.
		expect(mockSetPipelinesEnabled).toHaveBeenCalledWith(['Bench'], false);
		await waitFor(() => expect(onPipelinesChanged).toHaveBeenCalledOnce());

		fireEvent.click(within(section).getByRole('button', { name: /Resume all/ }));
		expect(mockSetPipelinesEnabled).toHaveBeenLastCalledWith(['Recon'], true);
	});

	it('groups rows by Left Bar group, with ungrouped owners last', () => {
		renderSuspendable();
		fireEvent.click(within(screen.getByTestId('pipeline-list-group')).getByText('By group'));

		const sections = screen.getAllByTestId(/^pipeline-section-/).map((el) => el.dataset.testid);
		expect(sections).toEqual([
			'pipeline-section-id:g-obs',
			'pipeline-section-id:g-sans',
			'pipeline-section-unfiled',
		]);
		expect(
			within(screen.getByTestId('pipeline-section-id:g-sans')).getByText('🎓 SANS')
		).toBeInTheDocument();
		expect(
			within(screen.getByTestId('pipeline-section-unfiled')).getByText('Ungrouped')
		).toBeInTheDocument();
	});

	it('acts only on the rows the search leaves visible', () => {
		renderSuspendable();
		fireEvent.change(screen.getByPlaceholderText('Search pipelines...'), {
			target: { value: 'tasks' },
		});
		fireEvent.click(within(screen.getByTestId('pipeline-list-group')).getByText('By group'));
		fireEvent.click(
			within(screen.getByTestId('pipeline-section-id:g-obs')).getByRole('button', {
				name: /Suspend all/,
			})
		);
		expect(mockSetPipelinesEnabled).toHaveBeenCalledWith(['Tasks'], false);
		expect(screen.queryByTestId('pipeline-section-id:g-sans')).not.toBeInTheDocument();
	});

	it('says so when nothing needed to change', async () => {
		mockSetPipelinesEnabled.mockResolvedValueOnce({
			subscriptionsUpdated: 0,
			rootsWritten: [],
			warnings: [],
		});
		renderSuspendable();
		fireEvent.click(rowButton('Tasks', /Suspend/));
		await waitFor(() =>
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'info', title: '"Tasks" already suspended' })
			)
		);
	});
});

// The per-agent actions that used to live in the Dashboard's sessions table
// (Run Now, Edit YAML, the agent-scoped graph, Remove cue.yaml, queue depth,
// the ownership warning) now ride on the By agent section headers.
describe('PipelineListTab By agent headers', () => {
	function sub(name: string, extras: Partial<CueSubscription> = {}): CueSubscription {
		return {
			name,
			event: 'time.scheduled',
			enabled: true,
			prompt: 'go',
			schedule_times: ['09:00'],
			...extras,
		};
	}

	function graphSession(
		sessionId: string,
		sessionName: string,
		subscriptions: CueSubscription[]
	): CueGraphSession {
		return { sessionId, sessionName, toolType: 'claude-code', subscriptions };
	}

	function status(
		sessionId: string,
		sessionName: string,
		overrides: Partial<CueSessionStatus> = {}
	): CueSessionStatus {
		return {
			sessionId,
			sessionName,
			toolType: 'claude-code',
			projectRoot: '/projects/shared',
			enabled: true,
			subscriptionCount: 1,
			activeRuns: 0,
			...overrides,
		};
	}

	function failingStreak(subscriptionName: string, consecutiveFailures: number) {
		return {
			sessionId: 'alpha',
			sessionName: 'Alpha',
			subscriptionName,
			consecutiveFailures,
			firstFailedAt: '2026-12-20T03:00:00.000Z',
			lastFailedAt: '2026-12-20T10:00:00.000Z',
			lastStatus: 'failed' as const,
			lastError: 'exit 1',
			alertThreshold: 3,
			failing: true,
		};
	}

	// Alpha owns both pipelines. Nightly Digest's two subscriptions share one
	// trigger, so the engine fires them together; Inbox Sweep's two do not.
	// Bravo shares Alpha's cue.yaml without owning it; Charlie has a cue.yaml
	// with nothing in it for Charlie.
	const alphaSubs = [
		sub('Nightly Digest', { pipeline_name: 'Nightly Digest' }),
		sub('Nightly Digest-chain-1', { pipeline_name: 'Nightly Digest' }),
		sub('Nightly Digest-paused', { pipeline_name: 'Nightly Digest', enabled: false }),
		sub('Inbox Sweep', {
			pipeline_name: 'Inbox Sweep',
			event: 'time.heartbeat',
			schedule_times: undefined,
			interval_minutes: 30,
		}),
		sub('Inbox Sweep-files', {
			pipeline_name: 'Inbox Sweep',
			event: 'file.changed',
			schedule_times: undefined,
			watch: 'inbox/**',
		}),
	];
	const graphSessions = [graphSession('alpha', 'Alpha', alphaSubs)];
	const pipelines = [makePipeline('Nightly Digest'), makePipeline('Inbox Sweep')];
	const alpha = status('alpha', 'Alpha', { subscriptionCount: alphaSubs.length });
	const bravo = status('bravo', 'Bravo', {
		subscriptionCount: 0,
		ownershipWarning: 'Alpha owns this cue.yaml; its unowned subscriptions do not run here.',
	});
	const charlie = status('charlie', 'Charlie', { subscriptionCount: 0 });

	function renderByAgent(overrides: Partial<React.ComponentProps<typeof PipelineListTab>> = {}) {
		const view = renderList({
			pipelines,
			graphSessions: graphSessions as never,
			cueAgents: [alpha, bravo, charlie],
			queueStatus: { alpha: 3 },
			...overrides,
		});
		if (!overrides.focusAgent) {
			fireEvent.click(within(screen.getByTestId('pipeline-list-group')).getByText('By agent'));
		}
		return view;
	}

	const section = (id: string) => screen.getByTestId(`pipeline-section-id:${id}`);
	const header = (id: string) => within(section(id));

	describe('Run Now', () => {
		it('fires each planned subscription exactly once, one per pipeline trigger', () => {
			renderByAgent();
			fireEvent.click(header('alpha').getByTestId('pipeline-section-run-now'));
			// The chain-1 sibling shares Nightly Digest's trigger, so the engine
			// already fires it with the first; the switched-off one never runs.
			expect(onTriggerSubscription.mock.calls.map(([name]) => name)).toEqual([
				'Nightly Digest',
				'Inbox Sweep',
				'Inbox Sweep-files',
			]);
		});

		it('fires each subscription without a pipeline on its own', () => {
			renderByAgent({
				graphSessions: [
					graphSession('alpha', 'Alpha', [sub('digest-a'), sub('digest-b')]),
				] as never,
			});
			fireEvent.click(header('alpha').getByTestId('pipeline-section-run-now'));
			expect(onTriggerSubscription).toHaveBeenCalledTimes(2);
			expect(onTriggerSubscription).toHaveBeenCalledWith('digest-a');
			expect(onTriggerSubscription).toHaveBeenCalledWith('digest-b');
		});

		it('fires both subscriptions of one pipeline whose heartbeats differ in interval', () => {
			renderByAgent({
				graphSessions: [
					graphSession('alpha', 'Alpha', [
						sub('fast', {
							pipeline_name: 'Inbox Sweep',
							event: 'time.heartbeat',
							schedule_times: undefined,
							interval_minutes: 5,
						}),
						sub('slow', {
							pipeline_name: 'Inbox Sweep',
							event: 'time.heartbeat',
							schedule_times: undefined,
							interval_minutes: 60,
						}),
					]),
				] as never,
			});
			fireEvent.click(header('alpha').getByTestId('pipeline-section-run-now'));
			expect(onTriggerSubscription.mock.calls.map(([name]) => name)).toEqual(['fast', 'slow']);
		});

		it('names the fan-out in its tooltip', () => {
			renderByAgent({
				graphSessions: [
					graphSession('alpha', 'Alpha', [
						sub('Nightly Digest', {
							pipeline_name: 'Nightly Digest',
							fan_out: ['Alpha', 'Bravo', 'Charlie'],
						}),
					]),
				] as never,
			});
			expect(header('alpha').getByTestId('pipeline-section-run-now')).toHaveAttribute(
				'title',
				'Run Nightly Digest now - fans out to 3 agents'
			);
		});

		it('counts the subscriptions it runs in its tooltip', () => {
			renderByAgent();
			// Every enabled subscription runs, including the ones the engine
			// fires as part of a sibling's trigger group.
			expect(header('alpha').getByTestId('pipeline-section-run-now')).toHaveAttribute(
				'title',
				'Run all 4 subscription(s) now'
			);
		});

		it('is not offered while Cue is off for the agent', () => {
			renderByAgent({ cueAgents: [{ ...alpha, enabled: false }, bravo, charlie] });
			expect(header('alpha').queryByTestId('pipeline-section-run-now')).not.toBeInTheDocument();
		});

		it('is not offered for an agent with nothing to run', () => {
			renderByAgent();
			expect(header('bravo').queryByTestId('pipeline-section-run-now')).not.toBeInTheDocument();
			expect(header('charlie').queryByTestId('pipeline-section-run-now')).not.toBeInTheDocument();
		});
	});

	it('opens the agent cue.yaml in the editor', () => {
		renderByAgent();
		fireEvent.click(header('alpha').getByTestId('pipeline-section-edit-yaml'));
		expect(onEditYaml).toHaveBeenCalledOnce();
		expect(onEditYaml).toHaveBeenCalledWith(alpha);
	});

	it('asks to remove the agent cue.yaml', () => {
		renderByAgent();
		fireEvent.click(header('charlie').getByRole('button', { name: 'Remove cue.yaml' }));
		expect(onRemoveCue).toHaveBeenCalledOnce();
		expect(onRemoveCue).toHaveBeenCalledWith(charlie);
	});

	it('opens the graph scoped to the agent', () => {
		renderByAgent();
		fireEvent.click(header('alpha').getByTestId('pipeline-section-graph'));
		expect(onViewAgentInGraph).toHaveBeenCalledOnce();
		expect(onViewAgentInGraph).toHaveBeenCalledWith(alpha);
		// The agent button is not a pipeline row's View in Graph.
		expect(onViewInGraph).not.toHaveBeenCalled();
	});

	describe('state badge', () => {
		const badge = (id: string) => header(id).getByTestId('pipeline-section-agent-state');

		it('reads Active with its queue depth', () => {
			renderByAgent();
			expect(badge('alpha')).toHaveTextContent('Active· 3 queued');
			expect(within(badge('alpha')).getByTestId('cue-status-dot-active')).toBeInTheDocument();
		});

		it('leaves the queue depth out when nothing is queued', () => {
			renderByAgent();
			expect(badge('charlie')).toHaveTextContent(/^No Config$/);
		});

		it('reads No Config for a cue.yaml with nothing for the agent', () => {
			renderByAgent();
			expect(within(badge('charlie')).getByTestId('cue-status-dot-none')).toBeInTheDocument();
		});

		it('reads Paused when Cue is off for the agent', () => {
			renderByAgent({ cueAgents: [{ ...alpha, enabled: false }, bravo, charlie] });
			expect(badge('alpha')).toHaveTextContent('Paused');
		});

		it('names each failing subscription, in red, with its streak in the tooltip', () => {
			renderByAgent({
				cueAgents: [
					{
						...alpha,
						failingSubscriptions: [
							failingStreak('Nightly Digest', 134),
							failingStreak('Inbox Sweep', 3),
						],
					},
					bravo,
					charlie,
				],
			});
			expect(badge('alpha')).toHaveTextContent(
				'Failing: Nightly Digest (134x), Inbox Sweep (3x)· 3 queued'
			);
			expect(badge('alpha')).toHaveAttribute(
				'title',
				'Nightly Digest: 134 failed in a row\nInbox Sweep: 3 failed in a row'
			);
			expect(within(badge('alpha')).getByTestId('cue-status-dot-failing')).toHaveStyle({
				backgroundColor: theme.colors.error,
			});
			expect(within(badge('alpha')).getByText(/^Failing:/)).toHaveStyle({
				color: theme.colors.error,
			});
		});

		it('keeps a paused agent Paused even with a leftover streak', () => {
			renderByAgent({
				cueAgents: [
					{ ...alpha, enabled: false, failingSubscriptions: [failingStreak('Nightly Digest', 5)] },
					bravo,
					charlie,
				],
			});
			expect(badge('alpha')).toHaveTextContent('Paused');
			expect(badge('alpha')).not.toHaveTextContent('Failing');
		});
	});

	describe('ownership warning', () => {
		it('flags an agent that shares a cue.yaml it does not own, with the reason', () => {
			renderByAgent();
			const warning = header('bravo').getByTestId('pipeline-section-ownership-warning');
			expect(warning).toHaveAttribute('title', bravo.ownershipWarning);
			expect(warning).toHaveAccessibleName(bravo.ownershipWarning!);
			expect(
				header('bravo').getByText('Owns no pipeline: another agent owns this cue.yaml.')
			).toBeInTheDocument();
		});

		it('does not flag an owner', () => {
			renderByAgent();
			expect(
				header('alpha').queryByTestId('pipeline-section-ownership-warning')
			).not.toBeInTheDocument();
			expect(
				header('charlie').queryByTestId('pipeline-section-ownership-warning')
			).not.toBeInTheDocument();
		});
	});

	describe('agents with no pipeline', () => {
		it('get an empty section in the unfiltered view', () => {
			renderByAgent();
			const ids = screen.getAllByTestId(/^pipeline-section-/).map((el) => el.dataset.testid);
			expect(ids).toEqual(
				expect.arrayContaining([
					'pipeline-section-id:alpha',
					'pipeline-section-id:bravo',
					'pipeline-section-id:charlie',
				])
			);
			expect(header('alpha').getByText('2 pipelines')).toBeInTheDocument();
			expect(header('charlie').getByText('0 pipelines')).toBeInTheDocument();
			expect(
				header('charlie').getByText(
					'Owns no pipeline: its cue.yaml has no active subscription for this agent.'
				)
			).toBeInTheDocument();
			// Actions still reach an agent with nothing to list.
			expect(header('charlie').getByTestId('pipeline-section-edit-yaml')).toBeInTheDocument();
		});

		it('do not claim the cue.yaml is empty when its subscriptions sit in a pipeline another agent owns', () => {
			// Charlie declares subscriptions, but each belongs to a pipeline listed
			// under Alpha, so Charlie's own section is still empty.
			renderByAgent({ cueAgents: [alpha, bravo, { ...charlie, subscriptionCount: 2 }] });
			expect(header('charlie').getByText('0 pipelines')).toBeInTheDocument();
			expect(
				header('charlie').getByText(
					'Owns no pipeline: its subscriptions run in pipelines another agent owns.'
				)
			).toBeInTheDocument();
			expect(header('charlie').queryByText(/no active subscription/)).not.toBeInTheDocument();
		});

		it('are hidden while a search is on', () => {
			renderByAgent();
			fireEvent.change(screen.getByPlaceholderText('Search pipelines...'), {
				target: { value: 'Nightly' },
			});
			expect(screen.getByTestId('pipeline-section-id:alpha')).toBeInTheDocument();
			expect(screen.queryByTestId('pipeline-section-id:bravo')).not.toBeInTheDocument();
			expect(screen.queryByTestId('pipeline-section-id:charlie')).not.toBeInTheDocument();
		});

		it('are hidden while a health filter is on', () => {
			renderByAgent();
			fireEvent.click(within(screen.getByTestId('pipeline-list-filter')).getByText('Quiet'));
			expect(screen.queryByTestId('pipeline-section-id:bravo')).not.toBeInTheDocument();
			expect(screen.queryByTestId('pipeline-section-id:charlie')).not.toBeInTheDocument();
		});

		it('keep the list from reading as empty when no pipeline exists yet', () => {
			renderByAgent({ pipelines: [], graphSessions: [] as never });
			expect(screen.getByTestId('pipeline-section-id:charlie')).toBeInTheDocument();
			expect(screen.queryByText(/No pipelines yet/)).not.toBeInTheDocument();
		});

		it('are not listed in the flat view', () => {
			renderList({ pipelines, graphSessions: graphSessions as never, cueAgents: [alpha, charlie] });
			expect(screen.queryByTestId(/^pipeline-section-/)).not.toBeInTheDocument();
			expect(screen.queryByText('Charlie')).not.toBeInTheDocument();
		});
	});

	it('puts no agent actions on By group headers', () => {
		renderList({
			pipelines,
			graphSessions: graphSessions as never,
			agents: [{ id: 'alpha', groupId: 'g-ops' }] as never,
			groups: [{ id: 'g-ops', name: 'Ops', emoji: '', collapsed: false }],
			cueAgents: [alpha],
		});
		fireEvent.click(within(screen.getByTestId('pipeline-list-group')).getByText('By group'));
		expect(screen.getByTestId('pipeline-section-id:g-ops')).toBeInTheDocument();
		expect(screen.queryByTestId('pipeline-section-run-now')).not.toBeInTheDocument();
		expect(screen.queryByTestId('pipeline-section-edit-yaml')).not.toBeInTheDocument();
		expect(screen.queryByTestId('pipeline-section-agent-state')).not.toBeInTheDocument();
	});

	describe('focusAgent', () => {
		let scrollIntoView: ReturnType<typeof vi.fn>;
		const originalScrollIntoView = Element.prototype.scrollIntoView;

		beforeEach(() => {
			// jsdom does not implement scrollIntoView.
			scrollIntoView = vi.fn();
			Element.prototype.scrollIntoView = scrollIntoView as never;
		});

		afterEach(() => {
			Element.prototype.scrollIntoView = originalScrollIntoView;
		});

		it('lands grouped by agent with that agent section marked and scrolled to', () => {
			renderByAgent({ focusAgent: { sessionId: 'bravo' } });
			expect(
				within(screen.getByTestId('pipeline-list-group')).getByRole('radio', { name: 'By agent' })
			).toHaveAttribute('aria-checked', 'true');
			expect(section('bravo')).toHaveAttribute('data-focused', 'true');
			expect(section('alpha')).not.toHaveAttribute('data-focused');
			expect(section('charlie')).not.toHaveAttribute('data-focused');
			expect(scrollIntoView).toHaveBeenCalledOnce();
			expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto', block: 'nearest' });
			expect(scrollIntoView.mock.contexts[0]).toBe(section('bravo'));
		});

		it('scrolls to the agent once the list replaces the loading view', () => {
			const props = {
				theme,
				graphSessions: graphSessions as never,
				agents: [],
				groups: [],
				activeRuns: [],
				activityLog: [],
				error: null,
				onRetry,
				onViewInGraph,
				onTriggerSubscription,
				onPipelinesChanged,
				cueAgents: [alpha, bravo, charlie],
				queueStatus: {},
				focusAgent: { sessionId: 'bravo' },
				onEditYaml,
				onRemoveCue,
				onViewAgentInGraph,
			};
			const view = render(<PipelineListTab {...props} pipelines={[]} loading={true} />);
			expect(scrollIntoView).not.toHaveBeenCalled();

			view.rerender(<PipelineListTab {...props} pipelines={pipelines} loading={false} />);
			expect(scrollIntoView).toHaveBeenCalledOnce();
			expect(scrollIntoView.mock.contexts[0]).toBe(section('bravo'));
		});

		it('marks nothing when opened without an agent', () => {
			renderByAgent();
			expect(document.querySelector('[data-focused]')).toBeNull();
			expect(scrollIntoView).not.toHaveBeenCalled();
		});

		it('clears a search and filter that would hide the agent, and re-groups', () => {
			const view = renderList({
				pipelines,
				graphSessions: graphSessions as never,
				cueAgents: [alpha, bravo, charlie],
			});
			fireEvent.change(screen.getByPlaceholderText('Search pipelines...'), {
				target: { value: 'Inbox' },
			});
			fireEvent.click(within(screen.getByTestId('pipeline-list-filter')).getByText('Quiet'));
			expect(screen.queryByTestId(/^pipeline-section-/)).not.toBeInTheDocument();

			view.rerender(
				<PipelineListTab
					theme={theme}
					pipelines={pipelines}
					graphSessions={graphSessions as never}
					agents={[]}
					groups={[]}
					activeRuns={[]}
					activityLog={[]}
					loading={false}
					error={null}
					onRetry={onRetry}
					onViewInGraph={onViewInGraph}
					onTriggerSubscription={onTriggerSubscription}
					onPipelinesChanged={onPipelinesChanged}
					cueAgents={[alpha, bravo, charlie]}
					queueStatus={{}}
					focusAgent={{ sessionId: 'charlie' }}
					onEditYaml={onEditYaml}
					onRemoveCue={onRemoveCue}
					onViewAgentInGraph={onViewAgentInGraph}
				/>
			);

			expect(screen.getByPlaceholderText('Search pipelines...')).toHaveValue('');
			expect(
				within(screen.getByTestId('pipeline-list-filter')).getByRole('radio', { name: 'All' })
			).toHaveAttribute('aria-checked', 'true');
			expect(section('charlie')).toHaveAttribute('data-focused', 'true');
		});

		it('scrolls again when the same agent is asked for twice', () => {
			const props = {
				theme,
				pipelines,
				graphSessions: graphSessions as never,
				agents: [],
				groups: [],
				activeRuns: [],
				activityLog: [],
				loading: false,
				error: null,
				onRetry,
				onViewInGraph,
				onTriggerSubscription,
				onPipelinesChanged,
				cueAgents: [alpha, bravo, charlie],
				queueStatus: {},
				onEditYaml,
				onRemoveCue,
				onViewAgentInGraph,
			};
			const view = render(<PipelineListTab {...props} focusAgent={{ sessionId: 'alpha' }} />);
			expect(scrollIntoView).toHaveBeenCalledTimes(1);

			view.rerender(<PipelineListTab {...props} focusAgent={{ sessionId: 'alpha' }} />);
			expect(scrollIntoView).toHaveBeenCalledTimes(2);
		});
	});
});

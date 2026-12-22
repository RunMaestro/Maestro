/**
 * Tests for CueDashboard - the Dashboard tab body.
 *
 * The dashboard answers fleet-wide questions: the stat strip, When it runs,
 * Needs attention, Flows, and Active Runs. Per-agent rows and
 * their actions moved to Pipeline List's By agent headers, so nothing here
 * lists agents one by one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { CueDashboard } from '../../../../renderer/components/CueModal/CueDashboard';
import {
	formatCueStartFailureReason,
	formatUnreadableLeaseReason,
} from '../../../../shared/cue/lease-reason';
import type { Theme } from '../../../../renderer/types';
import type { CuePipeline } from '../../../../shared/cue-pipeline-types';
import type { CueRunResult } from '../../../../shared/cue/contracts';
import { makeEmptyFleet, makeFleet } from './fleet/fleetFixture';

// Stub the run list so the dashboard's wiring can be asserted on its props.
const activeRunsSpy = vi.fn();
vi.mock('../../../../renderer/components/CueModal/ActiveRunsList', () => ({
	ActiveRunsList: (props: Record<string, unknown>) => {
		activeRunsSpy(props);
		return <div data-testid="active-runs" />;
	},
}));

const theme = {
	colors: {
		border: '#333333',
		textMain: '#ffffff',
		textDim: '#888888',
		bgActivity: '#111111',
		bgMain: '#222222',
		bgSidebar: '#1a1a1a',
		accent: '#06b6d4',
		error: '#ff0000',
		warning: '#eab308',
		success: '#22c55e',
	},
} as unknown as Theme;

function pipeline(name: string, color: string): CuePipeline {
	return { id: `pipeline-${name}`, name, color, nodes: [], edges: [] };
}

const PIPELINES = [
	pipeline('Nightly Digest', '#06b6d4'),
	pipeline('Inbox Sweep', '#a855f7'),
	pipeline('Weekly Report', '#f97316'),
];

function makeProps(
	overrides: Partial<React.ComponentProps<typeof CueDashboard>> = {}
): React.ComponentProps<typeof CueDashboard> {
	return {
		theme,
		loading: false,
		error: null,
		graphError: null,
		leaseBlockedReason: null,
		onRetry: vi.fn(),
		activeRuns: [],
		queueStatus: {},
		dashboardPipelines: PIPELINES,
		subscriptionPipelineMap: new Map(),
		fleet: makeFleet(),
		fleetError: null,
		onOpenPipeline: vi.fn(),
		onOpenAgent: vi.fn(),
		onStopRun: vi.fn(),
		onStopAll: vi.fn(),
		...overrides,
	};
}

const run = (runId: string) => ({ runId }) as unknown as CueRunResult;

describe('CueDashboard', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('shows only a loading line while Cue status loads', () => {
		render(<CueDashboard {...makeProps({ loading: true })} />);
		expect(screen.getByText('Loading Cue status...')).toBeInTheDocument();
		expect(screen.queryByTestId('cue-fleet-strip')).not.toBeInTheDocument();
		expect(screen.queryByTestId('active-runs')).not.toBeInTheDocument();
	});

	describe('with a fleet summary', () => {
		it('draws the stat strip, every fleet panel, and Active Runs', () => {
			render(<CueDashboard {...makeProps()} />);
			expect(screen.getByTestId('cue-fleet-strip')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-when')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-flows')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-attention')).toBeInTheDocument();
			expect(screen.getByTestId('active-runs')).toBeInTheDocument();
			expect(screen.queryByText('Loading the fleet summary...')).not.toBeInTheDocument();
		});

		it('fills the strip from the summary, the pipeline list, and the live engine', () => {
			render(
				<CueDashboard
					{...makeProps({
						activeRuns: [run('r1'), run('r2')],
						queueStatus: { alpha: 2, bravo: 1 },
					})}
				/>
			);
			const strip = screen.getByTestId('cue-fleet-strip');
			// Pipelines are counted from the pipelines the dashboard was handed.
			expect(strip).toHaveTextContent('3 pipelines');
			expect(strip).toHaveTextContent('2 agents');
			// 6 work runs plus 18 heartbeats.
			expect(strip).toHaveTextContent('24 runs, last 24h');
			expect(strip).toHaveTextContent('2 running now');
			// Queue depth is summed over every agent.
			expect(strip).toHaveTextContent('3 queued');
			// Failing is the size of the attention panel's failing group.
			expect(strip).toHaveTextContent('1 failing');
		});

		it('reads zero failing when nothing is in the failing group', () => {
			const fleet = makeFleet();
			fleet.attention = fleet.attention.filter((g) => g.kind !== 'failing');
			render(<CueDashboard {...makeProps({ fleet })} />);
			expect(screen.getByTestId('cue-fleet-strip')).toHaveTextContent('0 failing');
		});

		it('puts Needs attention beside When it runs, and Flows on its own full-width row', () => {
			render(<CueDashboard {...makeProps()} />);
			const when = screen.getByTestId('cue-fleet-when');
			const attention = screen.getByTestId('cue-fleet-attention');
			const flows = screen.getByTestId('cue-fleet-flows');
			const row = attention.parentElement!;
			expect(row).toContainElement(when);
			expect(row).not.toContainElement(flows);
		});

		it('opens a pipeline by name from Flows', () => {
			const props = makeProps();
			render(<CueDashboard {...props} />);
			const flows = screen.getByTestId('cue-fleet-flows');
			fireEvent.click(within(flows).getByText('step 2').closest('button')!);
			expect(props.onOpenPipeline).toHaveBeenCalledWith('Inbox Sweep');
		});

		it('opens a pipeline by name from When it runs', () => {
			const props = makeProps();
			render(<CueDashboard {...props} />);
			fireEvent.click(screen.getByTestId('cue-fleet-bar-future-16'));
			fireEvent.click(screen.getByText('Nightly Digest / nightly-digest').closest('button')!);
			expect(props.onOpenPipeline).toHaveBeenCalledWith('Nightly Digest');
		});

		it('opens a pipeline from a failing item and an agent from a not-owner item', () => {
			const props = makeProps();
			render(<CueDashboard {...props} />);

			const failing = screen.getByTestId('cue-attention-failing');
			fireEvent.click(within(failing).getByRole('button', { expanded: false }));
			fireEvent.click(within(failing).getByTitle('Open on the Pipeline Graph tab'));
			expect(props.onOpenPipeline).toHaveBeenCalledWith('Nightly Digest');

			const notOwner = screen.getByTestId('cue-attention-not-owner');
			fireEvent.click(within(notOwner).getByRole('button', { expanded: false }));
			fireEvent.click(within(notOwner).getByTitle('Show this agent in Pipeline List'));
			expect(props.onOpenAgent).toHaveBeenCalledWith('bravo');
		});

		it('draws no per-agent table: those actions live on Pipeline List', () => {
			render(<CueDashboard {...makeProps()} />);
			expect(screen.queryByText('Sessions with Cue')).not.toBeInTheDocument();
			expect(screen.queryByText('Edit YAML')).not.toBeInTheDocument();
			expect(screen.queryByText('Run Now')).not.toBeInTheDocument();
		});
	});

	describe('with an empty fleet', () => {
		it('reads all good, no pipelines, and zero counts', () => {
			render(<CueDashboard {...makeProps({ dashboardPipelines: [], fleet: makeEmptyFleet() })} />);
			const strip = screen.getByTestId('cue-fleet-strip');
			expect(strip).toHaveTextContent('0 pipelines');
			expect(strip).toHaveTextContent('0 agents');
			expect(strip).toHaveTextContent('0 runs, last 24h');
			expect(strip).toHaveTextContent('0 running now');
			expect(strip).toHaveTextContent('0 queued');
			expect(strip).toHaveTextContent('0 failing');

			expect(screen.getByTestId('cue-fleet-all-good')).toBeInTheDocument();
			expect(screen.getByText('No pipelines yet.')).toBeInTheDocument();
			expect(screen.getByTestId('cue-flows-total')).toHaveTextContent('0 pipelines');
		});
	});

	describe('when run history cannot be read', () => {
		it('never shows a zero run count or an unqualified all good', () => {
			render(
				<CueDashboard
					{...makeProps({
						fleet: makeEmptyFleet({ engineEnabled: false, historyAvailable: false }),
					})}
				/>
			);
			const strip = screen.getByTestId('cue-fleet-strip');
			expect(strip).toHaveTextContent('run history unavailable');
			expect(strip).not.toHaveTextContent(/runs, last 24h/);
			expect(screen.getByTestId('cue-fleet-history-unavailable')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-attention-history-unavailable')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-all-good')).not.toHaveTextContent('All good');
		});
	});

	describe('before the fleet summary arrives', () => {
		it('shows a loading line in place of the panels and leaves summary figures out', () => {
			render(<CueDashboard {...makeProps({ fleet: null })} />);
			expect(screen.getByText('Loading the fleet summary...')).toBeInTheDocument();
			expect(screen.queryByTestId('cue-fleet-when')).not.toBeInTheDocument();
			expect(screen.queryByTestId('cue-fleet-flows')).not.toBeInTheDocument();
			expect(screen.queryByTestId('cue-fleet-attention')).not.toBeInTheDocument();

			const strip = screen.getByTestId('cue-fleet-strip');
			expect(strip).toHaveTextContent('3 pipelines');
			expect(strip).not.toHaveTextContent(/agent/);
			expect(strip).not.toHaveTextContent(/last 24h/);
			expect(strip).not.toHaveTextContent(/failing/);
			// Active Runs does not wait on the summary.
			expect(screen.getByTestId('active-runs')).toBeInTheDocument();
		});

		it('shows the fetch error instead of a loading line that would never finish', () => {
			const props = makeProps({ fleet: null, fleetError: 'fleet query failed' });
			render(<CueDashboard {...props} />);
			expect(screen.getByText('fleet query failed')).toBeInTheDocument();
			expect(screen.queryByText('Loading the fleet summary...')).not.toBeInTheDocument();
			fireEvent.click(screen.getByText('Retry'));
			expect(props.onRetry).toHaveBeenCalledOnce();
		});
	});

	describe('error banner', () => {
		it('shows the status error with Retry', () => {
			const props = makeProps({ error: 'Cue engine unreachable' });
			render(<CueDashboard {...props} />);
			expect(screen.getByText('Cue engine unreachable')).toBeInTheDocument();
			fireEvent.click(screen.getByText('Retry'));
			expect(props.onRetry).toHaveBeenCalledOnce();
		});

		it('shows the graph error when there is no status error', () => {
			render(<CueDashboard {...makeProps({ graphError: 'graph fetch failed' })} />);
			expect(screen.getByText('graph fetch failed')).toBeInTheDocument();
		});

		it('shows one error at a time: status, then graph, then fleet', () => {
			const { rerender } = render(
				<CueDashboard
					{...makeProps({
						error: 'status failed',
						graphError: 'graph failed',
						fleetError: 'fleet failed',
					})}
				/>
			);
			expect(screen.getByText('status failed')).toBeInTheDocument();
			expect(screen.queryByText('graph failed')).not.toBeInTheDocument();
			expect(screen.queryByText('fleet failed')).not.toBeInTheDocument();

			rerender(
				<CueDashboard {...makeProps({ graphError: 'graph failed', fleetError: 'fleet failed' })} />
			);
			expect(screen.getByText('graph failed')).toBeInTheDocument();
			expect(screen.queryByText('fleet failed')).not.toBeInTheDocument();
		});

		it('keeps the last fleet on screen when a refresh fails', () => {
			render(<CueDashboard {...makeProps({ fleetError: 'refresh failed' })} />);
			expect(screen.getByText('refresh failed')).toBeInTheDocument();
			expect(screen.getByTestId('cue-fleet-when')).toBeInTheDocument();
		});

		it('draws no banner when nothing failed', () => {
			render(<CueDashboard {...makeProps()} />);
			expect(screen.queryByText('Retry')).not.toBeInTheDocument();
		});
	});

	describe('lease notice', () => {
		it('appends the takeover sentence when another process holds the lease', () => {
			render(
				<CueDashboard
					{...makeProps({
						leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 123)',
					})}
				/>
			);
			expect(screen.getByTestId('cue-lease-blocked-notice')).toHaveTextContent(
				'Cue engine lease is held by another Maestro process (pid 123). This window will take over automatically when that process stops.'
			);
		});

		it('omits the takeover sentence when the lease file could not be read', () => {
			const reason = formatUnreadableLeaseReason('EBUSY');
			render(<CueDashboard {...makeProps({ leaseBlockedReason: reason })} />);
			const notice = screen.getByTestId('cue-lease-blocked-notice');
			expect(notice).toHaveTextContent(reason);
			expect(notice.textContent).not.toContain('when that process stops');
		});

		it('shows a database start failure as-is, in the error color, without promising a takeover', () => {
			const reason = formatCueStartFailureReason(
				new Error('no such function: maestro_cue_receipt_reader')
			);
			render(<CueDashboard {...makeProps({ leaseBlockedReason: reason })} />);
			const notice = screen.getByTestId('cue-lease-blocked-notice');
			expect(notice).toHaveTextContent(`${reason}.`);
			expect(notice.textContent).toContain('upgraded by a newer Maestro build');
			expect(notice.textContent).not.toContain('when that process stops');
			expect(notice).toHaveStyle({ color: theme.colors.error });
		});

		it('draws no notice when the engine is not blocked', () => {
			render(<CueDashboard {...makeProps()} />);
			expect(screen.queryByTestId('cue-lease-blocked-notice')).not.toBeInTheDocument();
		});
	});

	describe('Active Runs', () => {
		it('hands the runs and the stop callbacks to the run list', () => {
			const subscriptionPipelineMap = new Map([
				['nightly-digest', { name: 'Nightly Digest', color: '#06b6d4' }],
			]);
			const props = makeProps({ activeRuns: [run('r1')], subscriptionPipelineMap });
			render(<CueDashboard {...props} />);
			expect(activeRunsSpy).toHaveBeenLastCalledWith(
				expect.objectContaining({
					runs: props.activeRuns,
					onStopRun: props.onStopRun,
					onStopAll: props.onStopAll,
					subscriptionPipelineMap,
				})
			);
		});
	});
});

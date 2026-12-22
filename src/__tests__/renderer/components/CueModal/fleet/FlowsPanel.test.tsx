/**
 * Tests for FlowsPanel - every pipeline from its trigger down, on the Cue
 * Dashboard. The panel must never drop a pipeline: folded single-step rows
 * still count, and the rows add up to the header.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { FlowsPanel } from '../../../../../renderer/components/CueModal/fleet/FlowsPanel';
import { LayerStackProvider } from '../../../../../renderer/contexts/LayerStackContext';
import type { CueFleetFlows } from '../../../../../shared/cue/fleet-flows';
import { mockTheme } from '../../../../helpers/mockTheme';
import { FLEET_NOW_MS, makeFlow, makeFlows, makeStep } from './fleetFixture';

/** The fixture plus four single-step schedules, so the schedule group folds. */
function withSingles(): CueFleetFlows {
	const base = makeFlows();
	const singles = ['Morning Brief', 'Standup Notes', 'Backup Check', 'Link Audit'].map((name, i) =>
		makeFlow({
			id: `single-${i}`,
			kind: 'schedule',
			event: 'time.scheduled',
			trigger: `Daily 0${i + 5}:00`,
			steps: [
				makeStep({
					key: `${name}\u0000${name}`,
					subscriptionName: name,
					pipelineName: name,
					label: name,
					agentIds: [i % 2 === 0 ? 'alpha' : 'bravo'],
				}),
			],
		})
	);
	return {
		totalPipelines: base.totalPipelines + singles.length,
		chainPipelines: base.chainPipelines,
		flows: [base.flows[0], ...singles, ...base.flows.slice(1)],
	};
}

function panel(
	flows: CueFleetFlows,
	onOpenPipeline: (name: string) => void,
	historyAvailable?: boolean
) {
	return (
		<LayerStackProvider>
			<FlowsPanel
				theme={mockTheme}
				flows={flows}
				nowMs={FLEET_NOW_MS}
				historyAvailable={historyAvailable}
				onOpenPipeline={onOpenPipeline}
			/>
		</LayerStackProvider>
	);
}

function renderPanel(
	flows: CueFleetFlows = makeFlows(),
	onOpenPipeline = vi.fn(),
	historyAvailable?: boolean
) {
	const { rerender } = render(panel(flows, onOpenPipeline, historyAvailable));
	return {
		onOpenPipeline,
		rerender: (next: CueFleetFlows) => rerender(panel(next, onOpenPipeline, historyAvailable)),
	};
}

const rowPipelines = () =>
	new Set(
		screen
			.getAllByTestId('cue-flow-row')
			.flatMap((row) => (row.getAttribute('data-pipelines') ?? '').split('\n'))
	);

describe('FlowsPanel', () => {
	it('heads the panel with the pipeline and chain counts', () => {
		renderPanel();
		expect(screen.getByTestId('cue-flows-total')).toHaveTextContent('3 pipelines');
		expect(screen.getByTestId('cue-flows-chains')).toHaveTextContent('2 chain');
	});

	it('groups rows by trigger kind and writes each trigger in plain words', () => {
		renderPanel();
		const groups = screen.getAllByTestId('cue-flow-group');
		expect(groups.map((g) => g.getAttribute('data-kind'))).toEqual([
			'schedule',
			'heartbeat',
			'file',
		]);
		expect(groups[0]).toHaveTextContent('On a schedule');
		expect(groups[0]).toHaveTextContent('Daily 02:00');
		expect(groups[0]).toHaveTextContent('next in 11h 40m');
		expect(groups[2]).toHaveTextContent('notes/**/*.md');
		expect(groups[2]).toHaveTextContent('never fired');
	});

	it('draws the steps as an indented tree with status, agents, and where the run stopped', () => {
		renderPanel();
		const row = screen.getAllByTestId('cue-flow-row')[0];
		const steps = within(row).getAllByTestId('cue-flow-step');
		expect(steps.map((s) => s.getAttribute('data-status'))).toEqual(['failed', 'not-reached']);
		expect(steps[0]).toHaveTextContent('failed 3 runs');
		expect(steps[1]).toHaveStyle({ paddingLeft: '18px' });
		expect(steps[1]).toHaveTextContent('step 2');
		expect(steps[1]).toHaveTextContent('"sort the overnight mail"');
		expect(steps[1]).toHaveTextContent('hands off to another agent');
		expect(
			within(steps[1])
				.getAllByTestId('cue-flow-agent-chip')
				.map((c) => c.textContent)
		).toEqual(['Alpha', 'Bravo']);
		expect(row).toHaveTextContent('2 steps');
		expect(row).toHaveTextContent('failed at step 1');
	});

	it('marks a loop, a second source, and a switched-off step', () => {
		const flows = makeFlows();
		flows.flows[0] = makeFlow({
			id: 'loop',
			kind: 'cli',
			event: 'cli.trigger',
			trigger: 'From CLI',
			hasLoop: true,
			steps: [
				makeStep({
					children: [
						makeStep({
							key: 'k2',
							number: 2,
							label: 'polish',
							loopsBackTo: ['nightly-digest'],
							alsoAfter: ['review'],
							fanIn: true,
						}),
						makeStep({ key: 'k3', number: 3, label: 'archive', enabled: false }),
					],
				}),
			],
		});
		renderPanel(flows);
		const row = screen.getAllByTestId('cue-flow-row').find((r) => r.dataset.kind === 'cli')!;
		const steps = within(row).getAllByTestId('cue-flow-step');
		expect(steps[1]).toHaveTextContent('back to nightly-digest');
		expect(steps[1]).toHaveTextContent('also waits for review');
		expect(steps[2]).toHaveTextContent('off');
		expect(steps[2]).toHaveStyle({ opacity: '0.5' });
	});

	it('folds single-step rows into one row, and the rows still add up to the total', () => {
		const flows = withSingles();
		renderPanel(flows);
		expect(screen.getByTestId('cue-flows-total')).toHaveTextContent('7 pipelines');

		const toggle = screen.getByTestId('cue-flow-singles-toggle');
		expect(toggle).toHaveTextContent('+ 4 single-step schedules');
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
		// Drawn rows plus the folded ones account for every pipeline.
		expect(rowPipelines().size + 4).toBe(flows.totalPipelines);

		fireEvent.click(toggle);
		expect(rowPipelines().size).toBe(flows.totalPipelines);
		expect(screen.getByTestId('cue-flow-singles-toggle')).toHaveAttribute('aria-expanded', 'true');
	});

	it('never folds the rows no trigger reaches', () => {
		const flows = makeFlows();
		flows.flows.push(
			...['Stock Watch', 'Price Alert'].map((name, i) =>
				makeFlow({
					id: `orphan-${i}`,
					kind: 'orphan',
					trigger: 'Source switched off',
					triggerDetail: `waits on "${name}-chain-2", which is off`,
					steps: [makeStep({ key: `${name}\u0000x`, pipelineName: name, label: 'step 1' })],
				})
			)
		);
		flows.totalPipelines += 2;
		renderPanel(flows);
		expect(screen.queryByTestId('cue-flow-singles-toggle')).not.toBeInTheDocument();
		expect(
			screen.getAllByTestId('cue-flow-row').filter((r) => r.dataset.kind === 'orphan')
		).toHaveLength(2);
		expect(rowPipelines().size).toBe(flows.totalPipelines);
	});

	it('does not fold a lone single-step row', () => {
		renderPanel();
		expect(screen.queryByTestId('cue-flow-singles-toggle')).not.toBeInTheDocument();
		expect(rowPipelines().size).toBe(3);
	});

	it('filters to chains only and to flows that need attention', () => {
		renderPanel();
		fireEvent.click(screen.getByTestId('cue-flows-filter-chains'));
		expect(screen.getAllByTestId('cue-flow-row')).toHaveLength(1);

		fireEvent.click(screen.getByTestId('cue-flows-filter-attention'));
		const rows = screen.getAllByTestId('cue-flow-row');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toHaveTextContent('Daily 02:00');

		fireEvent.click(screen.getByTestId('cue-flows-filter-all'));
		expect(screen.getAllByTestId('cue-flow-row')).toHaveLength(3);
	});

	it('filters to the flows one agent takes part in', () => {
		renderPanel();
		fireEvent.click(screen.getByTestId('cue-flows-agent'));
		const bravo = screen
			.getAllByTestId('cue-flows-agent-option')
			.find((o) => o.textContent?.includes('Bravo'))!;
		fireEvent.click(bravo);
		const rows = screen.getAllByTestId('cue-flow-row');
		// The digest chain hands off to Bravo; the heartbeat runs on Bravo.
		expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual(['schedule', 'heartbeat']);
	});

	it('drops an agent pick once that agent has no flow left, instead of hiding every row', () => {
		const { rerender } = renderPanel();
		fireEvent.click(screen.getByTestId('cue-flows-agent'));
		fireEvent.click(
			screen.getAllByTestId('cue-flows-agent-option').find((o) => o.textContent?.includes('Bravo'))!
		);
		const without = makeFlows();
		without.flows = without.flows.filter((f) => !f.agentIds.includes('bravo'));
		without.totalPipelines = new Set(without.flows.flatMap((f) => f.pipelineNames)).size;
		expect(without.flows.length).toBeGreaterThan(0);
		rerender(without);
		expect(screen.getAllByTestId('cue-flow-row')).toHaveLength(without.flows.length);
		expect(screen.queryByText('No flow matches this filter.')).not.toBeInTheDocument();
	});

	it('lets a step row wrap, so several agent chips never squeeze the step name away', () => {
		renderPanel();
		for (const step of screen.getAllByTestId('cue-flow-step')) {
			expect(step.className).toContain('flex-wrap');
		}
	});

	it('does not say never ran or never fired when run history could not be read', () => {
		const flows = makeFlows();
		renderPanel(flows, vi.fn(), false);
		const quiet = screen.getAllByTestId('cue-flow-row').find((r) => r.dataset.kind === 'file')!;
		expect(quiet).not.toHaveTextContent(/never (ran|fired)/);
		expect(quiet).toHaveTextContent('run history unavailable');
	});

	it('shows a running step and a stopped one in their own words', () => {
		const flows = makeFlows();
		const [first] = flows.flows[0].steps;
		first.status = 'running';
		first.children[0].status = 'stopped';
		renderPanel(flows);
		const steps = within(screen.getAllByTestId('cue-flow-row')[0]).getAllByTestId('cue-flow-step');
		expect(steps[0]).toHaveTextContent('running');
		expect(steps[1]).toHaveTextContent('stopped before it finished');
	});

	it('says so when no flow matches, and keeps the legend', () => {
		const flows = makeFlows();
		flows.flows.forEach((f) => (f.needsAttention = false));
		renderPanel(flows);
		fireEvent.click(screen.getByTestId('cue-flows-filter-attention'));
		expect(screen.getByText('No flow matches this filter.')).toBeInTheDocument();
		expect(screen.getByTestId('cue-flows-legend')).toHaveTextContent('loops back');
	});

	it('opens the pipeline of the step clicked', () => {
		const { onOpenPipeline } = renderPanel();
		fireEvent.click(screen.getByText('step 2').closest('button')!);
		expect(onOpenPipeline).toHaveBeenCalledWith('Inbox Sweep');
	});

	it('reads no pipelines yet when there are none', () => {
		renderPanel({ flows: [], totalPipelines: 0, chainPipelines: 0 });
		expect(screen.getByText('No pipelines yet.')).toBeInTheDocument();
		expect(screen.getByTestId('cue-flows-legend')).toBeInTheDocument();
	});
});

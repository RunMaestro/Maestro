/**
 * Tests for ChainsPanel - "What triggers what" on the Cue Dashboard.
 *
 * Covers the "N of M pipelines chain" count, the two empty states, a loop
 * labeled as one, paging with Show more, and every click landing on the
 * pipeline it names.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ChainsPanel } from '../../../../../renderer/components/CueModal/fleet/ChainsPanel';
import type { CueFleetChain, CueFleetChains } from '../../../../../shared/cue/fleet-chains';
import type { Theme } from '../../../../../renderer/types';
import { makeChain, makeLoopChain } from './fleetFixture';

const theme = {
	colors: {
		border: '#333333',
		textMain: '#ffffff',
		textDim: '#888888',
		bgActivity: '#111111',
		bgMain: '#222222',
		accent: '#06b6d4',
		error: '#ff0000',
		warning: '#eab308',
		success: '#22c55e',
	},
} as unknown as Theme;

const onOpenPipeline = vi.fn();
const pipelineColors = new Map([
	['Nightly Digest', '#06b6d4'],
	['Inbox Sweep', '#a855f7'],
]);

function renderPanel(chains: Partial<CueFleetChains> = {}) {
	return render(
		<ChainsPanel
			theme={theme}
			chains={{
				chains: [makeChain()],
				chainingPipelines: 2,
				totalPipelines: 3,
				...chains,
			}}
			pipelineColors={pipelineColors}
			onOpenPipeline={onOpenPipeline}
		/>
	);
}

/** `count` independent one-step chains, one per numbered pipeline. */
function manyChains(count: number): CueFleetChain[] {
	return Array.from({ length: count }, (_, i) =>
		makeChain({ id: `chain-${i}`, pipelineNames: [`Nightly Digest ${i + 1}`] })
	);
}

describe('ChainsPanel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('counts how many pipelines chain out of all of them', () => {
		renderPanel();
		expect(screen.getByTestId('cue-fleet-chains')).toHaveTextContent('2 of 3 pipelines chain');
	});

	it('uses the singular when there is one pipeline', () => {
		renderPanel({ chains: [], chainingPipelines: 0, totalPipelines: 1 });
		expect(screen.getByTestId('cue-fleet-chains')).toHaveTextContent('0 of 1 pipeline chain');
	});

	it('says there are no pipelines yet on an empty fleet', () => {
		renderPanel({ chains: [], chainingPipelines: 0, totalPipelines: 0 });
		expect(screen.getByText('No pipelines yet.')).toBeInTheDocument();
		expect(screen.queryByTestId('cue-chain')).not.toBeInTheDocument();
	});

	it('says no pipeline starts another when none chain', () => {
		renderPanel({ chains: [], chainingPipelines: 0, totalPipelines: 2 });
		expect(
			screen.getByText('No pipeline starts another. Each runs on its own trigger.')
		).toBeInTheDocument();
	});

	it('draws each step of a chain, with the fan-out size on a step that runs on several agents', () => {
		renderPanel();
		const nodes = screen.getAllByTestId('cue-chain-node');
		expect(nodes.map((n) => n.textContent)).toEqual(['nightly-digest', 'inbox-sweepx2']);
		expect(nodes[1]).toHaveAttribute('title', 'Inbox Sweep / inbox-sweep\nRuns on Alpha, Bravo');
		expect(nodes[0]).not.toHaveAttribute('data-in-cycle');
		expect(nodes[0].style.borderColor).toBe('rgb(51, 51, 51)');
	});

	it('opens a step on the graph by its pipeline name', () => {
		renderPanel();
		fireEvent.click(screen.getAllByTestId('cue-chain-node')[1]);
		expect(onOpenPipeline).toHaveBeenCalledWith('Inbox Sweep');
	});

	it('opens a pipeline from the chain heading', () => {
		renderPanel();
		const chain = screen.getByTestId('cue-chain');
		fireEvent.click(within(chain).getByRole('button', { name: /Nightly Digest/ }));
		expect(onOpenPipeline).toHaveBeenCalledWith('Nightly Digest');
	});

	it('does not open anything from an agent step, which belongs to no pipeline', () => {
		const chain = makeChain();
		renderPanel({
			chains: [
				{
					...chain,
					nodes: [
						{
							id: 'agent\u0000bravo',
							kind: 'agent',
							label: 'Bravo',
							agentNames: ['Bravo'],
							enabled: true,
							rank: 0,
							inCycle: false,
						},
						chain.nodes[1],
					],
					edges: [],
				},
			],
		});
		const agentNode = screen.getAllByTestId('cue-chain-node')[0];
		expect(agentNode).toHaveAttribute('title', 'Any finished turn in Bravo');
		expect(agentNode).toBeDisabled();
		fireEvent.click(agentNode);
		expect(onOpenPipeline).not.toHaveBeenCalled();
	});

	it('labels a loop and marks its steps', () => {
		renderPanel({ chains: [makeLoopChain()], chainingPipelines: 1, totalPipelines: 3 });
		const chain = screen.getByTestId('cue-chain');
		expect(chain).toHaveAttribute('data-has-cycle', 'true');
		expect(within(chain).getByText('loop: feeds itself')).toBeInTheDocument();
		for (const node of within(chain).getAllByTestId('cue-chain-node')) {
			expect(node).toHaveAttribute('data-in-cycle', 'true');
			expect(node.style.borderColor).toBe('rgb(255, 0, 0)');
		}
	});

	it('does not label a chain without a loop', () => {
		renderPanel();
		expect(screen.getByTestId('cue-chain')).not.toHaveAttribute('data-has-cycle');
		expect(screen.queryByText('loop: feeds itself')).not.toBeInTheDocument();
	});

	it('pages long lists six chains at a time and folds back', () => {
		renderPanel({ chains: manyChains(14), chainingPipelines: 14, totalPipelines: 14 });
		expect(screen.getAllByTestId('cue-chain')).toHaveLength(6);

		const more = screen.getByTestId('cue-chains-show-more');
		expect(more).toHaveTextContent('Show 6 more (8 hidden)');
		fireEvent.click(more);
		expect(screen.getAllByTestId('cue-chain')).toHaveLength(12);
		expect(more).toHaveTextContent('Show 2 more (2 hidden)');

		fireEvent.click(more);
		expect(screen.getAllByTestId('cue-chain')).toHaveLength(14);
		expect(more).toHaveTextContent('Show fewer');

		fireEvent.click(more);
		expect(screen.getAllByTestId('cue-chain')).toHaveLength(6);
	});

	it('offers no paging when every chain fits on one page', () => {
		renderPanel({ chains: manyChains(6), chainingPipelines: 6, totalPipelines: 6 });
		expect(screen.getAllByTestId('cue-chain')).toHaveLength(6);
		expect(screen.queryByTestId('cue-chains-show-more')).not.toBeInTheDocument();
	});
});

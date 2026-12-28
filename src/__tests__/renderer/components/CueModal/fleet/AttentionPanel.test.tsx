/**
 * Tests for AttentionPanel - "Needs attention" on the Cue Dashboard.
 *
 * One row per kind of problem with its count; a row expands to its items; an
 * item opens its pipeline on the graph, except an agent that does not own its
 * cue.yaml, which opens that agent on Pipeline List. No groups is the all-good
 * state.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { AttentionPanel } from '../../../../../renderer/components/CueModal/fleet/AttentionPanel';
import type { CueAttentionGroup } from '../../../../../shared/cue/fleet-attention';
import type { Theme } from '../../../../../renderer/types';
import { FLEET_NOW_MS, makeAttention } from './fleetFixture';

const theme = {
	colors: {
		border: '#333',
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
const onOpenAgent = vi.fn();

function renderPanel(groups: CueAttentionGroup[] = makeAttention()) {
	return render(
		<AttentionPanel
			theme={theme}
			groups={groups}
			onOpenPipeline={onOpenPipeline}
			onOpenAgent={onOpenAgent}
		/>
	);
}

function expandRow(kind: string) {
	const row = screen.getByTestId(`cue-attention-${kind}`);
	fireEvent.click(within(row).getByRole('button', { expanded: false }));
	return row;
}

describe('AttentionPanel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(FLEET_NOW_MS);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('shows the all-good state when nothing needs attention', () => {
		renderPanel([]);
		expect(screen.getByTestId('cue-fleet-all-good')).toHaveTextContent(
			'All good. Nothing failing, late, unowned or switched off.'
		);
		expect(screen.queryByTestId(/^cue-attention-/)).not.toBeInTheDocument();
	});

	it('draws one row per kind it is given, in order, with its count and label', () => {
		renderPanel();
		const rows = screen.getAllByTestId(/^cue-attention-/).map((el) => el.dataset.testid);
		expect(rows).toEqual(['cue-attention-failing', 'cue-attention-not-owner']);
		expect(screen.getByTestId('cue-attention-failing')).toHaveTextContent('1failing');
		expect(screen.getByTestId('cue-attention-not-owner')).toHaveTextContent(
			'1shared cue.yaml, not the owner'
		);
		// Kinds with nothing in them never reach the panel, so they draw no row.
		expect(screen.queryByTestId('cue-attention-overdue')).not.toBeInTheDocument();
		expect(screen.queryByTestId('cue-attention-switched-off')).not.toBeInTheDocument();
		expect(screen.queryByTestId('cue-fleet-all-good')).not.toBeInTheDocument();
	});

	it('colors each count by severity', () => {
		renderPanel([
			...makeAttention(),
			{
				kind: 'switched-off',
				label: 'switched off',
				severity: 'muted',
				items: [
					{
						key: 'alpha\u0000inbox-sweep',
						sessionId: 'alpha',
						sessionName: 'Alpha',
						subscriptionName: 'inbox-sweep',
						pipelineName: 'Inbox Sweep',
						detail: 'enabled: false in cue.yaml',
					},
				],
			},
		]);
		const count = (kind: string) =>
			within(screen.getByTestId(`cue-attention-${kind}`)).getByText('1');
		expect(count('failing')).toHaveStyle({ color: theme.colors.error });
		expect(count('not-owner')).toHaveStyle({ color: theme.colors.warning });
		expect(count('switched-off')).toHaveStyle({ color: theme.colors.textDim });
	});

	it('keeps items folded until a row is expanded, and folds them again', () => {
		renderPanel();
		expect(screen.queryByText('3 failed runs in a row · last run 2h ago')).not.toBeInTheDocument();

		const row = expandRow('failing');
		expect(within(row).getByRole('button', { expanded: true })).toBeInTheDocument();
		expect(within(row).getByText('Nightly Digest / nightly-digest')).toBeInTheDocument();
		expect(within(row).getByText('on Alpha')).toBeInTheDocument();
		expect(within(row).getByText('3 failed runs in a row · last run 2h ago')).toBeInTheDocument();
		// Expanding one row leaves the others folded.
		expect(screen.queryByText('Alpha owns this cue.yaml')).not.toBeInTheDocument();

		fireEvent.click(within(row).getByRole('button', { expanded: true }));
		expect(screen.queryByText('Nightly Digest / nightly-digest')).not.toBeInTheDocument();
	});

	it('opens the pipeline of a subscription item on the graph', () => {
		renderPanel();
		const row = expandRow('failing');
		const item = within(row).getByTitle('Open on the Pipeline Graph tab');
		fireEvent.click(item);
		expect(onOpenPipeline).toHaveBeenCalledWith('Nightly Digest');
		expect(onOpenAgent).not.toHaveBeenCalled();
	});

	it('opens a not-owner agent on Pipeline List instead of a pipeline', () => {
		renderPanel();
		const row = expandRow('not-owner');
		const item = within(row).getByTitle('Show this agent in Pipeline List');
		expect(item).toHaveTextContent('Bravo');
		expect(item).toHaveTextContent('Alpha owns this cue.yaml');
		fireEvent.click(item);
		expect(onOpenAgent).toHaveBeenCalledWith('bravo');
		expect(onOpenPipeline).not.toHaveBeenCalled();
	});

	it('disables an item that names no pipeline it could open', () => {
		renderPanel([
			{
				kind: 'never-fired',
				label: 'enabled, never fired',
				severity: 'warning',
				items: [
					{
						key: 'alpha\u0000loose-sub',
						sessionId: 'alpha',
						sessionName: 'Alpha',
						subscriptionName: 'loose-sub',
						detail: 'no run in the last 14 days',
					},
				],
			},
		]);
		const row = expandRow('never-fired');
		const item = within(row).getByText('loose-sub').closest('button')!;
		expect(item).toBeDisabled();
		fireEvent.click(item);
		expect(onOpenPipeline).not.toHaveBeenCalled();
	});

	it('shows when an overdue item was due', () => {
		renderPanel([
			{
				kind: 'overdue',
				label: 'overdue: missed its own schedule',
				severity: 'warning',
				items: [
					{
						key: 'bravo\u0000inbox-sweep',
						sessionId: 'bravo',
						sessionName: 'Bravo',
						subscriptionName: 'inbox-sweep',
						pipelineName: 'Inbox Sweep',
						detail: 'missed 09:00',
						dueAtMs: FLEET_NOW_MS - 30 * 60_000,
						lastRunMs: FLEET_NOW_MS - 26 * 3_600_000,
					},
				],
			},
		]);
		const row = expandRow('overdue');
		expect(
			within(row).getByText('missed 09:00 · due 30m ago, last run 1d ago')
		).toBeInTheDocument();
	});
});

/**
 * Tests for FleetStatStrip - the one line of fleet numbers on the Cue Dashboard.
 *
 * The contract: counts read as plain words ("1 pipeline", "3 agents"), runs are
 * a 24-hour figure (never a lifetime total), and figures the fleet summary has
 * not delivered yet are left out rather than shown as zero.
 */

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FleetStatStrip } from '../../../../../renderer/components/CueModal/fleet/FleetStatStrip';
import type { Theme } from '../../../../../renderer/types';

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

function renderStrip(overrides: Partial<React.ComponentProps<typeof FleetStatStrip>> = {}) {
	return render(
		<FleetStatStrip
			theme={theme}
			pipelineCount={3}
			agentCount={2}
			runs24h={24}
			heartbeatRuns24h={18}
			running={0}
			queued={0}
			failing={1}
			{...overrides}
		/>
	);
}

describe('FleetStatStrip', () => {
	it('shows every fleet figure with plural nouns', () => {
		renderStrip({ running: 2, queued: 5 });
		const strip = screen.getByTestId('cue-fleet-strip');
		expect(strip).toHaveTextContent('3 pipelines');
		expect(strip).toHaveTextContent('2 agents');
		expect(strip).toHaveTextContent('24 runs, last 24h');
		expect(strip).toHaveTextContent('2 running now');
		expect(strip).toHaveTextContent('5 queued');
		expect(strip).toHaveTextContent('1 failing');
	});

	it('shows what waits on battery and opens the list, and shows nothing for none', () => {
		const onOpenBattery = vi.fn();
		const { rerender } = renderStrip({ waitingOnBattery: 12, onOpenBattery });
		fireEvent.click(screen.getByRole('button', { name: '12 waiting: on battery' }));
		expect(onOpenBattery).toHaveBeenCalledTimes(1);
		rerender(
			<FleetStatStrip
				theme={theme}
				pipelineCount={3}
				agentCount={2}
				runs24h={24}
				heartbeatRuns24h={18}
				running={0}
				queued={0}
				failing={1}
				waitingOnBattery={0}
			/>
		);
		expect(screen.queryByTestId('cue-fleet-strip-battery')).toBeNull();
	});

	it('uses the singular for a count of one', () => {
		renderStrip({ pipelineCount: 1, agentCount: 1, runs24h: 1, heartbeatRuns24h: 0 });
		expect(screen.getByText('1 pipeline')).toBeInTheDocument();
		expect(screen.getByText('1 agent')).toBeInTheDocument();
		expect(screen.getByText('1 run, last 24h')).toBeInTheDocument();
	});

	it('reads a large run count as a rough magnitude', () => {
		renderStrip({ runs24h: 16_200, heartbeatRuns24h: 16_000 });
		expect(screen.getByText('16.2k runs, last 24h')).toBeInTheDocument();
	});

	it('splits the run count into heartbeats and other runs in its tooltip', () => {
		renderStrip();
		expect(screen.getByText('24 runs, last 24h')).toHaveAttribute(
			'title',
			'18 heartbeat runs, 6 other runs. Counted over the last 24 local hours.'
		);
	});

	it('leaves out the figures the fleet summary has not delivered yet', () => {
		renderStrip({ agentCount: null, runs24h: null, heartbeatRuns24h: null, failing: null });
		const strip = screen.getByTestId('cue-fleet-strip');
		expect(strip).toHaveTextContent('3 pipelines');
		expect(strip).not.toHaveTextContent(/agent/);
		expect(strip).not.toHaveTextContent(/last 24h/);
		expect(strip).not.toHaveTextContent(/failing/);
		// Running and queued come from the live engine state, not the summary.
		expect(strip).toHaveTextContent('0 running now');
		expect(strip).toHaveTextContent('0 queued');
	});

	it('says run history is unavailable where the run count would be', () => {
		renderStrip({ runs24h: null, heartbeatRuns24h: null, historyUnavailable: true });
		const strip = screen.getByTestId('cue-fleet-strip');
		expect(screen.getByTestId('cue-fleet-strip-history-unavailable')).toHaveTextContent(
			'run history unavailable'
		);
		expect(strip).not.toHaveTextContent(/runs, last 24h/);
	});

	it('marks running work with the accent and a dot, and dims an idle fleet', () => {
		const { rerender } = renderStrip({ running: 2 });
		expect(screen.getByText(/2 running now/)).toHaveTextContent('● 2 running now');
		expect(screen.getByText(/2 running now/)).toHaveStyle({ color: theme.colors.accent });

		rerender(
			<FleetStatStrip
				theme={theme}
				pipelineCount={3}
				agentCount={2}
				runs24h={24}
				heartbeatRuns24h={18}
				running={0}
				queued={0}
				failing={0}
			/>
		);
		expect(screen.getByText('0 running now')).toHaveStyle({ color: theme.colors.textDim });
		expect(screen.getByText('0 failing')).toHaveStyle({ color: theme.colors.textDim });
	});

	it('paints a failing count in the error color', () => {
		renderStrip({ failing: 2 });
		expect(screen.getByText('2 failing')).toHaveStyle({ color: theme.colors.error });
	});

	it('names failures under the alert threshold beside failing, and only when there are some', () => {
		renderStrip({ failing: 0, lastRunFailed: 2 });
		expect(screen.getByTestId('cue-fleet-strip-last-run-failed')).toHaveTextContent(
			'2 failed last run'
		);
		expect(screen.getByTestId('cue-fleet-strip-last-run-failed')).toHaveStyle({
			color: theme.colors.warning,
		});
		expect(screen.getByText('0 failing')).toBeInTheDocument();
	});

	it('leaves the last-run-failed figure out when nothing failed', () => {
		renderStrip({ failing: 0 });
		expect(screen.queryByTestId('cue-fleet-strip-last-run-failed')).not.toBeInTheDocument();
	});
});

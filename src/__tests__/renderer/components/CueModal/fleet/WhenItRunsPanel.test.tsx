/**
 * Tests for WhenItRunsPanel - "When it runs" on the Cue Dashboard.
 *
 * 24 bars of real runs and 8 bars of projected fires; Runs or Runtime;
 * heartbeats hidden by default. Clicking a past bar asks the database what ran
 * in that hour, clicking a future bar lists the fires the summary projected
 * for it, and a listed row opens its pipeline.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react';
import { WhenItRunsPanel } from '../../../../../renderer/components/CueModal/fleet/WhenItRunsPanel';
import {
	HOUR_MS,
	type CueFleetRunGroup,
	type CueFleetSummary,
} from '../../../../../shared/cue/fleet-summary';
import { formatDurationCompact } from '../../../../../shared/duration';
import type { Theme } from '../../../../../renderer/types';
import {
	FLEET_NOW_MS,
	makeEmptyFleet,
	makeFleet,
	pastHourStart,
	upcomingHourStart,
} from './fleetFixture';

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

const onOpenPipeline = vi.fn();
const pipelineColors = new Map([
	['Nightly Digest', '#06b6d4'],
	['Inbox Sweep', '#a855f7'],
]);

function getFleetHourRuns() {
	return window.maestro.cue.getFleetHourRuns as unknown as ReturnType<typeof vi.fn>;
}

function renderPanel(summary: CueFleetSummary = makeFleet()) {
	return render(
		<WhenItRunsPanel
			theme={theme}
			summary={summary}
			pipelineColors={pipelineColors}
			onOpenPipeline={onOpenPipeline}
		/>
	);
}

function runGroup(overrides: Partial<CueFleetRunGroup> = {}): CueFleetRunGroup {
	return {
		sessionId: 'alpha',
		sessionName: 'Alpha',
		subscriptionName: 'nightly-digest',
		pipelineName: 'Nightly Digest',
		eventType: 'time.scheduled',
		heartbeat: false,
		outputPhase: false,
		lastAtMs: pastHourStart(9) + 40 * 60_000,
		runs: 4,
		runtimeMs: 240_000,
		failed: 1,
		...overrides,
	};
}

const bar = (kind: 'past' | 'future', hour: number) =>
	screen.getByTestId(`cue-fleet-bar-${kind}-${hour}`);

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe('WhenItRunsPanel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getFleetHourRuns().mockResolvedValue([]);
	});

	it('draws 24 bars of runs and 8 bars of projected fires', () => {
		renderPanel();
		expect(screen.getAllByTestId(/^cue-fleet-bar-past-/)).toHaveLength(24);
		expect(screen.getAllByTestId(/^cue-fleet-bar-future-/)).toHaveLength(8);
		expect(screen.getByText('next 8h, from schedules')).toBeInTheDocument();
		// The current, partial hour is the last past bar and is always labeled.
		expect(bar('past', 14)).toHaveTextContent('14');
	});

	it('says nothing is scheduled while Cue is off', () => {
		renderPanel(makeFleet({ engineEnabled: false }));
		expect(screen.getByText('Cue is off: nothing is scheduled')).toBeInTheDocument();
		expect(screen.queryByText('next 8h, from schedules')).not.toBeInTheDocument();
	});

	it('says nothing is scheduled when Cue is on but no time trigger fires in the next 8h', () => {
		renderPanel(makeFleet({ upcomingFires: [] }));
		// Truncated with its full text in the title, so it never covers the hour labels.
		const caption = screen.getByText('next 8h: nothing scheduled');
		expect(caption).toHaveClass('truncate');
		expect(caption).toHaveAttribute('title', 'next 8h: nothing scheduled');
		expect(screen.queryByText('next 8h, from schedules')).not.toBeInTheDocument();
	});

	describe('heartbeats', () => {
		it('hides heartbeats by default', () => {
			renderPanel();
			expect(screen.getByTestId('cue-fleet-hide-heartbeats')).toBeChecked();
			expect(bar('past', 9)).toHaveAttribute('aria-label', 'Ran 09:00-10:00: 4');
			expect(bar('past', 11)).toHaveAttribute('aria-label', 'Ran 11:00-12:00: 0');
			expect(bar('future', 16)).toHaveAttribute('aria-label', 'Due 16:00-17:00: 1');
		});

		it('adds heartbeat runs and fires back when unchecked', () => {
			renderPanel();
			fireEvent.click(screen.getByTestId('cue-fleet-hide-heartbeats'));
			expect(screen.getByTestId('cue-fleet-hide-heartbeats')).not.toBeChecked();
			expect(bar('past', 9)).toHaveAttribute('aria-label', 'Ran 09:00-10:00: 16');
			expect(bar('past', 11)).toHaveAttribute('aria-label', 'Ran 11:00-12:00: 6');
			expect(bar('future', 16)).toHaveAttribute('aria-label', 'Due 16:00-17:00: 5');
		});

		it('names the heartbeat share of the day in the checkbox tooltip', () => {
			renderPanel();
			expect(screen.getByText('Hide heartbeats')).toHaveAttribute(
				'title',
				'time.heartbeat runs: 18 in the last 24h'
			);
		});
	});

	it('switches the bars to runtime', () => {
		renderPanel();
		fireEvent.click(screen.getByTestId('cue-fleet-metric-runtime'));
		expect(screen.getByTestId('cue-fleet-metric-runtime')).toHaveAttribute('aria-checked', 'true');
		expect(bar('past', 9)).toHaveAttribute(
			'aria-label',
			`Ran 09:00-10:00: ${formatDurationCompact(240_000)}`
		);
		expect(bar('future', 16)).toHaveAttribute(
			'aria-label',
			`Due 16:00-17:00: ${formatDurationCompact(60_000)}`
		);

		fireEvent.click(screen.getByTestId('cue-fleet-metric-runs'));
		expect(bar('past', 9)).toHaveAttribute('aria-label', 'Ran 09:00-10:00: 4');
	});

	describe('a past hour', () => {
		it('asks the database what ran in that hour and lists it', async () => {
			getFleetHourRuns().mockResolvedValue([
				runGroup(),
				runGroup({
					sessionId: 'bravo',
					sessionName: 'Bravo',
					subscriptionName: 'inbox-sweep',
					pipelineName: 'Inbox Sweep',
					runs: 2,
					failed: 0,
					runtimeMs: 0,
				}),
			]);
			renderPanel();
			fireEvent.click(bar('past', 9));

			expect(bar('past', 9)).toHaveAttribute('aria-pressed', 'true');
			expect(getFleetHourRuns()).toHaveBeenCalledWith({
				startMs: pastHourStart(9),
				endMs: pastHourStart(9) + HOUR_MS,
				includeHeartbeats: false,
			});

			const detail = screen.getByTestId('cue-fleet-hour-detail');
			expect(within(detail).getByText('Ran 09:00-10:00')).toBeInTheDocument();
			expect(within(detail).getByText('Loading...')).toBeInTheDocument();

			await waitFor(() =>
				expect(within(detail).getByText('Nightly Digest / nightly-digest')).toBeInTheDocument()
			);
			const rows = within(detail).getAllByRole('listitem');
			expect(rows).toHaveLength(2);
			expect(rows[0]).toHaveTextContent('on Alpha');
			expect(rows[0]).toHaveTextContent('1 failed');
			expect(rows[0]).toHaveTextContent('4x');
			expect(rows[0]).toHaveTextContent(formatDurationCompact(240_000));
			expect(rows[1]).toHaveTextContent('Inbox Sweep / inbox-sweep');
			expect(rows[1]).not.toHaveTextContent('failed');
			// No recorded runtime reads as a dash, not "0s".
			expect(rows[1]).toHaveTextContent('2x-');
		});

		it('opens a listed run on the graph by its pipeline name', async () => {
			getFleetHourRuns().mockResolvedValue([runGroup()]);
			renderPanel();
			fireEvent.click(bar('past', 9));
			const row = await screen.findByText('Nightly Digest / nightly-digest');
			fireEvent.click(row.closest('button')!);
			expect(onOpenPipeline).toHaveBeenCalledWith('Nightly Digest');
		});

		it('cannot open a run whose subscription left every cue.yaml', async () => {
			getFleetHourRuns().mockResolvedValue([
				runGroup({ pipelineName: '', subscriptionName: 'retired-sweep' }),
			]);
			renderPanel();
			fireEvent.click(bar('past', 9));
			const row = (await screen.findByText('retired-sweep')).closest('button')!;
			expect(row).toBeDisabled();
			fireEvent.click(row);
			expect(onOpenPipeline).not.toHaveBeenCalled();
		});

		it('says only heartbeats ran when they are hidden and nothing else did', async () => {
			renderPanel();
			fireEvent.click(bar('past', 11));
			expect(
				await screen.findByText('Nothing but heartbeats ran in this hour.')
			).toBeInTheDocument();
		});

		it('judges heartbeats by the selected hour, not by the whole day', async () => {
			// The day had heartbeats (09:00, 11:00), but 10:00 had none.
			renderPanel();
			fireEvent.click(bar('past', 10));
			expect(await screen.findByText('Nothing ran in this hour.')).toBeInTheDocument();
		});

		it('says nothing ran when the fleet ran no heartbeats either', async () => {
			renderPanel(makeEmptyFleet());
			fireEvent.click(bar('past', 11));
			expect(await screen.findByText('Nothing ran in this hour.')).toBeInTheDocument();
		});

		it('asks again with heartbeats when they are shown', async () => {
			renderPanel();
			fireEvent.click(bar('past', 9));
			await waitFor(() => expect(getFleetHourRuns()).toHaveBeenCalledTimes(1));

			fireEvent.click(screen.getByTestId('cue-fleet-hide-heartbeats'));
			await waitFor(() => expect(getFleetHourRuns()).toHaveBeenCalledTimes(2));
			expect(getFleetHourRuns()).toHaveBeenLastCalledWith({
				startMs: pastHourStart(9),
				endMs: pastHourStart(9) + HOUR_MS,
				includeHeartbeats: true,
			});
		});

		it('never shows a slow answer for an hour the user already left', async () => {
			const slow = deferred<CueFleetRunGroup[]>();
			getFleetHourRuns()
				.mockReturnValueOnce(slow.promise)
				.mockResolvedValueOnce([runGroup({ subscriptionName: 'inbox-sweep', runs: 2 })]);
			renderPanel();

			fireEvent.click(bar('past', 9));
			fireEvent.click(bar('past', 13));
			const detail = screen.getByTestId('cue-fleet-hour-detail');
			await waitFor(() =>
				expect(within(detail).getByText('Nightly Digest / inbox-sweep')).toBeInTheDocument()
			);

			await act(async () => {
				slow.resolve([runGroup()]);
				await slow.promise;
			});
			expect(within(detail).getByText('Ran 13:00-14:00')).toBeInTheDocument();
			expect(within(detail).queryByText('Nightly Digest / nightly-digest')).not.toBeInTheDocument();
		});

		it('refetches the current hour on each summary refresh, keeping the old rows until the new ones land', async () => {
			getFleetHourRuns().mockResolvedValueOnce([runGroup({ subscriptionName: 'first-run' })]);
			const { rerender } = renderPanel();
			fireEvent.click(bar('past', 14));
			const detail = screen.getByTestId('cue-fleet-hour-detail');
			await within(detail).findByText('Nightly Digest / first-run');

			const next = deferred<CueFleetRunGroup[]>();
			getFleetHourRuns().mockReturnValueOnce(next.promise);
			const panel = (summary: CueFleetSummary) => (
				<WhenItRunsPanel
					theme={theme}
					summary={summary}
					pipelineColors={pipelineColors}
					onOpenPipeline={onOpenPipeline}
				/>
			);
			rerender(panel(makeFleet({ generatedAtMs: FLEET_NOW_MS + 30_000 })));
			await waitFor(() => expect(getFleetHourRuns()).toHaveBeenCalledTimes(2));
			expect(within(detail).getByText('Nightly Digest / first-run')).toBeInTheDocument();

			await act(async () => {
				next.resolve([runGroup({ subscriptionName: 'second-run' })]);
				await next.promise;
			});
			expect(within(detail).getByText('Nightly Digest / second-run')).toBeInTheDocument();
		});

		it('refetches a closed hour when the summary refreshes: a run in it can finish later', async () => {
			const { rerender } = renderPanel();
			fireEvent.click(bar('past', 9));
			await waitFor(() => expect(getFleetHourRuns()).toHaveBeenCalledTimes(1));
			rerender(
				<WhenItRunsPanel
					theme={theme}
					summary={makeFleet({ generatedAtMs: FLEET_NOW_MS + 30_000 })}
					pipelineColors={pipelineColors}
					onOpenPipeline={onOpenPipeline}
				/>
			);
			await waitFor(() => expect(getFleetHourRuns()).toHaveBeenCalledTimes(2));
		});

		it('counts the fires still to come in the current hour', async () => {
			const fleet = makeFleet();
			fleet.hours[23].work = { runs: 1, runtimeMs: 30_000, failed: 0 };
			fleet.upcoming[0].work = { fires: 2, estRuntimeMs: 60_000 };
			renderPanel(fleet);
			fireEvent.click(bar('past', 14));
			expect(screen.getByTestId('cue-fleet-hour-detail')).toHaveTextContent(
				'Ran 14:00-15:003 incl. still to come'
			);
			await waitFor(() => expect(getFleetHourRuns()).toHaveBeenCalled());
		});

		it('lists the fires still due in the current hour after what already ran', async () => {
			getFleetHourRuns().mockResolvedValue([
				runGroup({ subscriptionName: 'morning-sweep', pipelineName: 'Inbox Sweep', runs: 1 }),
			]);
			const fleet = makeFleet({
				upcomingFires: [
					{
						hourStartMs: upcomingHourStart(0),
						firstAtMs: upcomingHourStart(0) + 45 * 60_000,
						fires: 1,
						estRuntimeMs: 90_000,
						heartbeat: false,
						subscriptionName: 'nightly-digest',
						pipelineName: 'Nightly Digest',
						sessionId: 'alpha',
						sessionName: 'Alpha',
					},
				],
			});
			renderPanel(fleet);
			fireEvent.click(bar('past', 14));
			const detail = screen.getByTestId('cue-fleet-hour-detail');
			await waitFor(() =>
				expect(within(detail).getByText('Inbox Sweep / morning-sweep')).toBeInTheDocument()
			);
			const items = within(detail).getAllByRole('listitem');
			expect(items).toHaveLength(2);
			expect(items[0]).toHaveTextContent('1x');
			expect(items[1]).toHaveTextContent('Nightly Digest / nightly-digest');
			expect(items[1]).toHaveTextContent('due 1x');
			expect(items[1]).toHaveTextContent(`~${formatDurationCompact(90_000)}`);
		});

		it('says the hour could not be loaded when the query fails, not that nothing ran', async () => {
			getFleetHourRuns().mockRejectedValue(new Error('database is locked'));
			renderPanel();
			fireEvent.click(bar('past', 9));
			expect(await screen.findByTestId('cue-fleet-hour-error')).toHaveTextContent(
				'Could not load this hour: database is locked'
			);
			expect(screen.queryByText('Nothing ran in this hour.')).not.toBeInTheDocument();
		});
	});

	describe('a future hour', () => {
		it('lists the projected fires for that hour without asking the database', () => {
			renderPanel();
			fireEvent.click(bar('future', 16));

			expect(getFleetHourRuns()).not.toHaveBeenCalled();
			const detail = screen.getByTestId('cue-fleet-hour-detail');
			expect(detail).toHaveTextContent('Due 16:00-17:00');
			expect(detail).toHaveTextContent('1 fires');
			const rows = within(detail).getAllByRole('listitem');
			// The heartbeat fire is hidden with the heartbeats.
			expect(rows).toHaveLength(1);
			expect(rows[0]).toHaveTextContent('Nightly Digest / nightly-digest');
			expect(rows[0]).toHaveTextContent('on Alpha');
			expect(rows[0]).toHaveTextContent('1x');
			expect(rows[0]).toHaveTextContent(`~${formatDurationCompact(60_000)}`);

			fireEvent.click(rows[0].querySelector('button')!);
			expect(onOpenPipeline).toHaveBeenCalledWith('Nightly Digest');
		});

		it('includes the heartbeat fires once heartbeats are shown', () => {
			renderPanel();
			fireEvent.click(bar('future', 16));
			fireEvent.click(screen.getByTestId('cue-fleet-hide-heartbeats'));

			const rows = within(screen.getByTestId('cue-fleet-hour-detail')).getAllByRole('listitem');
			expect(rows).toHaveLength(2);
			expect(rows[1]).toHaveTextContent('Inbox Sweep / inbox-pulse');
			expect(rows[1]).toHaveTextContent('on Bravo');
			expect(rows[1]).toHaveTextContent('4x');
		});

		it('says only heartbeats are due in a future hour that has nothing else', () => {
			const fleet = makeFleet();
			// Slot 4 is 18:00.
			fleet.upcoming[4].heartbeat = { fires: 2, estRuntimeMs: 1_000 };
			renderPanel(fleet);
			fireEvent.click(bar('future', 18));
			expect(screen.getByText('Only heartbeats are due in this hour.')).toBeInTheDocument();
		});

		it('says nothing is on a schedule for an empty hour', () => {
			renderPanel();
			fireEvent.click(bar('future', 18));
			expect(screen.getByText('Nothing on a schedule in this hour.')).toBeInTheDocument();
		});

		it('only lists fires bucketed into that hour', () => {
			const fleet = makeFleet();
			fleet.upcomingFires.push({
				...fleet.upcomingFires[0],
				hourStartMs: upcomingHourStart(3),
				firstAtMs: upcomingHourStart(3) + 60_000,
				subscriptionName: 'inbox-sweep',
				pipelineName: 'Inbox Sweep',
			});
			renderPanel(fleet);
			fireEvent.click(bar('future', 17));
			const rows = within(screen.getByTestId('cue-fleet-hour-detail')).getAllByRole('listitem');
			expect(rows).toHaveLength(1);
			expect(rows[0]).toHaveTextContent('Inbox Sweep / inbox-sweep');
		});
	});

	it('keeps the hour detail outside the chart card, so opening it cannot shrink the bars', () => {
		renderPanel();
		fireEvent.click(bar('future', 16));
		expect(screen.getByTestId('cue-fleet-when')).not.toContainElement(
			screen.getByTestId('cue-fleet-hour-detail')
		);
	});

	describe('bar heights', () => {
		/** Inline heights inside a bar, outermost first. */
		const heights = (el: HTMLElement) =>
			Array.from(el.querySelectorAll<HTMLElement>('[style*="height"]'))
				.map((part) => part.style.height)
				.filter((height) => height.endsWith('%'));

		it('draws each bar as a share of the busiest hour, and failures as a share of the bar', () => {
			renderPanel();
			// 4 runs is the busiest hour, one of them failed.
			expect(heights(bar('past', 9))).toEqual(['100%', '25%']);
			expect(heights(bar('past', 13))).toEqual(['50%']);
			expect(heights(bar('future', 16))).toEqual(['25%']);
			expect(heights(bar('past', 10))).toEqual([]);
		});

		it('stacks the fires still due in the current hour on top of what ran', () => {
			const fleet = makeFleet();
			fleet.hours[23].work = { runs: 2, runtimeMs: 30_000, failed: 0 };
			fleet.upcoming[0].work = { fires: 1, estRuntimeMs: 60_000 };
			renderPanel(fleet);
			expect(heights(bar('past', 14))).toEqual(['25%', '50%']);
		});

		it('keeps one run visible beside thousands', () => {
			const fleet = makeFleet();
			fleet.hours[0].work = { runs: 10_000, runtimeMs: 0, failed: 0 };
			renderPanel(fleet);
			const solid = bar('past', 13).querySelector<HTMLElement>('[style*="min-height"]');
			expect(solid?.style.minHeight).toBe('2px');
		});
	});

	it('closes the hour detail from its close button or a second click on the bar', () => {
		renderPanel();
		fireEvent.click(bar('future', 16));
		fireEvent.click(screen.getByRole('button', { name: 'Close hour detail' }));
		expect(screen.queryByTestId('cue-fleet-hour-detail')).not.toBeInTheDocument();

		fireEvent.click(bar('future', 16));
		expect(screen.getByTestId('cue-fleet-hour-detail')).toBeInTheDocument();
		fireEvent.click(bar('future', 16));
		expect(screen.queryByTestId('cue-fleet-hour-detail')).not.toBeInTheDocument();
		expect(bar('future', 16)).toHaveAttribute('aria-pressed', 'false');
	});

	it('shows a tooltip with the hour, its runs and failures on hover', () => {
		renderPanel();
		fireEvent.mouseMove(bar('past', 9), { clientX: 200, clientY: 300 });
		const tooltip = screen.getByTestId('cue-fleet-tooltip');
		expect(tooltip).toHaveTextContent('09:00-10:00');
		expect(tooltip).toHaveTextContent('4 runs · 1 failed');

		fireEvent.mouseLeave(bar('past', 9));
		expect(screen.queryByTestId('cue-fleet-tooltip')).not.toBeInTheDocument();
	});

	describe('history unavailable', () => {
		it('says so above the chart instead of drawing empty past bars as zero', () => {
			renderPanel(makeEmptyFleet({ historyAvailable: false }));
			expect(screen.getByTestId('cue-fleet-history-unavailable')).toHaveTextContent(
				'Run history is unavailable'
			);
		});

		it('says what ran in a past hour is unknown, without asking the database', async () => {
			renderPanel(makeEmptyFleet({ historyAvailable: false }));
			fireEvent.click(bar('past', 11));
			expect(
				screen.getByText('Run history is unavailable, so what ran in this hour is unknown.')
			).toBeInTheDocument();
			expect(screen.queryByText('Nothing ran in this hour.')).not.toBeInTheDocument();
			await act(async () => {});
			expect(getFleetHourRuns()).not.toHaveBeenCalled();
		});

		it('reads a past bar as unknown, never 0, in its label, heading and tooltip', () => {
			renderPanel(makeEmptyFleet({ historyAvailable: false }));
			const past = bar('past', 11);
			expect(past).toHaveAccessibleName(/unknown, run history unavailable/);
			expect(past.getAttribute('aria-label')).not.toMatch(/: 0$/);

			fireEvent.click(past);
			const heading = within(screen.getByTestId('cue-fleet-hour-detail')).getByText(/^unknown/);
			expect(heading).toBeInTheDocument();

			fireEvent.mouseMove(past, { clientX: 10, clientY: 10 });
			expect(screen.getByTestId('cue-fleet-tooltip')).toHaveTextContent('Run history unavailable');
			expect(screen.getByTestId('cue-fleet-tooltip')).not.toHaveTextContent('0 runs');
		});

		it('shows no notice while history reads', () => {
			renderPanel();
			expect(screen.queryByTestId('cue-fleet-history-unavailable')).not.toBeInTheDocument();
		});
	});

	it('gives every bar a keyboard focus ring', () => {
		renderPanel();
		expect(bar('past', 9)).toHaveClass('focus-ring-inset');
		expect(bar('future', 16)).toHaveClass('focus-ring-inset');
		expect(bar('past', 9)).not.toHaveClass('outline-none');
	});
});

/**
 * Bars for the "When it runs" chart, from a fleet summary.
 *
 * 24 past bars (the last is the current, partial hour) and 8 future bars of
 * projected fires. The rest of the current hour's projected fires ride on top
 * of its bar as a `pending` cap, so a fire at :45 is not lost when it is :20.
 * Heartbeats are left out unless asked for: on a busy install they are nearly
 * every run and flatten everything else.
 */

import type {
	CueFleetFireTally,
	CueFleetRunTally,
	CueFleetSummary,
} from '../../../../shared/cue/fleet-summary';

export type FleetChartMetric = 'runs' | 'runtime';

export interface FleetChartBar {
	key: string;
	kind: 'past' | 'future';
	startMs: number;
	endMs: number;
	/** Local hour of day, 0-23. */
	hour: number;
	/** Runs (or runtime ms) that happened; estimated fires for a future bar. */
	value: number;
	/** Projected fires still to come in the current hour. 0 everywhere else. */
	pending: number;
	failed: number;
	current: boolean;
	/** Axis label, on every third bar and the current one. */
	label: string | null;
}

function runValue(tally: CueFleetRunTally, metric: FleetChartMetric) {
	return metric === 'runs' ? tally.runs : tally.runtimeMs;
}

function fireValue(tally: CueFleetFireTally, metric: FleetChartMetric) {
	return metric === 'runs' ? tally.fires : tally.estRuntimeMs;
}

export function hourLabel(hour: number): string {
	return String(hour).padStart(2, '0');
}

export function buildFleetChartBars(
	summary: Pick<CueFleetSummary, 'hours' | 'upcoming'>,
	metric: FleetChartMetric,
	includeHeartbeats: boolean
): { bars: FleetChartBar[]; max: number } {
	const bars: FleetChartBar[] = [];
	const lastIndex = summary.hours.length - 1;
	summary.hours.forEach((hour, i) => {
		const current = i === lastIndex;
		const rest = current ? summary.upcoming[0] : undefined;
		bars.push({
			key: `past-${hour.startMs}`,
			kind: 'past',
			startMs: hour.startMs,
			endMs: hour.endMs,
			hour: hour.hour,
			value:
				runValue(hour.work, metric) + (includeHeartbeats ? runValue(hour.heartbeat, metric) : 0),
			pending: rest
				? fireValue(rest.work, metric) + (includeHeartbeats ? fireValue(rest.heartbeat, metric) : 0)
				: 0,
			failed: hour.work.failed + (includeHeartbeats ? hour.heartbeat.failed : 0),
			current,
			label: (lastIndex - i) % 3 === 0 ? hourLabel(hour.hour) : null,
		});
	});
	summary.upcoming.slice(1).forEach((hour) => {
		bars.push({
			key: `future-${hour.startMs}`,
			kind: 'future',
			startMs: hour.startMs,
			endMs: hour.endMs,
			hour: hour.hour,
			value:
				fireValue(hour.work, metric) + (includeHeartbeats ? fireValue(hour.heartbeat, metric) : 0),
			pending: 0,
			failed: 0,
			current: false,
			label: null,
		});
	});
	const max = bars.reduce((m, bar) => Math.max(m, bar.value + bar.pending), 0);
	return { bars, max };
}

import { describe, it, expect } from 'vitest';
import {
	RECALL_TIMELINE_MIN_DAYS,
	buildRecallTimeline,
	timelineFraction,
	timelineWindowBetween,
} from '../../../../renderer/components/Recall/recallTimelineBins';

const NOW = new Date(2026, 11, 7, 15, 0, 0).getTime();
const DAY = 86_400_000;

describe('buildRecallTimeline', () => {
	it('draws nothing without timestamped points', () => {
		expect(buildRecallTimeline([], NOW)).toBeNull();
		expect(buildRecallTimeline([{ timestamp: 0, kind: 'user' }], NOW)).toBeNull();
	});

	it('bins by local day through today, at least two weeks wide, stacking each kind', () => {
		const model = buildRecallTimeline(
			[
				{ timestamp: NOW - 1000, kind: 'user' },
				{ timestamp: NOW - 2000, kind: 'agent' },
				{ timestamp: NOW - 3 * DAY, kind: 'tab' },
			],
			NOW
		)!;
		expect(model.unit).toBe('day');
		expect(model.bins).toHaveLength(RECALL_TIMELINE_MIN_DAYS);
		const today = model.bins[model.bins.length - 1];
		expect(today).toMatchObject({ user: 1, agent: 1, tab: 0, total: 2 });
		expect(model.bins[model.bins.length - 4]).toMatchObject({ tab: 1, total: 1 });
		expect(model.max).toBe(2);
	});

	it('bins by week, then by month, as the span grows', () => {
		expect(buildRecallTimeline([{ timestamp: NOW - 300 * DAY, kind: 'user' }], NOW)!.unit).toBe(
			'week'
		);
		const years = buildRecallTimeline([{ timestamp: NOW - 1500 * DAY, kind: 'user' }], NOW)!;
		expect(years.unit).toBe('month');
		expect(new Date(years.bins[0].start).getDate()).toBe(1);
		expect(years.bins.reduce((sum, bin) => sum + bin.total, 0)).toBe(1);
	});
});

describe('strip positions', () => {
	const model = buildRecallTimeline([{ timestamp: NOW, kind: 'user' }], NOW)!;
	const n = model.bins.length;

	it('maps a time to its place on the strip through the bins', () => {
		expect(timelineFraction(model, model.bins[0].start)).toBe(0);
		expect(timelineFraction(model, model.bins[n - 1].end + DAY)).toBe(1);
		expect(timelineFraction(model, model.bins[2].start)).toBeCloseTo(2 / n);
	});

	it('widens a drag to whole bins, in either direction, and a click to one bin', () => {
		const dragged = timelineWindowBetween(model, 3.5 / n, 1.2 / n);
		expect(dragged).toEqual({ since: model.bins[1].start, until: model.bins[3].end - 1 });
		const clicked = timelineWindowBetween(model, 5.5 / n, 5.5 / n);
		expect(clicked).toEqual({ since: model.bins[5].start, until: model.bins[5].end - 1 });
		// A right edge exactly on a boundary stays in the bin before it.
		expect(timelineWindowBetween(model, 0, 2 / n).until).toBe(model.bins[1].end - 1);
		expect(timelineWindowBetween(model, 0, 1)).toEqual({
			since: model.bins[0].start,
			until: model.bins[n - 1].end - 1,
		});
	});
});

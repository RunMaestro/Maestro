/**
 * DayBarTimeline - one stacked bar per local calendar day, for the dashboard's
 * small "X over time" strips (Wizard runs, Resilience outages).
 *
 * Thin domain adapter over `ChartCard` + `VerticalBarChart`.
 */

import { memo, useMemo, type ReactNode } from 'react';
import type { Theme } from '../../types';
import { formatCalendarDay } from '../../../shared/formatters';
import {
	ChartCard,
	VerticalBarChart,
	type ChartLegendItem,
	type VerticalBarItem,
	type VerticalBarSegment,
} from './primitives';

export type DayBarSegment = VerticalBarSegment;

export interface DayBarEntry {
	/** Local `YYYY-MM-DD`. */
	date: string;
	/** Bottom-up. */
	segments: DayBarSegment[];
}

export type DayBarLegendItem = ChartLegendItem;

interface DayBarTimelineProps {
	days: DayBarEntry[];
	theme: Theme;
	title: string;
	legend: DayBarLegendItem[];
	/** Accessible name for the strip. */
	ariaLabel: string;
	/** Tooltip body for one day (the date heading is drawn for you). */
	renderTooltip: (day: DayBarEntry) => ReactNode;
	/** One-line text for a screen reader when a day is highlighted. */
	describeDay: (day: DayBarEntry) => string;
	testId?: string;
}

export const DayBarTimeline = memo(function DayBarTimeline({
	days,
	theme,
	title,
	legend,
	ariaLabel,
	renderTooltip,
	describeDay,
	testId,
}: DayBarTimelineProps) {
	const items = useMemo<VerticalBarItem[]>(
		() =>
			days.map((day) => ({
				key: day.date,
				segments: day.segments,
				testId: testId ? `${testId}-day-${day.date}` : undefined,
			})),
		[days, testId]
	);

	const axisTicks = useMemo(
		() => [
			{ label: days[0] ? formatCalendarDay(days[0].date) : '' },
			{ label: days.length > 1 ? formatCalendarDay(days[days.length - 1].date) : '' },
		],
		[days]
	);

	return (
		<ChartCard theme={theme} title={title} headingLevel="h4" legend={legend} testId={testId}>
			<VerticalBarChart
				items={items}
				theme={theme}
				ariaLabel={ariaLabel}
				height={80}
				barMaxWidth={48}
				centerBars
				emptyBaseline
				barRoundedClassName=""
				axisTicks={axisTicks}
				barsTestId={testId ? `${testId}-bars` : undefined}
				tooltipTestId={testId ? `${testId}-tooltip` : undefined}
				describeBar={(idx) => describeDay(days[idx])}
				renderTooltip={(idx) => {
					const active = days[idx];
					return (
						<>
							<div className="font-medium mb-1">{formatCalendarDay(active.date)}</div>
							<div style={{ color: theme.colors.textDim }}>{renderTooltip(active)}</div>
						</>
					);
				}}
			/>
		</ChartCard>
	);
});

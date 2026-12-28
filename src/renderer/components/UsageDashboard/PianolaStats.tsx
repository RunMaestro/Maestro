/**
 * PianolaStats - how often Pianola answers and keeps finished turns moving for the user.
 *
 * Tiles up top, then a per-day timeline of turns that were not already finished, split
 * by what became of them. Turns marked done without needing a reply are counted in the
 * tiles and tooltip rather than drawn as bars, so they do not swamp the actionable days.
 *
 * Data source: `pianola_events` (one row per settled driven turn).
 * Self-contained: fetches its own data and takes only `{ timeRange, theme }`.
 */

import { memo, useMemo } from 'react';
import { AlertCircle, CheckCircle2, Hand, Percent, Send, Sparkles } from 'lucide-react';
import type { Theme } from '../../types';
import type { PianolaEvent, StatsTimeRange } from '../../../shared/stats-types';
import { summarizePianolaEvents } from '../../../shared/pianola/pianola-stats';
import { formatNumber } from '../../../shared/formatters';
import { toLocalYmd } from '../../../shared/localDay';
import { localDaysBetween } from '../../../shared/daySeries';
import { usageReadWindow } from '../../../shared/usageDashboardReads';
import { pluralize } from '../../../shared/stringUtils';
import { StatCardGrid } from '../widgets';
import type { StatCardDatum } from '../widgets';
import { DashboardPanelState } from './DashboardPanelState';
import { DayBarTimeline, type DayBarEntry } from './DayBarTimeline';
import { useDashboardResource } from './useDashboardResource';

interface PianolaStatsProps {
	/** Current time range for filtering */
	timeRange: StatsTimeRange;
	/** Current theme for styling */
	theme: Theme;
}

const NO_EVENTS: PianolaEvent[] = [];

interface PianolaDay {
	sent: number;
	leftForUser: number;
	unavailable: number;
	done: number;
}

/** One entry per day of the range: replies sent, turns left for you, and turns not checked. */
export function buildPianolaDays(
	events: PianolaEvent[],
	timeRange: StatsTimeRange,
	colors: { sent: string; leftForUser: string; unavailable: string },
	now: number = Date.now()
): Array<DayBarEntry & PianolaDay> {
	if (events.length === 0) return [];
	let earliestMs = events[0].decidedAt;
	for (let i = 1; i < events.length; i++) {
		if (events[i].decidedAt < earliestMs) earliestMs = events[i].decidedAt;
	}
	const earliest = toLocalYmd(earliestMs);
	const window = usageReadWindow(timeRange, earliest, now);
	const byDay = new Map<string, PianolaDay>();
	for (const event of events) {
		const key = toLocalYmd(event.decidedAt);
		const day = byDay.get(key) ?? { sent: 0, leftForUser: 0, unavailable: 0, done: 0 };
		if (event.outcome === 'sent') day.sent++;
		else if (event.outcome === 'done') day.done++;
		else if (event.outcome === 'unavailable') day.unavailable++;
		else day.leftForUser++;
		byDay.set(key, day);
	}
	return localDaysBetween(window.startYmd, window.endYmd).map((date) => {
		const day = byDay.get(date) ?? { sent: 0, leftForUser: 0, unavailable: 0, done: 0 };
		return {
			date,
			...day,
			segments: [
				{ value: day.sent, color: colors.sent },
				{ value: day.leftForUser, color: colors.leftForUser },
				{ value: day.unavailable, color: colors.unavailable },
			],
		};
	});
}

/** The day in words, with zero parts omitted. */
function dayParts(day: PianolaDay): string[] {
	return [
		day.sent > 0 && `${formatNumber(day.sent)} sent`,
		day.leftForUser > 0 && `${formatNumber(day.leftForUser)} left for you`,
		day.unavailable > 0 && `${formatNumber(day.unavailable)} not checked`,
		day.done > 0 && `${formatNumber(day.done)} marked done`,
	].filter((part): part is string => part !== false);
}

export const PianolaStats = memo(function PianolaStats({ timeRange, theme }: PianolaStatsProps) {
	const { data, loading, error, refresh } = useDashboardResource(
		`pianola:${timeRange}`,
		() => window.maestro.stats.getPianola(timeRange),
		'fetchPianolaStats',
		{ tables: ['pianola'] }
	);

	const events = data ?? NO_EVENTS;
	const summary = useMemo(() => summarizePianolaEvents(events), [events]);
	const colors = useMemo(
		() => ({
			sent: theme.colors.success,
			leftForUser: theme.colors.warning,
			unavailable: theme.colors.error,
		}),
		[theme.colors.success, theme.colors.warning, theme.colors.error]
	);
	const days = useMemo(
		() => buildPianolaDays(events, timeRange, colors),
		[events, timeRange, colors]
	);

	const leftParts = [
		summary.held > 0 && `${formatNumber(summary.held)} held on a risky step`,
		summary.superseded > 0 && `${formatNumber(summary.superseded)} you wrote first`,
	].filter(Boolean);

	const cards: StatCardDatum[] = [
		{
			label: 'Replies Sent',
			icon: Send,
			value: summary.sent,
			caption: summary.sent > 0 ? `to ${pluralize(summary.agentsAnswered, 'agent')}` : undefined,
		},
		{
			label: 'Answer Rate',
			icon: Percent,
			value: summary.answerRate,
			displayValue: `${summary.answerRate}%`,
			caption: `${formatNumber(summary.sent)} of ${pluralize(summary.needed, 'turn')}`,
		},
		{
			label: 'Left for You',
			icon: Hand,
			value: summary.leftForUser,
			caption: leftParts.length > 0 ? leftParts.join(' · ') : undefined,
		},
		{
			label: 'Marked Done',
			icon: CheckCircle2,
			value: summary.done,
			caption: `of ${pluralize(summary.turns, 'finished turn')}`,
		},
		{
			label: 'Not Checked',
			icon: AlertCircle,
			value: summary.unavailable,
			caption: summary.unavailable > 0 ? 'the reader gave no decision' : undefined,
		},
	];

	return (
		<div data-testid="pianola-stats" role="region" aria-label="Pianola statistics">
			<h3
				className="text-sm font-medium mb-3 flex items-center gap-2"
				style={{ color: theme.colors.textMain }}
			>
				<Sparkles className="w-4 h-4" style={{ color: theme.colors.accent }} />
				Pianola
			</h3>
			<DashboardPanelState
				theme={theme}
				loading={loading}
				error={error}
				empty={events.length === 0}
				emptyMessage="Pianola looked at no turns in this time range. Let Pianola keep agents moving from its page or in Edit Agent > General, and its decisions show up here."
				onRetry={() => void refresh()}
				testId="pianola-stats"
			>
				<div className="space-y-4">
					<StatCardGrid theme={theme} cards={cards} />
					<DayBarTimeline
						days={days}
						theme={theme}
						title="Turns Pianola Evaluated"
						legend={[
							{ label: 'Sent', color: colors.sent },
							{ label: 'Left for you', color: colors.leftForUser },
							{ label: 'Not checked', color: colors.unavailable },
						]}
						ariaLabel="Turns per day evaluated by Pianola, split by outcome"
						testId="pianola-timeline"
						describeDay={(day) =>
							`${day.date}: ${dayParts(day as (typeof days)[number]).join(', ') || 'no turns'}`
						}
						renderTooltip={(day) => {
							const parts = dayParts(day as (typeof days)[number]);
							if (parts.length === 0) return <div>No turns</div>;
							return parts.map((part) => <div key={part}>{part}</div>);
						}}
					/>
				</div>
			</DashboardPanelState>
		</div>
	);
});

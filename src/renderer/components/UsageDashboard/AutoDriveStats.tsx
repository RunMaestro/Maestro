/**
 * AutoDriveStats - how often Auto Drive answers a finished turn for the user.
 *
 * Tiles up top, then a per-day timeline of the turns that may have needed an
 * answer, split by what became of them. Turns whose reply asked for nothing are
 * counted in the tiles and the tooltip, not drawn: they are most turns, and
 * would hide the rest.
 *
 * Data source: `auto_drive_events` (one row per finished turn it looked at).
 * Self-contained: fetches its own data and takes only `{ timeRange, theme }`.
 */

import { memo, useMemo } from 'react';
import { AlertCircle, Hand, MessageCircleQuestion, Percent, Send, ShipWheel } from 'lucide-react';
import type { Theme } from '../../types';
import type { AutoDriveEvent, StatsTimeRange } from '../../../shared/stats-types';
import { summarizeAutoDriveEvents } from '../../../shared/autoDriveStats';
import { formatCountNoun, formatNumber } from '../../../shared/formatters';
import { StatCardGrid } from '../widgets';
import type { StatCardDatum } from '../widgets';
import { DashboardPanelState } from './DashboardPanelState';
import { DayBarTimeline, type DayBarEntry } from './DayBarTimeline';
import { buildDayBars } from './dayBars';
import { useDashboardResource } from './useDashboardResource';

interface AutoDriveStatsProps {
	/** Current time range for filtering */
	timeRange: StatsTimeRange;
	/** Current theme for styling */
	theme: Theme;
}

const NO_EVENTS: AutoDriveEvent[] = [];

interface AutoDriveDay {
	sent: number;
	leftForUser: number;
	unavailable: number;
	noQuestion: number;
}

/** One entry per day of the range: messages sent, then turns left, then turns not checked. */
export function buildAutoDriveDays(
	events: AutoDriveEvent[],
	timeRange: StatsTimeRange,
	colors: { sent: string; leftForUser: string; unavailable: string },
	now: number = Date.now()
): Array<DayBarEntry & AutoDriveDay> {
	return buildDayBars(events, {
		timeRange,
		at: (event) => event.decidedAt,
		emptyDay: (): AutoDriveDay => ({ sent: 0, leftForUser: 0, unavailable: 0, noQuestion: 0 }),
		add: (day, event) => {
			if (event.outcome === 'sent') day.sent++;
			else if (event.outcome === 'no-question') day.noQuestion++;
			else if (event.outcome === 'unavailable') day.unavailable++;
			else day.leftForUser++;
		},
		segments: (day) => [
			{ value: day.sent, color: colors.sent },
			{ value: day.leftForUser, color: colors.leftForUser },
			{ value: day.unavailable, color: colors.unavailable },
		],
		now,
	});
}

/** The day in words, the parts that are zero left out. */
function dayParts(day: AutoDriveDay): string[] {
	return [
		day.sent > 0 && `${formatNumber(day.sent)} sent`,
		day.leftForUser > 0 && `${formatNumber(day.leftForUser)} left for you`,
		day.unavailable > 0 && `${formatNumber(day.unavailable)} not checked`,
		day.noQuestion > 0 && `${formatNumber(day.noQuestion)} asked for nothing`,
	].filter((part): part is string => part !== false);
}

export const AutoDriveStats = memo(function AutoDriveStats({
	timeRange,
	theme,
}: AutoDriveStatsProps) {
	const { data, loading, error, refresh } = useDashboardResource(
		`auto-drive:${timeRange}`,
		() => window.maestro.stats.getAutoDrive(timeRange),
		'fetchAutoDriveStats',
		{ tables: ['auto_drive'] }
	);

	const events = data ?? NO_EVENTS;
	const summary = useMemo(() => summarizeAutoDriveEvents(events), [events]);
	const colors = useMemo(
		() => ({
			sent: theme.colors.success,
			leftForUser: theme.colors.warning,
			unavailable: theme.colors.error,
		}),
		[theme.colors.success, theme.colors.warning, theme.colors.error]
	);
	const days = useMemo(
		() => buildAutoDriveDays(events, timeRange, colors),
		[events, timeRange, colors]
	);

	const leftParts = [
		summary.held > 0 && `${formatNumber(summary.held)} held by the agent`,
		summary.limited > 0 && `${formatNumber(summary.limited)} at its limit`,
	].filter(Boolean);

	const cards: StatCardDatum[] = [
		{
			label: 'Messages Sent',
			icon: Send,
			value: summary.sent,
			caption:
				summary.sent > 0 ? `to ${formatCountNoun(summary.agentsAnswered, 'agent')}` : undefined,
		},
		{
			label: 'Answer Rate',
			icon: Percent,
			value: summary.answerRate,
			displayValue: `${summary.answerRate}%`,
			caption: `${formatNumber(summary.sent)} of ${formatCountNoun(summary.needed, 'turn')}`,
		},
		{
			label: 'Left for You',
			icon: Hand,
			value: summary.leftForUser,
			caption: leftParts.length > 0 ? leftParts.join(' · ') : undefined,
		},
		{
			label: 'Asked for Nothing',
			icon: MessageCircleQuestion,
			value: summary.noQuestion,
			caption: `of ${formatCountNoun(summary.turns, 'finished turn')}`,
		},
		{
			label: 'Not Checked',
			icon: AlertCircle,
			value: summary.unavailable,
			caption: summary.unavailable > 0 ? 'the model gave no decision' : undefined,
		},
	];

	return (
		<div data-testid="auto-drive-stats" role="region" aria-label="Auto Drive statistics">
			<h3
				className="text-sm font-medium mb-3 flex items-center gap-2"
				style={{ color: theme.colors.textMain }}
			>
				<ShipWheel className="w-4 h-4" style={{ color: theme.colors.accent }} />
				Auto Drive
			</h3>
			<DashboardPanelState
				theme={theme}
				loading={loading}
				error={error}
				empty={events.length === 0}
				emptyMessage="Auto Drive looked at no turns in this time range. Turn it on for an agent in Edit Agent > General, and the turns it answers for you show up here."
				onRetry={() => void refresh()}
				testId="auto-drive-stats"
			>
				<div className="space-y-4">
					<StatCardGrid theme={theme} cards={cards} />
					<DayBarTimeline
						days={days}
						theme={theme}
						title="Turns That May Need an Answer"
						legend={[
							{ label: 'Sent', color: colors.sent },
							{ label: 'Left for you', color: colors.leftForUser },
							{ label: 'Not checked', color: colors.unavailable },
						]}
						ariaLabel="Turns per day that may need an answer, split by what Auto Drive did"
						testId="auto-drive-timeline"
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

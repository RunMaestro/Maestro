/**
 * RefusalsPanel - the Usage Dashboard's Refusals tab.
 *
 * A model that declined a request and a tool call nobody could approve are two
 * sections, never one number. What counts as a refusal, and the rate's rule, is
 * `summarizeRefusals()`.
 */

import { memo, type ReactNode } from 'react';
import { Ban, CheckCircle2, CircleSlash, Percent } from 'lucide-react';
import type { Theme } from '../../types';
import { formatCalendarDay, formatCountNoun, formatNumber } from '../../../shared/formatters';
import {
	answeredRefusals,
	formatRefusalRate,
	REFUSAL_OUTCOME_LABELS,
	REFUSAL_OUTCOMES,
	REFUSAL_REASON_LABELS,
	REFUSAL_REASONS,
	REFUSAL_SURFACE_LABELS,
	refusalAgentLabel,
	type RefusalDay,
	type RefusalGroup,
	type RefusalOutcomeCounts,
	type RefusalRate,
	type RefusalReasonStats,
} from '../../../shared/refusalStats';
import type { RefusalReason, RefusalSurface, StatsTimeRange } from '../../../shared/stats-types';
import { toLocalYmd } from '../../../shared/localDay';
import { formatModelDisplayName } from '../../utils/modelFamily';
import { StatCardGrid, type StatCardDatum } from '../widgets';
import { DashboardPanelState } from './DashboardPanelState';
import { DayBarTimeline, type DayBarEntry } from './DayBarTimeline';
import { buildRefusalsSummary } from './footerSummary';
import { ChartCard, HorizontalBarList, type HorizontalBarItem } from './primitives';
import { refusalColor } from './refusalColors';
import { RefusalImportControl } from './RefusalImportControl';
import { useCueActivityRefresh } from './useCueActivityRefresh';
import { useDashboardResource } from './useDashboardResource';
import { usePublishFooterSummary } from './useFooterSummary';

const LIST_PAGE_SIZE = 8;

const EMPTY_MESSAGE =
	'No refusals in this time range. A turn a provider declines shows up here, with what happened next.';

const COUNTING_NOTE =
	'Counts what a provider reported as a refusal. An answer that only reads like one is not counted.';

interface RefusalsPanelProps {
	timeRange: StatsTimeRange;
	theme: Theme;
}

type TimelineDay = DayBarEntry & Pick<RefusalDay, 'outcomes' | 'rate'>;

const outcomeParts = (outcomes: RefusalOutcomeCounts): string[] =>
	REFUSAL_OUTCOMES.filter((outcome) => outcomes[outcome] > 0).map(
		(outcome) => `${REFUSAL_OUTCOME_LABELS[outcome]}: ${formatNumber(outcomes[outcome])}`
	);

function rateText(rate: RefusalRate): string | null {
	const percent = formatRefusalRate(rate);
	return percent && `${percent} of ${formatCountNoun(rate.turns, 'turn')}`;
}

/** What the rate divides, or from when there will be one. */
function rateCaption(rate: RefusalRate, since: string | null): string {
	if (since && since > toLocalYmd(Date.now())) return `Starts ${formatCalendarDay(since)}`;
	const counted = `${formatNumber(rate.refused)} of ${formatCountNoun(rate.turns, 'turn')}`;
	return since ? `${counted} since ${formatCalendarDay(since)}` : counted;
}

function dayParts(day: TimelineDay): string[] {
	const rate = day.rate.refused > 0 ? rateText(day.rate) : null;
	return [...outcomeParts(day.outcomes), ...(rate ? [rate] : [])];
}

function ReasonSection({
	reason,
	stats,
	rateSince,
	theme,
}: {
	reason: RefusalReason;
	stats: RefusalReasonStats;
	rateSince: string | null;
	theme: Theme;
}) {
	const refused = refusalColor(theme);
	const answeredColor = theme.colors.success;
	const answered = answeredRefusals(stats.outcomes);
	const unanswered = stats.count - answered;
	// Nothing asks again after a permission refusal, so it has one outcome only.
	const hasOutcomes = reason === 'model-declined';

	const cards: StatCardDatum[] = [
		{ label: 'Refused Turns', icon: Ban, value: stats.count, color: refused },
		{
			label: 'Refusal Rate',
			icon: Percent,
			value: stats.rate.percent ?? 0,
			displayValue: formatRefusalRate(stats.rate) ?? '-',
			caption: rateCaption(stats.rate, rateSince),
		},
	];
	if (hasOutcomes) {
		cards.push(
			{
				label: 'Still Answered',
				icon: CheckCircle2,
				value: answered,
				color: answeredColor,
				caption: `${formatNumber(stats.outcomes.recovered)} by the provider, ${formatNumber(stats.outcomes['side-stepped'])} side-stepped`,
			},
			{
				label: 'No Answer',
				icon: CircleSlash,
				value: unanswered,
				caption: `${formatNumber(stats.outcomes['side-step-failed'])} side-step failed, ${formatNumber(stats.outcomes.standing)} left standing`,
			}
		);
	}

	const days: TimelineDay[] = stats.byDay.map((day) => {
		const ok = answeredRefusals(day.outcomes);
		const total = REFUSAL_OUTCOMES.reduce((sum, outcome) => sum + day.outcomes[outcome], 0);
		return {
			...day,
			segments: [
				{ value: total - ok, color: refused, striped: true },
				{ value: ok, color: answeredColor },
			],
		};
	});

	const bar = (key: string, label: string, value: number, valueLabel?: ReactNode) => ({
		key,
		label,
		value,
		color: refused,
		valueLabel: valueLabel ?? formatNumber(value),
		ariaLabel: `${label}: ${formatNumber(value)}`,
	});
	const bars = (groups: readonly RefusalGroup[], labelOf: (key: string) => string) =>
		groups.map((group) => bar(group.key, labelOf(group.key), group.count));

	const lists: Array<{ id: string; title: string; items: HorizontalBarItem[] }> = [
		{
			id: 'model',
			title: 'By Model',
			items: bars(stats.byModel, (key) => (key ? formatModelDisplayName(key) : 'Not reported')),
		},
		{
			id: 'category',
			title: 'By Category',
			items: bars(stats.byCategory, (key) => key.replace(/_/g, ' ') || 'Not reported'),
		},
		{
			id: 'agent',
			title: 'By Agent',
			items: stats.byAgent.map((agent) => {
				// Beside a count from before the record began, the rate would describe other turns.
				const rate = rateSince ? null : formatRefusalRate(agent.rate);
				return bar(
					agent.key,
					refusalAgentLabel(agent),
					agent.count,
					rate && agent.rate.refused > 0
						? `${formatNumber(agent.count)} (${rate})`
						: formatNumber(agent.count)
				);
			}),
		},
		{
			id: 'surface',
			title: 'By Surface',
			items: bars(stats.bySurface, (key) => REFUSAL_SURFACE_LABELS[key as RefusalSurface]),
		},
	];
	if (hasOutcomes) {
		lists.unshift({
			id: 'outcome',
			title: 'What Happened Next',
			items: REFUSAL_OUTCOMES.map((outcome) =>
				bar(outcome, REFUSAL_OUTCOME_LABELS[outcome], stats.outcomes[outcome])
			),
		});
	}

	return (
		<section className="space-y-4" data-testid={`refusals-${reason}`}>
			<h3 className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
				{REFUSAL_REASON_LABELS[reason]}
			</h3>
			<StatCardGrid theme={theme} cards={cards} minColumnWidth={180} />
			<DayBarTimeline
				days={days}
				theme={theme}
				title="Refused Turns per Day"
				legend={[
					{ label: hasOutcomes ? 'No answer' : 'Refused', color: refused, striped: true },
					...(hasOutcomes ? [{ label: 'Still answered', color: answeredColor }] : []),
				]}
				ariaLabel={`${REFUSAL_REASON_LABELS[reason]}: refused turns per day`}
				testId={`refusals-${reason}-timeline`}
				describeDay={(day) =>
					`${formatCalendarDay(day.date)}: ${dayParts(day as TimelineDay).join(', ') || 'no refusals'}`
				}
				renderTooltip={(day) => {
					const parts = dayParts(day as TimelineDay);
					if (parts.length === 0) return <div>No refusals</div>;
					return parts.map((part) => <div key={part}>{part}</div>);
				}}
			/>
			<div className="grid gap-4 grid-cols-1 lg:grid-cols-2">
				{lists.map((list) => (
					<ChartCard key={list.id} theme={theme} title={list.title} headingLevel="h4">
						<HorizontalBarList
							items={list.items}
							theme={theme}
							barHeight={14}
							pageSize={LIST_PAGE_SIZE}
							listRole="list"
							listAriaLabel={list.title}
						/>
					</ChartCard>
				))}
			</div>
		</section>
	);
}

export const RefusalsPanel = memo(function RefusalsPanel({ timeRange, theme }: RefusalsPanelProps) {
	const { data, loading, error, refresh } = useDashboardResource(
		`refusals:${timeRange}`,
		() => window.maestro.stats.getRefusals(timeRange),
		'fetchRefusals',
		{ tables: ['refusals', 'query_events'] }
	);
	useCueActivityRefresh(refresh);
	usePublishFooterSummary('refusals', data ? buildRefusalsSummary(data) : null);
	const shown = data ? REFUSAL_REASONS.filter((reason) => data.reasons[reason].count > 0) : [];

	return (
		<div data-testid="refusal-stats" role="region" aria-label="Refusal statistics">
			<DashboardPanelState
				theme={theme}
				loading={loading}
				error={error}
				empty={shown.length === 0}
				emptyMessage={EMPTY_MESSAGE}
				emptyAction={<RefusalImportControl theme={theme} />}
				onRetry={() => void refresh()}
				minHeight={160}
				testId="refusal-stats"
			>
				<div className="space-y-8">
					{shown.map((reason) => (
						<ReasonSection
							key={reason}
							reason={reason}
							stats={data!.reasons[reason]}
							rateSince={data!.rateSince}
							theme={theme}
						/>
					))}
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						{COUNTING_NOTE}
						{data?.rateSince &&
							` Before ${formatCalendarDay(data.rateSince)} there are counts only, and no rate.`}
					</p>
					{data?.rateSince && <RefusalImportControl theme={theme} />}
				</div>
			</DashboardPanelState>
		</div>
	);
});

/**
 * Shared building blocks for the Usage Dashboard's detail modals.
 *
 * `AgentDetailModal` and `GroupDetailModal` present the same shapes - a headline
 * KPI, a label/value pair in a meta row, a section heading - so those live here
 * once instead of being copied per modal. Purely presentational; callers own
 * their own data shaping and formatting.
 */

import { memo, useMemo, useRef } from 'react';
import type { Theme } from '../../types';
import type { StatsAggregation } from '../../../shared/stats-types';
import { formatCalendarDay } from '../../../shared/formatters';
import { useElementWidth } from '../../hooks/ui/useElementWidth';
import { Sparkline } from '../widgets';
import { buildRangeActivity } from './agentOverviewUtils';

export interface KpiProps {
	label: string;
	value: string;
	theme: Theme;
	/** Tighter padding and smaller type, for a dense secondary row. */
	compact?: boolean;
	/** Native tooltip - use it to qualify a value the number alone overstates
	 *  (e.g. a cost that only covers part of the recorded queries). */
	title?: string;
	testId?: string;
	/** Render the value dim, for values that are absent rather than zero. */
	muted?: boolean;
}

export const Kpi = memo(function Kpi({
	label,
	value,
	theme,
	compact = false,
	title,
	testId,
	muted = false,
}: KpiProps) {
	return (
		<div
			className="rounded-md border"
			style={{
				borderColor: theme.colors.border,
				backgroundColor: theme.colors.bgMain,
				padding: compact ? '8px 10px' : '12px',
			}}
			title={title}
			data-testid={testId}
		>
			<div
				className="text-2xs uppercase tracking-wide mb-1"
				style={{ color: theme.colors.textDim }}
			>
				{label}
			</div>
			<div
				className={compact ? 'text-base font-semibold' : 'text-lg font-bold'}
				style={{ color: muted ? theme.colors.textDim : theme.colors.textMain }}
			>
				{value}
			</div>
		</div>
	);
});

export interface MetaFieldProps {
	label: string;
	value: string;
	theme: Theme;
	mono?: boolean;
}

export const MetaField = memo(function MetaField({ label, value, theme, mono }: MetaFieldProps) {
	return (
		<span className="inline-flex items-baseline gap-1 min-w-0 max-w-full">
			<span style={{ color: theme.colors.textDim }}>{label}:</span>
			<span
				className={mono ? 'font-mono min-w-0 break-all' : 'min-w-0'}
				style={{ color: theme.colors.textMain }}
				title={value}
			>
				{value}
			</span>
		</span>
	);
});

export interface SectionHeadingProps {
	theme: Theme;
	children: React.ReactNode;
}

export const SectionHeading = memo(function SectionHeading({
	theme,
	children,
}: SectionHeadingProps) {
	return (
		<h3
			className="text-xs font-semibold uppercase tracking-wide mb-2"
			style={{ color: theme.colors.textDim }}
		>
			{children}
		</h3>
	);
});

export interface DetailActivitySparklineCardProps {
	byDay: ReadonlyArray<{ date: string; count: number }>;
	dayWindow: StatsAggregation['window'];
	theme: Theme;
	/** Fallback SVG width before ResizeObserver fires. Defaults to 800. */
	fallbackWidth?: number;
}

/**
 * Full-range zero-filled daily activity sparkline card shared by
 * `AgentDetailModal` and `GroupDetailModal`.
 */
export const DetailActivitySparklineCard = memo(function DetailActivitySparklineCard({
	byDay,
	dayWindow,
	theme,
	fallbackWidth = 800,
}: DetailActivitySparklineCardProps) {
	const activityRef = useRef<HTMLDivElement>(null);
	const activityWidth = useElementWidth(activityRef);
	const rangeActivity = useMemo(() => buildRangeActivity(byDay, dayWindow), [byDay, dayWindow]);
	const sparkline = useMemo(() => rangeActivity.map((d) => d.count), [rangeActivity]);

	return (
		<section>
			<SectionHeading theme={theme}>Daily Activity</SectionHeading>
			<div
				ref={activityRef}
				className="rounded-md p-3 border"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<Sparkline
					data={sparkline}
					color={theme.colors.accent}
					// 24px of horizontal padding on the measured container.
					// Width is 0 until the observer fires; fall back to the
					// default frame width so the first paint is not empty.
					width={activityWidth > 0 ? Math.max(120, activityWidth - 24) : fallbackWidth}
					height={64}
				/>
				<div className="flex justify-between mt-1 text-2xs" style={{ color: theme.colors.textDim }}>
					<span>{formatCalendarDay(rangeActivity[0]?.date ?? '')}</span>
					<span>{formatCalendarDay(rangeActivity[rangeActivity.length - 1]?.date ?? '')}</span>
				</div>
			</div>
		</section>
	);
});

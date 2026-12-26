/**
 * VerticalBarChart - shared vertical (single or stacked) bar chart primitive
 * with keyboard + pointer focus (`useBarChartFocus`) and `ChartTooltip`.
 *
 * Generalizes `DayBarTimeline` across time-series, hourly, and stacked charts
 * (AutoRunStats, TasksByHourChart, TokenSpeedStats, TokenStats,
 * DelegationTrendChart, KeyboardStats, PromptCadenceStats, WizardStats,
 * ResilienceStats).
 */

import { memo, type ReactNode } from 'react';
import type { Theme } from '../../../types';
import { ChartTooltip } from '../../widgets';
import { useBarChartFocus } from '../useBarChartFocus';
import { BAR_STRIPES } from './HorizontalBarList';

export interface VerticalBarSegment {
	value: number;
	color: string;
	/** Diagonal stripes over the color. */
	striped?: boolean;
}

export interface VerticalBarItem {
	key: string;
	segments: VerticalBarSegment[];
	/** Per-bar opacity when not active (defaults to `inactiveOpacity` prop). */
	inactiveOpacity?: number;
	/** Per-bar opacity when active (defaults to 1). */
	activeOpacity?: number;
	testId?: string;
}

export interface VerticalBarAxisTick {
	label: string;
	/**
	 * When set, positions the label absolutely over bar `index` (clamped at the
	 * first and last bars so wide labels can overhang narrow bars). When omitted,
	 * ticks are laid out with `justify-between`.
	 */
	index?: number;
}

export interface VerticalBarChartProps {
	items: VerticalBarItem[];
	theme: Theme;
	ariaLabel: string;
	/** Override scaling maximum (defaults to `Math.max(1, ...totals)`). */
	maxValue?: number;
	/** Plot height in px (defaults to 80). */
	height?: number;
	/** Gap utility class between bar slots (defaults to 'gap-0.5'). */
	gapClassName?: string;
	/** Stack direction within each bar: 'bottom-up' (default) or 'top-down'. */
	stackDirection?: 'bottom-up' | 'top-down';
	/** Cap each bar column width in px (e.g. 48 so 1-3 day ranges look like bars). */
	barMaxWidth?: number;
	/** Draw a subtle 2px baseline marker on zero-value slots. */
	emptyBaseline?: boolean;
	/** Minimum bar height percentage for positive values (e.g. 2 or 1.5). */
	minBarPct?: number;
	/** Minimum bar height percentage even for zero values (e.g. TasksByHourChart). */
	minZeroBarPct?: number;
	/** Minimum bar height in px for positive values (e.g. 2). */
	minBarPx?: number;
	/** Default inactive bar opacity when no bar is focused (defaults to 0.75). */
	inactiveOpacity?: number;
	/** When set, dims non-active bars to this opacity while ANY bar is active. */
	dimOthersOpacity?: number;
	/** Border radius class on bars (defaults to 'rounded-t'). */
	barRoundedClassName?: string;
	/** Optional center alignment for narrow capped strips. */
	centerBars?: boolean;
	/** Axis labels rendered below the bars. */
	axisTicks?: VerticalBarAxisTick[];
	axisClassName?: string;
	/** Optional SVG/visual overlay drawn inside the plot area above the bars. */
	overlay?: ReactNode;
	/** Tooltip content for the highlighted bar index. */
	renderTooltip: (index: number) => ReactNode;
	/** Screen-reader announcement for the highlighted bar index. */
	describeBar?: (index: number) => string;
	barsTestId?: string;
	tooltipTestId?: string;
}

function itemTotal(item: VerticalBarItem): number {
	return item.segments.reduce((sum, s) => sum + s.value, 0);
}

export const VerticalBarChart = memo(function VerticalBarChart({
	items,
	theme,
	ariaLabel,
	maxValue,
	height = 80,
	gapClassName = 'gap-0.5',
	stackDirection = 'bottom-up',
	barMaxWidth,
	emptyBaseline = false,
	minBarPct = 0,
	minZeroBarPct = 0,
	minBarPx,
	inactiveOpacity = 0.75,
	dimOthersOpacity,
	barRoundedClassName = 'rounded-t',
	centerBars = false,
	axisTicks,
	axisClassName = 'mt-1 text-2xs',
	overlay,
	renderTooltip,
	describeBar,
	barsTestId,
	tooltipTestId,
}: VerticalBarChartProps) {
	const totals = items.map(itemTotal);
	const max = maxValue ?? Math.max(1, ...totals);
	const { activeIndex, anchor, containerProps, barProps } = useBarChartFocus(items.length);
	const safeActiveIndex =
		activeIndex !== null && activeIndex >= 0 && activeIndex < items.length ? activeIndex : null;
	const positionedTicks = axisTicks?.some((t) => t.index !== undefined) ?? false;

	return (
		<div className="relative">
			<div className="relative" style={{ height }}>
				<div
					{...containerProps}
					className={`flex items-end ${centerBars ? 'justify-center ' : ''}${gapClassName} h-full outline-none rounded focus-visible:ring-2`}
					role="group"
					aria-label={ariaLabel}
					data-testid={barsTestId}
				>
					{items.map((item, i) => {
						const total = totals[i];
						const isActive = safeActiveIndex === i;
						const rawPct = max > 0 ? (total / max) * 100 : 0;
						const heightPct = total > 0 ? Math.max(rawPct, minBarPct) : minZeroBarPct;
						const baseOpacity = item.inactiveOpacity ?? inactiveOpacity;
						const barOpacity = isActive
							? (item.activeOpacity ?? 1)
							: safeActiveIndex !== null && dimOthersOpacity !== undefined
								? dimOthersOpacity
								: baseOpacity;

						const activeSegments =
							total > 0
								? item.segments.filter((seg) => seg.value > 0)
								: minZeroBarPct > 0 && item.segments.length > 0
									? [item.segments[0]]
									: [];

						return (
							<div
								key={item.key}
								{...barProps(i)}
								className="relative flex-1 h-full flex flex-col justify-end cursor-default min-w-0"
								style={{ maxWidth: barMaxWidth, minWidth: barMaxWidth ? 1 : undefined }}
								data-testid={item.testId}
								data-active={isActive ? 'true' : undefined}
							>
								{total === 0 && emptyBaseline ? (
									<div
										className="w-full"
										style={{ height: 2, backgroundColor: `${theme.colors.border}80` }}
									/>
								) : activeSegments.length > 0 ? (
									<div
										className={`w-full overflow-hidden flex ${
											stackDirection === 'bottom-up' ? 'flex-col-reverse' : 'flex-col'
										} ${barRoundedClassName} transition-opacity duration-150`}
										style={{
											height: `${heightPct}%`,
											minHeight: total > 0 && minBarPx ? minBarPx : undefined,
											opacity: barOpacity,
										}}
									>
										{activeSegments.map((seg, s) => {
											const segPct = total > 0 ? (seg.value / total) * 100 : 100;
											return (
												<div
													key={s}
													className="w-full"
													style={{
														height: `${segPct}%`,
														backgroundColor: seg.color,
														backgroundImage: seg.striped ? BAR_STRIPES : undefined,
													}}
												/>
											);
										})}
									</div>
								) : null}
							</div>
						);
					})}
				</div>
				{overlay}
			</div>

			{axisTicks &&
				axisTicks.length > 0 &&
				(positionedTicks ? (
					<div
						className={`relative h-4 ${axisClassName}`}
						style={{ color: theme.colors.textDim }}
						aria-hidden="true"
					>
						{axisTicks.map((tick, idx) => {
							const barIdx = tick.index ?? 0;
							return (
								<span
									key={`${barIdx}-${idx}`}
									className="absolute top-0 whitespace-nowrap"
									style={{
										left: `${((barIdx + 0.5) / Math.max(items.length, 1)) * 100}%`,
										transform:
											barIdx === 0
												? 'translateX(0)'
												: barIdx === items.length - 1
													? 'translateX(-100%)'
													: 'translateX(-50%)',
									}}
								>
									{tick.label}
								</span>
							);
						})}
					</div>
				) : (
					<div
						className={`flex justify-between ${axisClassName}`}
						style={{ color: theme.colors.textDim }}
						aria-hidden="true"
					>
						{axisTicks.map((tick, idx) => (
							<span key={`${tick.label}-${idx}`}>{tick.label}</span>
						))}
					</div>
				))}

			{describeBar && (
				<span className="sr-only" aria-live="polite">
					{safeActiveIndex !== null ? describeBar(safeActiveIndex) : ''}
				</span>
			)}

			{safeActiveIndex !== null && (
				<ChartTooltip anchor={anchor} theme={theme} testId={tooltipTestId}>
					{renderTooltip(safeActiveIndex)}
				</ChartTooltip>
			)}
		</div>
	);
});

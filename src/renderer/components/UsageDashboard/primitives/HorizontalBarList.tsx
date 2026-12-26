/**
 * HorizontalBarList - shared horizontal ranked bar chart primitive for Usage Dashboard.
 *
 * Supports optional leading color swatches, inside/outside share labels,
 * striped bars, pagination via ShowMoreButton, and hover/keyboard tooltips
 * via ChartTooltip.
 */

import { memo, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { Theme } from '../../../types';
import { readableTextOn } from '../../../../shared/colorContrast';
import { ChartTooltip } from '../../widgets';
import { BAR_CHART_GRID_CLASS, BAR_CHART_GRID_STYLE, BAR_CHART_ROW_STYLE } from '../chartUtils';
import { ShowMoreButton } from '../ShowMoreButton';
import { useBarChartFocus } from '../useBarChartFocus';

/** Diagonal stripes over a fill, so color is not the only thing that tells it apart. */
export const BAR_STRIPES =
	'repeating-linear-gradient(45deg, rgba(255,255,255,0.18) 0 4px, transparent 4px 8px)';

export interface HorizontalBarItem {
	key: string;
	label: string;
	labelTitle?: string;
	/** Numeric magnitude used for bar width scaling. `undefined` draws a 0% bar. */
	value: number | undefined;
	color: string;
	/** Optional small color square before the label. */
	showSwatch?: boolean;
	/** Formatted value displayed on the right side of the row. */
	valueLabel: ReactNode;
	/** Optional share text (e.g. "42.3%") drawn inside or beside the bar. */
	shareLabel?: string | null;
	/** Apply diagonal stripes (e.g. worktree rows). */
	striped?: boolean;
	rowTitle?: string;
	ariaLabel?: string;
	testId?: string;
}

export interface HorizontalBarListProps {
	items: HorizontalBarItem[];
	theme: Theme;
	/** Override the scaling maximum (defaults to max across all `items`). */
	maxValue?: number;
	/** Minimum bar width % for known values (defaults to 0). */
	minBarWidthPct?: number;
	/** Bar height in px (defaults to 20). */
	barHeight?: number;
	/** Optional explicit row height in px. */
	rowHeight?: number;
	/** Track background color; omit for no track fill. */
	trackColor?: string;
	/** Base bar opacity when not hovered (defaults to 1). */
	barOpacity?: number;
	/** Use fixed flex label width instead of CSS subgrid layout. */
	fixedLabelWidth?: number;
	labelClassName?: string;
	labelTestId?: string;
	barTestId?: string;
	valueClassName?: string;
	valueStyle?: CSSProperties;
	valueTestId?: string;
	listRole?: string;
	listAriaLabel?: string;
	/** Paginate rows beyond this page size using ShowMoreButton. */
	pageSize?: number;
	showMoreTestId?: string;
	/** Render hover/keyboard tooltip content for the active item. */
	renderTooltip?: (item: HorizontalBarItem, index: number) => ReactNode;
	tooltipWidth?: number;
	tooltipHeight?: number;
	tooltipTestId?: string;
	/** Empty state message if `items` is empty. */
	emptyMessage?: ReactNode;
	emptyClassName?: string;
}

export const HorizontalBarList = memo(function HorizontalBarList({
	items,
	theme,
	maxValue,
	minBarWidthPct = 0,
	barHeight = 20,
	rowHeight,
	trackColor,
	barOpacity = 1,
	fixedLabelWidth,
	labelClassName = 'text-xs truncate min-w-0',
	labelTestId,
	barTestId,
	valueClassName = 'text-xs tabular-nums text-right whitespace-nowrap',
	valueStyle,
	valueTestId,
	listRole,
	listAriaLabel,
	pageSize,
	showMoreTestId,
	renderTooltip,
	tooltipWidth,
	tooltipHeight,
	tooltipTestId,
	emptyMessage,
	emptyClassName = 'text-sm py-2',
}: HorizontalBarListProps) {
	const [visibleCount, setVisibleCount] = useState(pageSize ?? items.length);
	useEffect(() => {
		if (pageSize !== undefined) setVisibleCount(pageSize);
	}, [items, pageSize]);

	const visibleItems = pageSize !== undefined ? items.slice(0, visibleCount) : items;
	const computedMax = useMemo(
		() => maxValue ?? Math.max(0, ...items.map((item) => item.value ?? 0)),
		[items, maxValue]
	);

	const { activeIndex, anchor, barProps } = useBarChartFocus(visibleItems.length);
	const activeItem = activeIndex !== null ? visibleItems[activeIndex] : null;
	const interactive = Boolean(renderTooltip);

	if (items.length === 0) {
		return emptyMessage ? (
			<div className={emptyClassName} style={{ color: theme.colors.textDim }}>
				{emptyMessage}
			</div>
		) : null;
	}

	const useGrid = fixedLabelWidth === undefined;

	return (
		<div className="relative">
			<div
				className={useGrid ? BAR_CHART_GRID_CLASS : 'space-y-2'}
				style={useGrid ? BAR_CHART_GRID_STYLE : undefined}
				role={listRole}
				aria-label={listAriaLabel}
			>
				{visibleItems.map((item, index) => {
					const rawPct =
						item.value === undefined
							? 0
							: computedMax > 0
								? (item.value / computedMax) * 100
								: minBarWidthPct;
					const barWidth = item.value === undefined ? 0 : Math.max(rawPct, minBarWidthPct);
					const isHovered = interactive && activeIndex === index;
					const inBar = item.shareLabel !== undefined && item.shareLabel !== null && barWidth > 15;
					const opacity = item.striped ? (isHovered ? 0.75 : 0.55) : isHovered ? 1 : barOpacity;

					return (
						<div
							key={item.key}
							className={useGrid ? undefined : 'flex items-center gap-3'}
							style={
								useGrid
									? rowHeight !== undefined
										? { ...BAR_CHART_ROW_STYLE, height: rowHeight }
										: BAR_CHART_ROW_STYLE
									: rowHeight !== undefined
										? { height: rowHeight }
										: undefined
							}
							title={item.rowTitle}
							role={listRole === 'list' ? 'listitem' : undefined}
							aria-label={item.ariaLabel}
							data-testid={item.testId}
							{...(interactive ? barProps(index) : {})}
						>
							<div
								className={
									item.showSwatch ? `${labelClassName} flex items-center gap-2` : labelClassName
								}
								style={{
									width: fixedLabelWidth,
									color: isHovered ? theme.colors.textMain : theme.colors.textDim,
								}}
								title={item.labelTitle ?? item.label}
								data-testid={labelTestId}
							>
								{item.showSwatch && (
									<div
										className="w-2.5 h-2.5 rounded-sm flex-shrink-0"
										style={{ backgroundColor: item.color }}
									/>
								)}
								<span className="truncate">{item.label}</span>
							</div>

							<div
								className={
									useGrid
										? 'rounded overflow-hidden relative'
										: 'flex-1 rounded overflow-hidden relative'
								}
								style={{
									height: barHeight,
									backgroundColor: trackColor,
								}}
								aria-hidden={listRole === 'list' ? 'true' : undefined}
							>
								<div
									className="h-full rounded flex items-center"
									style={{
										width: `${barWidth}%`,
										backgroundColor: item.color,
										opacity,
										backgroundImage: item.striped ? BAR_STRIPES : undefined,
										transition: 'width 0.5s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s ease',
									}}
									data-testid={barTestId}
								>
									{inBar && (
										<span
											className="text-xs font-medium px-2"
											style={{ color: readableTextOn('#ffffff', [item.color]) }}
										>
											{item.shareLabel}
										</span>
									)}
								</div>
								{item.shareLabel !== undefined && item.shareLabel !== null && !inBar && (
									<span
										className="absolute text-xs font-medium"
										style={{
											left: `calc(${rawPct}% + 4px)`,
											top: '50%',
											transform: 'translateY(-50%)',
											color: theme.colors.textDim,
										}}
									>
										{item.shareLabel}
									</span>
								)}
							</div>

							<div
								className={valueClassName}
								style={{ color: theme.colors.textMain, ...valueStyle }}
								data-testid={valueTestId}
							>
								{item.valueLabel}
							</div>
						</div>
					);
				})}
			</div>

			{pageSize !== undefined && items.length > pageSize && (
				<ShowMoreButton
					hidden={items.length - Math.min(visibleCount, items.length)}
					pageSize={pageSize}
					onShowMore={() => setVisibleCount((n) => n + pageSize)}
					onCollapse={() => setVisibleCount(pageSize)}
					theme={theme}
					testId={showMoreTestId}
				/>
			)}

			{interactive && activeItem && activeIndex !== null && (
				<ChartTooltip
					anchor={anchor}
					theme={theme}
					width={tooltipWidth}
					height={tooltipHeight}
					testId={tooltipTestId}
				>
					{renderTooltip?.(activeItem, activeIndex)}
				</ChartTooltip>
			)}
		</div>
	);
});

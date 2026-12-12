import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import type { Theme } from '../../types';
import { useContextMenuPosition } from '../../hooks/ui/useContextMenuPosition';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import {
	LOOKBACK_OPTIONS,
	buildLookbackAxisLabels,
	formatBucketTimeRange,
	formatViewportIndicatorLabel,
	getBucketTimeRange,
	type LookbackPeriod,
	type LookbackWindow,
} from '../../utils/activityLookback';

export interface ActivityBarSegment {
	key?: string;
	value: number;
	color: string;
}

export interface ActivityBarBucket {
	total: number;
	segments: ActivityBarSegment[];
}

export interface ActivityBarGraphProps {
	theme: Theme;
	buckets: ActivityBarBucket[];
	window: LookbackWindow;
	lookbackHours: number | null;
	onLookbackChange: (hours: number | null) => void;
	lookbackOptions?: readonly LookbackPeriod[];
	onBarClick?: (bucketStartTime: number, bucketEndTime: number) => void;
	/** Native tooltip shown on container (suppressed while hovering a bar unless `hideTitleOnHover` is false). */
	containerTitle?: string;
	hideTitleOnHover?: boolean;
	/** Content rendered inside the clamped hover tooltip below the formatted time range heading. */
	renderTooltipContent: (bucketIndex: number) => React.ReactNode;
	/** Bottom margin class on the hover tooltip time-range header (defaults to `'mb-1'`). */
	tooltipHeaderClassName?: string;
	/** Show intermediate ticks between start and end labels on the x-axis (defaults to true). */
	intermediateAxisTicks?: boolean;
	/** Optional viewport range indicator showing current scroll position in a linked list. */
	viewportRange?: { start: number; end: number };
	/** Always keep the viewport date label visible, fading out colliding edge axis labels. */
	alwaysShowViewportLabel?: boolean;
	/** Outer container classes (defaults to `'flex-1 min-w-0 flex flex-col relative'`). */
	className?: string;
}

export const ActivityBarGraph: React.FC<ActivityBarGraphProps> = ({
	theme,
	buckets,
	window: lookbackWindow,
	lookbackHours,
	onLookbackChange,
	lookbackOptions = LOOKBACK_OPTIONS,
	onBarClick,
	containerTitle,
	hideTitleOnHover = true,
	renderTooltipContent,
	tooltipHeaderClassName = 'mb-1',
	intermediateAxisTicks = true,
	viewportRange,
	alwaysShowViewportLabel = false,
	className = 'flex-1 min-w-0 flex flex-col relative',
}) => {
	const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
	const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
	const contextMenuRef = useRef<HTMLDivElement>(null);
	const contextMenuPos = useContextMenuPosition(
		contextMenuRef,
		contextMenu?.x ?? 0,
		contextMenu?.y ?? 0
	);

	const { startTime, endTime, bucketCount } = lookbackWindow;

	const maxValue = useMemo(() => Math.max(1, ...buckets.map((bucket) => bucket.total)), [buckets]);

	const handleBarClick = (index: number) => {
		if (!onBarClick) return;
		const bucket = buckets[index];
		if (!bucket || bucket.total <= 0) return;
		const { start, end } = getBucketTimeRange(lookbackWindow, index);
		onBarClick(start, end);
	};

	const handleContextMenu = (e: React.MouseEvent) => {
		e.preventDefault();
		setContextMenu({ x: e.clientX, y: e.clientY });
	};

	useEffect(() => {
		if (!contextMenu) return;
		const handleClick = () => setContextMenu(null);
		document.addEventListener('click', handleClick);
		return () => document.removeEventListener('click', handleClick);
	}, [contextMenu]);

	const viewportIndicatorPercent = useMemo(() => {
		if (!viewportRange) return null;
		const totalMs = endTime - startTime;
		if (totalMs <= 0) return null;
		const percent = ((viewportRange.end - startTime) / totalMs) * 100;
		return Math.max(0, Math.min(100, percent));
	}, [viewportRange, startTime, endTime]);

	const viewportIndicatorLabel = useMemo(() => {
		if (!viewportRange) return null;
		return formatViewportIndicatorLabel(viewportRange.end, lookbackHours);
	}, [viewportRange, lookbackHours]);

	const axisLabels = useMemo(
		() =>
			buildLookbackAxisLabels({
				lookbackHours,
				startTime,
				bucketCount,
				intermediateTicks: intermediateAxisTicks,
			}),
		[lookbackHours, startTime, bucketCount, intermediateAxisTicks]
	);

	const divisor = Math.max(bucketCount - 1, 1);

	return (
		<div
			className={className}
			title={hideTitleOnHover && hoveredIndex !== null ? undefined : containerTitle}
			onContextMenu={handleContextMenu}
		>
			{/* Right-click lookback period menu */}
			{contextMenu && (
				<div
					ref={contextMenuRef}
					className="fixed z-50 py-1 rounded overflow-y-auto scrollbar-thin"
					style={{
						left: contextMenuPos.left,
						top: contextMenuPos.top,
						maxHeight: contextMenuPos.maxHeight,
						...elevatedSurfaceStyle(theme),
						minWidth: '120px',
						opacity: contextMenuPos.ready ? 1 : 0,
					}}
				>
					<div
						className="px-3 py-1 text-2xs font-bold uppercase"
						style={{ color: theme.colors.textDim }}
					>
						Lookback Period
					</div>
					{lookbackOptions.map((option) => (
						<button
							key={option.label}
							className="w-full px-3 py-1.5 text-left text-xs hover:bg-white/10 transition-colors flex items-center justify-between"
							style={{
								color: option.hours === lookbackHours ? theme.colors.accent : theme.colors.textMain,
							}}
							onClick={() => {
								onLookbackChange(option.hours);
								setContextMenu(null);
							}}
						>
							{option.label}
							{option.hours === lookbackHours && (
								<Check className="w-3 h-3" style={{ color: theme.colors.accent }} />
							)}
						</button>
					))}
				</div>
			)}

			{/* Clamped hover tooltip positioned below the graph */}
			{hoveredIndex !== null && hoveredIndex < buckets.length && (
				<div
					className="absolute top-full mt-1 px-2 py-1.5 rounded text-2xs font-mono whitespace-nowrap z-20 pointer-events-none"
					style={{
						...elevatedSurfaceStyle(theme),
						color: theme.colors.textMain,
						left: `${(hoveredIndex / divisor) * 100}%`,
						transform:
							hoveredIndex < bucketCount * 0.17
								? 'translateX(0)'
								: hoveredIndex > bucketCount * 0.83
									? 'translateX(-100%)'
									: 'translateX(-50%)',
					}}
				>
					<div
						className={`font-bold ${tooltipHeaderClassName}`}
						style={{ color: theme.colors.textMain }}
					>
						{formatBucketTimeRange(lookbackWindow, hoveredIndex, lookbackHours)}
					</div>
					{renderTooltipContent(hoveredIndex)}
				</div>
			)}

			{/* Graph container with stacked bar columns */}
			<div
				className="flex items-end gap-px h-6 rounded border px-1 pt-1 relative"
				style={{ borderColor: theme.colors.border }}
			>
				{viewportIndicatorPercent !== null && (
					<div
						className="absolute top-0 bottom-0 pointer-events-none z-20"
						style={{
							left: `${viewportIndicatorPercent}%`,
							width: '2px',
							backgroundColor: theme.colors.error,
							transition: 'left 0.15s ease-out',
						}}
					/>
				)}
				{buckets.map((bucket, index) => {
					const { total, segments } = bucket;
					const heightPercent = total > 0 ? (total / maxValue) * 100 : 0;
					const isHovered = hoveredIndex === index;

					return (
						<div
							key={index}
							className="flex-1 min-w-0 flex flex-col justify-end rounded-t-sm overflow-visible cursor-pointer"
							style={{
								height: '100%',
								opacity: total > 0 ? 1 : 0.15,
								transform: isHovered ? 'scaleX(1.5)' : 'scaleX(1)',
								zIndex: isHovered ? 10 : 1,
								transition: 'transform 0.1s ease-out',
								cursor: total > 0 ? 'pointer' : 'default',
							}}
							onMouseEnter={() => setHoveredIndex(index)}
							onMouseLeave={() => setHoveredIndex(null)}
							onClick={() => handleBarClick(index)}
						>
							<div
								className="w-full rounded-t-sm overflow-hidden flex flex-col justify-end"
								style={{
									height: `${Math.max(heightPercent, total > 0 ? 15 : 8)}%`,
									minHeight: total > 0 ? '3px' : '1px',
								}}
							>
								{total > 0 ? (
									segments
										.filter((segment) => segment.value > 0)
										.map((segment, segIndex) => (
											<div
												key={segment.key ?? segIndex}
												style={{
													height: `${(segment.value / total) * 100}%`,
													backgroundColor: segment.color,
													minHeight: '1px',
												}}
											/>
										))
								) : (
									<div
										style={{
											height: '100%',
											backgroundColor: theme.colors.border,
										}}
									/>
								)}
							</div>
						</div>
					);
				})}
			</div>

			{/* X-axis labels + optional viewport indicator label */}
			<div className="relative h-3 mt-0.5">
				{axisLabels.map(({ label, index }) => {
					const isRightEdge = index === bucketCount - 1;
					const isLeftEdge = index === 0;
					const hideForIndicator =
						alwaysShowViewportLabel &&
						viewportIndicatorPercent !== null &&
						viewportIndicatorLabel &&
						((isRightEdge && viewportIndicatorPercent >= 88) ||
							(isLeftEdge && viewportIndicatorPercent <= 12));

					return (
						<span
							key={`${label}-${index}`}
							className="absolute text-3xs font-mono"
							style={{
								color: theme.colors.textDim,
								left: isLeftEdge ? '0' : isRightEdge ? 'auto' : `${(index / divisor) * 100}%`,
								right: isRightEdge ? '0' : 'auto',
								transform: index > 0 && index < bucketCount - 1 ? 'translateX(-50%)' : 'none',
								opacity: hideForIndicator ? 0 : 1,
								transition: hideForIndicator !== undefined ? 'opacity 0.15s ease-out' : undefined,
							}}
						>
							{label}
						</span>
					);
				})}
				{viewportIndicatorPercent !== null &&
					viewportIndicatorLabel &&
					(alwaysShowViewportLabel ||
						(viewportIndicatorPercent > 12 && viewportIndicatorPercent < 88)) && (
						<span
							className="absolute text-3xs font-mono"
							data-testid="viewport-indicator-label"
							style={{
								color: theme.colors.error,
								left:
									alwaysShowViewportLabel && viewportIndicatorPercent <= 12
										? `${viewportIndicatorPercent}%`
										: alwaysShowViewportLabel && viewportIndicatorPercent >= 88
											? 'auto'
											: `${viewportIndicatorPercent}%`,
								right: alwaysShowViewportLabel && viewportIndicatorPercent >= 88 ? '0' : 'auto',
								transform:
									alwaysShowViewportLabel &&
									(viewportIndicatorPercent <= 12 || viewportIndicatorPercent >= 88)
										? 'none'
										: 'translateX(-50%)',
								transition: 'left 0.15s ease-out',
							}}
						>
							{viewportIndicatorLabel}
						</span>
					)}
			</div>
		</div>
	);
};

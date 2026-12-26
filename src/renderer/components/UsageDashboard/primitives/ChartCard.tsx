/**
 * ChartCard - shared card chrome for Usage Dashboard charts: surface background,
 * header row with heading + optional subtitle / right-side controls / legend,
 * optional empty state, and optional footer.
 */

import { memo, type CSSProperties, type ReactNode } from 'react';
import type { Theme } from '../../../types';
import { BAR_STRIPES } from './HorizontalBarList';

export interface ChartLegendItem {
	label: string;
	color: string;
	/** Render a thin line swatch instead of a square (e.g. for overlay lines). */
	line?: boolean;
	/** Diagonal stripes, matching a striped series. */
	striped?: boolean;
}

export interface ChartCardProps {
	theme: Theme;
	title?: ReactNode;
	/** Extra inline content beside the title (e.g. "per day"). */
	titleSuffix?: ReactNode;
	subtitle?: ReactNode;
	/** Right-side header content (metric toggle, switch, note, etc.). */
	headerRight?: ReactNode;
	/** Simple swatch legend shown on the right of the header when `headerRight` is omitted. */
	legend?: ChartLegendItem[];
	headingLevel?: 'h3' | 'h4';
	headingClassName?: string;
	headingStyle?: CSSProperties;
	headerClassName?: string;
	/** Render an empty state instead of children. */
	empty?: boolean;
	emptyMessage?: ReactNode;
	emptyHeight?: number | string;
	emptyTestId?: string;
	footer?: ReactNode;
	children?: ReactNode;
	className?: string;
	style?: CSSProperties;
	testId?: string;
	role?: string;
	ariaLabel?: string;
}

export const ChartCard = memo(function ChartCard({
	theme,
	title,
	titleSuffix,
	subtitle,
	headerRight,
	legend,
	headingLevel = 'h3',
	headingClassName,
	headingStyle,
	headerClassName,
	empty = false,
	emptyMessage,
	emptyHeight = 128,
	emptyTestId,
	footer,
	children,
	className = 'p-4 rounded-lg',
	style,
	testId,
	role,
	ariaLabel,
}: ChartCardProps) {
	const Heading = headingLevel;
	const defaultHeadingClass = headingLevel === 'h4' ? 'text-xs font-medium' : 'text-sm font-medium';
	const defaultHeadingColor = headingLevel === 'h4' ? theme.colors.textDim : theme.colors.textMain;

	const rightContent =
		headerRight ??
		(legend && legend.length > 0 ? (
			<div className="flex items-center gap-3 text-xs" style={{ color: theme.colors.textDim }}>
				{legend.map((item) => (
					<span key={item.label} className="flex items-center gap-1">
						<span
							className={
								item.line ? 'inline-block w-3 h-0.5' : 'inline-block w-2.5 h-2.5 rounded-sm'
							}
							style={{
								backgroundColor: item.color,
								backgroundImage: item.striped ? BAR_STRIPES : undefined,
							}}
						/>
						{item.label}
					</span>
				))}
			</div>
		) : null);

	const hasHeader = title !== undefined || rightContent !== null;

	return (
		<div
			className={className}
			style={{ backgroundColor: theme.colors.bgMain, ...style }}
			data-testid={testId}
			role={role}
			aria-label={ariaLabel}
		>
			{hasHeader && (
				<div
					className={
						headerClassName ??
						`flex flex-wrap items-center justify-between gap-2 ${subtitle ? 'mb-1' : 'mb-3'}`
					}
				>
					{title !== undefined && (
						<Heading
							className={headingClassName ?? defaultHeadingClass}
							style={{ color: defaultHeadingColor, ...headingStyle }}
						>
							{title}
							{titleSuffix}
						</Heading>
					)}
					{rightContent}
				</div>
			)}

			{subtitle && (
				<div className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
					{subtitle}
				</div>
			)}

			{empty ? (
				<div
					className="flex items-center justify-center text-sm"
					style={{
						height: emptyHeight,
						color: theme.colors.textDim,
					}}
					data-testid={emptyTestId}
				>
					{emptyMessage}
				</div>
			) : (
				children
			)}

			{footer}
		</div>
	);
});

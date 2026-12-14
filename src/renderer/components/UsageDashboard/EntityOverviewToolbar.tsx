/**
 * EntityOverviewToolbar - shared filter + tile-zoom + sort toolbar for the
 * Usage Dashboard's tile grids (`AgentOverviewCards`, `GroupOverviewCards`).
 */

import { type ReactNode, type Ref } from 'react';
import { Minus, Plus } from 'lucide-react';
import type { Theme } from '../../types';
import { FilterInput } from '../ui/FilterInput';
import { ScaleControl, type ScaleControlProps } from '../ui/ScaleControl';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';

export interface EntityOverviewToolbarProps<TSort extends string> {
	theme: Theme;
	filterValue: string;
	onFilterChange: (value: string) => void;
	onFilterClear?: () => void;
	filterPlaceholder: string;
	filterAriaLabel: string;
	filterResultLabel?: string;
	filterWidth?: number | string;
	filterClassName?: string;
	filterInputRef?: Ref<HTMLInputElement>;
	/** Controls rendered before the filter input (e.g. group/provider selects). */
	leadingControls?: ReactNode;
	/** Controls rendered after the filter input (e.g. Active only toggle). */
	trailingControls?: ReactNode;
	/** Wrap the left control cluster on narrow viewports. */
	wrapLeftControls?: boolean;
	tileScale: ScaleControlProps['control'];
	scaleTestId: string;
	sortMode: TSort;
	onSortChange: (value: TSort) => void;
	sortOptions: SegmentedOption<TSort>[];
	sortAriaLabel: string;
	sortTestId: string;
}

export function EntityOverviewToolbar<TSort extends string>({
	theme,
	filterValue,
	onFilterChange,
	onFilterClear,
	filterPlaceholder,
	filterAriaLabel,
	filterResultLabel,
	filterWidth = 240,
	filterClassName,
	filterInputRef,
	leadingControls,
	trailingControls,
	wrapLeftControls = false,
	tileScale,
	scaleTestId,
	sortMode,
	onSortChange,
	sortOptions,
	sortAriaLabel,
	sortTestId,
}: EntityOverviewToolbarProps<TSort>) {
	const filterControl = (
		<FilterInput
			ref={filterInputRef}
			theme={theme}
			value={filterValue}
			onChange={onFilterChange}
			onClear={onFilterClear}
			placeholder={filterPlaceholder}
			ariaLabel={filterAriaLabel}
			resultLabel={filterResultLabel}
			width={filterWidth}
			className={filterClassName}
		/>
	);

	return (
		<div className="flex items-center justify-between gap-3 flex-wrap">
			{leadingControls || trailingControls ? (
				<div className={`flex items-center gap-2 min-w-0 ${wrapLeftControls ? 'flex-wrap' : ''}`}>
					{leadingControls}
					{filterControl}
					{trailingControls}
				</div>
			) : (
				filterControl
			)}

			{/* Centered in the free space between the filters and the sort pills
			    rather than crowding either: the control belongs to the grid, not
			    to the filtering or the ordering. */}
			<div className="flex-1 flex justify-center">
				<ScaleControl
					theme={theme}
					control={tileScale}
					decreaseIcon={Minus}
					increaseIcon={Plus}
					subject="tile size"
					shortcutHint={{ decrease: '-', increase: '+', reset: '0' }}
					size="sm"
					showReset={false}
					testId={scaleTestId}
				/>
			</div>

			<div className="flex items-center gap-2 min-w-0">
				<span className="text-xs shrink-0" style={{ color: theme.colors.textDim }}>
					Sort by:
				</span>
				<SegmentedControl
					value={sortMode}
					onChange={onSortChange}
					options={sortOptions}
					theme={theme}
					ariaLabel={sortAriaLabel}
					testId={sortTestId}
				/>
			</div>
		</div>
	);
}

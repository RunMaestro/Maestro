/**
 * SimpleDataTable - Shared sortable, zebra-striped, sticky-header HTML table
 * primitive for lightweight tabular file previews (`CsvTableRenderer` and
 * `JsonlViewer`).
 *
 * Keeps font sizing in relative `em` units so the surrounding FilePreview
 * typography setting and Cmd+= zoom propagate automatically.
 */

import React, { Fragment, type ReactNode } from 'react';
import { ChevronUp, ChevronDown } from 'lucide-react';
import type { Theme } from '../../../types';

export type SimpleTableSortDirection = 'asc' | 'desc';

export interface SimpleTableColumn {
	/** Unique column key. */
	key: string;
	/** Display header text. */
	label: string;
	/** Text alignment for header and cells. Defaults to 'left'. */
	align?: 'left' | 'right';
}

export interface SimpleTableSort<TKey extends string | number = string> {
	column: TKey;
	direction: SimpleTableSortDirection;
}

export interface SimpleDataTableProps<TRow> {
	theme: Theme;
	columns: readonly SimpleTableColumn[];
	rows: readonly TRow[];
	/** Stable React key for each row. */
	getRowKey: (row: TRow, rowIndex: number) => React.Key;
	/** Content for the leading `#` row-number column. Defaults to `rowIndex + 1`. */
	renderRowNumber?: (row: TRow, rowIndex: number) => ReactNode;
	/** Cell content renderer for `(row, column, colIndex)`. */
	renderCell: (row: TRow, column: SimpleTableColumn, colIndex: number) => ReactNode;
	/** Optional native tooltip (`title`) for a cell. */
	getCellTitle?: (row: TRow, column: SimpleTableColumn, colIndex: number) => string | undefined;
	/** Optional extra inline styles for a cell (e.g. dimmed/italic nested objects). */
	getCellStyle?: (
		row: TRow,
		column: SimpleTableColumn,
		colIndex: number
	) => React.CSSProperties | undefined;
	/** Active sort column key and direction, or null when unsorted. */
	sort: { columnKey: string; direction: SimpleTableSortDirection } | null;
	/** Called when a column header is clicked. */
	onSortClick: (columnKey: string, colIndex: number) => void;
	/** Sticky header z-index (optional). */
	headerZIndex?: number;
	/** Row interaction handlers. */
	rowCursor?: 'default' | 'pointer';
	onRowMouseDown?: (e: React.MouseEvent<HTMLTableRowElement>, row: TRow, rowIndex: number) => void;
	onRowClick?: (row: TRow, rowIndex: number) => void;
	onRowDoubleClick?: (row: TRow, rowIndex: number) => void;
	/** Optional expandable detail row rendered immediately beneath a data row. */
	renderExpandedRow?: (row: TRow, rowIndex: number) => ReactNode;
}

/** Cycle an optional sort state: none -> asc -> desc -> none. */
export function toggleSimpleTableSort<TKey extends string | number>(
	prev: SimpleTableSort<TKey> | null,
	column: TKey
): SimpleTableSort<TKey> | null {
	if (prev?.column === column) {
		return prev.direction === 'asc' ? { column, direction: 'desc' } : null;
	}
	return { column, direction: 'asc' };
}

export function SimpleDataTable<TRow>({
	theme,
	columns,
	rows,
	getRowKey,
	renderRowNumber,
	renderCell,
	getCellTitle,
	getCellStyle,
	sort,
	onSortClick,
	headerZIndex,
	rowCursor = 'default',
	onRowMouseDown,
	onRowClick,
	onRowDoubleClick,
	renderExpandedRow,
}: SimpleDataTableProps<TRow>) {
	return (
		<table
			className="w-full"
			style={{
				borderCollapse: 'collapse',
				fontSize: '1em',
			}}
		>
			<thead>
				<tr>
					<th
						style={{
							padding: '8px 12px',
							textAlign: 'right',
							backgroundColor: theme.colors.bgActivity,
							borderBottom: `2px solid ${theme.colors.border}`,
							borderRight: `1px solid ${theme.colors.border}`,
							color: theme.colors.textDim,
							fontWeight: 'normal',
							fontSize: '0.85em',
							position: 'sticky',
							top: 0,
							userSelect: 'none',
							minWidth: '48px',
							zIndex: headerZIndex,
						}}
					>
						#
					</th>
					{columns.map((col, i) => {
						const isSorted = sort?.columnKey === col.key;
						return (
							<th
								key={col.key}
								onClick={() => onSortClick(col.key, i)}
								style={{
									padding: '8px 12px',
									textAlign: col.align ?? 'left',
									backgroundColor: isSorted ? theme.colors.accent + '20' : theme.colors.bgActivity,
									borderBottom: `2px solid ${theme.colors.border}`,
									borderRight:
										i < columns.length - 1 ? `1px solid ${theme.colors.border}` : undefined,
									color: theme.colors.textMain,
									fontWeight: 600,
									cursor: 'pointer',
									position: 'sticky',
									top: 0,
									userSelect: 'none',
									whiteSpace: 'nowrap',
									zIndex: headerZIndex,
								}}
							>
								<span className="inline-flex items-center gap-1">
									{col.label}
									{isSorted &&
										(sort.direction === 'asc' ? (
											<ChevronUp
												className="w-3 h-3 inline-block"
												style={{ color: theme.colors.accent }}
											/>
										) : (
											<ChevronDown
												className="w-3 h-3 inline-block"
												style={{ color: theme.colors.accent }}
											/>
										))}
								</span>
							</th>
						);
					})}
				</tr>
			</thead>
			<tbody>
				{rows.map((row, rowIdx) => {
					const expanded = renderExpandedRow?.(row, rowIdx);
					return (
						<Fragment key={getRowKey(row, rowIdx)}>
							<tr
								style={{
									backgroundColor:
										rowIdx % 2 === 0 ? 'transparent' : theme.colors.bgActivity + '60',
									cursor: rowCursor,
								}}
								className="hover:brightness-110 transition-[filter] duration-75"
								onMouseDown={onRowMouseDown ? (e) => onRowMouseDown(e, row, rowIdx) : undefined}
								onClick={onRowClick ? () => onRowClick(row, rowIdx) : undefined}
								onDoubleClick={onRowDoubleClick ? () => onRowDoubleClick(row, rowIdx) : undefined}
							>
								<td
									style={{
										padding: '6px 12px',
										textAlign: 'right',
										borderRight: `1px solid ${theme.colors.border}`,
										color: theme.colors.textDim,
										fontSize: '0.85em',
										userSelect: 'none',
									}}
								>
									{renderRowNumber ? renderRowNumber(row, rowIdx) : rowIdx + 1}
								</td>
								{columns.map((col, colIdx) => (
									<td
										key={col.key}
										style={{
											padding: '6px 12px',
											textAlign: col.align ?? 'left',
											borderRight:
												colIdx < columns.length - 1
													? `1px solid ${theme.colors.border}`
													: undefined,
											color: theme.colors.textMain,
											whiteSpace: 'nowrap',
											maxWidth: '400px',
											overflow: 'hidden',
											textOverflow: 'ellipsis',
											...getCellStyle?.(row, col, colIdx),
										}}
										title={getCellTitle?.(row, col, colIdx)}
									>
										{renderCell(row, col, colIdx)}
									</td>
								))}
							</tr>
							{expanded && (
								<tr>
									<td
										colSpan={columns.length + 1}
										style={{
											padding: '8px 16px 12px 56px',
											backgroundColor: theme.colors.bgActivity + '30',
										}}
									>
										{expanded}
									</td>
								</tr>
							)}
						</Fragment>
					);
				})}
			</tbody>
		</table>
	);
}

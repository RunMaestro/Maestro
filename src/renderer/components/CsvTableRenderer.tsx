import { useMemo, useState, useEffect } from 'react';
import type { Theme } from '../types';
import { highlightMatches } from '../utils/highlightMatches';
import { CsvRowDetailModal } from './CsvRowDetailModal';
import { isCoarsePointer } from '../utils/touch';
import { PREVIEW_SCROLLER_ATTR } from './FilePreview/filePreviewUtils';
import {
	SimpleDataTable,
	toggleSimpleTableSort,
	type SimpleTableColumn,
	type SimpleTableSort,
	type SimpleTableSortDirection,
} from './FilePreview/shared/SimpleDataTable';

/**
 * Typography note: this viewer sets no font-family and sizes everything in
 * `em`, on purpose.
 *
 * It renders INSIDE the File Preview pane, which already applies the File
 * Preview font and size to its content box - so inheriting is what makes that
 * setting reach a CSV file. It previously hard-coded a monospace stack and
 * px sizes, which meant the setting silently did nothing here and Cmd+= did
 * not resize it. Every size below is relative to the pane, so both follow
 * automatically.
 */
interface CsvTableRendererProps {
	content: string;
	theme: Theme;
	delimiter?: string;
	searchQuery?: string;
	onMatchCount?: (count: number) => void;
}

const MAX_DISPLAY_ROWS = 500;

type SortDirection = SimpleTableSortDirection;
type SortState = SimpleTableSort<number>;

/**
 * Parse delimited content into rows of cells, handling quoted fields.
 * Supports comma (CSV) and tab (TSV) delimiters.
 */
function parseCsv(content: string, delimiter = ','): string[][] {
	const rows: string[][] = [];
	let current = '';
	let inQuotes = false;
	let row: string[] = [];

	for (let i = 0; i < content.length; i++) {
		const ch = content[i];
		const next = content[i + 1];

		if (inQuotes) {
			if (ch === '"' && next === '"') {
				// Escaped quote
				current += '"';
				i++;
			} else if (ch === '"') {
				inQuotes = false;
			} else {
				current += ch;
			}
		} else {
			if (ch === '"') {
				inQuotes = true;
			} else if (ch === delimiter) {
				row.push(current);
				current = '';
			} else if (ch === '\r' && next === '\n') {
				row.push(current);
				current = '';
				if (row.length > 0) rows.push(row);
				row = [];
				i++; // skip \n
			} else if (ch === '\n') {
				row.push(current);
				current = '';
				if (row.length > 0) rows.push(row);
				row = [];
			} else {
				current += ch;
			}
		}
	}

	// Final field/row
	if (current || row.length > 0) {
		row.push(current);
		rows.push(row);
	}

	return rows;
}

/**
 * Detect if a cell value looks numeric (for right-alignment).
 */
function isNumericValue(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed === '') return false;
	// Match: optional currency/sign prefix, digits with optional commas, optional decimal, optional suffix
	return /^[($\-]*[\d,]+(\.\d+)?[%)]*$/.test(trimmed);
}

/**
 * Determine column alignment based on data content.
 * A column is right-aligned if >50% of non-empty data cells are numeric.
 */
function detectColumnAlignments(dataRows: string[][], columnCount: number): ('left' | 'right')[] {
	const alignments: ('left' | 'right')[] = new Array(columnCount).fill('left');

	for (let col = 0; col < columnCount; col++) {
		let numericCount = 0;
		let nonEmptyCount = 0;

		for (const row of dataRows) {
			const val = row[col]?.trim() ?? '';
			if (val !== '') {
				nonEmptyCount++;
				if (isNumericValue(val)) numericCount++;
			}
		}

		if (nonEmptyCount > 0 && numericCount / nonEmptyCount > 0.5) {
			alignments[col] = 'right';
		}
	}

	return alignments;
}

/**
 * Compare values for sorting, handling numeric vs string.
 */
function compareValues(a: string, b: string, direction: SortDirection): number {
	const aVal = a.trim();
	const bVal = b.trim();

	// Empty values sort last
	if (aVal === '' && bVal === '') return 0;
	if (aVal === '') return 1;
	if (bVal === '') return -1;

	// Try numeric comparison
	const aNum = parseFloat(aVal.replace(/[,$%()]/g, ''));
	const bNum = parseFloat(bVal.replace(/[,$%()]/g, ''));

	if (!isNaN(aNum) && !isNaN(bNum)) {
		return direction === 'asc' ? aNum - bNum : bNum - aNum;
	}

	// Fall back to string comparison
	const cmp = aVal.localeCompare(bVal, undefined, { sensitivity: 'base' });
	return direction === 'asc' ? cmp : -cmp;
}

export function CsvTableRenderer({
	content,
	theme,
	delimiter = ',',
	searchQuery,
	onMatchCount,
}: CsvTableRendererProps) {
	const [sort, setSort] = useState<SortState | null>(null);
	// Index into the currently displayed rows, not the source file: sorting or
	// filtering while the modal is open would otherwise point it at a stale row.
	const [detailRowIndex, setDetailRowIndex] = useState<number | null>(null);
	const query = (searchQuery?.trim() ?? '').slice(0, 200);

	const allRows = useMemo(() => parseCsv(content, delimiter), [content, delimiter]);

	const headerRow = allRows[0] ?? [];
	const columnCount = useMemo(
		() => allRows.reduce((max, row) => Math.max(max, row.length), 0),
		[allRows]
	);
	const dataRows = useMemo(() => allRows.slice(1), [allRows]);

	// Filter rows by search query (match any cell, case-insensitive)
	const filteredRows = useMemo(() => {
		if (!query) return dataRows;
		const lowerQuery = query.toLowerCase();
		return dataRows.filter((row) => row.some((cell) => cell.toLowerCase().includes(lowerQuery)));
	}, [dataRows, query]);

	const totalDataRows = dataRows.length;
	const isTruncated = filteredRows.length > MAX_DISPLAY_ROWS;

	const alignments = useMemo(
		() => detectColumnAlignments(dataRows.slice(0, 100), columnCount),
		[dataRows, columnCount]
	);

	const sortedRows = useMemo(() => {
		const rows = isTruncated ? filteredRows.slice(0, MAX_DISPLAY_ROWS) : filteredRows;
		if (!sort) return rows;
		return [...rows].sort((a, b) =>
			compareValues(a[sort.column] ?? '', b[sort.column] ?? '', sort.direction)
		);
	}, [filteredRows, sort, isTruncated]);

	// Clamp against the live row list: changing the sort or the search query
	// while the detail modal is open can shrink the displayed rows out from
	// under it.
	const detailIndex =
		detailRowIndex === null ? -1 : Math.min(detailRowIndex, sortedRows.length - 1);
	const detailRow = detailIndex >= 0 ? sortedRows[detailIndex] : undefined;

	// Report match count back to FilePreview
	useEffect(() => {
		onMatchCount?.(query ? filteredRows.length : 0);
	}, [filteredRows.length, query, onMatchCount]);

	const handleHeaderClick = (_key: string, colIndex: number) => {
		setSort((prev) => toggleSimpleTableSort(prev, colIndex));
	};

	const tableColumns = useMemo<SimpleTableColumn[]>(
		() =>
			Array.from({ length: columnCount }, (_, i) => ({
				key: String(i),
				label: headerRow[i] ?? '',
				align: alignments[i] ?? 'left',
			})),
		[columnCount, headerRow, alignments]
	);

	if (allRows.length === 0) {
		return (
			<div
				className="flex items-center justify-center h-full text-sm"
				style={{ color: theme.colors.textDim }}
			>
				Empty CSV file
			</div>
		);
	}

	return (
		<div className="csv-table-renderer flex flex-col flex-1 min-h-0 p-4 phone:p-0">
			{isTruncated && (
				<div
					className="shrink-0 px-4 py-2 mb-3 flex items-center gap-2 text-sm rounded"
					style={{
						backgroundColor: theme.colors.warning + '20',
						border: `1px solid ${theme.colors.warning}40`,
						color: theme.colors.warning,
					}}
				>
					Showing {MAX_DISPLAY_ROWS.toLocaleString()} of {filteredRows.length.toLocaleString()}
					{query ? ' matching' : ''} rows
				</div>
			)}
			{/* The table scrolls itself on both axes: a sticky header pins to its
			    nearest scrolling ancestor, and a horizontal-only wrapper would be that
			    ancestor while never scrolling vertically, so the header would scroll
			    away with the rows. */}
			<div
				className="min-h-0 overflow-auto rounded scrollbar-thin"
				{...{ [PREVIEW_SCROLLER_ATTR]: true }}
				style={{ border: `1px solid ${theme.colors.border}` }}
			>
				<SimpleDataTable
					theme={theme}
					columns={tableColumns}
					rows={sortedRows}
					getRowKey={(_row, rowIdx) => rowIdx}
					sort={sort ? { columnKey: String(sort.column), direction: sort.direction } : null}
					onSortClick={handleHeaderClick}
					onRowMouseDown={(e) => {
						if (e.detail > 1) e.preventDefault();
					}}
					onRowClick={(_row, rowIdx) => {
						if (isCoarsePointer()) setDetailRowIndex(rowIdx);
					}}
					onRowDoubleClick={(_row, rowIdx) => setDetailRowIndex(rowIdx)}
					getCellTitle={(row, _col, colIdx) => row[colIdx] ?? ''}
					renderCell={(row, _col, colIdx) =>
						query
							? highlightMatches(row[colIdx] ?? '', query, theme.colors.accent)
							: (row[colIdx] ?? '')
					}
				/>
			</div>
			<div
				className="mt-2 text-xs flex flex-wrap items-center gap-2"
				style={{ color: theme.colors.textDim }}
			>
				<span>
					{query
						? `${filteredRows.length.toLocaleString()} of ${totalDataRows.toLocaleString()} rows match`
						: `${totalDataRows.toLocaleString()} rows`}{' '}
					× {columnCount} columns
				</span>
				{sortedRows.length > 0 && (
					<span className="phone:hidden" style={{ opacity: 0.7 }}>
						· double-click a row to see it vertically
					</span>
				)}
			</div>

			{detailRow && (
				<CsvRowDetailModal
					headers={headerRow}
					row={detailRow}
					columnCount={columnCount}
					index={detailIndex}
					total={sortedRows.length}
					onNavigate={setDetailRowIndex}
					onClose={() => setDetailRowIndex(null)}
					theme={theme}
				/>
			)}
		</div>
	);
}

import { useState, useMemo, useCallback, useEffect, memo } from 'react';
import {
	Braces,
	ChevronRight,
	ChevronDown,
	Copy,
	Check,
	ChevronUp,
	List,
	Table2,
} from 'lucide-react';
import type { Theme } from '../types';
import { CollapsibleJsonViewer } from './CollapsibleJsonViewer';
import { parseJq, evaluateJq, JqError } from '../utils/jqFilter';
import type { JqExpr } from '../utils/jqFilter';
import { useDebouncedValue } from '../hooks/utils/useThrottle';
import { safeClipboardWrite } from '../utils/clipboard';
import { flashCopiedToClipboard } from '../utils/flashCopiedToClipboard';
import { PREVIEW_SCROLLER_ATTR } from './FilePreview/filePreviewUtils';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { formatCount } from '../../shared/formatters';
import {
	DataGrid,
	dataGridColumnWidth,
	type DataGridCell,
	type DataGridColumn,
	type DataGridSort,
} from './ui/DataGrid';
import { DataSummaryCount, DataSummaryFacts, DataSummaryStrip } from './ui/DataSummaryStrip';
import { GhostIconButton } from './ui/GhostIconButton';
import { HeaderActionButton } from './ui/HeaderActionButton';
import { RecordDetailModal, type RecordDetailField } from './ui/RecordDetailModal';
import { SegmentedControl, type SegmentedOption } from './ui/SegmentedControl';

/**
 * Typography note: this viewer sets no font-family and sizes everything in
 * `em`, on purpose.
 *
 * It renders INSIDE the File Preview pane, which already applies the File
 * Preview font and size to its content box - so inheriting is what makes that
 * setting reach a JSONL/JSON file. It previously hard-coded a monospace stack and
 * px sizes, which meant the setting silently did nothing here and Cmd+= did
 * not resize it. Every size below is relative to the pane, so both follow
 * automatically.
 */
interface JsonlViewerProps {
	content: string;
	theme: Theme;
	searchQuery?: string;
	jqFilter?: string;
	/** 'jsonl' splits by line; 'json' parses the entire content as one document */
	parseMode?: 'jsonl' | 'json';
	onMatchCount?: (count: number) => void;
	onJqError?: (error: string | null) => void;
}

interface ParsedLine {
	index: number;
	raw: string;
	data: unknown;
	error: string | null;
}

interface FilteredLine {
	line: ParsedLine;
	results: unknown[] | null;
}

type ViewMode = 'tree' | 'table';

/**
 * Lines the tree view draws at most. Each tree row is a real element (and an
 * expanded one a whole JSON tree), so the cap stays there. The table view is
 * virtualized and shows every line.
 */
const MAX_DISPLAY_LINES = 500;
const FILTER_DEBOUNCE_MS = 200;
const SCHEMA_SAMPLE_SIZE = 50;
const TABLE_SCHEMA_THRESHOLD = 0.6;

// ── JSONL parsing ────────────────────────────────────────────────────────────

function parseJsonlLines(content: string): ParsedLine[] {
	const lines: ParsedLine[] = [];
	const rawLines = content.split('\n');
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i].trim();
		if (raw === '') continue;
		try {
			lines.push({ index: i + 1, raw, data: JSON.parse(raw), error: null });
		} catch (e) {
			lines.push({
				index: i + 1,
				raw,
				data: null,
				error: e instanceof Error ? e.message : 'Invalid JSON',
			});
		}
	}
	return lines;
}

function parseJsonDocument(content: string): ParsedLine[] {
	try {
		return [{ index: 1, raw: content, data: JSON.parse(content), error: null }];
	} catch (e) {
		return [
			{
				index: 1,
				raw: content,
				data: null,
				error: e instanceof Error ? e.message : 'Invalid JSON',
			},
		];
	}
}

function applyFilter(lines: ParsedLine[], expr: JqExpr | null): FilteredLine[] {
	if (!expr) {
		return lines.map((line) => ({ line, results: null }));
	}
	const out: FilteredLine[] = [];
	for (const line of lines) {
		if (line.error) continue;
		try {
			const results = evaluateJq(expr, line.data);
			if (results.length > 0) {
				out.push({ line, results });
			}
		} catch {
			// Filter evaluation error - skip line
		}
	}
	return out;
}

// ── Schema detection for table view ──────────────────────────────────────────

interface SchemaInfo {
	columns: string[];
	isTabular: boolean;
}

function detectSchema(lines: FilteredLine[]): SchemaInfo {
	const sample = lines.slice(0, SCHEMA_SAMPLE_SIZE);
	const objectLines = sample.filter((fl) => {
		const data = getDisplayData(fl);
		return data !== null && typeof data === 'object' && !Array.isArray(data);
	});

	if (objectLines.length === 0 || objectLines.length / sample.length < TABLE_SCHEMA_THRESHOLD) {
		return { columns: [], isTabular: false };
	}

	const keyCounts = new Map<string, number>();
	for (const fl of objectLines) {
		const data = getDisplayData(fl) as Record<string, unknown>;
		for (const key of Object.keys(data)) {
			keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
		}
	}

	const columns = Array.from(keyCounts.entries())
		.filter(([, count]) => count / objectLines.length >= TABLE_SCHEMA_THRESHOLD)
		.sort((a, b) => b[1] - a[1])
		.map(([key]) => key);

	return { columns, isTabular: columns.length >= 2 };
}

function getDisplayData(fl: FilteredLine): unknown {
	return fl.results !== null
		? fl.results.length === 1
			? fl.results[0]
			: fl.results
		: fl.line.data;
}

// ── Inline value renderer for collapsed one-liners ───────────────────────────

function formatPreview(value: unknown, maxLen: number): string {
	const s = JSON.stringify(value);
	if (s === undefined) return 'undefined';
	if (s.length <= maxLen) return s;
	return s.substring(0, maxLen) + '…';
}

/** The object a line shows, or null when it shows something else (an array, a scalar). */
function asRecord(data: unknown): Record<string, unknown> | null {
	return data !== null && typeof data === 'object' && !Array.isArray(data)
		? (data as Record<string, unknown>)
		: null;
}

/**
 * A key's value on a line's object, or undefined. Only the object's own keys
 * count, so a column named `constructor` stays blank on a line without one
 * instead of showing the inherited function.
 */
function ownField(data: unknown, key: string): unknown {
	const record = asRecord(data);
	return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * One table cell. A missing key is blank; null and nested values render dim
 * and italic (the grid's placeholder style) so they never read like data text.
 */
export function jsonlGridCell(value: unknown): DataGridCell {
	if (value === undefined) return { text: '' };
	if (value === null) return { text: 'null', placeholder: true };
	if (typeof value === 'object') return { text: JSON.stringify(value), placeholder: true };
	return { text: String(value) };
}

/**
 * A line as the record view lists it: every key of the object (not only the
 * table's columns), nested values pretty-printed in full. A line that is not
 * an object is one field, `value`.
 */
export function jsonlRecordFields(data: unknown): RecordDetailField[] {
	const record = asRecord(data);
	const entries: [string, unknown][] = record ? Object.entries(record) : [['value', data]];
	return entries.map(([key, value]) => {
		if (value === null || value === undefined) {
			return { key, value: String(value), placeholder: true };
		}
		if (typeof value === 'object') return { key, value: JSON.stringify(value, null, 2) };
		return { key, value: String(value) };
	});
}

/**
 * The table's rows in a sort's order: numbers numerically, everything else as
 * case-insensitive text, missing and null values last in either direction.
 * Every line is in memory, so the whole set is sorted, not a loaded page.
 */
export function sortJsonlLines<T extends { data: unknown }>(
	lines: readonly T[],
	sort: DataGridSort | null
): readonly T[] {
	if (!sort) return lines;
	return [...lines].sort((a, b) => {
		const aVal = ownField(a.data, sort.column);
		const bVal = ownField(b.data, sort.column);

		if (aVal == null && bVal == null) return 0;
		if (aVal == null) return 1;
		if (bVal == null) return -1;

		if (typeof aVal === 'number' && typeof bVal === 'number') {
			return sort.direction === 'asc' ? aVal - bVal : bVal - aVal;
		}
		const cmp = String(aVal).localeCompare(String(bVal), undefined, { sensitivity: 'base' });
		return sort.direction === 'asc' ? cmp : -cmp;
	});
}

function isNumericColumn(lines: FilteredLine[], column: string): boolean {
	let numCount = 0;
	let totalCount = 0;
	const sample = lines.slice(0, 100);
	for (const fl of sample) {
		const val = ownField(getDisplayData(fl), column);
		if (val !== null && val !== undefined && val !== '') {
			totalCount++;
			if (typeof val === 'number') numCount++;
		}
	}
	return totalCount > 0 && numCount / totalCount > 0.5;
}

// ── Copy button ──────────────────────────────────────────────────────────────

const CopyLineButton = memo(({ value, theme }: { value: unknown; theme: Theme }) => {
	const [copied, setCopied] = useState(false);
	const handleCopy = useCallback(
		async (e: React.MouseEvent) => {
			e.stopPropagation();
			const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
			const ok = await safeClipboardWrite(text);
			if (ok) {
				setCopied(true);
				setTimeout(() => setCopied(false), 1500);
			}
		},
		[value]
	);

	return (
		<button
			onClick={handleCopy}
			className="p-0.5 rounded opacity-0 group-hover/line:opacity-50 hover:!opacity-100 transition-opacity"
			style={{ color: theme.colors.textDim }}
			title="Copy line"
		>
			{copied ? (
				<Check className="w-3.5 h-3.5" style={{ color: theme.colors.success }} />
			) : (
				<Copy className="w-3.5 h-3.5" />
			)}
		</button>
	);
});
CopyLineButton.displayName = 'CopyLineButton';

// ── Single JSONL tree row ────────────────────────────────────────────────────

interface JsonlRowProps {
	filteredLine: FilteredLine;
	theme: Theme;
	isExpanded: boolean;
	onToggle: () => void;
}

const JsonlRow = memo(({ filteredLine, theme, isExpanded, onToggle }: JsonlRowProps) => {
	const { line } = filteredLine;
	const displayData = getDisplayData(filteredLine);
	const isError = line.error !== null;

	return (
		<div style={{ borderBottom: `1px solid ${theme.colors.border}30` }}>
			<div
				className="group/line flex items-center gap-2 px-3 py-1.5 cursor-pointer hover:bg-white/5 transition-colors"
				onClick={onToggle}
			>
				<span
					className="flex-shrink-0 text-right select-none"
					style={{
						color: theme.colors.textDim,
						fontSize: '0.85em',
						minWidth: '36px',
					}}
				>
					{line.index}
				</span>
				<span
					className="flex-shrink-0 w-4 h-4 flex items-center justify-center"
					style={{ color: theme.colors.textDim }}
				>
					{isError ? null : isExpanded ? (
						<ChevronDown className="w-3 h-3" />
					) : (
						<ChevronRight className="w-3 h-3" />
					)}
				</span>
				<span
					className="flex-1 truncate"
					style={{
						fontSize: '0.92em',
						color: isError ? theme.colors.error : theme.colors.textMain,
					}}
				>
					{isError ? (
						<>
							<span style={{ color: theme.colors.error }}>Parse error: </span>
							<span style={{ color: theme.colors.textDim }}>{line.raw.substring(0, 120)}</span>
						</>
					) : (
						formatPreview(displayData, 200)
					)}
				</span>
				{!isError && <CopyLineButton value={displayData} theme={theme} />}
			</div>
			{isExpanded && !isError && (
				<div className="pl-14 pr-3 pb-2">
					<CollapsibleJsonViewer
						data={displayData}
						theme={theme}
						initialExpandLevel={3}
						maxStringLength={200}
					/>
				</div>
			)}
		</div>
	);
});
JsonlRow.displayName = 'JsonlRow';

// ── Table view ───────────────────────────────────────────────────────────────

interface JsonlTableProps {
	lines: FilteredLine[];
	columns: string[];
	theme: Theme;
}

/**
 * The table view, on the shared `<DataGrid>` the Parquet and SQLite viewers
 * use: virtualized, sortable, resizable. A double-click on a row (a tap on a
 * touch screen) opens it in the record view with its full nested JSON.
 */
const JsonlTable = memo(({ lines, columns, theme }: JsonlTableProps) => {
	const [sort, setSort] = useState<DataGridSort | null>(null);
	// The open record, by its line in the file: a filter or sort that lands
	// while it is open moves rows around, and the record must not change under it.
	const [detailLine, setDetailLine] = useState<number | null>(null);

	const numericColumns = useMemo(() => {
		const result = new Set<string>();
		for (const col of columns) {
			if (isNumericColumn(lines, col)) result.add(col);
		}
		return result;
	}, [lines, columns]);

	const rows = useMemo(
		() =>
			sortJsonlLines(
				lines.map((fl) => ({ index: fl.line.index, data: getDisplayData(fl) })),
				sort
			),
		[lines, sort]
	);

	const gridColumns = useMemo(
		(): DataGridColumn[] =>
			columns.map((col) => {
				const numeric = numericColumns.has(col);
				return {
					key: col,
					label: col,
					title: `${col} - click to sort`,
					initialWidth: dataGridColumnWidth(col, numeric ? 100 : 180),
					align: numeric ? 'right' : 'left',
				};
			}),
		[columns, numericColumns]
	);

	const getCell = useCallback(
		(rowPosition: number, columnPosition: number) =>
			jsonlGridCell(ownField(rows[rowPosition]?.data, columns[columnPosition])),
		[rows, columns]
	);
	const getRowLabel = useCallback(
		(rowPosition: number) => String(rows[rowPosition]?.index ?? ''),
		[rows]
	);
	const ignoreReachEnd = useCallback(() => {}, []);

	const detailPosition =
		detailLine === null ? -1 : rows.findIndex((row) => row.index === detailLine);
	const shownRow = detailPosition >= 0 ? rows[detailPosition] : null;
	// A filter that drops the open line closes the record view.
	useEffect(() => {
		if (detailLine !== null && detailPosition < 0) setDetailLine(null);
	}, [detailLine, detailPosition]);
	const openRow = useCallback(
		(rowPosition: number) => setDetailLine(rows[rowPosition]?.index ?? null),
		[rows]
	);
	const detailFields = useMemo(
		() => (shownRow ? jsonlRecordFields(shownRow.data) : []),
		[shownRow]
	);

	const copyRowJson = useCallback(async () => {
		if (!shownRow) return;
		const text = JSON.stringify(shownRow.data, null, 2);
		if (await safeClipboardWrite(text)) flashCopiedToClipboard(text);
	}, [shownRow]);

	return (
		<>
			<DataGrid
				columns={gridColumns}
				rowCount={rows.length}
				getCell={getCell}
				getRowLabel={getRowLabel}
				gutterTitle="Line number in the file"
				theme={theme}
				sort={sort}
				onSortChange={setSort}
				onOpenRow={openRow}
				onReachEnd={ignoreReachEnd}
				loadingMore={false}
				scrollerDataAttribute={PREVIEW_SCROLLER_ATTR}
				testIdPrefix="jsonl"
			/>
			{shownRow && (
				<RecordDetailModal
					fields={detailFields}
					index={detailPosition}
					total={rows.length}
					onNavigate={(next) => openRow(Math.max(0, Math.min(next, rows.length - 1)))}
					onClose={() => setDetailLine(null)}
					theme={theme}
					priority={MODAL_PRIORITIES.TABLE_ROW_DETAIL}
					resizeKey="jsonl-row-detail"
					testIdPrefix="jsonl-row-detail"
					headerActions={
						<GhostIconButton
							onClick={() => void copyRowJson()}
							title="Copy this line as JSON"
							ariaLabel="Copy this line as JSON"
							color={theme.colors.textDim}
							testId="jsonl-row-detail-copy-json"
						>
							<Copy className="w-4 h-4" />
						</GhostIconButton>
					}
				/>
			)}
		</>
	);
});
JsonlTable.displayName = 'JsonlTable';

// ── Syntax help popover ──────────────────────────────────────────────────────

export const SYNTAX_EXAMPLES = [
	{ expr: '.', desc: 'Identity (show full object)' },
	{ expr: '.fieldName', desc: 'Extract a field' },
	{ expr: '.foo.bar', desc: 'Nested field access' },
	{ expr: '.[0]', desc: 'Array index' },
	{ expr: '.[]', desc: 'Iterate all elements' },
	{ expr: 'select(.type == "error")', desc: 'Filter by field value' },
	{ expr: 'select(.msg | contains("fail"))', desc: 'Filter by substring' },
	{ expr: 'select(.status >= 400)', desc: 'Numeric comparison' },
	{ expr: 'select(.a and .b)', desc: 'Boolean AND' },
	{ expr: '.timestamp, .message', desc: 'Multiple fields' },
	{ expr: 'keys', desc: 'Show object keys' },
	{ expr: 'length', desc: 'Object/array/string length' },
	{ expr: 'has("field")', desc: 'Check field existence' },
	{ expr: '.msg | test("err.*")', desc: 'Regex match' },
	{ expr: '.items | sort_by(.name)', desc: 'Sort array by key' },
	{ expr: '.tags | unique', desc: 'Deduplicate array' },
];

// ── Main component ───────────────────────────────────────────────────────────

export function JsonlViewer({
	content,
	theme,
	searchQuery,
	jqFilter,
	parseMode = 'jsonl',
	onMatchCount,
	onJqError,
}: JsonlViewerProps) {
	const [expandedLines, setExpandedLines] = useState<Set<number>>(new Set());
	const [viewModeOverride, setViewModeOverride] = useState<ViewMode | null>(null);

	const debouncedFilter = useDebouncedValue(jqFilter ?? '', FILTER_DEBOUNCE_MS);

	const allLines = useMemo(
		() => (parseMode === 'json' ? parseJsonDocument(content) : parseJsonlLines(content)),
		[content, parseMode]
	);
	const parseErrors = useMemo(() => allLines.filter((l) => l.error !== null).length, [allLines]);

	// Parse and apply jq filter
	const { filteredLines, filterError } = useMemo(() => {
		const trimmed = debouncedFilter.trim();
		if (!trimmed) {
			return { filteredLines: applyFilter(allLines, null), filterError: null };
		}
		try {
			const expr = parseJq(trimmed);
			return { filteredLines: applyFilter(allLines, expr), filterError: null };
		} catch (e) {
			return {
				filteredLines: applyFilter(allLines, null),
				filterError: e instanceof JqError ? e.message : String(e),
			};
		}
	}, [allLines, debouncedFilter]);

	// Report jq errors to parent
	useEffect(() => {
		onJqError?.(filterError);
	}, [filterError, onJqError]);

	// Text search within filtered results
	const textSearchFiltered = useMemo(() => {
		const q = searchQuery?.trim().toLowerCase();
		if (!q) return filteredLines;
		return filteredLines.filter((fl) => {
			const raw = fl.line.raw.toLowerCase();
			if (raw.includes(q)) return true;
			if (fl.results) {
				return JSON.stringify(fl.results).toLowerCase().includes(q);
			}
			return false;
		});
	}, [filteredLines, searchQuery]);

	// Schema detection for table view
	const schema = useMemo(() => detectSchema(textSearchFiltered), [textSearchFiltered]);

	// Default to table when rows have shared structure
	// A table chosen earlier gives way to the tree while the lines lack shared
	// structure (its segment is disabled then), and comes back with it.
	const viewMode: ViewMode = !schema.isTabular ? 'tree' : (viewModeOverride ?? 'table');

	// Only the tree view is capped; the table is virtualized.
	const isTruncated = viewMode === 'tree' && textSearchFiltered.length > MAX_DISPLAY_LINES;
	const displayLines = isTruncated
		? textSearchFiltered.slice(0, MAX_DISPLAY_LINES)
		: textSearchFiltered;

	const viewModeOptions = useMemo(
		(): SegmentedOption<ViewMode>[] => [
			{ value: 'tree', label: 'Tree', title: 'Tree view', icon: <List className="w-3 h-3" /> },
			{
				value: 'table',
				label: 'Table',
				title: schema.isTabular ? 'Table view' : 'Table view (rows lack shared structure)',
				icon: <Table2 className="w-3 h-3" />,
				disabled: !schema.isTabular,
			},
		],
		[schema.isTabular]
	);

	// Report match count for text search
	useEffect(() => {
		onMatchCount?.(searchQuery?.trim() ? textSearchFiltered.length : 0);
	}, [textSearchFiltered.length, searchQuery, onMatchCount]);

	const toggleLine = useCallback((lineIndex: number) => {
		setExpandedLines((prev) => {
			const next = new Set(prev);
			if (next.has(lineIndex)) {
				next.delete(lineIndex);
			} else {
				next.add(lineIndex);
			}
			return next;
		});
	}, []);

	const expandAll = useCallback(() => {
		setExpandedLines(
			new Set(displayLines.filter((fl) => !fl.line.error).map((fl) => fl.line.index))
		);
	}, [displayLines]);

	const collapseAll = useCallback(() => {
		setExpandedLines(new Set());
	}, []);

	const filtering = debouncedFilter.trim() !== '';
	const lineWord = (count: number) => (count === 1 ? 'line' : 'lines');

	return (
		<div className="flex flex-col flex-1 min-h-0">
			{/* Summary: the same strip as the SQLite and Parquet viewers. */}
			<DataSummaryStrip
				theme={theme}
				icon={<Braces />}
				testId="jsonl-summary-strip"
				actions={
					<>
						<SegmentedControl
							value={viewMode}
							onChange={setViewModeOverride}
							options={viewModeOptions}
							theme={theme}
							ariaLabel="Show the lines as a tree or a table"
							testId="jsonl-view-mode"
						/>
						{viewMode === 'tree' && (
							<>
								<HeaderActionButton
									theme={theme}
									variant="ghost"
									icon={<ChevronDown />}
									onClick={expandAll}
									title="Expand all"
									testId="jsonl-expand-all"
								>
									Expand
								</HeaderActionButton>
								<HeaderActionButton
									theme={theme}
									variant="ghost"
									icon={<ChevronUp />}
									onClick={collapseAll}
									title="Collapse all"
									testId="jsonl-collapse-all"
								>
									Collapse
								</HeaderActionButton>
							</>
						)}
					</>
				}
			>
				<DataSummaryCount theme={theme} testId="jsonl-summary-count">
					{parseMode === 'json' && !filtering
						? 'JSON document'
						: filtering
							? `${formatCount(textSearchFiltered.length)} of ${formatCount(allLines.length)} ${lineWord(allLines.length)}`
							: `${formatCount(allLines.length)} ${lineWord(allLines.length)}`}
				</DataSummaryCount>
				{parseErrors > 0 && (
					<span className="text-xs-plus" style={{ color: theme.colors.warning }}>
						{formatCount(parseErrors)} parse error{parseErrors !== 1 ? 's' : ''}
					</span>
				)}
				<DataSummaryFacts
					theme={theme}
					facts={
						viewMode === 'table' && schema.columns.length > 0
							? [
									{
										key: 'columns',
										label: 'Columns',
										value: formatCount(schema.columns.length),
										title: 'Keys shared by most lines, shown as table columns',
									},
								]
							: []
					}
					factTestIdPrefix="jsonl-fact"
				/>
			</DataSummaryStrip>

			{/* Truncation warning */}
			{isTruncated && (
				<div
					className="flex-shrink-0 px-3 py-2 flex items-center gap-2 text-sm"
					style={{
						backgroundColor: theme.colors.warning + '20',
						border: `1px solid ${theme.colors.warning}40`,
						color: theme.colors.warning,
					}}
				>
					Showing {MAX_DISPLAY_LINES.toLocaleString()} of{' '}
					{textSearchFiltered.length.toLocaleString()}
					{debouncedFilter.trim() ? ' matching' : ''} lines
				</div>
			)}

			{/* Content area. The table view is its own scroller (the grid, which
			    pins its header); the tree view scrolls here. */}
			{displayLines.length === 0 ? (
				<div
					className="flex items-center justify-center h-32 text-sm"
					style={{ color: theme.colors.textDim }}
				>
					{debouncedFilter.trim() ? 'No lines match filter' : 'Empty JSONL file'}
				</div>
			) : viewMode === 'table' ? (
				<div className="flex-1 min-h-0">
					<JsonlTable lines={displayLines} columns={schema.columns} theme={theme} />
				</div>
			) : (
				<div
					className="flex-1 min-h-0 overflow-auto scrollbar-thin"
					{...{ [PREVIEW_SCROLLER_ATTR]: true }}
				>
					{displayLines.map((fl) => (
						<JsonlRow
							key={fl.line.index}
							filteredLine={fl}
							theme={theme}
							isExpanded={expandedLines.has(fl.line.index)}
							onToggle={() => toggleLine(fl.line.index)}
						/>
					))}
				</div>
			)}
		</div>
	);
}

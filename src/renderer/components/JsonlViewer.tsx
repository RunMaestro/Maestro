import { useState, useMemo, useCallback, useEffect, memo, Fragment } from 'react';
import { ChevronRight, ChevronDown, Copy, Check, ChevronUp, List, Table2 } from 'lucide-react';
import type { Theme } from '../types';
import { CollapsibleJsonViewer } from './CollapsibleJsonViewer';
import { parseJq, evaluateJq, JqError } from '../utils/jqFilter';
import type { JqExpr } from '../utils/jqFilter';
import { useDebouncedValue } from '../hooks/utils/useThrottle';
import { safeClipboardWrite } from '../utils/clipboard';
import { PREVIEW_SCROLLER_ATTR } from './FilePreview/filePreviewUtils';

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
type SortDirection = 'asc' | 'desc';
interface SortState {
	column: string;
	direction: SortDirection;
}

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

function formatCellValue(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return JSON.stringify(value);
}

function isNumericColumn(lines: FilteredLine[], column: string): boolean {
	let numCount = 0;
	let totalCount = 0;
	const sample = lines.slice(0, 100);
	for (const fl of sample) {
		const data = getDisplayData(fl);
		if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
			const val = (data as Record<string, unknown>)[column];
			if (val !== null && val !== undefined && val !== '') {
				totalCount++;
				if (typeof val === 'number') numCount++;
			}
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
	onRowClick: (lineIndex: number) => void;
	expandedLine: number | null;
}

const JsonlTable = memo(({ lines, columns, theme, onRowClick, expandedLine }: JsonlTableProps) => {
	const [sort, setSort] = useState<SortState | null>(null);

	const numericColumns = useMemo(() => {
		const result = new Set<string>();
		for (const col of columns) {
			if (isNumericColumn(lines, col)) result.add(col);
		}
		return result;
	}, [lines, columns]);

	const sortedLines = useMemo(() => {
		if (!sort) return lines;
		return [...lines].sort((a, b) => {
			const aData = getDisplayData(a);
			const bData = getDisplayData(b);
			const aVal =
				aData !== null && typeof aData === 'object' && !Array.isArray(aData)
					? (aData as Record<string, unknown>)[sort.column]
					: null;
			const bVal =
				bData !== null && typeof bData === 'object' && !Array.isArray(bData)
					? (bData as Record<string, unknown>)[sort.column]
					: null;

			if (aVal == null && bVal == null) return 0;
			if (aVal == null) return 1;
			if (bVal == null) return -1;

			if (typeof aVal === 'number' && typeof bVal === 'number') {
				return sort.direction === 'asc' ? aVal - bVal : bVal - aVal;
			}
			const cmp = String(aVal).localeCompare(String(bVal), undefined, { sensitivity: 'base' });
			return sort.direction === 'asc' ? cmp : -cmp;
		});
	}, [lines, sort]);

	const handleHeaderClick = useCallback((column: string) => {
		setSort((prev) => {
			if (prev?.column === column) {
				return prev.direction === 'asc' ? { column, direction: 'desc' } : null;
			}
			return { column, direction: 'asc' };
		});
	}, []);

	return (
		<div className="p-4 phone:p-0">
			{/* Sized to the table, not clipped to it: the content area above is
			    the scroller, so the border has to grow with a wide table. */}
			<div
				className="w-max min-w-full rounded"
				style={{ border: `1px solid ${theme.colors.border}` }}
			>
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
									zIndex: 1,
								}}
							>
								#
							</th>
							{columns.map((col, i) => (
								<th
									key={col}
									onClick={() => handleHeaderClick(col)}
									style={{
										padding: '8px 12px',
										textAlign: numericColumns.has(col) ? 'right' : 'left',
										backgroundColor:
											sort?.column === col ? theme.colors.accent + '20' : theme.colors.bgActivity,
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
										zIndex: 1,
									}}
								>
									<span className="inline-flex items-center gap-1">
										{col}
										{sort?.column === col &&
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
							))}
						</tr>
					</thead>
					<tbody>
						{sortedLines.map((fl, rowIdx) => {
							const data = getDisplayData(fl);
							const isObj = data !== null && typeof data === 'object' && !Array.isArray(data);
							const record = isObj ? (data as Record<string, unknown>) : null;
							const isExpanded = expandedLine === fl.line.index;

							return (
								// Fragment carries the key - when .map() returns a
								// fragment, React inspects the fragment for the key, not
								// the inner elements. The previous shorthand `<>` had
								// no key slot, so React fell back to index keys and
								// warned in dev.
								<Fragment key={fl.line.index}>
									<tr
										onClick={() => onRowClick(fl.line.index)}
										style={{
											backgroundColor:
												rowIdx % 2 === 0 ? 'transparent' : theme.colors.bgActivity + '60',
											cursor: 'pointer',
										}}
										className="hover:brightness-110 transition-[filter] duration-75"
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
											<span className="inline-flex items-center gap-1">
												<span
													className="w-3 h-3 flex items-center justify-center"
													style={{ color: theme.colors.textDim }}
												>
													{isExpanded ? (
														<ChevronDown className="w-2.5 h-2.5" />
													) : (
														<ChevronRight className="w-2.5 h-2.5" />
													)}
												</span>
												{fl.line.index}
											</span>
										</td>
										{columns.map((col, colIdx) => {
											const val = record ? record[col] : null;
											const cellText = formatCellValue(val);
											const isNested = val !== null && typeof val === 'object';
											return (
												<td
													key={col}
													style={{
														padding: '6px 12px',
														textAlign: numericColumns.has(col) ? 'right' : 'left',
														borderRight:
															colIdx < columns.length - 1
																? `1px solid ${theme.colors.border}`
																: undefined,
														color: isNested
															? theme.colors.textDim
															: val === null || val === undefined
																? theme.colors.textDim
																: theme.colors.textMain,
														whiteSpace: 'nowrap',
														maxWidth: '400px',
														overflow: 'hidden',
														textOverflow: 'ellipsis',
														fontStyle: isNested ? 'italic' : undefined,
													}}
													title={cellText}
												>
													{cellText || '\u00A0'}
												</td>
											);
										})}
									</tr>
									{isExpanded && (
										<tr>
											<td
												colSpan={columns.length + 1}
												style={{
													padding: '8px 16px 12px 56px',
													backgroundColor: theme.colors.bgActivity + '30',
												}}
											>
												<CollapsibleJsonViewer
													data={data}
													theme={theme}
													initialExpandLevel={3}
													maxStringLength={200}
												/>
											</td>
										</tr>
									)}
								</Fragment>
							);
						})}
					</tbody>
				</table>
			</div>
		</div>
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

// ── View mode toggle ─────────────────────────────────────────────────────────

function ViewModeToggle({
	mode,
	onToggle,
	isTabular,
	theme,
}: {
	mode: ViewMode;
	onToggle: (m: ViewMode) => void;
	isTabular: boolean;
	theme: Theme;
}) {
	return (
		<div
			className="flex items-center rounded-md overflow-hidden"
			style={{ border: `1px solid ${theme.colors.border}` }}
		>
			<button
				onClick={() => onToggle('tree')}
				className="flex items-center gap-1 px-2 py-1 text-xs transition-colors"
				style={{
					backgroundColor: mode === 'tree' ? theme.colors.accent + '20' : 'transparent',
					color: mode === 'tree' ? theme.colors.accent : theme.colors.textDim,
					borderRight: `1px solid ${theme.colors.border}`,
				}}
				title="Tree view"
			>
				<List className="w-3 h-3" />
				Tree
			</button>
			<button
				onClick={() => onToggle('table')}
				className="flex items-center gap-1 px-2 py-1 text-xs transition-colors"
				style={{
					backgroundColor: mode === 'table' ? theme.colors.accent + '20' : 'transparent',
					color: mode === 'table' ? theme.colors.accent : theme.colors.textDim,
					opacity: isTabular ? 1 : 0.4,
				}}
				title={isTabular ? 'Table view' : 'Table view (rows lack shared structure)'}
				disabled={!isTabular}
			>
				<Table2 className="w-3 h-3" />
				Table
			</button>
		</div>
	);
}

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
	const [expandedTableLine, setExpandedTableLine] = useState<number | null>(null);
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
	const viewMode = viewModeOverride ?? (schema.isTabular ? 'table' : 'tree');

	const isTruncated = textSearchFiltered.length > MAX_DISPLAY_LINES;
	const displayLines = isTruncated
		? textSearchFiltered.slice(0, MAX_DISPLAY_LINES)
		: textSearchFiltered;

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

	const toggleTableRow = useCallback((lineIndex: number) => {
		setExpandedTableLine((prev) => (prev === lineIndex ? null : lineIndex));
	}, []);

	const expandAll = useCallback(() => {
		setExpandedLines(
			new Set(displayLines.filter((fl) => !fl.line.error).map((fl) => fl.line.index))
		);
	}, [displayLines]);

	const collapseAll = useCallback(() => {
		setExpandedLines(new Set());
		setExpandedTableLine(null);
	}, []);

	return (
		<div className="flex flex-col flex-1 min-h-0">
			{/* Toolbar */}
			<div
				className="flex-shrink-0 flex phone:flex-wrap items-center gap-3 phone:gap-x-2 phone:gap-y-1 px-4 phone:px-2 py-1.5 whitespace-nowrap"
				style={{ borderBottom: `1px solid ${theme.colors.border}` }}
			>
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					{debouncedFilter.trim()
						? `${textSearchFiltered.length.toLocaleString()} of ${allLines.length.toLocaleString()} lines`
						: `${allLines.length.toLocaleString()} lines`}
					{parseErrors > 0 && (
						<span style={{ color: theme.colors.warning }}>
							{' '}
							({parseErrors} parse error{parseErrors !== 1 ? 's' : ''})
						</span>
					)}
					{viewMode === 'table' && schema.columns.length > 0 && (
						<span> × {schema.columns.length} columns</span>
					)}
				</span>
				<div className="flex-1" />

				{/* View mode toggle */}
				<ViewModeToggle
					mode={viewMode}
					onToggle={setViewModeOverride}
					isTabular={schema.isTabular}
					theme={theme}
				/>

				{/* Expand/Collapse (tree mode only) */}
				{viewMode === 'tree' && (
					<>
						<button
							onClick={expandAll}
							className="flex items-center gap-1 px-2 py-0.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textDim }}
							title="Expand all"
						>
							<ChevronDown className="w-3 h-3" />
							Expand
						</button>
						<button
							onClick={collapseAll}
							className="flex items-center gap-1 px-2 py-0.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textDim }}
							title="Collapse all"
						>
							<ChevronUp className="w-3 h-3" />
							Collapse
						</button>
					</>
				)}
			</div>

			{/* Truncation warning */}
			{isTruncated && (
				<div
					className="flex-shrink-0 px-4 py-2 flex items-center gap-2 text-sm"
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

			{/* Content area. It scrolls on both axes, so the table header (sticky
			    top) pins here instead of to a horizontal-only wrapper that never
			    scrolls vertically. */}
			<div
				className="flex-1 min-h-0 overflow-auto scrollbar-thin"
				{...{ [PREVIEW_SCROLLER_ATTR]: true }}
			>
				{displayLines.length === 0 ? (
					<div
						className="flex items-center justify-center h-32 text-sm"
						style={{ color: theme.colors.textDim }}
					>
						{debouncedFilter.trim() ? 'No lines match filter' : 'Empty JSONL file'}
					</div>
				) : viewMode === 'table' ? (
					<JsonlTable
						lines={displayLines}
						columns={schema.columns}
						theme={theme}
						onRowClick={toggleTableRow}
						expandedLine={expandedTableLine}
					/>
				) : (
					displayLines.map((fl) => (
						<JsonlRow
							key={fl.line.index}
							filteredLine={fl}
							theme={theme}
							isExpanded={expandedLines.has(fl.line.index)}
							onToggle={() => toggleLine(fl.line.index)}
						/>
					))
				)}
			</div>
		</div>
	);
}

import { useEffect, useRef } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw, XCircle } from 'lucide-react';
import type { Theme } from '../../types';
import type { UseTableSortResult } from '../../hooks/ui/useTableSort';
import { useElementWidth } from '../../hooks/ui/useElementWidth';
import { isCoarsePointer } from '../../utils/touch';
import { agentModePillLabel } from '../../utils/agentModeLabels';
import { AgentModePill } from '../SessionList/AgentModePill';
import { GhostIconButton } from '../ui/GhostIconButton';
import { MiniBadge } from '../ui/MiniBadge';
import { SortableTh } from '../ui/SortableTh';
import { Spinner } from '../ui/Spinner';
import {
	PROCESS_TYPE_LABELS,
	cueSourceBadgeLabel,
	summarizeProcessRows,
	type ProcessSortKey,
} from './processRows';
import { cpuMeterColor, memoryMeterColor, UsageMeter } from './UsageMeter';
import { processTypeColor } from './processTypeColor';
import { formatRuntime } from './runtime';
import type { ProcessBand, ProcessMonitorProps, ProcessRow, ProcessTableEntry } from './types';
import { formatCpu, formatMemory, NO_FIGURE } from './usageFormat';

interface Column {
	key: ProcessSortKey;
	label: string;
	/** Fixed width in px. Agent and Tab have none and share what is left. */
	width?: number;
	align?: 'right';
	/** The figure is drawn over a bar. */
	meter?: boolean;
	/** The column is dropped when the table is narrower than this. */
	minTableWidth?: number;
	title?: string;
}

const COLUMNS: readonly Column[] = [
	{ key: 'agent', label: 'Agent' },
	// Below this the Agent cell carries the tab as its second line.
	{ key: 'task', label: 'Tab', minTableWidth: 460 },
	{ key: 'type', label: 'Type', width: 96, minTableWidth: 680 },
	{ key: 'provider', label: 'Provider', width: 116, minTableWidth: 860 },
	{
		key: 'cpu',
		label: 'CPU',
		width: 112,
		meter: true,
		title:
			'CPU used by the process and everything it started. 100% is one full core, and fills the bar.',
	},
	{
		key: 'memory',
		label: 'Memory',
		width: 112,
		meter: true,
		minTableWidth: 520,
		title:
			'Memory held by the process and everything it started. The largest process fills the bar.',
	},
	{ key: 'pid', label: 'PID', width: 72, align: 'right', minTableWidth: 680 },
	{ key: 'uptime', label: 'Uptime', width: 88, align: 'right', minTableWidth: 460 },
];
const ACTIONS_WIDTH = 72;

function cellTextClass({ align, meter }: Column): string {
	if (meter) return 'font-mono whitespace-nowrap';
	return align === 'right' ? 'text-right font-mono whitespace-nowrap' : 'truncate';
}

export interface ProcessTableProps {
	theme: Theme;
	entries: ProcessTableEntry[];
	/** The memory that fills a meter: the largest process, listed or not. */
	peakMemoryBytes: number;
	/** When the processes were read. */
	sampledAt: number;
	isLoading: boolean;
	/** Shown in place of the table when there is nothing to list. */
	emptyMessage: string;
	sort: UseTableSortResult<ProcessSortKey>;
	selectedId: string | null;
	onSelect: (id: string) => void;
	onToggleBand: (bandId: string) => void;
	onOpenDetail: (row: ProcessRow) => void;
	onRequestKill: (processSessionId: string, cueRunId?: string) => void;
	onCloseModal: () => void;
	onNavigateToSession?: ProcessMonitorProps['onNavigateToSession'];
	onNavigateToGroupChat?: ProcessMonitorProps['onNavigateToGroupChat'];
}

/** The process list: one line per process, under foldable headings when grouped. */
export function ProcessTable(props: ProcessTableProps) {
	const { theme, entries, isLoading, emptyMessage, sort, selectedId, onSelect } = props;
	const containerRef = useRef<HTMLDivElement>(null);
	const selectedRef = useRef<HTMLTableRowElement>(null);
	const width = useElementWidth(containerRef);

	useEffect(() => {
		selectedRef.current?.scrollIntoView({ block: 'nearest' });
	}, [selectedId]);

	// Zero means not measured yet, which must not flash the narrow layout.
	const columns = COLUMNS.filter(
		({ minTableWidth }) => !width || !minTableWidth || width >= minTableWidth
	);

	const hasTaskColumn = columns.some(({ key }) => key === 'task');
	// Under headings, a row starts to the right of its heading's label.
	const isGrouped = entries.some(({ kind }) => kind === 'band');
	const rowIndentClass = isGrouped ? 'pl-12' : 'pl-6';

	const renderBody = () => {
		if (isLoading) {
			return (
				<div className="px-6 py-8 text-center flex items-center justify-center gap-2">
					<Spinner size={16} icon={RefreshCw} decorative />
					Loading processes...
				</div>
			);
		}
		if (entries.length === 0) {
			return <div className="px-6 py-8 text-center">{emptyMessage}</div>;
		}
		return (
			<table className="w-full table-fixed border-collapse text-xs">
				<colgroup>
					{columns.map((column) => (
						<col key={column.key} style={{ width: column.width }} />
					))}
					<col style={{ width: ACTIONS_WIDTH }} />
				</colgroup>
				<thead className="sticky top-0 z-10" style={{ backgroundColor: theme.colors.bgSidebar }}>
					<tr>
						{columns.map((column, index) => (
							<SortableTh
								key={column.key}
								columnKey={column.key}
								label={column.label}
								title={column.title}
								sortKey={sort.sortKey}
								direction={sort.direction}
								onSort={sort.toggleSort}
								theme={theme}
								align={column.align}
								className={`py-2 ${index === 0 ? 'pl-6 pr-2' : 'px-2'} ${
									column.align === 'right' ? 'text-right' : 'text-left'
								}`}
							/>
						))}
						<th aria-label="Actions" />
					</tr>
				</thead>
				<tbody>
					{entries.map((entry) => {
						const isSelected = entry.id === selectedId;
						const rowProps = {
							ref: isSelected ? selectedRef : undefined,
							'aria-selected': isSelected,
							style: {
								color: theme.colors.textMain,
								borderTop: `1px solid ${theme.colors.border}40`,
								backgroundColor: isSelected ? `${theme.colors.accent}25` : undefined,
								// Clears the sticky header when the row is scrolled to.
								scrollMarginTop: 36,
							},
						};
						return entry.kind === 'band' ? (
							<tr
								key={entry.id}
								{...rowProps}
								className="cursor-pointer row-hover"
								onClick={() => {
									onSelect(entry.id);
									props.onToggleBand(entry.id);
								}}
							>
								<BandCells
									theme={theme}
									band={entry.band}
									isCollapsed={entry.isCollapsed}
									columns={columns}
								/>
							</tr>
						) : (
							<tr
								key={entry.id}
								{...rowProps}
								className="cursor-pointer row-hover group"
								onClick={() => {
									onSelect(entry.id);
									// A finger cannot double-tap, so on touch the tap opens the detail.
									if (isCoarsePointer()) props.onOpenDetail(entry.row);
								}}
								onDoubleClick={() => props.onOpenDetail(entry.row)}
							>
								{columns.map((column, index) => (
									<td
										key={column.key}
										className={`${column.meter ? 'py-1' : 'py-1.5'} ${
											index === 0 ? `${rowIndentClass} pr-2` : 'px-2'
										} ${cellTextClass(column)}`}
									>
										<ProcessCell
											theme={theme}
											row={entry.row}
											column={column.key}
											peakMemoryBytes={props.peakMemoryBytes}
											sampledAt={props.sampledAt}
											showTaskUnderAgent={!hasTaskColumn}
										/>
									</td>
								))}
								<td className="pr-4 text-right whitespace-nowrap">
									<RowActions {...props} row={entry.row} />
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		);
	};

	return (
		<div
			ref={containerRef}
			className="overflow-y-auto flex-1 min-h-0 scrollbar-thin select-text text-sm"
			style={{ color: theme.colors.textDim }}
		>
			{renderBody()}
		</div>
	);
}

interface BandCellsProps {
	theme: Theme;
	band: ProcessBand;
	isCollapsed: boolean;
	columns: readonly Column[];
}

/** A band's heading, with its subtotals under the CPU and Memory columns. */
function BandCells({ theme, band, isCollapsed, columns }: BandCellsProps) {
	const { count, cpuPercent, memoryBytes } = summarizeProcessRows(band.rows);
	const cpuIndex = columns.findIndex((column) => column.key === 'cpu');
	const hasMemory = columns.some((column) => column.key === 'memory');
	const Chevron = isCollapsed ? ChevronRight : ChevronDown;
	const cellStyle = { backgroundColor: `${theme.colors.textDim}12` };
	// The padding lines a subtotal up with the figures inside the meters below it.
	const figureClass = 'pl-3.5 pr-2 font-mono font-semibold whitespace-nowrap';

	return (
		<>
			<td colSpan={cpuIndex} className="py-1.5 pl-4 pr-2" style={cellStyle}>
				<button
					type="button"
					aria-expanded={!isCollapsed}
					className="flex items-center gap-2 max-w-full min-h-0 font-semibold"
				>
					<Chevron
						className="w-3.5 h-3.5 flex-shrink-0"
						style={{ color: theme.colors.textDim }}
						aria-hidden="true"
					/>
					{band.emoji && <span>{band.emoji}</span>}
					<span className="truncate">{band.label}</span>
					<span className="font-normal" style={{ color: theme.colors.textDim }}>
						{count}
					</span>
				</button>
			</td>
			<td className={figureClass} style={cellStyle}>
				{formatCpu(cpuPercent)}
			</td>
			{hasMemory && (
				<td className={figureClass} style={cellStyle}>
					{formatMemory(memoryBytes)}
				</td>
			)}
			{/* The columns after the figures, plus the actions column. */}
			<td colSpan={columns.length - cpuIndex - (hasMemory ? 1 : 0)} style={cellStyle} />
		</>
	);
}

/**
 * Where the process runs. An agent's row draws the agent's own pill, as in the Left Bar; a row with
 * no agent behind it is marked only when it is not local.
 */
function ModeBadge({ theme, row }: { theme: Theme; row: ProcessRow }) {
	if (row.modeAgent) return <AgentModePill theme={theme} session={row.modeAgent} />;
	if (row.hostMode === 'local') return null;
	// The default padding makes the row taller than its neighbors.
	return (
		<MiniBadge theme={theme} label={agentModePillLabel(row.hostMode)} style={{ paddingBlock: 0 }} />
	);
}

interface ProcessCellProps {
	theme: Theme;
	row: ProcessRow;
	column: ProcessSortKey;
	peakMemoryBytes: number;
	sampledAt: number;
	/** The table is too narrow for a Tab column, so the Agent cell names the tab. */
	showTaskUnderAgent: boolean;
}

function ProcessCell({
	theme,
	row,
	column,
	peakMemoryBytes,
	sampledAt,
	showTaskUnderAgent,
}: ProcessCellProps) {
	const { process } = row;
	switch (column) {
		case 'agent':
			return (
				<span className="flex items-center gap-2" title={row.agentName}>
					<span
						className="w-2 h-2 rounded-full flex-shrink-0"
						style={{ backgroundColor: theme.colors.success }}
					/>
					<span className="min-w-0">
						<span className="block truncate">{row.agentName}</span>
						{showTaskUnderAgent && (
							<span
								className="block truncate"
								style={{ color: theme.colors.textDim }}
								title={row.taskName}
							>
								{row.taskName}
							</span>
						)}
					</span>
					<ModeBadge theme={theme} row={row} />
				</span>
			);
		case 'task':
			return <span title={row.taskName}>{row.taskName}</span>;
		case 'type':
			return (
				<span
					style={{ color: processTypeColor(row.type, theme) }}
					title={row.type === 'cue' ? cueSourceBadgeLabel(process.cueEventType) : undefined}
				>
					{PROCESS_TYPE_LABELS[row.type]}
				</span>
			);
		case 'provider':
			return <span title={row.providerLabel}>{row.providerLabel}</span>;
		case 'cpu':
			return (
				<UsageMeter
					theme={theme}
					value={process.cpuPercent}
					max={100}
					colorFor={cpuMeterColor}
					label={formatCpu(process.cpuPercent)}
					testId="cpu-meter"
				/>
			);
		case 'memory':
			return (
				<UsageMeter
					theme={theme}
					value={process.memoryBytes}
					max={peakMemoryBytes}
					colorFor={memoryMeterColor}
					label={formatMemory(process.memoryBytes)}
					testId="memory-meter"
				/>
			);
		case 'pid':
			return <span style={{ color: theme.colors.textDim }}>{process.pid}</span>;
		case 'uptime':
			return <>{process.startTime ? formatRuntime(process.startTime, sampledAt) : NO_FIGURE}</>;
	}
}

type RowActionsProps = Pick<
	ProcessTableProps,
	'theme' | 'onRequestKill' | 'onCloseModal' | 'onNavigateToSession' | 'onNavigateToGroupChat'
> & { row: ProcessRow };

function RowActions({
	theme,
	row,
	onRequestKill,
	onCloseModal,
	onNavigateToSession,
	onNavigateToGroupChat,
}: RowActionsProps) {
	const { sessionId, tabId, groupChatId, type, process } = row;

	let jump: { title: string; go: () => void } | null = null;
	if (groupChatId && onNavigateToGroupChat) {
		jump = { title: 'Jump to group chat', go: () => onNavigateToGroupChat(groupChatId) };
	} else if (sessionId && onNavigateToSession) {
		jump = {
			title: tabId ? 'Jump to tab' : 'Jump to agent',
			go: () => onNavigateToSession(sessionId, tabId, type),
		};
	}

	return (
		<span
			className={`inline-flex items-center gap-1 transition-opacity ${
				isCoarsePointer()
					? ''
					: 'opacity-0 group-hover:opacity-100 group-aria-selected:opacity-100 focus-within:opacity-100'
			}`}
			// Two quick clicks on an action are not a request for the detail view.
			onDoubleClick={(e) => e.stopPropagation()}
		>
			{jump && (
				<GhostIconButton
					title={jump.title}
					ariaLabel={jump.title}
					color={theme.colors.accent}
					onClick={(e) => {
						e.stopPropagation();
						jump.go();
						onCloseModal();
					}}
				>
					<ExternalLink className="w-3.5 h-3.5" />
				</GhostIconButton>
			)}
			<GhostIconButton
				title="Kill process"
				ariaLabel="Kill process"
				color={theme.colors.error}
				onClick={(e) => {
					e.stopPropagation();
					onRequestKill(process.sessionId, process.cueRunId);
				}}
			>
				<XCircle className="w-3.5 h-3.5" />
			</GhostIconButton>
		</span>
	);
}

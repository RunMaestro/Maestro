import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, RefreshCw, X } from 'lucide-react';
import { useCrossAgentInFlightStore } from '../../stores/crossAgentInFlightStore';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useResizableModal } from '../../hooks/ui/useResizableModal';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import type { ProcessDetailData, ProcessMonitorProps, ProcessRow } from './types';
import { buildProcessRows, summarizeProcessRows, type ProcessGrouping } from './processRows';
import { useProcessMonitorData } from './hooks/useProcessMonitorData';
import { useProcessTable } from './hooks/useProcessTable';
import { useProcessKill } from './hooks/useProcessKill';
import { useProcessKeyboardNav } from './hooks/useProcessKeyboardNav';
import { ProcessStats } from './ProcessStats';
import { ProcessTable } from './ProcessTable';
import { ProcessDetailView } from './ProcessDetailView';
import { KillConfirmDialog } from './KillConfirmDialog';
import { ResizeHandles } from '../ui/ResizeHandles';
import { KeycapLegend } from '../ui/Keycap';
import { FilterInput } from '../ui/FilterInput';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';

const GROUPING_OPTIONS: ReadonlyArray<SegmentedOption<ProcessGrouping>> = [
	{ value: 'none', label: 'None' },
	{ value: 'group', label: 'Group', title: 'Group as in the Left Bar' },
	{ value: 'agent', label: 'Agent' },
	{ value: 'provider', label: 'Provider' },
];

// Hook composition order:
//   1. useProcessMonitorData owns polling and exposes refresh.
//   2. rows are memoised from raw inputs only; how they are viewed (filter, sort,
//      grouping, folding) lives in useProcessTable.
//   3. useProcessKill receives data.refresh + a settle callback that clears the kill prompt.
//   4. useProcessKeyboardNav is stateless and walks the same entries the table draws.
export function ProcessMonitor(props: ProcessMonitorProps) {
	const {
		theme,
		sessions,
		groups,
		groupChats = [],
		onClose,
		onNavigateToSession,
		onNavigateToGroupChat,
	} = props;

	const data = useProcessMonitorData();
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [detailView, setDetailView] = useState<ProcessDetailData | null>(null);
	const [killConfirm, setKillConfirm] = useState<{
		processSessionId: string;
		cueRunId?: string;
	} | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);

	// The live consult registry. A `cross-agent-*` process id carries only a uuid,
	// so this is what turns an anonymous consult row into "Pedsidian → rc".
	const crossAgentRequests = useCrossAgentInFlightStore((s) => s.requests);
	const crossAgentRequestList = useMemo(
		() => Object.values(crossAgentRequests),
		[crossAgentRequests]
	);

	const rows = useMemo(
		() =>
			buildProcessRows({
				sessions,
				groups,
				groupChats,
				activeProcesses: data.activeProcesses,
				crossAgentRequests: crossAgentRequestList,
			}),
		[sessions, groups, groupChats, data.activeProcesses, crossAgentRequestList]
	);

	const totals = useMemo(() => summarizeProcessRows(rows), [rows]);
	const table = useProcessTable(rows);

	const kill = useProcessKill(data.refresh, () => setKillConfirm(null));

	const openProcessDetail = useCallback((row: ProcessRow) => {
		const { process } = row;
		setDetailView({
			processSessionId: process.sessionId,
			pid: process.pid,
			toolType: process.toolType,
			cwd: process.cwd,
			startTime: process.startTime || Date.now(),
			command: process.command,
			args: process.args,
			agentSessionId: row.agentSessionId,
			sessionName: row.agentName,
			processType: row.type,
			isAutoRun: row.type === 'batch',
			cueRunId: process.cueRunId,
			cueSubscriptionName: process.cueSubscriptionName,
			cueEventType: process.cueEventType,
			cueSessionName: process.cueSessionName,
			tabName: row.tabName,
			childProcesses: process.childProcesses,
			maestroEnvVars: process.maestroEnvVars,
			sshRemoteCommand: process.sshRemoteCommand,
		});
	}, []);

	const { onKeyDown } = useProcessKeyboardNav({
		entries: table.entries,
		selectedId,
		setSelectedId,
		openDetail: openProcessDetail,
		toggleBand: table.toggleBand,
		refresh: data.refresh,
	});

	// Escape: close detail view when open, then clear the filter, then close the modal. When a
	// KillConfirmDialog is mounted it registers a higher-priority layer
	// (MODAL_PRIORITIES.CONFIRM = 1000 > PROCESS_MONITOR = 550) so the dialog
	// wins Escape automatically - no killConfirm guard needed here.
	useModalLayer(MODAL_PRIORITIES.PROCESS_MONITOR, 'System Processes', () => {
		if (detailView) {
			setDetailView(null);
		} else if (table.filter) {
			table.setFilter('');
		} else {
			onClose();
		}
	});

	useEffect(() => {
		containerRef.current?.focus();
	}, []);

	// Restore focus to the container when returning from detail view.
	useEffect(() => {
		if (!detailView) {
			containerRef.current?.focus();
		}
	}, [detailView]);

	const handleRequestKill = useCallback((processSessionId: string, cueRunId?: string) => {
		setKillConfirm({ processSessionId, cueRunId });
	}, []);

	const resizableModal = useResizableModal({
		resizeKey: 'process-monitor',
		defaultSize: { width: 1080, height: 700 },
		minSize: { width: 700, height: 420 },
		externalRef: containerRef,
	});

	return (
		<div
			className="fixed inset-0 modal-overlay flex items-center justify-center z-[9999] animate-in fade-in duration-100"
			onClick={onClose}
		>
			<div
				ref={containerRef}
				tabIndex={-1}
				role="dialog"
				aria-modal="true"
				aria-label={detailView ? 'Process Details' : 'System Processes'}
				className="relative rounded-xl shadow-2xl border overflow-hidden flex flex-col outline-none select-none"
				style={{
					...resizableModal.style,
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				onClick={(e) => e.stopPropagation()}
				onKeyDown={detailView ? undefined : onKeyDown}
				data-modal-resize-key="process-monitor"
			>
				<ResizeHandles
					onResizeStart={resizableModal.onResizeStart}
					accentColor={theme.colors.accent}
					onResetSize={resizableModal.onResetSize}
					canReset={resizableModal.canReset}
				/>

				{detailView ? (
					<ProcessDetailView
						theme={theme}
						detail={detailView}
						onBack={() => setDetailView(null)}
						onClose={onClose}
					/>
				) : (
					<>
						{/* Header */}
						<div
							className="px-6 py-4 border-b flex items-center justify-between"
							style={{ borderColor: theme.colors.border }}
						>
							<div className="flex items-center gap-3">
								<Activity className="w-5 h-5" style={{ color: theme.colors.accent }} />
								<h2 className="text-lg font-semibold" style={{ color: theme.colors.textMain }}>
									System Processes
								</h2>
							</div>
							<div className="flex items-center gap-1">
								<button
									onClick={() => data.refresh()}
									className="p-1.5 rounded row-hover flex items-center gap-1"
									style={{ color: theme.colors.textDim }}
									onMouseEnter={(e) =>
										(e.currentTarget.style.backgroundColor = `${theme.colors.accent}20`)
									}
									onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
									title="Refresh (R)"
								>
									<RefreshCw className={`w-4 h-4 ${data.isRefreshing ? 'animate-spin' : ''}`} />
								</button>
								<button
									onClick={onClose}
									className="p-1.5 rounded row-hover"
									style={{ color: theme.colors.textDim }}
									onMouseEnter={(e) =>
										(e.currentTarget.style.backgroundColor = `${theme.colors.accent}20`)
									}
									onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
									title="Close (Esc)"
								>
									<X className="w-4 h-4" />
								</button>
							</div>
						</div>

						<div className="px-6 pt-4 pb-3 flex flex-col gap-3">
							{rows.length > 0 && <ProcessStats theme={theme} totals={totals} />}
							<div className="flex flex-wrap items-center justify-between gap-2">
								<FilterInput
									theme={theme}
									value={table.filter}
									onChange={table.setFilter}
									placeholder="Filter by agent, tab, PID..."
									resultLabel={table.filter ? `${table.matchCount} of ${rows.length}` : undefined}
									width={280}
									onKeyDown={(e) => {
										if (e.key !== 'ArrowDown' || table.entries.length === 0) return;
										e.preventDefault();
										setSelectedId(table.entries[0].id);
										containerRef.current?.focus();
									}}
								/>
								<div
									className="flex items-center gap-2 text-xs"
									style={{ color: theme.colors.textDim }}
								>
									Group by
									<SegmentedControl
										value={table.grouping}
										onChange={table.setGrouping}
										options={GROUPING_OPTIONS}
										theme={theme}
										ariaLabel="Group processes by"
										testId="process-grouping"
									/>
								</div>
							</div>
						</div>

						<ProcessTable
							theme={theme}
							entries={table.entries}
							peakMemoryBytes={table.peakMemoryBytes}
							isLoading={data.isLoading}
							emptyMessage={
								rows.length > 0 ? 'No processes match the filter' : 'No running processes'
							}
							sort={table.sort}
							selectedId={selectedId}
							onSelect={setSelectedId}
							onToggleBand={table.toggleBand}
							onOpenDetail={openProcessDetail}
							onRequestKill={handleRequestKill}
							onCloseModal={onClose}
							onNavigateToSession={onNavigateToSession}
							onNavigateToGroupChat={onNavigateToGroupChat}
						/>

						{/* Footer */}
						<div
							className="px-6 py-3 border-t flex items-center gap-4 text-xs"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
						>
							<span className="whitespace-nowrap">
								{sessions.length} {sessions.length === 1 ? 'agent' : 'agents'} • {groups.length}{' '}
								{groups.length === 1 ? 'group' : 'groups'}
							</span>
							<KeycapLegend
								theme={theme}
								items={[
									{ keys: ['↑', '↓'], label: 'navigate' },
									...(table.grouping === 'none' ? [] : [{ keys: ['←', '→'], label: 'fold' }]),
									{ keys: ['↩'], label: 'view details' },
									{ keys: ['R'], label: 'refresh' },
								]}
							/>
						</div>
					</>
				)}
			</div>

			{killConfirm && (
				<KillConfirmDialog
					theme={theme}
					isKilling={kill.isKilling}
					onConfirm={() => kill.kill(killConfirm.processSessionId, killConfirm.cueRunId)}
					onCancel={() => setKillConfirm(null)}
				/>
			)}
		</div>
	);
}

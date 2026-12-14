import React, { useCallback, useMemo, useState } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronDown,
	ChevronRight,
	Circle,
	UploadCloud,
	ListChecks,
	Loader2,
	Plus,
	Send,
	Trash2,
	X,
} from 'lucide-react';
import type { LogEntry, Theme } from '../types';
import {
	findLatestAgentTaskList,
	summarizeAgentTaskList,
	type AgentTaskStatus,
	type LatestAgentTaskList,
} from '../utils/agentTaskList';
import { getActiveTab } from '../utils/tabHelpers';
import { useSessionStore } from '../stores/sessionStore';
import { AgentTaskItems } from './AgentTaskItems';
import { isImeComposing } from '../utils/ime';
import { usePersistedToggle } from '../hooks/ui/usePersistedToggle';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { useSettingsStore } from '../stores/settingsStore';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../stores/ompWorkbenchStore';
import { notifyToast } from '../stores/notificationStore';
import {
	formatTodoEditSteeringNote,
	todoPhasesToDraftItems,
	type EditableTodoDraftItem,
} from '../../shared/ompWorkbench';

/**
 * The agent's current checklist, docked directly above the composer.
 *
 * When OMP Workbench's `editableTodos` capability is enabled, this bar
 * becomes an interactive bidirectional steering HUD (`user_todo_edit` parity):
 * click any status icon to cycle pending -> in_progress -> completed, edit
 * item text inline, add/reorder/delete tasks, and push the updated checklist
 * straight into the composer to steer the agent.
 */

interface AgentTaskListBarProps {
	theme: Theme;
	/** Conversation log of the active AI tab. */
	logs: LogEntry[] | undefined;
	/** Optional tab key (`agentId:tabId`) for persisting local draft edits while open. */
	tabKey?: string;
	/** Optional callback to inject an edited checklist steering note into the composer. */
	onSteerTodoEdits?: (note: string) => void;
}

const NEXT_STATUS: Record<AgentTaskStatus, AgentTaskStatus> = {
	pending: 'in_progress',
	in_progress: 'completed',
	completed: 'pending',
};

const STORE_UNAVAILABLE = Symbol('store-unavailable');
type StoreLatestTaskListResult = LatestAgentTaskList | null | typeof STORE_UNAVAILABLE;

function latestAgentTaskListEqual(
	a: StoreLatestTaskListResult,
	b: StoreLatestTaskListResult
): boolean {
	if (a === b) return true;
	if (!a || !b || a === STORE_UNAVAILABLE || b === STORE_UNAVAILABLE) return false;
	if (
		a.entryId !== b.entryId ||
		a.list.completed !== b.list.completed ||
		a.list.tasks.length !== b.list.tasks.length ||
		a.list.inProgress?.content !== b.list.inProgress?.content ||
		a.list.inProgress?.activeForm !== b.list.inProgress?.activeForm
	) {
		return false;
	}
	for (let i = 0; i < a.list.tasks.length; i++) {
		const ta = a.list.tasks[i];
		const tb = b.list.tasks[i];
		if (ta.content !== tb.content || ta.status !== tb.status || ta.activeForm !== tb.activeForm) {
			return false;
		}
	}
	return true;
}

export const AgentTaskListBar = React.memo(function AgentTaskListBar({
	theme,
	logs,
	tabKey = 'default',
	onSteerTodoEdits,
}: AgentTaskListBarProps) {
	const showBarSetting = useSettingsStore((s) => s.showAgentTaskListBar);
	const autoExpand = useSettingsStore((s) => s.autoExpandAgentTaskListBar);
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const editableTodosEnabled = useSettingsStore((s) => s.ompWorkbenchSettings.editableTodos);
	const canEdit = ompWorkbenchEnabled && editableTodosEnabled;
	const enabled = showBarSetting || canEdit;

	const [resolvedSessionId, resolvedTabId] = useMemo(() => {
		const sep = tabKey.indexOf(':');
		if (sep > 0) {
			return [tabKey.slice(0, sep), tabKey.slice(sep + 1) || undefined];
		}
		return [tabKey !== 'default' ? tabKey : undefined, undefined];
	}, [tabKey]);

	const todoOverride = useOmpWorkbenchStore(
		useCallback((s) => (canEdit ? s.todoOverridesByTab[tabKey] : undefined), [canEdit, tabKey])
	);
	const ompRuntime = useOmpWorkbenchStore(
		useCallback(
			(s) =>
				canEdit && resolvedSessionId
					? selectOmpRuntimeForTab(s.sessions, resolvedSessionId, resolvedTabId)
					: undefined,
			[canEdit, resolvedSessionId, resolvedTabId]
		)
	);
	const [syncing, setSyncing] = useState(false);
	const isPhone = usePhoneLayout();

	const liveOmpTodos = useMemo(() => {
		const phases = ompRuntime?.liveState?.todoPhases;
		if (!phases || phases.length === 0) return null;
		const flat = todoPhasesToDraftItems(phases);
		return flat.length > 0 ? flat : null;
	}, [ompRuntime?.liveState?.todoPhases]);

	const { value: stickyExpanded, toggle: toggleStickyExpanded } = usePersistedToggle(
		'agentTaskList.bar.expanded',
		false
	);
	const [dismissedEntryId, setDismissedEntryId] = useState<string | null>(null);
	const [expandOverride, setExpandOverride] = useState<{
		entryId: string;
		value: boolean;
	} | null>(null);
	const [newTaskText, setNewTaskText] = useState('');

	const selectLatestTaskList = useCallback(
		(s: ReturnType<typeof useSessionStore.getState>): StoreLatestTaskListResult => {
			if (!enabled) return null;
			if (!resolvedSessionId) return STORE_UNAVAILABLE;
			const liveSession = s.sessions.find((item) => item.id === resolvedSessionId);
			if (!liveSession) return STORE_UNAVAILABLE;
			const liveTab =
				resolvedTabId && resolvedTabId !== 'default'
					? liveSession.aiTabs?.find((t) => t.id === resolvedTabId)
					: getActiveTab(liveSession);
			return findLatestAgentTaskList(liveTab?.logs);
		},
		[enabled, resolvedSessionId, resolvedTabId]
	);
	const storeLatest = useStoreWithEqualityFn(
		useSessionStore,
		selectLatestTaskList,
		latestAgentTaskListEqual
	);
	const propLatest = useMemo(
		() => (enabled && storeLatest === STORE_UNAVAILABLE ? findLatestAgentTaskList(logs) : null),
		[enabled, storeLatest, logs]
	);
	const latest = storeLatest === STORE_UNAVAILABLE ? propLatest : storeLatest;

	const activeItems: EditableTodoDraftItem[] = useMemo(() => {
		if (canEdit && todoOverride) return todoOverride;
		if (canEdit && liveOmpTodos) return liveOmpTodos;
		if (!latest) return [];
		return latest.list.tasks.map((task, idx) => ({
			id: `${latest.entryId}-${idx}`,
			content: task.content,
			status: task.status,
			activeForm: task.activeForm,
		}));
	}, [canEdit, todoOverride, liveOmpTodos, latest]);

	const entryKey = useMemo(() => {
		if (todoOverride) return 'user-override';
		if (liveOmpTodos) {
			return `omp:${liveOmpTodos.map((t) => `${t.status}:${t.content}`).join('|')}`;
		}
		return latest?.entryId ?? 'none';
	}, [todoOverride, liveOmpTodos, latest]);

	if (
		(!latest && !todoOverride && !liveOmpTodos) ||
		(!todoOverride && entryKey === dismissedEntryId)
	) {
		return null;
	}
	const isExpanded = autoExpand
		? expandOverride?.entryId === entryKey
			? expandOverride.value
			: true
		: stickyExpanded;
	const toggleExpanded = () => {
		if (autoExpand) setExpandOverride({ entryId: entryKey, value: !isExpanded });
		else toggleStickyExpanded();
	};

	const completed = activeItems.filter((t) => t.status === 'completed').length;
	const percent = activeItems.length > 0 ? Math.round((completed / activeItems.length) * 100) : 0;
	const isComplete = activeItems.length > 0 && completed === activeItems.length;
	const summaryList = {
		tasks: activeItems.map((t) => ({
			content: t.content,
			status: t.status,
			activeForm: t.activeForm,
		})),
		completed,
		inProgress: activeItems.find((t) => t.status === 'in_progress') ?? null,
	};

	const mutateItems = (updater: (prev: EditableTodoDraftItem[]) => EditableTodoDraftItem[]) => {
		useOmpWorkbenchStore.getState().setTodoOverride(tabKey, updater(activeItems));
	};

	const handleAddTask = () => {
		const trimmed = newTaskText.trim();
		if (!trimmed) return;
		mutateItems((prev) => [
			...prev,
			{ id: `user-${Date.now()}-${prev.length}`, content: trimmed, status: 'pending' },
		]);
		setNewTaskText('');
	};

	const handleApplyToComposer = () => {
		if (!onSteerTodoEdits) return;
		onSteerTodoEdits(formatTodoEditSteeringNote(activeItems));
	};

	const handleSyncDirectToOmp = async () => {
		if (!ompRuntime?.warm) return;
		setSyncing(true);
		try {
			const ok = await useOmpWorkbenchStore
				.getState()
				.syncTodosToOmp(ompRuntime.sessionId, resolvedTabId, activeItems);
			if (ok) {
				useOmpWorkbenchStore.getState().setTodoOverride(tabKey, null);
				notifyToast({
					type: 'info',
					title: 'OMP Todos Synced',
					message: `Updated ${activeItems.length} task${activeItems.length === 1 ? '' : 's'} directly in the warm OMP session.`,
				});
			} else if (onSteerTodoEdits) {
				onSteerTodoEdits(formatTodoEditSteeringNote(activeItems));
			}
		} finally {
			setSyncing(false);
		}
	};

	return (
		<div
			className="w-full mb-2 px-3 py-2 rounded-lg border text-sm"
			data-composer-strip
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: theme.colors.border,
				color: theme.colors.textMain,
			}}
			data-testid="agent-task-list-bar"
		>
			<div className="flex items-center gap-2">
				<button
					type="button"
					onClick={toggleExpanded}
					data-task-list-toggle
					className="flex min-w-0 flex-1 items-center gap-2 text-left transition-all hover:opacity-90"
					aria-expanded={isExpanded}
					aria-label={isExpanded ? 'Collapse agent task list' : 'Expand agent task list'}
				>
					<ListChecks
						className="w-4 h-4 flex-shrink-0"
						style={{ color: isComplete ? theme.colors.success : theme.colors.warning }}
					/>
					<span className="truncate opacity-85">
						{isPhone
							? summarizeAgentTaskList(summaryList).replace(/\s*\(\d+\/\d+\)\s*$/, '')
							: summarizeAgentTaskList(summaryList)}
					</span>
					{canEdit && todoOverride && (
						<span
							className="text-2xs px-1.5 py-0.5 rounded font-medium shrink-0"
							style={{
								backgroundColor: `${theme.colors.accent}22`,
								color: theme.colors.accent,
							}}
						>
							edited
						</span>
					)}
					{isPhone && activeItems.length > 0 && (
						<span
							className="ml-auto flex-shrink-0 text-xs font-semibold tabular-nums"
							style={{ color: isComplete ? theme.colors.success : theme.colors.textMain }}
						>
							{completed}/{activeItems.length}
						</span>
					)}
					<span
						className={`${isPhone ? '' : 'ml-auto '}flex-shrink-0 h-1.5 w-12 sm:h-1 sm:w-16 rounded-full overflow-hidden`}
						style={{ backgroundColor: `${theme.colors.textDim}40` }}
					>
						<span
							className="block h-full rounded-full"
							style={{ width: `${percent}%`, backgroundColor: theme.colors.success }}
						/>
					</span>
					{isPhone ? (
						isExpanded ? (
							<ChevronDown className="w-4 h-4 flex-shrink-0 opacity-65" />
						) : (
							<ChevronRight className="w-4 h-4 flex-shrink-0 opacity-65" />
						)
					) : (
						<span className="flex-shrink-0 text-xs opacity-50">{isExpanded ? '▾' : '▸'}</span>
					)}
				</button>
				{canEdit && todoOverride && ompRuntime?.warm && (
					<button
						type="button"
						disabled={syncing}
						onClick={() => void handleSyncDirectToOmp()}
						className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
						style={{
							backgroundColor: `${theme.colors.success}22`,
							color: theme.colors.success,
						}}
						title="Push edited checklist directly to the warm OMP session via set_todos RPC"
					>
						<UploadCloud className="w-3 h-3" />
						<span>{syncing ? 'Syncing...' : 'Sync OMP'}</span>
					</button>
				)}
				{canEdit && todoOverride && onSteerTodoEdits && (
					<button
						type="button"
						onClick={handleApplyToComposer}
						className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors"
						style={{
							backgroundColor: `${theme.colors.accent}22`,
							color: theme.colors.accent,
						}}
						title="Send updated checklist to composer to steer the agent"
					>
						<Send className="w-3 h-3" />
						<span>Steer</span>
					</button>
				)}
				<button
					type="button"
					onClick={() => {
						setDismissedEntryId(entryKey);
						if (todoOverride) useOmpWorkbenchStore.getState().setTodoOverride(tabKey, null);
					}}
					data-task-list-dismiss
					className="flex-shrink-0 rounded p-0.5 opacity-50 transition-opacity hover:opacity-100"
					aria-label="Hide this task list"
					title="Hide this task list until the agent updates it"
				>
					<X className="w-3.5 h-3.5" />
				</button>
			</div>

			{isExpanded &&
				(canEdit ? (
					<div className="mt-2 space-y-1.5">
						<div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
							{activeItems.map((item, idx) => (
								<div key={item.id} className="flex items-center gap-1.5 group">
									<button
										type="button"
										onClick={() =>
											mutateItems((prev) =>
												prev.map((it) =>
													it.id === item.id ? { ...it, status: NEXT_STATUS[it.status] } : it
												)
											)
										}
										className="p-0.5 rounded hover:bg-white/10 shrink-0"
										title={`Status: ${item.status} (click to cycle)`}
									>
										{item.status === 'completed' ? (
											<Check className="w-3.5 h-3.5" style={{ color: theme.colors.success }} />
										) : item.status === 'in_progress' ? (
											<Loader2
												className="w-3.5 h-3.5 animate-spin"
												style={{ color: theme.colors.warning }}
											/>
										) : (
											<Circle className="w-3.5 h-3.5 opacity-50" />
										)}
									</button>
									<input
										type="text"
										value={item.content}
										onChange={(e) => {
											const val = e.target.value;
											mutateItems((prev) =>
												prev.map((it) => (it.id === item.id ? { ...it, content: val } : it))
											);
										}}
										className={`flex-1 min-w-0 bg-transparent text-xs px-1 py-0.5 rounded outline-none focus:ring-1 ${
											item.status === 'completed' ? 'line-through opacity-60' : ''
										}`}
										style={{ color: theme.colors.textMain }}
									/>
									<div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity shrink-0">
										<button
											type="button"
											disabled={idx === 0}
											onClick={() =>
												mutateItems((prev) => {
													if (idx <= 0) return prev;
													const next = [...prev];
													[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
													return next;
												})
											}
											className="p-0.5 rounded hover:bg-white/10 disabled:opacity-30"
											title="Move up"
										>
											<ArrowUp className="w-3 h-3" />
										</button>
										<button
											type="button"
											disabled={idx === activeItems.length - 1}
											onClick={() =>
												mutateItems((prev) => {
													if (idx >= prev.length - 1) return prev;
													const next = [...prev];
													[next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
													return next;
												})
											}
											className="p-0.5 rounded hover:bg-white/10 disabled:opacity-30"
											title="Move down"
										>
											<ArrowDown className="w-3 h-3" />
										</button>
										<button
											type="button"
											onClick={() => mutateItems((prev) => prev.filter((it) => it.id !== item.id))}
											className="p-0.5 rounded hover:bg-white/10"
											style={{ color: theme.colors.error }}
											title="Delete task"
										>
											<Trash2 className="w-3 h-3" />
										</button>
									</div>
								</div>
							))}
						</div>
						<div
							className="flex items-center gap-1.5 pt-1 border-t"
							style={{ borderColor: theme.colors.border }}
						>
							<input
								type="text"
								value={newTaskText}
								onChange={(e) => setNewTaskText(e.target.value)}
								onKeyDown={(e) => {
									if (isImeComposing(e)) return;
									if (e.key === 'Enter') {
										e.preventDefault();
										handleAddTask();
									}
								}}
								placeholder="Add a task to live checklist..."
								className="flex-1 min-w-0 text-xs px-2 py-1 rounded border bg-transparent outline-none"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							/>
							<button
								type="button"
								onClick={handleAddTask}
								className="px-2 py-1 rounded text-xs font-medium inline-flex items-center gap-1 hover:bg-white/10"
								style={{ color: theme.colors.accent }}
							>
								<Plus className="w-3 h-3" />
								Add
							</button>
							{todoOverride && (
								<button
									type="button"
									onClick={() => useOmpWorkbenchStore.getState().setTodoOverride(tabKey, null)}
									className="px-1.5 py-1 rounded text-xs-plus hover:bg-white/10"
									style={{ color: theme.colors.textDim }}
									title="Discard local edits and revert to agent's latest checklist"
								>
									Reset
								</button>
							)}
						</div>
					</div>
				) : (
					<AgentTaskItems
						theme={theme}
						tasks={summaryList.tasks}
						className="mt-2 max-h-40 space-y-0.5 overflow-y-auto"
					/>
				))}
		</div>
	);
});

AgentTaskListBar.displayName = 'AgentTaskListBar';

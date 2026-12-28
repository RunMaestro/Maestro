/**
 * TaskBrowserModal - Tasks (Opt+Cmd+X): every Obsidian-style task in the active agent's vault, filtered.
 *
 * Part of the Dataview Encore Feature. The filters become an Obsidian Tasks query
 * (`buildTaskBrowserQuery()`, shared with `maestro-cli dataview tasks`), and the result renders through the same
 * `TasksBlock` a ` ```tasks ` fence in a note uses: live refresh when the vault changes, a checkbox that writes
 * the task's own line, and a link to the note each task lives in. The query runs with no note, so it reads the
 * agent's vault (the nearest `.obsidian` folder above its working directory, else that directory).
 *
 * The layout is Search's (`RecallModal`): a resizable filter rail, a search row, a chip row with the status, and
 * the results.
 */

import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ClipboardCopy, ListChecks, RotateCcw, Search as SearchIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { Modal } from '../ui/Modal';
import { PanelResizeHandle } from '../ui/PanelResizeHandle';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useActiveSession } from '../../hooks/session/useActiveSession';
import { useFocusOnMount } from '../../hooks/utils/useFocusAfterRender';
import { useDebouncedValue } from '../../hooks/utils/useThrottle';
import { usePersistedChoice } from '../../hooks/ui/usePersistedChoice';
import { usePersistedPanelWidth } from '../../hooks/ui/usePersistedPanelWidth';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { useSettingsStore } from '../../stores/settingsStore';
import { openAgentFile } from '../../services/openAgentFile';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { generateProseStyles } from '../../utils/markdownConfig';
import { viewportModalSize } from '../../utils/modalSizing';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { DataviewDocumentProvider } from '../Markdown/components/DataviewDocumentProvider';
import type { DataviewDocumentScope } from '../Markdown/components/DataviewDocumentContext';
import { TasksBlock } from '../Markdown/components/DataviewBlock';
import {
	DEFAULT_TASK_BROWSER_FILTERS,
	TASK_BROWSER_DUE_LABELS,
	TASK_BROWSER_DUE_RANGES,
	TASK_BROWSER_GROUPS,
	TASK_BROWSER_GROUP_LABELS,
	TASK_BROWSER_SORTS,
	TASK_BROWSER_SORT_LABELS,
	TASK_BROWSER_STATUSES,
	TASK_BROWSER_STATUS_LABELS,
	buildTaskBrowserQuery,
	taskBrowserQueryBlock,
} from '../../../shared/dataview/taskBrowser';

export interface TaskBrowserModalProps {
	theme: Theme;
	onClose: () => void;
}

const FILTER_RAIL_WIDTH_KEY = 'taskBrowser.filterRailWidth';
const FILTER_RAIL_BOUNDS = { defaultWidth: 224, minWidth: 160, maxWidth: 420 } as const;
const RESULTS_SCOPE = 'task-browser-results';
const TEXT_FILTER_DEBOUNCE_MS = 250;

/** One single-choice option in the filter rail; the same row shape as Search's facet rows. */
function ChoiceRow({
	label,
	active,
	theme,
	onSelect,
	testId,
}: {
	label: string;
	active: boolean;
	theme: Theme;
	onSelect: () => void;
	testId: string;
}) {
	return (
		<button
			type="button"
			onClick={onSelect}
			aria-pressed={active}
			data-testid={testId}
			className="w-full flex items-center gap-1.5 px-2 py-1 rounded text-xs text-left hover:bg-white/10 transition-colors"
			style={{
				backgroundColor: active ? theme.colors.accentDim : undefined,
				color: theme.colors.textMain,
			}}
		>
			<span className="w-3 h-3 shrink-0 flex items-center justify-center">
				{active && <Check className="w-3 h-3" style={{ color: theme.colors.accent }} />}
			</span>
			<span className="flex-1 truncate">{label}</span>
		</button>
	);
}

function RailSection({
	title,
	theme,
	children,
}: {
	title: string;
	theme: Theme;
	children: ReactNode;
}) {
	return (
		<section>
			<div
				className="px-2 pb-1 text-2xs font-semibold uppercase tracking-wide"
				style={{ color: theme.colors.textDim }}
			>
				{title}
			</div>
			{children}
		</section>
	);
}

function RailInput({
	value,
	onChange,
	placeholder,
	label,
	theme,
	testId,
}: {
	value: string;
	onChange: (value: string) => void;
	placeholder: string;
	label: string;
	theme: Theme;
	testId: string;
}) {
	return (
		<input
			value={value}
			onChange={(e) => onChange(e.target.value)}
			placeholder={placeholder}
			aria-label={label}
			data-testid={testId}
			className="w-full px-2 py-1 rounded border bg-transparent outline-none text-xs select-text"
			style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
		/>
	);
}

export function TaskBrowserModal({ theme, onClose }: TaskBrowserModalProps) {
	const session = useActiveSession();
	const taskBrowserKeys = useSettingsStore((s) => s.shortcuts.taskBrowser?.keys);
	const inputRef = useRef<HTMLInputElement>(null);
	useFocusOnMount(inputRef);

	const status = usePersistedChoice(
		'taskBrowser.status',
		TASK_BROWSER_STATUSES,
		DEFAULT_TASK_BROWSER_FILTERS.status
	);
	const due = usePersistedChoice(
		'taskBrowser.due',
		TASK_BROWSER_DUE_RANGES,
		DEFAULT_TASK_BROWSER_FILTERS.due
	);
	const group = usePersistedChoice(
		'taskBrowser.group',
		TASK_BROWSER_GROUPS,
		DEFAULT_TASK_BROWSER_FILTERS.group
	);
	const sort = usePersistedChoice(
		'taskBrowser.sort',
		TASK_BROWSER_SORTS,
		DEFAULT_TASK_BROWSER_FILTERS.sort
	);
	const [text, setText] = useState('');
	const [path, setPath] = useState('');
	const [tag, setTag] = useState('');
	// Typing re-runs the query on the whole vault: wait for a pause.
	const typed = useDebouncedValue(
		useMemo(() => ({ text, path, tag }), [text, path, tag]),
		TEXT_FILTER_DEBOUNCE_MS
	);

	const query = useMemo(
		() =>
			buildTaskBrowserQuery({
				status: status.value,
				due: due.value,
				group: group.value,
				sort: sort.value,
				...typed,
			}),
		[status.value, due.value, group.value, sort.value, typed]
	);

	const filtersChanged =
		text !== '' ||
		path !== '' ||
		tag !== '' ||
		status.value !== DEFAULT_TASK_BROWSER_FILTERS.status ||
		due.value !== DEFAULT_TASK_BROWSER_FILTERS.due ||
		group.value !== DEFAULT_TASK_BROWSER_FILTERS.group ||
		sort.value !== DEFAULT_TASK_BROWSER_FILTERS.sort;
	const resetFilters = useCallback(() => {
		setText('');
		setPath('');
		setTag('');
		status.setValue(DEFAULT_TASK_BROWSER_FILTERS.status);
		due.setValue(DEFAULT_TASK_BROWSER_FILTERS.due);
		group.setValue(DEFAULT_TASK_BROWSER_FILTERS.group);
		sort.setValue(DEFAULT_TASK_BROWSER_FILTERS.sort);
	}, [status, due, group, sort]);

	const copyQuery = useCallback(async () => {
		if (await safeClipboardWrite(taskBrowserQueryBlock(query))) {
			flashCopiedToClipboard('Tasks query');
		}
	}, [query]);

	// Escape clears the text filter first, as in Search, then closes.
	const onEscape = useCallback(() => {
		if (text) setText('');
		else onClose();
	}, [text, onClose]);

	const agentId = session?.id ?? null;
	const sshRemoteId = session ? getSessionSshRemoteId(session) : undefined;
	const openLink = useCallback(
		(absolutePath: string) => {
			if (!agentId) return;
			onClose();
			openAgentFile(agentId, absolutePath);
		},
		[agentId, onClose]
	);
	const doc = useMemo<DataviewDocumentScope | null>(
		() => (agentId ? { agentId, filePath: null, sshRemoteId, openLink } : null),
		[agentId, sshRemoteId, openLink]
	);

	// First open: a large share of the window; a resize is remembered under `resizeKey`.
	const defaultModalSize = useMemo(() => viewportModalSize({ width: 0.75, height: 0.8 }), []);
	const railStore = usePersistedPanelWidth(FILTER_RAIL_WIDTH_KEY, FILTER_RAIL_BOUNDS);
	const railResize = useResizablePanel({
		width: railStore.width,
		minWidth: FILTER_RAIL_BOUNDS.minWidth,
		maxWidth: FILTER_RAIL_BOUNDS.maxWidth,
		setWidth: railStore.setWidth,
		side: 'left',
	});

	const proseStyles = useMemo(
		() => generateProseStyles({ theme, scopeSelector: `.${RESULTS_SCOPE}` }),
		[theme]
	);

	return (
		<Modal
			theme={theme}
			title="Tasks"
			subtitle={taskBrowserKeys ? formatShortcutKeys(taskBrowserKeys) : undefined}
			headerIcon={<ListChecks className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			headerVariant="surface"
			priority={MODAL_PRIORITIES.TASK_BROWSER}
			onClose={onClose}
			onEscape={onEscape}
			resizeKey="taskBrowser"
			width={defaultModalSize.width}
			defaultSize={defaultModalSize}
			minSize={{ width: 640, height: 400 }}
			testId="task-browser-modal"
			contentClassName="flex-1 min-h-0 flex flex-col"
		>
			<div className="flex flex-1 min-h-0 select-none" data-testid="task-browser-body">
				{/* Filter rail */}
				<aside
					ref={railResize.panelRef}
					className="relative shrink-0 border-r"
					style={{ borderColor: theme.colors.border, width: railStore.width }}
					aria-label="Filters"
					data-testid="task-browser-filters"
				>
					<PanelResizeHandle
						theme={theme}
						edge="right"
						isResizing={railResize.isResizing}
						onResizeStart={railResize.onResizeStart}
						onReset={railStore.reset}
						label="Resize filters"
						testId="task-browser-filters-resize"
					/>
					<div className="h-full overflow-y-auto p-2 space-y-3">
						{filtersChanged && (
							<button
								type="button"
								onClick={resetFilters}
								className="w-full text-xs px-2 py-1 rounded hover:bg-white/10 text-left"
								style={{ color: theme.colors.accent }}
								data-testid="task-browser-reset"
							>
								Reset filters
							</button>
						)}
						<RailSection title="Due" theme={theme}>
							{TASK_BROWSER_DUE_RANGES.map((value) => (
								<ChoiceRow
									key={value}
									label={TASK_BROWSER_DUE_LABELS[value]}
									active={due.value === value}
									theme={theme}
									onSelect={() => due.setValue(value)}
									testId={`task-browser-due-${value}`}
								/>
							))}
						</RailSection>
						<RailSection title="Narrow" theme={theme}>
							<div className="space-y-1.5 px-1">
								<RailInput
									value={path}
									onChange={setPath}
									placeholder="Path contains"
									label="Path contains"
									theme={theme}
									testId="task-browser-path"
								/>
								<RailInput
									value={tag}
									onChange={setTag}
									placeholder="Tag (#work)"
									label="Tag"
									theme={theme}
									testId="task-browser-tag"
								/>
							</div>
						</RailSection>
						<RailSection title="Group by" theme={theme}>
							{TASK_BROWSER_GROUPS.map((value) => (
								<ChoiceRow
									key={value}
									label={TASK_BROWSER_GROUP_LABELS[value]}
									active={group.value === value}
									theme={theme}
									onSelect={() => group.setValue(value)}
									testId={`task-browser-group-${value}`}
								/>
							))}
						</RailSection>
						<RailSection title="Sort by" theme={theme}>
							{TASK_BROWSER_SORTS.map((value) => (
								<ChoiceRow
									key={value}
									label={TASK_BROWSER_SORT_LABELS[value]}
									active={sort.value === value}
									theme={theme}
									onSelect={() => sort.setValue(value)}
									testId={`task-browser-sort-${value}`}
								/>
							))}
						</RailSection>
					</div>
				</aside>

				{/* Search and results */}
				<div className="flex-1 min-w-0 flex flex-col">
					<div
						className="flex items-center gap-2 px-3 py-2 border-b"
						style={{ borderColor: theme.colors.border }}
					>
						<SearchIcon className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
						<input
							ref={inputRef}
							value={text}
							onChange={(e) => setText(e.target.value)}
							placeholder="Filter tasks by their text"
							aria-label="Filter tasks by their text"
							data-testid="task-browser-input"
							className="flex-1 min-w-0 bg-transparent outline-none text-sm select-text"
							style={{ color: theme.colors.textMain }}
						/>
						<button
							type="button"
							onClick={resetFilters}
							disabled={!filtersChanged}
							title="Reset filters"
							aria-label="Reset filters"
							className="p-1 rounded hover:bg-white/10 disabled:opacity-40 disabled:hover:bg-transparent"
							style={{ color: theme.colors.textDim }}
						>
							<RotateCcw className="w-4 h-4" />
						</button>
						<button
							type="button"
							onClick={() => void copyQuery()}
							title="Copy as a tasks block, to paste into a note"
							aria-label="Copy as a tasks block"
							data-testid="task-browser-copy-query"
							className="p-1 rounded hover:bg-white/10"
							style={{ color: theme.colors.textDim }}
						>
							<ClipboardCopy className="w-4 h-4" />
						</button>
					</div>
					<div
						className="px-3 py-1 flex items-center gap-2 text-xs-plus border-b"
						style={{ borderColor: theme.colors.border }}
					>
						<div className="flex items-center gap-1 shrink-0" role="tablist" aria-label="Status">
							{TASK_BROWSER_STATUSES.map((value) => {
								const active = value === status.value;
								return (
									<button
										key={value}
										type="button"
										role="tab"
										aria-selected={active}
										onClick={() => status.setValue(value)}
										className="px-2 py-0.5 rounded-full border"
										style={{
											borderColor: active ? theme.colors.accent : theme.colors.border,
											backgroundColor: active ? theme.colors.accentDim : undefined,
											color: active ? theme.colors.textMain : theme.colors.textDim,
										}}
										data-testid={`task-browser-status-${value}`}
									>
										{TASK_BROWSER_STATUS_LABELS[value]}
									</button>
								);
							})}
						</div>
						<span
							className="truncate"
							style={{ color: theme.colors.textDim }}
							data-testid="task-browser-status"
						>
							{session ? `Vault of ${session.name}` : 'No agent selected'}
						</span>
					</div>
					<div
						className={`${RESULTS_SCOPE} flex-1 min-h-0 overflow-y-auto px-4 py-2 select-text`}
						data-testid="task-browser-results"
					>
						<style>{proseStyles}</style>
						{doc ? (
							<div className="prose max-w-none">
								<DataviewDocumentProvider value={doc}>
									<TasksBlock code={query} theme={theme} />
								</DataviewDocumentProvider>
							</div>
						) : (
							<p className="text-sm" style={{ color: theme.colors.textDim }}>
								Select an agent: Tasks reads the vault in its working directory.
							</p>
						)}
					</div>
				</div>
			</div>
		</Modal>
	);
}

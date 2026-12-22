/**
 * DataviewBlock - the `customLanguageRenderers` entry for `dataview` fences
 * (DV-1, DV-8, DV-9, D7), and `TasksBlock`, the one for Obsidian Tasks `tasks`
 * fences, which main translates to a `TASK` query (`translateTasksQuery()`) and
 * which render the same way, each task followed by the note it lives in.
 *
 * The block runs its query in main (`window.maestro.dataview.query`) with `this`
 * bound to the note on screen, and renders the result the way Dataview does: a
 * table, a list, grouped task lists, an inline callout for an error or an
 * unsupported query type, and a small result count.
 *
 * The note's path and agent come from `DataviewDocumentContext`; an agent's chat
 * message has an agent but no note, and `this` is empty there. Outside a provider, with the Encore Feature off, or in an untitled buffer, the fence
 * renders as ordinary highlighted code.
 *
 * Results live in the module-level resource cache (`useLiveDataviewResult`), keyed
 * by agent, note, and query source: a component map rebuild (theme, search, the
 * Auto Run lock) or a virtualized Fast-tier item remounts the block, and the cached
 * result repaints on the first frame instead of flashing the placeholder. A
 * `dataview:changed` event for the result's root re-runs the query (debounced) and
 * keeps the old result on screen until the new one arrives (DV-7). In a note
 * with a content hash, the result is also kept on disk (the render cache): a note
 * that opens unchanged shows it without running the query, and only a change to
 * the note, a change event, or a task toggled from the result runs it again. The loading
 * look (ghost rows on a first run, a dimmed result on a refresh, each with a
 * pill in the top-right corner) is `DataviewLoading`'s.
 *
 * A task checkbox toggles the task's own source line (DV-8): through the surface's
 * own toggle for the note on screen, and `toggleDataviewTaskInFile()` for any
 * other file.
 *
 * Styling is the surface's own: plain `table`, `ul`, and `li` elements inherit the
 * GFM table and task-list CSS File Preview and Auto Run already apply. Nothing in
 * here renders `data-source-line` (rows come from other files and would break the
 * preview's ascending line walk) or a `language-*` code element (the Fast tier's
 * lazy highlighter would pick it up).
 */

import React, { createContext, useCallback, useContext, useMemo } from 'react';
import type { Theme } from '../../../types';
import {
	DataviewSettings,
	Link,
	countTaskGroupRows,
	dataviewTruncationNote,
	isTaskGroup,
	reviveDataviewResult,
	type DataviewQueryLanguage,
	type DataviewQueryResponse,
	type DataviewRenderCacheKey,
	type DataviewResult,
	type Literal,
	type RevivedDataviewResult,
} from '../../../../shared/dataview';
import { useLiveDataviewResult } from '../../../hooks/file/useLiveDataviewResult';
import { toggleDataviewResultTask } from '../../../services/dataviewTaskToggle';
import { ipcErrorMessage } from '../../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { logger } from '../../../utils/logger';
import { AlertCallout } from './AlertCallout';
import { TaskCheckbox } from './TaskCheckbox';
import { PrismHighlightedCode } from './PrismCodeBlock';
import { useActiveDataviewDocument, type DataviewDocumentScope } from './DataviewDocumentContext';
import { DataviewMarkdown, DataviewValue, DataviewValueProvider } from './DataviewValue';
import { DataviewRefreshing, DataviewSkeleton } from './DataviewLoading';

export interface DataviewBlockProps {
	code: string;
	theme: Theme;
}

type DataviewBlockData = DataviewQueryResponse<RevivedDataviewResult>;

/** A task as the wire carries it: the task's own serialized fields. */
type TaskItem = Record<string, Literal>;

export function DataviewBlock({ code, theme }: DataviewBlockProps) {
	const doc = useActiveDataviewDocument();
	if (!doc) {
		return <PrismHighlightedCode code={code} language="dataview" theme={theme} />;
	}
	return <DataviewQueryView code={code} theme={theme} doc={doc} language="dataview" />;
}

/** The `customLanguageRenderers` entry for Obsidian Tasks `tasks` fences. */
export function TasksBlock({ code, theme }: DataviewBlockProps) {
	const doc = useActiveDataviewDocument();
	if (!doc) {
		return <PrismHighlightedCode code={code} language="tasks" theme={theme} />;
	}
	return <DataviewQueryView code={code} theme={theme} doc={doc} language="tasks" />;
}

/** The cache key of one block's result. */
export function dataviewBlockCacheKey(
	agentId: string,
	filePath: string | null,
	source: string,
	language: DataviewQueryLanguage = 'dataview'
): string {
	return JSON.stringify(
		language === 'dataview'
			? ['dataview:block', agentId, filePath, source]
			: ['dataview:block', agentId, filePath, source, language]
	);
}

/** Whether a render-cache hit is a query response this version can show. */
function isCachedQueryResponse(value: unknown): value is DataviewQueryResponse<DataviewResult> {
	if (!value || typeof value !== 'object') return false;
	const record = value as Record<string, unknown>;
	const result = record.result as Record<string, unknown> | null | undefined;
	return (
		typeof record.root === 'string' &&
		typeof record.path === 'string' &&
		!!result &&
		typeof result === 'object' &&
		typeof result.kind === 'string'
	);
}

function reviveResponse(response: DataviewQueryResponse<DataviewResult>): DataviewBlockData {
	return { ...response, result: reviveDataviewResult(response.result) };
}

/** Called after a task in the result was written, so a saved result does not keep the old box. */
const TaskWrittenContext = createContext<(() => void) | null>(null);

function DataviewQueryView({
	code,
	theme,
	doc,
	language,
}: {
	code: string;
	theme: Theme;
	doc: DataviewDocumentScope;
	language: DataviewQueryLanguage;
}) {
	const { agentId, filePath, contentHash } = doc;
	const key = dataviewBlockCacheKey(agentId, filePath, code, language);
	// The browser build has no render cache (desktop only), and a message (no note) is never cached.
	const cacheKey = useMemo<DataviewRenderCacheKey | null>(
		() =>
			filePath && contentHash && !isWebDesktop()
				? { filePath, agentId, contentHash, kind: language, source: code }
				: null,
		[filePath, agentId, contentHash, language, code]
	);
	const fetchResult = useCallback(async (): Promise<DataviewBlockData> => {
		let response: DataviewQueryResponse<DataviewResult>;
		try {
			response = await window.maestro.dataview.query({ filePath, source: code, agentId, language });
		} catch (error) {
			throw new Error(ipcErrorMessage(error));
		}
		// An error is not worth keeping: the next open should try again.
		if (cacheKey && response.result.kind !== 'error') {
			window.maestro.dataview
				.renderCachePut({ ...cacheKey, value: response })
				.catch((error) =>
					logger.warn(`Dataview render cache write failed: ${ipcErrorMessage(error)}`, 'Dataview')
				);
		}
		return reviveResponse(response);
	}, [agentId, filePath, code, language, cacheKey]);
	const saved = useMemo(
		() =>
			cacheKey
				? {
						version: cacheKey.contentHash,
						read: async (): Promise<DataviewBlockData | null> => {
							const hit = await window.maestro.dataview.renderCacheGet(cacheKey);
							// Revision -1: a change event from an index opened since then still re-runs the query.
							return isCachedQueryResponse(hit) ? reviveResponse({ ...hit, revision: -1 }) : null;
						},
					}
				: undefined,
		[cacheKey]
	);
	const { data, error, loading, refreshing, refresh } = useLiveDataviewResult(
		key,
		fetchResult,
		saved
	);
	const onTaskWritten = useCallback(() => void refresh(), [refresh]);

	// The Fast tier routes clicks on anchors from its container; result links are
	// handled here already, so a second handler must not open them again.
	const stopLinkClick = useCallback((event: React.MouseEvent) => {
		if ((event.target as HTMLElement).closest?.('a')) event.stopPropagation();
	}, []);

	let body: React.ReactNode;
	if (data) {
		body = (
			<DataviewRefreshing theme={theme} refreshing={refreshing}>
				<DataviewValueProvider root={data.root} theme={theme}>
					<TaskWrittenContext.Provider value={onTaskWritten}>
						<DataviewResultView
							data={data}
							theme={theme}
							doc={doc}
							showTaskSource={language === 'tasks'}
						/>
					</TaskWrittenContext.Provider>
				</DataviewValueProvider>
			</DataviewRefreshing>
		);
	} else if (error && !loading) {
		body = <DataviewErrorCallout theme={theme} message={error} />;
	} else {
		body = (
			<DataviewSkeleton
				theme={theme}
				ariaLabel={language === 'tasks' ? 'Running Tasks query' : 'Running Dataview query'}
			/>
		);
	}

	return (
		<div
			className="dataview"
			data-dataview-block=""
			style={{ margin: '0.5em 0' }}
			onClick={stopLinkClick}
		>
			{body}
		</div>
	);
}

function DataviewErrorCallout({ theme, message }: { theme: Theme; message: string }) {
	return (
		<AlertCallout type="caution" theme={theme}>
			<div
				data-dataview-error=""
				style={{
					whiteSpace: 'pre-wrap',
					fontFamily: 'var(--maestro-font-mono, ui-monospace, SFMono-Regular, monospace)',
					fontSize: '0.85em',
				}}
			>
				{message}
			</div>
		</AlertCallout>
	);
}

function DataviewResultView({
	data,
	theme,
	doc,
	showTaskSource,
}: {
	data: DataviewBlockData;
	theme: Theme;
	doc: DataviewDocumentScope;
	/** Follow each task with a link to its note, as Obsidian Tasks lists them. */
	showTaskSource: boolean;
}) {
	const { result } = data;
	switch (result.kind) {
		case 'error':
			return <DataviewErrorCallout theme={theme} message={result.message} />;
		case 'unsupported':
			return (
				<AlertCallout type="warning" theme={theme}>
					{result.feature} queries are not supported in Maestro.
				</AlertCallout>
			);
		case 'table':
			return (
				<ResultFrame
					theme={theme}
					count={result.rows.length}
					type="table"
					total={result.total}
					warnings={result.warnings}
				>
					<table>
						<thead>
							<tr>
								{result.headers.map((header, index) => (
									<th key={index}>{header}</th>
								))}
							</tr>
						</thead>
						<tbody>
							{result.rows.map((row, rowIndex) => (
								<tr key={rowIndex}>
									{row.map((cell, cellIndex) => (
										<td key={cellIndex}>
											<DataviewValue value={cell} expandList />
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</ResultFrame>
			);
		case 'list':
			return (
				<ResultFrame
					theme={theme}
					count={result.items.length}
					type="list"
					total={result.total}
					warnings={result.warnings}
				>
					<ul className="dataview dataview-ul">
						{result.items.map((item, index) => (
							<li key={index}>
								<DataviewValue value={item} expandList />
							</li>
						))}
					</ul>
				</ResultFrame>
			);
		case 'task':
			return (
				<ResultFrame
					theme={theme}
					count={countTaskGroupRows(result.groups as unknown[])}
					type="task"
					total={result.total}
					warnings={result.warnings}
				>
					<TaskSourceContext.Provider value={showTaskSource}>
						<TaskGroups groups={result.groups as unknown[]} theme={theme} data={data} doc={doc} />
					</TaskSourceContext.Provider>
				</ResultFrame>
			);
	}
}

/**
 * Results with Dataview's empty-result notice, the result count, a note when the result was cut at
 * `DATAVIEW_MAX_RESULT_ROWS` (`total`), and any skipped-row warnings.
 */
function ResultFrame({
	theme,
	count,
	type,
	total,
	warnings,
	children,
}: {
	theme: Theme;
	count: number;
	type: 'table' | 'list' | 'task';
	total?: number;
	warnings: string[];
	children: React.ReactNode;
}) {
	const dim: React.CSSProperties = { color: theme.colors.textDim, fontSize: '0.8em' };
	const truncationNote = dataviewTruncationNote({ total }, count);
	return (
		<>
			{count === 0 ? (
				DataviewSettings.warnOnEmptyResult && (
					<div data-dataview-empty="" style={dim}>
						Dataview: No results to show for {type} query.
					</div>
				)
			) : (
				<>
					{children}
					{truncationNote ? (
						<div data-dataview-truncated="" style={dim}>
							{truncationNote}
						</div>
					) : (
						DataviewSettings.showResultCount && (
							<div data-dataview-count="" style={dim}>
								{count} {count === 1 ? 'result' : 'results'}
							</div>
						)
					)}
				</>
			)}
			{warnings.length > 0 && (
				<AlertCallout type="warning" theme={theme}>
					{warnings.map((warning, index) => (
						<div key={index}>{warning}</div>
					))}
				</AlertCallout>
			)}
		</>
	);
}

function TaskGroups({
	groups,
	theme,
	data,
	doc,
}: {
	groups: unknown[];
	theme: Theme;
	data: DataviewBlockData;
	doc: DataviewDocumentScope;
}) {
	if (groups.length > 0 && isTaskGroup<Literal>(groups[0])) {
		return (
			<>
				{groups.map((entry, index) => {
					if (!isTaskGroup<Literal>(entry)) return null;
					const rows = entry.rows as unknown[];
					return (
						<div key={index} data-dataview-group="">
							<div style={{ fontWeight: 600, marginTop: '0.5em' }}>
								<DataviewValue value={entry.key} />{' '}
								<span style={{ color: theme.colors.textDim, fontSize: '0.8em', fontWeight: 400 }}>
									{countTaskGroupRows(rows)}
								</span>
							</div>
							<TaskGroups groups={rows} theme={theme} data={data} doc={doc} />
						</div>
					);
				})}
			</>
		);
	}
	return <TaskList items={groups as TaskItem[]} theme={theme} data={data} doc={doc} />;
}

/** Whether a task list follows each task with a link to its note. */
const TaskSourceContext = createContext(false);

function taskKey(item: TaskItem, fallback: number): string {
	return typeof item.path === 'string' && typeof item.line === 'number'
		? `${item.path}:${item.line}`
		: String(fallback);
}

/**
 * One task list. A task whose parent is also in the list renders under that
 * parent (through its `children`) rather than a second time at the top, as
 * upstream nests them.
 */
function TaskList({
	items,
	theme,
	data,
	doc,
}: {
	items: TaskItem[];
	theme: Theme;
	data: DataviewBlockData;
	doc: DataviewDocumentScope;
}) {
	const roots = useMemo(() => {
		const present = new Set(items.map((item, index) => taskKey(item, index)));
		return items.filter(
			(item) =>
				typeof item.parent !== 'number' ||
				typeof item.path !== 'string' ||
				!present.has(`${item.path}:${item.parent}`)
		);
	}, [items]);
	return (
		<ul className="dataview contains-task-list">
			{roots.map((item, index) => (
				<TaskListItem key={taskKey(item, index)} item={item} theme={theme} data={data} doc={doc} />
			))}
		</ul>
	);
}

function TaskListItem({
	item,
	theme,
	data,
	doc,
}: {
	item: TaskItem;
	theme: Theme;
	data: DataviewBlockData;
	doc: DataviewDocumentScope;
}) {
	const isTask = item.task === true;
	const children = Array.isArray(item.children) ? (item.children as TaskItem[]) : [];
	const line = typeof item.line === 'number' ? item.line + 1 : null;
	const path = typeof item.path === 'string' ? item.path : null;
	const text = typeof item.text === 'string' ? item.text : '';
	const showSource = useContext(TaskSourceContext);
	const onTaskWritten = useContext(TaskWrittenContext);
	const toggle = useCallback(
		async (sourceLine: number): Promise<boolean> => {
			if (path === null) return false;
			const written = await toggleDataviewResultTask(doc.toggleOwnTask, data, {
				path,
				line: sourceLine,
				text,
			});
			// The result on screen (and the copy kept on disk) still has the old box; answer again.
			if (written) onTaskWritten?.();
			return written;
		},
		[path, text, data, doc, onTaskWritten]
	);
	const source = useMemo(() => (showSource && path ? Link.file(path) : null), [showSource, path]);
	return (
		<li
			className={isTask ? 'task-list-item' : undefined}
			data-dataview-task={isTask ? '' : undefined}
		>
			{isTask && line !== null && (
				<>
					<TaskCheckbox
						line={line}
						checked={item.checked === true}
						theme={theme}
						onToggle={toggle}
					/>{' '}
				</>
			)}
			<DataviewMarkdown text={text} />
			{source && (
				<span data-dataview-task-source="" style={{ fontSize: '0.85em', opacity: 0.75 }}>
					{' ('}
					<DataviewValue value={source} />
					{')'}
				</span>
			)}
			{children.length > 0 && <TaskList items={children} theme={theme} data={data} doc={doc} />}
		</li>
	);
}

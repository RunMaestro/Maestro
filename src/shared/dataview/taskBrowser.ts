/**
 * The Tasks browser's filters as an Obsidian Tasks query (the `tasks` fence language).
 *
 * The Tasks modal (Opt+Cmd+X) and `maestro-cli dataview tasks` build their query here, so a filter means
 * the same thing on both, and the text they run is a query a user can paste into a note as a ` ```tasks `
 * block. The query then runs through `dataview:query` with `language: 'tasks'` and no note, which
 * translates it with `translateTasksQuery()` and runs it over the agent's vault index.
 *
 * Light on purpose: it imports nothing, so the CLI and the renderer load it without the Dataview core.
 */

export const TASK_BROWSER_STATUSES = ['open', 'done', 'all'] as const;
export type TaskBrowserStatus = (typeof TASK_BROWSER_STATUSES)[number];

export const TASK_BROWSER_DUE_RANGES = [
	'any',
	'overdue',
	'today',
	'week',
	'upcoming',
	'none',
] as const;
export type TaskBrowserDueRange = (typeof TASK_BROWSER_DUE_RANGES)[number];

export const TASK_BROWSER_GROUPS = ['none', 'file', 'folder', 'due'] as const;
export type TaskBrowserGroup = (typeof TASK_BROWSER_GROUPS)[number];

export const TASK_BROWSER_SORTS = ['due', 'priority', 'path'] as const;
export type TaskBrowserSort = (typeof TASK_BROWSER_SORTS)[number];

export const TASK_BROWSER_STATUS_LABELS: Record<TaskBrowserStatus, string> = {
	open: 'Open',
	done: 'Done',
	all: 'All',
};

export const TASK_BROWSER_DUE_LABELS: Record<TaskBrowserDueRange, string> = {
	any: 'Any time',
	overdue: 'Overdue',
	today: 'Due today',
	week: 'Due this week',
	upcoming: 'Due later',
	none: 'No due date',
};

export const TASK_BROWSER_GROUP_LABELS: Record<TaskBrowserGroup, string> = {
	none: 'No grouping',
	file: 'File',
	folder: 'Folder',
	due: 'Due date',
};

export const TASK_BROWSER_SORT_LABELS: Record<TaskBrowserSort, string> = {
	due: 'Due date',
	priority: 'Priority',
	path: 'File path',
};

export interface TaskBrowserFilters {
	status: TaskBrowserStatus;
	due: TaskBrowserDueRange;
	group: TaskBrowserGroup;
	sort: TaskBrowserSort;
	/** Words the task's own text must contain (case-insensitive). */
	text?: string;
	/** Text the task's vault-relative file path must contain. */
	path?: string;
	/** Text one of the task's tags must contain (`#work`, or just `work`). */
	tag?: string;
}

export const DEFAULT_TASK_BROWSER_FILTERS: TaskBrowserFilters = {
	status: 'open',
	due: 'any',
	group: 'file',
	sort: 'due',
};

/** Whether `value` is one of `options` (narrows an untyped flag or stored value). */
export function isTaskBrowserChoice<T extends string>(
	options: readonly T[],
	value: unknown
): value is T {
	return typeof value === 'string' && (options as readonly string[]).includes(value);
}

const STATUS_LINES: Record<TaskBrowserStatus, string | null> = {
	open: 'not done',
	done: 'done',
	all: null,
};

const DUE_LINES: Record<TaskBrowserDueRange, string | null> = {
	any: null,
	overdue: 'due before today',
	today: 'due today',
	week: 'due this week',
	upcoming: 'due after today',
	none: 'no due date',
};

const GROUP_LINES: Record<TaskBrowserGroup, string | null> = {
	none: null,
	file: 'group by filename',
	folder: 'group by folder',
	due: 'group by due',
};

/**
 * Free text as one Tasks query argument. A query is one instruction per line, so line breaks fold into
 * spaces; `{{` would read as a `{{query.file.*}}` placeholder (and drop the whole filter), so braces go.
 */
function queryArgument(value: string | undefined): string {
	return (value ?? '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * `filters` without its unset fields. An explicit `undefined` (a flag the user
 * did not pass) must keep the default, and a spread would let it overwrite it.
 */
function setFilterFields(filters: Partial<TaskBrowserFilters>): Partial<TaskBrowserFilters> {
	return Object.fromEntries(
		Object.entries(filters).filter(([, value]) => value !== undefined)
	) as Partial<TaskBrowserFilters>;
}

/** The Obsidian Tasks query for `filters`, one instruction per line. */
export function buildTaskBrowserQuery(filters: Partial<TaskBrowserFilters> = {}): string {
	const f = { ...DEFAULT_TASK_BROWSER_FILTERS, ...setFilterFields(filters) };
	const lines: string[] = [];
	const status = STATUS_LINES[f.status];
	if (status) lines.push(status);
	const due = DUE_LINES[f.due];
	if (due) lines.push(due);
	const text = queryArgument(f.text);
	if (text) lines.push(`description includes ${text}`);
	const path = queryArgument(f.path);
	if (path) lines.push(`path includes ${path}`);
	const tag = queryArgument(f.tag);
	if (tag) lines.push(`tags include ${tag}`);
	lines.push(`sort by ${f.sort}`);
	// Ties keep a stable, readable order: by file, then by position in it.
	if (f.sort !== 'path') lines.push('sort by path');
	const group = GROUP_LINES[f.group];
	if (group) lines.push(group);
	return lines.join('\n');
}

/** `query` as a fenced block a user can paste into a note. */
export function taskBrowserQueryBlock(query: string): string {
	return `\`\`\`tasks\n${query}\n\`\`\``;
}

/**
 * Obsidian Tasks queries (`tasks` fences) as Dataview `TASK` queries.
 *
 * The Tasks plugin has its own query language: one instruction per line, every filter ANDed. Maestro has
 * no Tasks engine; it translates the query to DQL and runs it on the vault's Dataview index, which
 * already parses tasks, their emoji dates (`📅 ⏳ 🛫 ➕ ✅`), tags, and sections. The block then renders
 * like any `TASK` result (toggles, live refresh, the result cache).
 *
 * Supported: status (`done`, `not done`, `status.type is`), text filters on path, folder, root,
 * filename, description, heading, and tags (`includes`, `does not include`, `regex matches`), date
 * filters on due, scheduled, start, created, done, and happens (`has`, `no`, `before`, `after`, `on`,
 * `on or before`, `on or after`, `in`, with absolute dates, `today`-style words, `in two weeks`,
 * `3 days ago`, and `this|next|last week|month|year`), priority, recurrence, `exclude sub-items`,
 * boolean combinations of those (`(a) AND (b)`, `OR`, `XOR`, `NOT`), `filter by function` with a small
 * JavaScript subset (`task.file.filename.includes('x')`, `!`, `&&`, `||`, `===`), `sort by`, the first
 * `group by`, `limit`, `{{query.file.*}}` placeholders, and the plugin's global filter and global
 * query. Layout instructions (`hide`, `show`, `short mode`, `explain`) change nothing here and are
 * skipped silently. Anything else is reported in `unsupported` and left out of the query.
 */

/** The fence language of an Obsidian Tasks query. */
export const TASKS_QUERY_LANGUAGE = 'tasks';

/** The Tasks plugin settings a query depends on (`.obsidian/plugins/obsidian-tasks-plugin/data.json`). */
export interface TasksPluginSettings {
	/** Only list items containing this text are tasks. Empty: every checkbox is a task. */
	globalFilter: string;
	/** Instructions run before every query unless it says `ignore global query`. */
	globalQuery: string;
}

/** Where the Tasks plugin keeps its settings, relative to the vault root. */
export const TASKS_PLUGIN_SETTINGS_PATH = '.obsidian/plugins/obsidian-tasks-plugin/data.json';

export interface TasksQueryTranslation {
	/** The `TASK` query to run. */
	dql: string;
	/** Instruction lines Maestro cannot run, left out of the query (trimmed, in query order). */
	unsupported: string[];
}

/** The Tasks settings in a parsed `data.json`; whatever is missing or malformed reads as unset. */
export function parseTasksPluginSettings(value: unknown): TasksPluginSettings {
	const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
	return {
		globalFilter: typeof record.globalFilter === 'string' ? record.globalFilter.trim() : '',
		globalQuery: typeof record.globalQuery === 'string' ? record.globalQuery : '',
	};
}

/** The text of the note Maestro shows for unsupported instructions. */
export function tasksUnsupportedWarning(lines: readonly string[]): string {
	const list = lines.map((line) => `\`${line}\``).join(', ');
	return `Tasks: ${lines.length === 1 ? 'this instruction is' : 'these instructions are'} not supported in Maestro and ${lines.length === 1 ? 'was' : 'were'} left out: ${list}`;
}

class Unsupported extends Error {}

/** A DQL string literal. The DQL parser unescapes only `\"` and `\\`. */
function dqlString(text: string): string {
	return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Task fields as DQL. Tasks paths and folders carry a trailing slash; Dataview's do not.
const FILENAME = 'regexreplace(file.path, "^.*/", "")';
const FOLDER = 'choice(file.folder = "", "/", file.folder + "/")';
const ROOT = 'choice(contains(file.path, "/"), regexreplace(file.path, "/.*$", "/"), "/")';
const HEADING = 'default(meta(section).subpath, "")';
const DONE = '(completed OR status = "-")';
const NOT_DONE = '(!completed AND status != "-")';
const RECURRING = 'contains(text, "🔁")';
const PRIORITY_RANK =
	'choice(contains(text, "🔺"), 5, choice(contains(text, "⏫"), 4, choice(contains(text, "🔼"), 3, choice(contains(text, "🔽"), 1, choice(contains(text, "⏬"), 0, 2)))))';
const PRIORITY_LEVELS: Record<string, number> = {
	highest: 5,
	high: 4,
	medium: 3,
	none: 2,
	low: 1,
	lowest: 0,
};

/** The query note's own fields, for `{{query.file.*}}`: the same shapes, read off `this`. */
const QUERY_FILE_FIELDS: Record<string, string> = {
	path: 'this.file.path',
	filename: 'regexreplace(this.file.path, "^.*/", "")',
	filenameWithoutExtension: 'this.file.name',
	folder: 'choice(this.file.folder = "", "/", this.file.folder + "/")',
	root: 'choice(contains(this.file.path, "/"), regexreplace(this.file.path, "/.*$", "/"), "/")',
};

const TEXT_FIELDS: Record<string, string> = {
	path: 'file.path',
	folder: FOLDER,
	root: ROOT,
	filename: FILENAME,
	description: 'text',
	heading: HEADING,
	tag: 'tags',
	tags: 'tags',
};

const DATE_FIELDS: Record<string, string[]> = {
	due: ['due'],
	scheduled: ['scheduled'],
	start: ['start'],
	created: ['created'],
	done: ['completion'],
	happens: ['due', 'scheduled', 'start'],
};

/** Text with `{{query.file.*}}` placeholders, as a DQL string expression. */
function textArg(raw: string): string {
	let text = raw.trim();
	if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
	const parts: string[] = [];
	let last = 0;
	for (const match of text.matchAll(/\{\{\s*query\.file\.(\w+)\s*\}\}/g)) {
		const field = QUERY_FILE_FIELDS[match[1]];
		if (!field) throw new Unsupported();
		if (match.index > last) parts.push(dqlString(text.slice(last, match.index)));
		parts.push(field);
		last = match.index + match[0].length;
	}
	if (/\{\{/.test(text.slice(last))) throw new Unsupported();
	if (last < text.length || parts.length === 0) parts.push(dqlString(text.slice(last)));
	return parts.length === 1 ? parts[0] : `(${parts.join(' + ')})`;
}

/** A `/pattern/flags` argument as a DQL regex string; only the `i` flag can be honored (lower-cased). */
function regexArg(raw: string): { pattern: string; ignoreCase: boolean } {
	const match = /^\/(.*)\/([a-z]*)$/.exec(raw.trim());
	if (!match) throw new Unsupported();
	const flags = match[2];
	if (flags.replace('i', '') !== '') throw new Unsupported();
	return { pattern: dqlString(match[1]), ignoreCase: flags.includes('i') };
}

function textFilter(line: string): string | null {
	const match =
		/^(path|folder|root|filename|description|heading|tags?)\s+(includes?|does not include|do not include|regex matches|regex does not match)\s+(.+)$/i.exec(
			line
		);
	if (!match) return null;
	const field = TEXT_FIELDS[match[1].toLowerCase()];
	const operator = match[2].toLowerCase();
	const negate = operator.includes('not');
	if (operator.startsWith('regex')) {
		const { pattern, ignoreCase } = regexArg(match[3]);
		const subject = field === 'tags' ? `join(tags, " ")` : field;
		const test = ignoreCase
			? `regextest(lower(${pattern}), lower(${subject}))`
			: `regextest(${pattern}, ${subject})`;
		return negate ? `!${test}` : test;
	}
	const test = `icontains(${field}, ${textArg(match[3])})`;
	return negate ? `!${test}` : test;
}

const NUMBER_WORDS: Record<string, number> = {
	a: 1,
	an: 1,
	one: 1,
	two: 2,
	three: 3,
	four: 4,
	five: 5,
	six: 6,
	seven: 7,
	eight: 8,
	nine: 9,
	ten: 10,
	eleven: 11,
	twelve: 12,
};

/** A day range as two DQL date expressions: the first day, and the day after the last. */
interface DayRange {
	start: string;
	end: string;
}

function countOf(word: string): number {
	const n = /^\d+$/.test(word) ? Number(word) : NUMBER_WORDS[word];
	if (n === undefined) throw new Unsupported();
	return n;
}

function oneDay(day: string): DayRange {
	return { start: day, end: `(${day} + dur(1 day))` };
}

/** A Tasks date phrase as a range of whole days. */
function dateRange(raw: string): DayRange {
	const text = raw.trim().toLowerCase();
	if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return oneDay(`date(${text})`);
	const range = /^(\d{4}-\d{2}-\d{2})\s+(\d{4}-\d{2}-\d{2})$/.exec(text);
	if (range) return { start: `date(${range[1]})`, end: `(date(${range[2]}) + dur(1 day))` };
	if (text === 'today') return oneDay('date(today)');
	if (text === 'tomorrow') return oneDay('(date(today) + dur(1 day))');
	if (text === 'yesterday') return oneDay('(date(today) - dur(1 day))');
	const ahead = /^in\s+(\w+)\s+(day|week|month|year)s?$/.exec(text);
	if (ahead) return oneDay(`(date(today) + dur(${countOf(ahead[1])} ${ahead[2]}s))`);
	const ago = /^(\w+)\s+(day|week|month|year)s?\s+ago$/.exec(text);
	if (ago) return oneDay(`(date(today) - dur(${countOf(ago[1])} ${ago[2]}s))`);
	const period = /^(this|next|last)\s+(week|month|year)$/.exec(text);
	if (period) {
		const [startKey, endKey] =
			period[2] === 'week'
				? ['sow', 'eow']
				: period[2] === 'month'
					? ['som', 'eom']
					: ['soy', 'eoy'];
		const shift =
			period[1] === 'next'
				? ` + dur(1 ${period[2]})`
				: period[1] === 'last'
					? ` - dur(1 ${period[2]})`
					: '';
		// A month's end moves with its start: the day before the start of the month after.
		const start = `(date(${startKey})${shift})`;
		const end =
			period[2] === 'week'
				? `(date(${endKey})${shift} + dur(1 day))`
				: `(date(${startKey})${shift} + dur(1 ${period[2]}))`;
		return { start, end };
	}
	throw new Unsupported();
}

function dateFilter(line: string): string | null {
	const presence = /^(has|no)\s+(due|scheduled|start|created|done|happens)\s+date$/i.exec(line);
	if (presence) {
		const fields = DATE_FIELDS[presence[2].toLowerCase()];
		const any = fields.length === 1 ? fields[0] : `(${fields.join(' OR ')})`;
		return presence[1].toLowerCase() === 'has' ? any : `!${any}`;
	}
	const match =
		/^(due|scheduled|start|created|done|happens)(?:\s+(on or before|on or after|before|after|on|in))?\s+(.+)$/i.exec(
			line
		);
	if (!match) return null;
	const fields = DATE_FIELDS[match[1].toLowerCase()];
	const operator = (match[2] ?? 'on').toLowerCase();
	const { start, end } = dateRange(match[3]);
	const test = (field: string): string => {
		switch (operator) {
			case 'before':
				return `(${field} AND ${field} < ${start})`;
			case 'after':
				return `(${field} AND ${field} >= ${end})`;
			case 'on or before':
				return `(${field} AND ${field} < ${end})`;
			case 'on or after':
				return `(${field} AND ${field} >= ${start})`;
			default:
				return `(${field} AND ${field} >= ${start} AND ${field} < ${end})`;
		}
	};
	return fields.length === 1 ? test(fields[0]) : `(${fields.map(test).join(' OR ')})`;
}

function statusFilter(line: string): string | null {
	const lower = line.toLowerCase();
	if (lower === 'done') return DONE;
	if (lower === 'not done') return NOT_DONE;
	if (lower === 'is recurring') return RECURRING;
	if (lower === 'is not recurring') return `!${RECURRING}`;
	if (lower === 'exclude sub-items') return 'parent = null';
	const type = /^status\.type\s+(is|is not)\s+(todo|done|in_progress|cancelled|non_task)$/.exec(
		lower
	);
	if (type) {
		const test = {
			todo: 'status = " "',
			done: 'completed',
			in_progress: 'status = "/"',
			cancelled: 'status = "-"',
			non_task: 'false',
		}[type[2]];
		return type[1] === 'is' ? `(${test})` : `!(${test})`;
	}
	const priority =
		/^priority\s+is\s+(?:(above|below|not)\s+)?(highest|high|medium|none|low|lowest)$/.exec(lower);
	if (priority) {
		const level = PRIORITY_LEVELS[priority[2]];
		const op =
			priority[1] === 'above'
				? '>'
				: priority[1] === 'below'
					? '<'
					: priority[1] === 'not'
						? '!='
						: '=';
		return `(${PRIORITY_RANK} ${op} ${level})`;
	}
	return null;
}

/** Split `(a) AND (b)` style text into its top-level parenthesized operands and operators. */
function splitBoolean(line: string): { operands: string[]; operators: string[] } | null {
	const operands: string[] = [];
	const operators: string[] = [];
	let i = 0;
	const skipSpace = () => {
		while (i < line.length && /\s/.test(line[i])) i++;
	};
	const pairs: Record<string, string> = { '(': ')', '"': '"', '[': ']', '{': '}' };
	while (i < line.length) {
		skipSpace();
		if (operands.length > 0 || /^not\b/i.test(line.slice(i))) {
			const op = /^(and not|or not|and|or|xor|not)\b/i.exec(line.slice(i));
			if (!op) return null;
			operators.push(op[1].toUpperCase());
			i += op[1].length;
			skipSpace();
		}
		const open = line[i];
		const close = pairs[open];
		if (!close) return null;
		let depth = 0;
		let j = i;
		for (; j < line.length; j++) {
			if (line[j] === open && open !== close) depth++;
			else if (line[j] === close) {
				if (open === close && j > i) break;
				if (open !== close && --depth === 0) break;
			}
		}
		if (j >= line.length) return null;
		operands.push(line.slice(i + 1, j));
		i = j + 1;
		skipSpace();
	}
	return operands.length > 0 ? { operands, operators } : null;
}

function booleanFilter(line: string): string | null {
	if (!/^(\(|"|\[|\{|not\s*[("[{])/i.test(line)) return null;
	const parts = splitBoolean(line);
	if (!parts) throw new Unsupported();
	const { operands, operators } = parts;
	const translated = operands.map((operand) => `(${filterLine(operand.trim())})`);
	let out = '';
	let k = 0;
	if (operators.length === operands.length) {
		if (operators[0] !== 'NOT') throw new Unsupported();
		out = `!${translated[0]}`;
		k = 1;
	} else {
		out = translated[0];
	}
	for (let n = 1; n < translated.length; n++, k++) {
		const op = operators[k];
		const right = translated[n];
		if (op === 'AND') out = `(${out} AND ${right})`;
		else if (op === 'OR') out = `(${out} OR ${right})`;
		else if (op === 'AND NOT') out = `(${out} AND !${right})`;
		else if (op === 'OR NOT') out = `(${out} OR !${right})`;
		else if (op === 'XOR') out = `((${out}) != (${right}))`;
		else throw new Unsupported();
	}
	return out;
}

/** One filter instruction as a DQL condition; throws `Unsupported` for anything else. */
function filterLine(line: string): string {
	const fn = /^filter by function\s+(.+)$/i.exec(line);
	if (fn) return translateTaskFunction(fn[1]);
	const out = booleanFilter(line) ?? statusFilter(line) ?? textFilter(line) ?? dateFilter(line);
	if (out === null) throw new Unsupported();
	return out;
}

const SORT_FIELDS: Record<string, { expr: string; descending?: boolean; nullable?: boolean }> = {
	due: { expr: 'due', nullable: true },
	scheduled: { expr: 'scheduled', nullable: true },
	start: { expr: 'start', nullable: true },
	created: { expr: 'created', nullable: true },
	done: { expr: 'completion', nullable: true },
	happens: { expr: 'default(due, default(scheduled, start))', nullable: true },
	path: { expr: 'file.path' },
	filename: { expr: `lower(${FILENAME})` },
	description: { expr: 'lower(text)' },
	heading: { expr: `lower(${HEADING})` },
	status: { expr: 'completed' },
	priority: { expr: PRIORITY_RANK, descending: true },
	recurring: { expr: RECURRING, descending: true },
};

/** The SORT keys of one `sort by` line. A date sort keeps tasks without that date last, as Tasks does. */
function sortKeys(line: string): string[] {
	const match = /^sort by\s+(\w+)(\s+reverse)?$/i.exec(line);
	const field = match && SORT_FIELDS[match[1].toLowerCase()];
	if (!field) throw new Unsupported();
	const descending = (field.descending === true) !== (match[2] !== undefined);
	const key = `${field.expr} ${descending ? 'DESC' : 'ASC'}`;
	return field.nullable ? [`(${field.expr} = null) ASC`, key] : [key];
}

const GROUP_FIELDS: Record<string, string> = {
	filename: 'file.link',
	backlink: 'file.link',
	path: 'file.path',
	folder: FOLDER,
	root: ROOT,
	heading: HEADING,
	status: 'choice(completed, "Done", "Todo")',
	due: 'due',
	scheduled: 'scheduled',
	start: 'start',
	created: 'created',
	done: 'completion',
	happens: 'default(due, default(scheduled, start))',
	priority: PRIORITY_RANK,
	recurring: `choice(${RECURRING}, "Recurring", "Not Recurring")`,
};

/** Instructions that change only how Tasks lays the list out. */
const LAYOUT_LINE = /^(hide|show)\b|^(short|full)( mode)?$|^explain$|^ignore global query$/i;

/** Join `\` line continuations and drop blank lines and comments. */
function instructionLines(source: string): string[] {
	const joined = source.replace(/\r\n?/g, '\n').replace(/\\\n/g, ' ');
	return joined
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * Translate a Tasks query to DQL. `settings` adds the plugin's global filter and global query; a query
 * with `ignore global query` skips the latter.
 */
export function translateTasksQuery(
	source: string,
	settings: Partial<TasksPluginSettings> = {}
): TasksQueryTranslation {
	const own = instructionLines(source);
	const ignoreGlobal = own.some((line) => /^ignore global query$/i.test(line));
	const lines = [
		...(ignoreGlobal || !settings.globalQuery ? [] : instructionLines(settings.globalQuery)),
		...own,
	];

	const where: string[] = [];
	const sort: string[] = [];
	let group: string | null = null;
	let limit: number | null = null;
	const unsupported: string[] = [];
	if (settings.globalFilter) where.push(`contains(text, ${dqlString(settings.globalFilter)})`);

	for (const line of lines) {
		try {
			if (LAYOUT_LINE.test(line)) continue;
			const limitMatch = /^limit\s+(?:to\s+)?(\d+)(?:\s+tasks?)?$/i.exec(line);
			if (limitMatch) {
				limit = Number(limitMatch[1]);
				continue;
			}
			if (/^sort by\b/i.test(line)) {
				sort.push(...sortKeys(line));
				continue;
			}
			const groupMatch = /^group by\s+(\w+)(\s+reverse)?$/i.exec(line);
			if (groupMatch) {
				const field = GROUP_FIELDS[groupMatch[1].toLowerCase()];
				if (!field || group !== null || groupMatch[2]) throw new Unsupported();
				group = field;
				continue;
			}
			where.push(filterLine(line));
		} catch (error) {
			if (!(error instanceof Unsupported)) throw error;
			unsupported.push(line);
		}
	}

	const dql = ['TASK'];
	if (where.length > 0) dql.push(`WHERE ${where.map((c) => `(${c})`).join(' AND ')}`);
	if (sort.length > 0) dql.push(`SORT ${sort.join(', ')}`);
	if (limit !== null) dql.push(`LIMIT ${limit}`);
	if (group !== null) dql.push(`GROUP BY ${group}`);
	return { dql: dql.join('\n'), unsupported };
}

// ---------------------------------------------------------------------------------------------------
// `filter by function`: a small JavaScript subset over the `task` object, translated to DQL.

type JsToken =
	| { kind: 'ident'; text: string }
	| { kind: 'string'; text: string }
	| { kind: 'number'; text: string }
	| { kind: 'op'; text: string };

function tokenizeJs(source: string): JsToken[] {
	const tokens: JsToken[] = [];
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			let text = '';
			let j = i + 1;
			for (; j < source.length && source[j] !== ch; j++) {
				if (source[j] === '\\' && j + 1 < source.length) {
					const next = source[++j];
					text += next === 'n' ? '\n' : next === 't' ? '\t' : next;
				} else {
					if (ch === '`' && source[j] === '$' && source[j + 1] === '{') throw new Unsupported();
					text += source[j];
				}
			}
			if (j >= source.length) throw new Unsupported();
			tokens.push({ kind: 'string', text });
			i = j + 1;
			continue;
		}
		const ident = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
		if (ident) {
			tokens.push({ kind: 'ident', text: ident[0] });
			i += ident[0].length;
			continue;
		}
		const num = /^\d+(\.\d+)?/.exec(source.slice(i));
		if (num) {
			tokens.push({ kind: 'number', text: num[0] });
			i += num[0].length;
			continue;
		}
		const op = /^(===|!==|==|!=|&&|\|\||[!().,;])/.exec(source.slice(i));
		if (!op) throw new Unsupported();
		tokens.push({ kind: 'op', text: op[0] });
		i += op[0].length;
	}
	return tokens;
}

type JsValueKind = 'string' | 'list' | 'boolean' | 'number' | 'any';

interface JsValue {
	dql: string;
	kind: JsValueKind;
}

/** `task.*` and `query.file.*` member paths and what they are in DQL. */
const JS_MEMBERS: Record<string, JsValue> = {
	'task.description': { dql: 'text', kind: 'string' },
	'task.originalMarkdown': { dql: 'text', kind: 'string' },
	'task.heading': { dql: HEADING, kind: 'string' },
	'task.tags': { dql: 'tags', kind: 'list' },
	'task.isDone': { dql: 'completed', kind: 'boolean' },
	'task.isRecurring': { dql: RECURRING, kind: 'boolean' },
	'task.status.symbol': { dql: 'status', kind: 'string' },
	'task.file.path': { dql: 'file.path', kind: 'string' },
	'task.file.filename': { dql: FILENAME, kind: 'string' },
	'task.file.filenameWithoutExtension': { dql: 'file.name', kind: 'string' },
	'task.file.folder': { dql: FOLDER, kind: 'string' },
	'task.file.root': { dql: ROOT, kind: 'string' },
	'task.priorityNumber': { dql: `(5 - ${PRIORITY_RANK})`, kind: 'number' },
	...Object.fromEntries(
		Object.entries(QUERY_FILE_FIELDS).map(([key, dql]) => [
			`query.file.${key}`,
			{ dql, kind: 'string' as const },
		])
	),
};

function translateTaskFunction(source: string): string {
	const tokens = tokenizeJs(source.trim().replace(/;\s*$/, ''));
	let pos = 0;
	const peek = (text?: string): JsToken | undefined => {
		const token = tokens[pos];
		return token && (text === undefined || token.text === text) ? token : undefined;
	};
	const expect = (text: string): void => {
		if (!peek(text)) throw new Unsupported();
		pos++;
	};

	const call = (target: JsValue, method: string, args: JsValue[]): JsValue => {
		const [arg] = args;
		switch (method) {
			case 'includes':
				if (args.length !== 1) throw new Unsupported();
				return { dql: `contains(${target.dql}, ${arg.dql})`, kind: 'boolean' };
			case 'startsWith':
				if (args.length !== 1 || target.kind !== 'string') throw new Unsupported();
				return { dql: `startswith(${target.dql}, ${arg.dql})`, kind: 'boolean' };
			case 'endsWith':
				if (args.length !== 1 || target.kind !== 'string') throw new Unsupported();
				return { dql: `endswith(${target.dql}, ${arg.dql})`, kind: 'boolean' };
			case 'toLowerCase':
				if (args.length !== 0 || target.kind !== 'string') throw new Unsupported();
				return { dql: `lower(${target.dql})`, kind: 'string' };
			case 'toUpperCase':
				if (args.length !== 0 || target.kind !== 'string') throw new Unsupported();
				return { dql: `upper(${target.dql})`, kind: 'string' };
			default:
				throw new Unsupported();
		}
	};

	const primary = (): JsValue => {
		const token = tokens[pos++];
		if (!token) throw new Unsupported();
		if (token.kind === 'string') return { dql: dqlString(token.text), kind: 'string' };
		if (token.kind === 'number') return { dql: token.text, kind: 'number' };
		if (token.kind === 'op' && token.text === '(') {
			const inner = or();
			expect(')');
			return { dql: `(${inner.dql})`, kind: inner.kind };
		}
		if (token.kind !== 'ident') throw new Unsupported();
		if (token.text === 'true' || token.text === 'false')
			return { dql: token.text, kind: 'boolean' };
		if (token.text === 'null' || token.text === 'undefined') return { dql: 'null', kind: 'any' };
		// A member path: the longest `a.b.c` prefix that names a known field.
		let path = token.text;
		while (peek('.') && tokens[pos + 1]?.kind === 'ident' && tokens[pos + 2]?.text !== '(') {
			const next = `${path}.${tokens[pos + 1].text}`;
			if (!Object.keys(JS_MEMBERS).some((key) => key === next || key.startsWith(`${next}.`))) break;
			path = next;
			pos += 2;
		}
		const member = JS_MEMBERS[path];
		if (!member) throw new Unsupported();
		return member;
	};

	const postfix = (): JsValue => {
		let value = primary();
		while (peek('.')) {
			const name = tokens[pos + 1];
			if (name?.kind !== 'ident') throw new Unsupported();
			pos += 2;
			if (name.text === 'length' && !peek('(')) {
				value = { dql: `length(${value.dql})`, kind: 'number' };
				continue;
			}
			expect('(');
			const args: JsValue[] = [];
			while (!peek(')')) {
				args.push(or());
				if (!peek(')')) expect(',');
			}
			expect(')');
			value = call(value, name.text, args);
		}
		return value;
	};

	const comparison = (): JsValue => {
		const left = postfix();
		const op = peek('===') ?? peek('==') ?? peek('!==') ?? peek('!=');
		if (!op) return left;
		pos++;
		const right = postfix();
		return {
			dql: `(${left.dql} ${op.text.startsWith('!') ? '!=' : '='} ${right.dql})`,
			kind: 'boolean',
		};
	};

	const unary = (): JsValue => {
		if (peek('!')) {
			pos++;
			const inner = unary();
			return { dql: `!(${inner.dql})`, kind: 'boolean' };
		}
		return comparison();
	};

	const and = (): JsValue => {
		let left = unary();
		while (peek('&&')) {
			pos++;
			left = { dql: `(${left.dql} AND ${unary().dql})`, kind: 'boolean' };
		}
		return left;
	};

	function or(): JsValue {
		let left = and();
		while (peek('||')) {
			pos++;
			left = { dql: `(${left.dql} OR ${and().dql})`, kind: 'boolean' };
		}
		return left;
	}

	const result = or();
	if (pos !== tokens.length) throw new Unsupported();
	return result.dql;
}

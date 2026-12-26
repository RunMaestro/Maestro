import type { LogEntry } from '../../../types';
import { DURATION_LADDER_HOURS, humanizeDuration } from '../../../../shared/duration';
import { getBasename } from '../../../../shared/formatters';
import { ASK_USER_QUESTION_TOOL, parseAskUserQuestions } from '../../../../shared/askUserQuestion';
import { isEncodedAnswer } from '../../../../shared/questionAnswer';
import { extractReadableToolOutput, formatToolPreviewLine } from './toolSummaries';

export type ToolArchetype =
	| 'read'
	| 'edit'
	| 'write'
	| 'bash'
	| 'eval'
	| 'search'
	| 'todo'
	| 'generic';

export interface ToolRowDescriptor {
	archetype: ToolArchetype;
	verb: string;
	target: string;
	targetFilePath?: string;
	/** Every file of an edit that names more than one. */
	filePaths?: string[];
	facts: string[];
	/** What the agent said the call is for. */
	purpose?: string;
	diffCounts?: { added: number; removed: number };
	exitCode?: number;
	errorSummary?: string;
	/** Short summary of inner ops when archetype === 'eval'. */
	evalOps?: Array<{ op: string; target?: string }>;
}

export interface ParsedReadContent {
	filePath?: string;
	lines: string[];
	lineNumbers: Array<number | null>;
	rangeLabel?: string;
	truncationNote?: string;
	rawText: string;
}

export interface DiffRow {
	kind: 'hunk' | 'add' | 'remove' | 'context';
	oldLine?: number;
	newLine?: number;
	text: string;
}

export interface ParsedEditFileSection {
	filePath?: string;
	rows: DiffRow[];
	added: number;
	removed: number;
}

export interface ParsedEditDiff {
	filePath?: string;
	files: ParsedEditFileSection[];
	rows: DiffRow[];
	added: number;
	removed: number;
	rawPatch: string;
	isVerifiedDiff: boolean;
	/** The replaced text, when the rows count from its first line instead of the file's. */
	replacement?: string;
}

export interface ParsedBashResult {
	command: string;
	description?: string;
	cwd?: string;
	cleanOutput: string;
	exitCode?: number;
	firstErrorLine?: string;
	lineCount: number;
}

export interface SearchHitGroup {
	file: string;
	hits: Array<{ line?: number; text: string }>;
}

export interface ParsedSearchResult {
	query: string;
	scope?: string;
	groups: SearchHitGroup[];
	fileList?: string[];
	totalMatches: number;
	isEmpty: boolean;
	rawText: string;
}

export interface ParsedTodoItem {
	status: 'done' | 'in_progress' | 'pending';
	text: string;
}

export interface ParsedTodoResult {
	op?: string;
	targetSummary?: string;
	items: ParsedTodoItem[];
	doneCount: number;
	totalCount: number;
	rawText: string;
}

export interface TurnActivitySummary {
	label: string;
	facts: string[];
	stepCount: number;
	toolCount: number;
	thinkingCount: number;
	failedCount: number;
	hasRunning: boolean;
	runningLabel?: string;
	/** The files this turn has changed so far: "edited deliver.ts", "edited 3 files". */
	edited?: string;
	durationMs?: number;
	onlyThinking: boolean;
}

const toSingleLine = (text: string, maxLen = 110): string => {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	if (collapsed.length <= maxLen) return collapsed;
	return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
	value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

const getStr = (rec: Record<string, unknown> | null, ...keys: string[]): string | undefined => {
	if (!rec) return undefined;
	for (const key of keys) {
		const v = rec[key];
		if (typeof v === 'string' && v.trim()) return v.trim();
	}
	return undefined;
};

const getCommand = (rec: Record<string, unknown> | null): string | undefined => {
	if (!rec) return undefined;
	for (const key of ['command', 'cmd']) {
		const v = rec[key];
		if (typeof v === 'string' && v.trim()) return v.trim();
		if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) {
			return v.join(' ').trim();
		}
	}
	return undefined;
};

/** Strip trailing `:1-20` or `:10-` line range specifier from OMP read paths. */
export function splitPathAndRange(rawPath: string): { path: string; rangeLabel?: string } {
	const match = rawPath.match(/^(.*?):(\d+(?:-\d*)?(?:,\d+(?:-\d*)?)*)$/);
	if (match && match[1]) {
		return { path: match[1], rangeLabel: `L${match[2]}` };
	}
	return { path: rawPath };
}

/** Short display path (keeps last 2-3 path segments if deeply nested). */
export function compactDisplayPath(rawPath: string): string {
	const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
	const parts = normalized.split('/').filter(Boolean);
	if (parts.length <= 3) return normalized;
	return `…/${parts.slice(-3).join('/')}`;
}

/** Map file extension to a Shiki-friendly language tag. */
export function languageFromFilePath(filePath?: string): string {
	if (!filePath) return 'text';
	const clean = splitPathAndRange(filePath).path;
	const base = clean.split(/[\\/]/).pop()?.toLowerCase() ?? '';
	if (base === 'dockerfile') return 'dockerfile';
	if (base === 'makefile') return 'makefile';
	const ext = base.includes('.') ? (base.split('.').pop() ?? '') : '';
	const map: Record<string, string> = {
		ts: 'typescript',
		tsx: 'tsx',
		mts: 'typescript',
		cts: 'typescript',
		js: 'javascript',
		jsx: 'jsx',
		mjs: 'javascript',
		cjs: 'javascript',
		json: 'json',
		jsonc: 'jsonc',
		md: 'markdown',
		mdx: 'mdx',
		css: 'css',
		scss: 'scss',
		html: 'html',
		xml: 'xml',
		svg: 'xml',
		yml: 'yaml',
		yaml: 'yaml',
		toml: 'toml',
		py: 'python',
		rs: 'rust',
		go: 'go',
		rb: 'ruby',
		sh: 'bash',
		bash: 'bash',
		zsh: 'bash',
		ps1: 'powershell',
		sql: 'sql',
		c: 'c',
		h: 'c',
		cpp: 'cpp',
		hpp: 'cpp',
		java: 'java',
		kt: 'kotlin',
		swift: 'swift',
		php: 'php',
		cs: 'csharp',
	};
	return map[ext] ?? 'text';
}

const isPatchString = (text: string): boolean => {
	const trimmed = text.trimStart();
	return (
		trimmed.startsWith('*** Begin Patch') ||
		trimmed.startsWith('--- ') ||
		trimmed.startsWith('diff --git ') ||
		/^\[[^\]\r\n]+#[0-9A-Fa-f]{2,}\]/m.test(trimmed)
	);
};

const extractPatchFiles = (patch: string): string[] => {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (candidate: string) => {
		const clean = candidate.trim().replace(/^["']|["']$/g, '');
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			out.push(clean);
		}
	};
	for (const m of patch.matchAll(/^\[([^\]#\r\n]+)#[0-9A-Fa-f]{2,}\]/gm)) add(m[1]);
	for (const m of patch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) add(m[1]);
	if (out.length === 0) {
		for (const m of patch.matchAll(/^\+\+\+\s+(?:b\/)?(.+)$/gm)) {
			if (m[1].trim() !== '/dev/null') add(m[1]);
		}
	}
	return out;
};

/** Extract child `tool.<op>(...)` calls from OMP `eval` (codeMode) JS snippets. */
export function extractEvalInnerOps(code: string): Array<{ op: string; target?: string }> {
	const ops: Array<{ op: string; target?: string }> = [];
	const pattern = /tool\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
	for (const m of code.matchAll(pattern)) {
		const op = m[1].toLowerCase();
		const body = m[2];
		const targetMatch = body.match(
			/\b(?:path|file_path|filePath|command|cmd|pattern|query|url)\s*:\s*(['"`])((?:\\.|(?!\1).)+)\1/
		);
		ops.push({ op, target: targetMatch?.[2]?.trim() });
		if (ops.length >= 6) break;
	}
	return ops;
}

export function classifyTool(toolName: string, input: unknown): ToolArchetype {
	const name = toolName.trim().toLowerCase();
	const rec = asRecord(input);

	if (name === 'read' || name === 'read_file' || name === 'view' || name === 'view_file') {
		return 'read';
	}
	if (
		name === 'edit' ||
		name === 'multiedit' ||
		name === 'apply_patch' ||
		name === 'str_replace' ||
		name === 'str_replace_editor' ||
		name === 'patch'
	) {
		return 'edit';
	}
	if (name === 'write' || name === 'write_file' || name === 'create_file') {
		return 'write';
	}
	if (
		name === 'bash' ||
		name === 'shell' ||
		name === 'run_command' ||
		name === 'execute_command' ||
		name === 'terminal'
	) {
		return 'bash';
	}
	if (name === 'eval' || name === 'code_execution' || name === 'execute_code') {
		return 'eval';
	}
	if (
		name === 'todo' ||
		name === 'todo_write' ||
		name === 'todowrite' ||
		name === 'task_update' ||
		name === 'tasks'
	) {
		return 'todo';
	}
	if (
		name === 'grep' ||
		name === 'glob' ||
		name === 'find' ||
		name === 'search' ||
		name === 'ripgrep' ||
		name === 'find_files' ||
		name === 'ast_grep' ||
		name === 'web_search'
	) {
		return 'search';
	}

	// Fallback by input shape
	if (typeof input === 'string' && isPatchString(input)) return 'edit';
	if (rec) {
		if (getStr(rec, 'old_string', 'oldText', 'patch')) return 'edit';
		const rawIn = getStr(rec, 'input');
		if (rawIn && isPatchString(rawIn)) return 'edit';
		if (getCommand(rec)) return 'bash';
		if (getStr(rec, 'code')) return 'eval';
	}
	return 'generic';
}

/** Parse OMP/Claude Read output, stripping `[file#hash]` headers and inline `N:` prefixes. */
export function parseReadOutput(output: unknown, input: unknown): ParsedReadContent | null {
	const rawText = extractReadableToolOutput(output);
	if (!rawText) return null;

	const rec = asRecord(input);
	const rawInputPath = getStr(rec, 'path', 'file_path', 'filePath', 'file');
	const inputSplit = rawInputPath ? splitPathAndRange(rawInputPath) : undefined;

	const rawLines = rawText.split(/\r?\n/);
	let filePath = inputSplit?.path;
	let rangeLabel = inputSplit?.rangeLabel;
	let truncationNote: string | undefined;

	let startIdx = 0;
	let endIdx = rawLines.length;

	// Strip OMP hashline header: `[package.json#961D]`
	if (startIdx < endIdx) {
		const headerMatch = rawLines[startIdx].match(/^\[([^\]#\r\n]+)#[0-9A-Fa-f]{2,}\]$/);
		if (headerMatch) {
			filePath = filePath || headerMatch[1];
			startIdx++;
		}
	}

	// Strip OMP trailing pagination footer: `[Showing lines 1-11 of 605. Use :12- to continue]`
	while (endIdx > startIdx && rawLines[endIdx - 1].trim() === '') {
		endIdx--;
	}
	if (endIdx > startIdx) {
		const footerMatch = rawLines[endIdx - 1].match(
			/^\[Showing lines (\d+-\d+) of (\d+)(?:\.[^\]]*)?\]$/i
		);
		if (footerMatch) {
			rangeLabel = `L${footerMatch[1]}`;
			truncationNote = `of ${footerMatch[2]} lines`;
			endIdx--;
			while (endIdx > startIdx && rawLines[endIdx - 1].trim() === '') {
				endIdx--;
			}
		}
	}

	const slice = rawLines.slice(startIdx, endIdx);
	const lines: string[] = [];
	const lineNumbers: Array<number | null> = [];

	// Check if lines carry `N:code` (OMP) or `   N→code` (Claude Code) prefixes
	const numberedMatches = slice.filter(
		(l) => /^\s*\d+(?::|→|\t)/.test(l) || l.trim() === '…' || l.trim() === '...'
	).length;
	const hasNumberedPrefixes = slice.length > 0 && numberedMatches / slice.length >= 0.6;

	for (const line of slice) {
		if (hasNumberedPrefixes) {
			if (line.trim() === '…' || line.trim() === '...') {
				lines.push('…');
				lineNumbers.push(null);
				continue;
			}
			const ompMatch = line.match(/^\s*(\d+):(.*)$/);
			if (ompMatch) {
				lineNumbers.push(Number(ompMatch[1]));
				lines.push(ompMatch[2]);
				continue;
			}
			const claudeMatch = line.match(/^\s*(\d+)(?:→|\t)(.*)$/);
			if (claudeMatch) {
				lineNumbers.push(Number(claudeMatch[1]));
				lines.push(claudeMatch[2]);
				continue;
			}
		}
		lineNumbers.push(null);
		lines.push(line);
	}

	if (!rangeLabel && lineNumbers.length > 0) {
		const nums = lineNumbers.filter((n): n is number => n !== null);
		if (nums.length > 0) {
			rangeLabel =
				nums[0] === nums[nums.length - 1] ? `L${nums[0]}` : `L${nums[0]}-${nums[nums.length - 1]}`;
		}
	}

	return { filePath, lines, lineNumbers, rangeLabel, truncationNote, rawText };
}

/** Simple Myers-free line diff for modest `old_string` -> `new_string` edits. */
function diffLineArrays(oldLines: string[], newLines: string[]): DiffRow[] {
	// Cap DP table size so huge edits never stall the UI thread.
	if (oldLines.length * newLines.length > 40_000) {
		return [
			...oldLines.map((text, i) => ({ kind: 'remove' as const, oldLine: i + 1, text })),
			...newLines.map((text, i) => ({ kind: 'add' as const, newLine: i + 1, text })),
		];
	}
	const m = oldLines.length;
	const n = newLines.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i][j] =
				oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const rows: DiffRow[] = [];
	let i = 0;
	let j = 0;
	while (i < m || j < n) {
		if (i < m && j < n && oldLines[i] === newLines[j]) {
			rows.push({ kind: 'context', oldLine: i + 1, newLine: j + 1, text: oldLines[i] });
			i++;
			j++;
		} else if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
			rows.push({ kind: 'remove', oldLine: i + 1, text: oldLines[i] });
			i++;
		} else {
			rows.push({ kind: 'add', newLine: j + 1, text: newLines[j] });
			j++;
		}
	}
	return rows;
}

/**
 * The line of the file a replacement starts on. An edit names only its text, so the place comes
 * from the numbered snippet some versions of the tool answer with, else from the file as it is
 * now. Null when neither places it exactly once: no number is better than a wrong one.
 */
export function replacementStartLine(
	replacement: string,
	output: unknown,
	fileText: string | null
): number | null {
	// A deletion leaves nothing to look for.
	if (!replacement.trim()) return null;
	const wanted = replacement.split(/\r?\n/);
	const numbered = (extractReadableToolOutput(output) ?? '')
		.split(/\r?\n/)
		.map((line) => /^\s*(\d+)(?:→|\t)(.*)$/.exec(line))
		.filter((match): match is RegExpExecArray => match !== null);
	const starts = numbered.filter((_, i) =>
		wanted.every((text, offset) => numbered[i + offset]?.[2] === text)
	);
	if (starts.length === 1) return Number(starts[0][1]);

	if (!fileText) return null;
	const text = fileText.replace(/\r\n/g, '\n');
	const needle = wanted.join('\n');
	const at = text.indexOf(needle);
	if (at === -1 || text.indexOf(needle, at + 1) !== -1) return null;
	return text.slice(0, at).split('\n').length;
}

/** Parse OMP hashline patches, unified diffs, or `old_string`/`new_string` into unified diff rows. */
export function parseEditDiff(input: unknown, _output?: unknown): ParsedEditDiff | null {
	if (input === undefined || input === null) return null;
	const rec = asRecord(input);

	// 1. old_string / new_string (Claude Code / OpenCode / standard Edit)
	const oldStr = rec ? (rec.old_string ?? rec.oldText) : undefined;
	const newStr = rec ? (rec.new_string ?? rec.newText) : undefined;
	if (typeof oldStr === 'string' && typeof newStr === 'string') {
		const filePath = getStr(rec, 'path', 'file_path', 'filePath', 'file');
		const rows = diffLineArrays(oldStr.split(/\r?\n/), newStr.split(/\r?\n/));
		const added = rows.filter((r) => r.kind === 'add').length;
		const removed = rows.filter((r) => r.kind === 'remove').length;
		return {
			filePath,
			files: [{ filePath, rows, added, removed }],
			rows,
			added,
			removed,
			rawPatch: `--- before\n${oldStr}\n+++ after\n${newStr}`,
			isVerifiedDiff: true,
			replacement: newStr,
		};
	}

	// 2. Patch text (OMP hashline `input: "*** Begin Patch..."`, Codex `apply_patch`, or unified diff)
	const patchText =
		typeof input === 'string'
			? input
			: (getStr(rec, 'patch') ??
				(getStr(rec, 'input') && isPatchString(getStr(rec, 'input')!)
					? getStr(rec, 'input')
					: undefined));
	if (!patchText) return null;

	const fallbackPath = getStr(rec, 'path', 'file_path', 'filePath', 'file');
	const detectedFiles = extractPatchFiles(patchText);
	const fileSections: ParsedEditFileSection[] = [];
	let currentSection: ParsedEditFileSection | null = null;
	const rows: DiffRow[] = [];
	let oldLine = 1;
	let newLine = 1;
	let added = 0;
	let removed = 0;
	let sawHunkOrDiffLine = false;
	let inHunk = false;
	let hasHunkCounts = false;
	let oldRemaining = 0;
	let newRemaining = 0;

	const resetHunkState = () => {
		inHunk = false;
		hasHunkCounts = false;
		oldRemaining = 0;
		newRemaining = 0;
	};

	const switchToFile = (nextPath: string) => {
		const clean = nextPath.trim().replace(/^["']|["']$/g, '');
		if (!clean || clean === '/dev/null') return;
		if (currentSection && currentSection.rows.length === 0 && !currentSection.filePath) {
			currentSection.filePath = clean;
		} else if (!currentSection || currentSection.filePath !== clean) {
			currentSection = { filePath: clean, rows: [], added: 0, removed: 0 };
			fileSections.push(currentSection);
		}
		oldLine = 1;
		newLine = 1;
		resetHunkState();
	};

	const ensureSection = (): ParsedEditFileSection => {
		if (!currentSection) {
			currentSection = {
				filePath: fallbackPath ?? detectedFiles[0],
				rows: [],
				added: 0,
				removed: 0,
			};
			fileSections.push(currentSection);
		}
		return currentSection;
	};

	const pushRow = (row: DiffRow) => {
		const section = ensureSection();
		section.rows.push(row);
		if (row.kind === 'add') section.added++;
		if (row.kind === 'remove') section.removed++;
		rows.push(row);
	};

	for (const rawLine of patchText.split(/\r?\n/)) {
		// Skip outer patch framing
		if (rawLine.startsWith('*** Begin Patch') || rawLine.startsWith('*** End Patch')) {
			resetHunkState();
			continue;
		}

		// Unambiguous multi-file patch boundaries
		const applyFileMatch = rawLine.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/);
		if (applyFileMatch) {
			switchToFile(applyFileMatch[1]);
			continue;
		}
		const hashFileMatch = rawLine.match(/^\[([^\]#\r\n]+)#[0-9A-Fa-f]{2,}\]$/);
		if (hashFileMatch) {
			switchToFile(hashFileMatch[1]);
			continue;
		}
		const gitDiffMatch = rawLine.match(/^diff --git\s+a\/(.+?)\s+b\/(.+)$/);
		if (gitDiffMatch) {
			switchToFile(gitDiffMatch[2]);
			continue;
		}

		// Unified diff `--- ` / `+++ ` file headers ONLY outside hunk bodies;
		// inside a hunk, `--- heading` removes `-- heading` and `+++ heading` adds `++ heading`.
		if (!inHunk) {
			if (rawLine.startsWith('--- ')) {
				continue;
			}
			const plusFileMatch = rawLine.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
			if (plusFileMatch) {
				switchToFile(plusFileMatch[1]);
				continue;
			}
		}

		// Standard unified diff hunk: @@ -10,4 +10,6 @@ optional context
		const unifiedHunk = rawLine.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/);
		if (unifiedHunk) {
			oldLine = Number(unifiedHunk[1]);
			newLine = Number(unifiedHunk[3]);
			oldRemaining = unifiedHunk[2] !== undefined ? Number(unifiedHunk[2]) : 1;
			newRemaining = unifiedHunk[4] !== undefined ? Number(unifiedHunk[4]) : 1;
			hasHunkCounts = true;
			inHunk = oldRemaining > 0 || newRemaining > 0;
			sawHunkOrDiffLine = true;
			const ctx = unifiedHunk[5].trim();
			pushRow({ kind: 'hunk', text: ctx ? `Line ${newLine} · ${ctx}` : `Line ${newLine}` });
			continue;
		}

		// OMP hashline op headers: `PUT >7:`, `REPLACE 4-6:`, `DELETE 12:`, `INSERT <3:`
		const hashOp = rawLine.match(/^(PUT|REPLACE|DELETE|INSERT)\s+([<>]?)(\d+)(?:-(\d+))?:?\s*$/);
		if (hashOp) {
			const opName = hashOp[1];
			const dir = hashOp[2];
			const anchor = Number(hashOp[3]);
			const endAnchor = hashOp[4] ? Number(hashOp[4]) : undefined;
			oldLine = anchor;
			newLine = dir === '>' ? anchor + 1 : anchor;
			sawHunkOrDiffLine = true;
			inHunk = true;
			hasHunkCounts = false;
			let label: string;
			if (opName === 'PUT' || opName === 'INSERT') {
				label =
					dir === '>'
						? `Inserted after line ${anchor}`
						: dir === '<'
							? `Inserted before line ${anchor}`
							: `Inserted at line ${anchor}`;
			} else if (opName === 'DELETE') {
				label = endAnchor ? `Removed lines ${anchor}-${endAnchor}` : `Removed line ${anchor}`;
			} else {
				label = endAnchor ? `Lines ${anchor}-${endAnchor}` : `Line ${anchor}`;
			}
			pushRow({ kind: 'hunk', text: label });
			continue;
		}

		if (rawLine.startsWith('+')) {
			sawHunkOrDiffLine = true;
			added++;
			pushRow({ kind: 'add', newLine: newLine++, text: rawLine.slice(1) });
			if (hasHunkCounts) {
				newRemaining = Math.max(0, newRemaining - 1);
				if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
			}
			continue;
		}
		if (rawLine.startsWith('-')) {
			sawHunkOrDiffLine = true;
			removed++;
			pushRow({ kind: 'remove', oldLine: oldLine++, text: rawLine.slice(1) });
			if (hasHunkCounts) {
				oldRemaining = Math.max(0, oldRemaining - 1);
				if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
			}
			continue;
		}
		if (rawLine.startsWith(' ')) {
			pushRow({
				kind: 'context',
				oldLine: oldLine++,
				newLine: newLine++,
				text: rawLine.slice(1),
			});
			if (hasHunkCounts) {
				oldRemaining = Math.max(0, oldRemaining - 1);
				newRemaining = Math.max(0, newRemaining - 1);
				if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
			}
			continue;
		}
		if (rawLine.trim().length > 0) {
			pushRow({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: rawLine });
		}
	}

	const nonEmptyFiles = fileSections.filter((section) => section.rows.length > 0);
	const files = nonEmptyFiles.length > 0 ? nonEmptyFiles : fileSections;
	const filePath = files[0]?.filePath ?? fallbackPath ?? detectedFiles[0];

	return {
		filePath,
		files: files.length > 0 ? files : [{ filePath, rows, added, removed }],
		rows,
		added,
		removed,
		rawPatch: patchText.trim(),
		isVerifiedDiff: sawHunkOrDiffLine && (added > 0 || removed > 0),
	};
}

/** Parse Bash command + output, pulling trailing `[exit code N]` into structured metadata. */
export function parseBashResult(input: unknown, output: unknown): ParsedBashResult {
	const rec = asRecord(input);
	const command = getCommand(rec) ?? (typeof input === 'string' ? input.trim() : '') ?? '';
	const description = getStr(rec, 'description');
	const cwd = getStr(rec, 'cwd');

	const rawOutput = extractReadableToolOutput(output) ?? '';
	let cleanOutput = rawOutput;
	let exitCode: number | undefined;

	// Inspect only the final non-empty line for `[exit code N]` so long runs of
	// blank lines never trigger quadratic regex backtracking.
	const trimmedRight = cleanOutput.trimEnd();
	const lastNewline = trimmedRight.lastIndexOf('\n');
	const finalLine = lastNewline >= 0 ? trimmedRight.slice(lastNewline + 1) : trimmedRight;
	const exitMatch = finalLine.match(/\[exit code (\d+)\]$/i);
	if (exitMatch) {
		exitCode = Number(exitMatch[1]);
		const prefixBeforeLine = lastNewline >= 0 ? trimmedRight.slice(0, lastNewline + 1) : '';
		cleanOutput = (prefixBeforeLine + finalLine.slice(0, exitMatch.index)).trimEnd();
	}

	// Claude Code opens a failed command's output with its code instead.
	const leadingExit = /^Exit code (\d+)(?:\r?\n|$)/.exec(cleanOutput);
	if (leadingExit) {
		exitCode ??= Number(leadingExit[1]);
		cleanOutput = cleanOutput.slice(leadingExit[0].length);
	}

	const outputLines = cleanOutput ? cleanOutput.split(/\r?\n/) : [];
	const firstErrorLine = outputLines.find((l) => l.trim().length > 0)?.trim();

	return {
		command,
		description,
		cwd,
		cleanOutput,
		exitCode,
		firstErrorLine,
		lineCount: outputLines.length,
	};
}

/** Parse grep/ripgrep/glob output into file-grouped search hits when structured. */
export function parseSearchResult(input: unknown, output: unknown): ParsedSearchResult {
	const rec = asRecord(input);
	const query = getStr(rec, 'pattern', 'query', 'regex', 'glob') ?? '';
	const scope = getStr(rec, 'path', 'dir', 'directory');
	const rawText = extractReadableToolOutput(output) ?? '';

	if (!rawText || /^(?:no matches|no files found|0 matches)/i.test(rawText.trim())) {
		return { query, scope, groups: [], totalMatches: 0, isEmpty: true, rawText };
	}

	const groupMap = new Map<string, Array<{ line?: number; text: string }>>();
	let totalMatches = 0;
	let matchedStructured = 0;
	const lines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);

	// 1. OMP hashline grep format:
	//    # path/to/file.ts#6696
	//    *1:export function add(a, b) {
	//    ...
	let currentOmpFile: string | null = null;
	let ompMatchedLines = 0;
	const ompGroupMap = new Map<string, Array<{ line?: number; text: string }>>();
	for (const line of lines) {
		const trimmed = line.trim();
		const headerMatch = trimmed.match(/^#{1,3}\s+([^#\r\n]+?)(?:#[0-9A-Fa-f]{2,})?\s*$/);
		if (headerMatch) {
			currentOmpFile = headerMatch[1].trim();
			continue;
		}
		if (currentOmpFile) {
			if (trimmed === '...' || trimmed === '…') continue;
			const matchLine = line.match(/^\s*\*(\d+):(.*)$/);
			if (matchLine) {
				ompMatchedLines++;
				const hit = { line: Number(matchLine[1]), text: matchLine[2] };
				const existing = ompGroupMap.get(currentOmpFile);
				if (existing) existing.push(hit);
				else ompGroupMap.set(currentOmpFile, [hit]);
			}
		}
	}
	if (ompMatchedLines > 0 && ompGroupMap.size > 0) {
		const groups: SearchHitGroup[] = [...ompGroupMap.entries()].map(([file, hits]) => ({
			file,
			hits,
		}));
		return { query, scope, groups, totalMatches: ompMatchedLines, isEmpty: false, rawText };
	}

	// 2. Standard ripgrep `path/to/file.ts:42:matched text` (skip Windows drive letter `C:\`)
	for (const line of lines) {
		const grepMatch = line.match(/^((?:[A-Za-z]:)?[^:\r\n]+):(\d+):(.*)$/);
		if (grepMatch) {
			matchedStructured++;
			totalMatches++;
			const file = grepMatch[1].trim();
			const hit = { line: Number(grepMatch[2]), text: grepMatch[3] };
			const existing = groupMap.get(file);
			if (existing) existing.push(hit);
			else groupMap.set(file, [hit]);
		}
	}

	// Only use grouped view if a majority of output lines matched `file:line:text`
	if (matchedStructured > 0 && matchedStructured / lines.length >= 0.5) {
		const groups: SearchHitGroup[] = [...groupMap.entries()].map(([file, hits]) => ({
			file,
			hits,
		}));
		return { query, scope, groups, totalMatches, isEmpty: false, rawText };
	}

	// Detect clean file-path lists (glob / find output) so each file is clickable
	const fileCandidates = lines
		.map((l) => l.trim())
		.filter(
			(l) =>
				l.length > 0 &&
				l.length < 240 &&
				!/\s{2,}/.test(l) &&
				!/^\[/.test(l) &&
				(/[\\/]/.test(l) || /\.[a-zA-Z0-9]{1,8}$/.test(l))
		);
	if (fileCandidates.length > 0 && fileCandidates.length / lines.length >= 0.7) {
		return {
			query,
			scope,
			groups: [],
			fileList: fileCandidates,
			totalMatches: fileCandidates.length,
			isEmpty: false,
			rawText,
		};
	}

	return {
		query,
		scope,
		groups: [],
		totalMatches: lines.length,
		isEmpty: false,
		rawText,
	};
}

/** Parse OMP `todo` / `todo_write` checklists into structured progress items. */
export function parseTodoResult(input: unknown, output: unknown): ParsedTodoResult {
	const rec = asRecord(input);
	const op = getStr(rec, 'op', 'action');
	const rawText = extractReadableToolOutput(output) ?? '';

	let targetSummary: string | undefined;
	if (rec) {
		const singleTask = getStr(rec, 'task', 'item', 'title');
		if (singleTask) {
			targetSummary = singleTask;
		} else if (Array.isArray(rec.task)) {
			const strs = rec.task.filter(
				(x): x is string => typeof x === 'string' && x.trim().length > 0
			);
			if (strs.length === 1) targetSummary = strs[0];
			else if (strs.length > 1) targetSummary = `${strs.length} tasks`;
		} else if (Array.isArray(rec.items)) {
			targetSummary = `${rec.items.length} ${rec.items.length === 1 ? 'task' : 'tasks'}`;
		}
	}

	// Prefer parsing the rendered checkbox section (`- [X] ...`, `- [ ] ... (in progress)`)
	const items: ParsedTodoItem[] = [];
	for (const line of rawText.split(/\r?\n/)) {
		const cbMatch = line.match(/^\s*-\s+\[([xX ])\]\s+(.+)$/);
		if (cbMatch) {
			const checked = cbMatch[1].toLowerCase() === 'x';
			let text = cbMatch[2].trim();
			let status: ParsedTodoItem['status'] = checked ? 'done' : 'pending';
			if (!checked && /\(in progress\)\s*$/i.test(text)) {
				status = 'in_progress';
				text = text.replace(/\s*\(in progress\)\s*$/i, '').trim();
			}
			items.push({ status, text });
		}
	}

	// Fallback to structured input items if output wasn't rendered yet (e.g. while running)
	if (items.length === 0 && rec && Array.isArray(rec.items)) {
		for (const entry of rec.items) {
			if (typeof entry === 'string' && entry.trim()) {
				items.push({ status: 'pending', text: entry.trim() });
			} else if (entry && typeof entry === 'object') {
				const itemRec = entry as Record<string, unknown>;
				const text = getStr(itemRec, 'content', 'title', 'text', 'task');
				if (text) {
					const st = getStr(itemRec, 'status')?.toLowerCase();
					const status: ParsedTodoItem['status'] =
						st === 'completed' || st === 'done'
							? 'done'
							: st === 'in_progress'
								? 'in_progress'
								: 'pending';
					items.push({ status, text });
				}
			}
		}
	}

	let doneCount = items.filter((i) => i.status === 'done').length;
	let totalCount = items.length;
	const overallMatch = rawText.match(/Overall:\s*(\d+)\s*\/\s*(\d+)\s*done/i);
	if (overallMatch) {
		doneCount = Number(overallMatch[1]);
		totalCount = Number(overallMatch[2]);
	}

	return { op, targetSummary, items, doneCount, totalCount, rawText };
}

/** The first line of a shell command, for the collapsed row. */
function formatBashRowTarget(command: string): string {
	const firstLine =
		command
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find(Boolean) ?? command;
	return toSingleLine(firstLine, 92);
}

/** Build the human-readable collapsed row descriptor (`verb + target + facts`). */
export function describeToolRow(
	toolName: string,
	input: unknown,
	output: unknown,
	status?: string
): ToolRowDescriptor {
	const archetype = classifyTool(toolName, input);
	const isRunning = status === 'running';
	const isFailed = status === 'failed' || status === 'error';
	const rec = asRecord(input);
	const rawOutput = extractReadableToolOutput(output);
	const firstOutputLine = rawOutput
		?.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean);

	switch (archetype) {
		case 'read': {
			const rawPath = getStr(rec, 'path', 'file_path', 'filePath', 'file') ?? '';
			const split = splitPathAndRange(rawPath);
			const parsed = parseReadOutput(output, input);
			const filePath = parsed?.filePath || split.path;
			const facts: string[] = [];
			if (!isFailed) {
				if (parsed?.rangeLabel) facts.push(parsed.rangeLabel);
				else if (split.rangeLabel) facts.push(split.rangeLabel);
				else if (parsed && parsed.lines.length > 0) {
					facts.push(parsed.lines.length === 1 ? '1 line' : `${parsed.lines.length} lines`);
				}
			}
			return {
				archetype,
				verb: isRunning ? 'Reading' : isFailed ? 'Read failed' : 'Read',
				target: filePath ? compactDisplayPath(filePath) : 'file',
				targetFilePath: filePath || undefined,
				facts,
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}

		case 'edit': {
			const parsed = parseEditDiff(input, output);
			const fileCount = parsed?.files.length ?? 0;
			const rawPath =
				parsed?.filePath ?? getStr(rec, 'path', 'file_path', 'filePath', 'file') ?? '';
			const cleanPath = rawPath ? splitPathAndRange(rawPath).path : '';
			const diffCounts =
				parsed && (parsed.added > 0 || parsed.removed > 0)
					? { added: parsed.added, removed: parsed.removed }
					: undefined;
			const target =
				fileCount > 1
					? cleanPath
						? `${compactDisplayPath(cleanPath)} +${fileCount - 1} more`
						: `${fileCount} files`
					: cleanPath
						? compactDisplayPath(cleanPath)
						: 'file';
			return {
				archetype,
				verb: isRunning ? 'Editing' : isFailed ? 'Edit failed' : 'Edited',
				target,
				targetFilePath: fileCount <= 1 ? cleanPath || undefined : undefined,
				filePaths:
					fileCount > 1 ? parsed!.files.flatMap(({ filePath }) => filePath ?? []) : undefined,
				facts: [],
				diffCounts,
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}

		case 'write': {
			const rawPath = getStr(rec, 'path', 'file_path', 'filePath', 'file') ?? '';
			const content = getStr(rec, 'content');
			const lineCount = content ? content.split(/\r?\n/).length : 0;
			return {
				archetype,
				verb: isRunning ? 'Writing' : isFailed ? 'Write failed' : 'Wrote',
				target: rawPath ? compactDisplayPath(rawPath) : 'file',
				targetFilePath: rawPath || undefined,
				facts: lineCount > 0 ? [lineCount === 1 ? '1 line' : `${lineCount} lines`] : [],
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}

		case 'bash': {
			const parsed = parseBashResult(input, output);
			const facts: string[] = [];
			if (isFailed) {
				if (parsed.exitCode !== undefined) facts.push(`exit ${parsed.exitCode}`);
			} else if (!isRunning && parsed.lineCount > 0) {
				facts.push(`${parsed.lineCount} ${parsed.lineCount === 1 ? 'line' : 'lines'}`);
			}
			return {
				archetype,
				verb: isRunning ? 'Running' : isFailed ? 'Command failed' : 'Ran',
				target: formatBashRowTarget(parsed.command),
				purpose: parsed.description,
				facts,
				exitCode: parsed.exitCode,
				errorSummary: isFailed ? parsed.firstErrorLine : undefined,
			};
		}

		case 'eval': {
			const code = getStr(rec, 'code') ?? '';
			const titleOrDesc = getStr(rec, 'title', 'description');
			const ops = extractEvalInnerOps(code);
			const nonTodoOps = ops.filter((o) => o.op !== 'todo' && o.op !== 'todo_write');
			const displayOps = nonTodoOps.length > 0 ? nonTodoOps : ops;
			const lineCount = rawOutput ? rawOutput.split(/\r?\n/).length : 0;
			const facts =
				!isRunning && !isFailed && lineCount > 0
					? [lineCount === 1 ? '1 line' : `${lineCount} lines`]
					: [];

			if (titleOrDesc) {
				const cleanTarget = titleOrDesc.replace(/^run\s+/i, '');
				return {
					archetype,
					verb: isRunning ? 'Running' : isFailed ? 'Failed' : 'Ran',
					target: toSingleLine(cleanTarget, 90),
					facts,
					evalOps: ops,
					errorSummary: isFailed ? firstOutputLine : undefined,
				};
			}

			if (displayOps.length > 0) {
				const allSameOp = displayOps.every((o) => o.op === displayOps[0].op);
				if (allSameOp && displayOps[0].op === 'read') {
					const targets = displayOps
						.map((o) => (o.target ? compactDisplayPath(splitPathAndRange(o.target).path) : ''))
						.filter(Boolean);
					return {
						archetype,
						verb: isRunning ? 'Reading' : isFailed ? 'Read failed' : 'Read',
						target: targets.join(', ') || `${displayOps.length} files`,
						targetFilePath:
							displayOps.length === 1 && displayOps[0].target
								? splitPathAndRange(displayOps[0].target).path
								: undefined,
						facts,
						evalOps: ops,
						errorSummary: isFailed ? firstOutputLine : undefined,
					};
				}
				if (displayOps.length === 1 && displayOps[0].op === 'bash' && displayOps[0].target) {
					return {
						archetype,
						verb: isRunning ? 'Running' : isFailed ? 'Command failed' : 'Ran',
						target: formatBashRowTarget(displayOps[0].target),
						facts,
						evalOps: ops,
						errorSummary: isFailed ? firstOutputLine : undefined,
					};
				}
				const summary = displayOps
					.map((o) => {
						const cleanTarget = o.target
							? o.op === 'read' || o.op === 'edit' || o.op === 'write'
								? compactDisplayPath(splitPathAndRange(o.target).path)
								: toSingleLine(o.target, 32)
							: '';
						return cleanTarget ? `${o.op} ${cleanTarget}` : o.op;
					})
					.join(' · ');
				return {
					archetype,
					verb: isRunning ? 'Running' : isFailed ? 'Failed' : 'Ran',
					target: toSingleLine(summary, 96),
					facts,
					evalOps: ops,
					errorSummary: isFailed ? firstOutputLine : undefined,
				};
			}

			const fallback = formatToolPreviewLine(toolName, input) ?? 'script';
			return {
				archetype,
				verb: isRunning ? 'Running' : isFailed ? 'Failed' : 'Ran',
				target: toSingleLine(fallback, 90),
				facts,
				evalOps: ops,
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}

		case 'todo': {
			const parsed = parseTodoResult(input, output);
			const op = parsed.op?.toLowerCase();
			let verb = isRunning ? 'Updating tasks' : isFailed ? 'Task update failed' : 'Updated tasks';
			let target = parsed.targetSummary ?? '';
			if (!isRunning && !isFailed) {
				if (op === 'init') {
					verb = 'Planned';
					target =
						parsed.totalCount > 0
							? `${parsed.totalCount} ${parsed.totalCount === 1 ? 'task' : 'tasks'}`
							: target;
				} else if (op === 'done' || op === 'complete') {
					verb = 'Completed';
				}
			}
			const facts =
				!isRunning && !isFailed && parsed.totalCount > 0
					? [`${parsed.doneCount}/${parsed.totalCount} done`]
					: [];
			return {
				archetype,
				verb,
				target: toSingleLine(target, 90),
				facts,
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}

		case 'search': {
			const parsed = parseSearchResult(input, output);
			const meaningfulScope =
				parsed.scope && parsed.scope !== '.' && parsed.scope !== './' ? parsed.scope : undefined;
			const target = parsed.query
				? meaningfulScope
					? `"${parsed.query}" in ${compactDisplayPath(meaningfulScope)}`
					: `"${parsed.query}"`
				: meaningfulScope
					? compactDisplayPath(meaningfulScope)
					: '';
			const facts: string[] = [];
			if (!isRunning && !isFailed) {
				if (parsed.isEmpty) facts.push('No matches');
				else if (parsed.groups.length > 0) {
					facts.push(`${parsed.totalMatches} ${parsed.totalMatches === 1 ? 'match' : 'matches'}`);
				} else if (parsed.totalMatches > 0) {
					facts.push(`${parsed.totalMatches} ${parsed.totalMatches === 1 ? 'result' : 'results'}`);
				}
			}
			return {
				archetype,
				verb: isRunning ? 'Searching' : isFailed ? 'Search failed' : 'Searched',
				target: toSingleLine(target || toolName, 90),
				facts,
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}

		default: {
			const asked = toolName === ASK_USER_QUESTION_TOOL ? rec?.questions : undefined;
			const questions: unknown[] = Array.isArray(asked) ? asked : [];
			const question = getStr(asRecord(questions[0]), 'question');
			if (question) {
				return {
					archetype: 'generic',
					verb: isRunning ? 'Asking' : 'Asked',
					target: toSingleLine(question, 90),
					facts: questions.length > 1 ? [`${questions.length} questions`] : [],
					errorSummary: isFailed ? firstOutputLine : undefined,
				};
			}
			const cleanVerb = toolName.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
			const preview = formatToolPreviewLine(toolName, input) ?? '';
			const lineCount = rawOutput ? rawOutput.split(/\r?\n/).length : 0;
			return {
				archetype: 'generic',
				verb: isFailed ? `${cleanVerb} failed` : cleanVerb,
				target: toSingleLine(preview, 90),
				facts:
					!isRunning && !isFailed && lineCount > 0
						? [lineCount === 1 ? '1 line' : `${lineCount} lines`]
						: [],
				errorSummary: isFailed ? firstOutputLine : undefined,
			};
		}
	}
}

/** Format a compact elapsed duration like `14s` or `1m 12s` via the shared duration engine. */
export function formatCompactDuration(ms: number): string {
	return humanizeDuration(ms, {
		units: DURATION_LADDER_HOURS,
		maxUnits: 2,
		fallback: '<1s',
	});
}

type ToolState = NonNullable<NonNullable<LogEntry['metadata']>['toolState']>;

/**
 * How a step stands for the person who reads it. Claude gets their answer to a question as the
 * text of a refusal (`encodeQuestionAnswer`) and so reports the call as failed; it is not.
 */
export function toolStepStatus(log: LogEntry): string | undefined {
	const state = log.metadata?.toolState;
	if (state?.status !== 'failed' || log.text !== ASK_USER_QUESTION_TOOL) return state?.status;
	const answered = isEncodedAnswer(
		parseAskUserQuestions(state.input),
		extractReadableToolOutput(state.output) ?? ''
	);
	return answered ? 'completed' : state.status;
}

/**
 * Finished work of {@link describeToolRow}, by the tool state it was read from. A step gets a new
 * state object when it changes, so a long turn describes only the step that did, and not every
 * diff and file read before it. The descriptor holds counts and labels, never the diff itself.
 */
const describedToolStates = new WeakMap<ToolState, { text: string; row: ToolRowDescriptor }>();

function describeToolLog(log: LogEntry): ToolRowDescriptor {
	const state = log.metadata?.toolState;
	const known = state && describedToolStates.get(state);
	if (known && known.text === log.text) return known.row;
	const row = describeToolRow(log.text, state?.input, state?.output, toolStepStatus(log));
	if (state) describedToolStates.set(state, { text: log.text, row });
	return row;
}

/** Summarize an entire turn's activity (thinking + tool calls) for `StudioTurnActivityFold`. */
export function summarizeTurnActivity(
	logs: LogEntry[],
	options?: { isTurnRunning?: boolean; durationMs?: number }
): TurnActivitySummary {
	let thinkingCount = 0;
	let toolCount = 0;
	let failedCount = 0;
	let wasStopped = false;
	let hasRunning = false;
	let runningLabel: string | undefined;

	/** The files each kind of step named, once each however often a step came back to one. */
	const files = { read: new Set<string>(), edit: new Set<string>(), write: new Set<string>() };
	const changedFiles = new Set<string>();
	let unnamed = 0;
	// A step that names no file counts as one of its own. No path has a NUL in it.
	const noteFiles = (kind: keyof typeof files, paths: readonly string[], done: boolean) => {
		for (const path of paths.length > 0 ? paths : [`\0${unnamed++}`]) {
			const key = path.replace(/\\/g, '/').replace(/^\.\//, '');
			files[kind].add(key);
			if (done && kind !== 'read') changedFiles.add(key);
		}
	};
	let commands = 0;
	let searches = 0;
	let todos = 0;
	let otherTools = 0;

	for (const log of logs) {
		if (log.source === 'thinking') {
			thinkingCount++;
			continue;
		}
		if (log.source !== 'tool') continue;
		toolCount++;
		const status = toolStepStatus(log);
		const desc = describeToolLog(log);
		if (status === 'running') {
			hasRunning = true;
			runningLabel = desc.target ? `${desc.verb} ${desc.target}` : `${desc.verb}...`;
		} else if (log.metadata?.toolState?.interrupted) {
			wasStopped = true;
		} else if (status === 'failed' || status === 'error') {
			failedCount++;
		}

		const done = status === 'completed';
		switch (desc.archetype) {
			case 'read':
			case 'edit':
			case 'write':
				noteFiles(
					desc.archetype,
					desc.filePaths ?? (desc.targetFilePath ? [desc.targetFilePath] : []),
					done
				);
				break;
			case 'bash':
				commands++;
				break;
			case 'search':
				searches++;
				break;
			case 'todo':
				todos++;
				break;
			case 'eval': {
				// Count inner ops if present so `eval` reads like real work (ignoring internal todo bookkeeping)
				const realOps = desc.evalOps?.filter(
					(inner) => inner.op !== 'todo' && inner.op !== 'todo_write'
				);
				if (realOps && realOps.length > 0) {
					for (const { op } of realOps) {
						if (op === 'read' || op === 'edit' || op === 'write') noteFiles(op, [], done);
						else if (op === 'bash') commands++;
						else if (op === 'grep' || op === 'glob' || op === 'find') searches++;
						else otherTools++;
					}
				} else if (desc.evalOps && desc.evalOps.length > 0) {
					todos++;
				} else {
					commands++;
				}
				break;
			}
			default:
				otherTools++;
				break;
		}
	}

	/** One file by its name when a step gave it, more as a number. */
	const nameFiles = (set: ReadonlySet<string>): string => {
		const [first] = set;
		if (set.size === 1 && !first.startsWith('\0')) return getBasename(first);
		return `${set.size} ${set.size === 1 ? 'file' : 'files'}`;
	};
	const edited = changedFiles.size > 0 ? `edited ${nameFiles(changedFiles)}` : undefined;
	const onlyThinking = thinkingCount > 0 && toolCount === 0;
	const stepCount = toolCount + thinkingCount;
	const durationMs = options?.durationMs;
	const durStr =
		durationMs !== undefined && durationMs >= 1000 ? formatCompactDuration(durationMs) : undefined;

	// Build human work summary parts
	const parts: string[] = [];
	const { read, edit, write } = files;
	if (read.size > 0) parts.push(`Read ${read.size} ${read.size === 1 ? 'file' : 'files'}`);
	if (edit.size > 0) parts.push(`Edited ${nameFiles(edit)}`);
	if (write.size > 0) parts.push(`Wrote ${write.size} ${write.size === 1 ? 'file' : 'files'}`);
	if (searches > 0) parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`);
	if (commands > 0) parts.push(`Ran ${commands} ${commands === 1 ? 'command' : 'commands'}`);
	if (otherTools > 0) parts.push(`${otherTools} ${otherTools === 1 ? 'tool' : 'tools'}`);
	if (parts.length === 0 && todos > 0) parts.push('Updated tasks');

	let label: string;
	if (options?.isTurnRunning || hasRunning) {
		if (runningLabel) {
			label = runningLabel;
		} else if (onlyThinking) {
			const lastThinking = [...logs].reverse().find((l) => l.source === 'thinking');
			const latestLine = lastThinking?.text
				.split(/\r?\n/)
				.map((l) => l.replace(/[*_`#>]/g, '').trim())
				.filter(Boolean)
				.at(-1);
			label = latestLine ? `Thinking · ${toSingleLine(latestLine, 64)}` : 'Thinking...';
		} else {
			label = parts.length > 0 ? parts.join(' · ') : 'Working...';
		}
	} else if (onlyThinking) {
		label = durStr ? `Thought for ${durStr}` : 'Thought';
	} else {
		const workText = parts.length > 0 ? parts.join(' · ') : `${toolCount} steps`;
		// How long a stopped turn ran is not known here: its last row says when a call began.
		label = wasStopped
			? `Stopped · ${workText}`
			: durStr
				? `Worked for ${durStr} · ${workText}`
				: workText;
	}

	const facts: string[] = [];
	if (failedCount > 0) {
		facts.push(`${failedCount} failed`);
	}

	return {
		label,
		facts,
		stepCount,
		toolCount,
		thinkingCount,
		failedCount,
		hasRunning: hasRunning || !!options?.isTurnRunning,
		runningLabel,
		edited,
		durationMs,
		onlyThinking,
	};
}

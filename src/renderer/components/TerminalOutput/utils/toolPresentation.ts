import type { LogEntry } from '../../../types';
import { extractReadableToolOutput, formatToolPreviewLine } from './toolSummaries';

export type ToolArchetype = 'read' | 'edit' | 'write' | 'bash' | 'eval' | 'search' | 'generic';

export interface ToolRowDescriptor {
	archetype: ToolArchetype;
	verb: string;
	target: string;
	targetFilePath?: string;
	facts: string[];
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

export interface ParsedEditDiff {
	filePath?: string;
	rows: DiffRow[];
	added: number;
	removed: number;
	rawPatch: string;
	isVerifiedDiff: boolean;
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
	totalMatches: number;
	isEmpty: boolean;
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
			rows,
			added,
			removed,
			rawPatch: `--- before\n${oldStr}\n+++ after\n${newStr}`,
			isVerifiedDiff: true,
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

	const files = extractPatchFiles(patchText);
	const filePath = getStr(rec, 'path', 'file_path', 'filePath', 'file') ?? files[0];
	const rows: DiffRow[] = [];
	let oldLine = 1;
	let newLine = 1;
	let added = 0;
	let removed = 0;
	let sawHunkOrDiffLine = false;

	for (const rawLine of patchText.split(/\r?\n/)) {
		// Skip outer patch framing & file headers (already surfaced in header strip)
		if (
			rawLine.startsWith('*** Begin Patch') ||
			rawLine.startsWith('*** End Patch') ||
			rawLine.startsWith('*** Update File:') ||
			rawLine.startsWith('*** Add File:') ||
			rawLine.startsWith('*** Delete File:') ||
			rawLine.startsWith('diff --git ') ||
			rawLine.startsWith('--- ') ||
			rawLine.startsWith('+++ ') ||
			/^\[[^\]#\r\n]+#[0-9A-Fa-f]{2,}\]$/.test(rawLine)
		) {
			continue;
		}

		// Standard unified diff hunk: @@ -10,4 +10,6 @@
		const unifiedHunk = rawLine.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
		if (unifiedHunk) {
			oldLine = Number(unifiedHunk[1]);
			newLine = Number(unifiedHunk[2]);
			sawHunkOrDiffLine = true;
			rows.push({ kind: 'hunk', text: rawLine });
			continue;
		}

		// OMP hashline op headers: `PUT >7:`, `REPLACE 4-6:`, `DELETE 12:`, `INSERT <3:`
		const hashOp = rawLine.match(/^(PUT|REPLACE|DELETE|INSERT)\s+([<>]?)(\d+)(?:-(\d+))?:?\s*$/);
		if (hashOp) {
			const opName = hashOp[1];
			const anchor = Number(hashOp[3]);
			oldLine = anchor;
			newLine = hashOp[2] === '>' ? anchor + 1 : anchor;
			sawHunkOrDiffLine = true;
			const rangeText = hashOp[4] ? `L${anchor}-${hashOp[4]}` : `L${anchor}`;
			rows.push({ kind: 'hunk', text: `${opName.toLowerCase()} ${rangeText}` });
			continue;
		}

		if (rawLine.startsWith('+')) {
			sawHunkOrDiffLine = true;
			added++;
			rows.push({ kind: 'add', newLine: newLine++, text: rawLine.slice(1) });
			continue;
		}
		if (rawLine.startsWith('-')) {
			sawHunkOrDiffLine = true;
			removed++;
			rows.push({ kind: 'remove', oldLine: oldLine++, text: rawLine.slice(1) });
			continue;
		}
		if (rawLine.startsWith(' ')) {
			rows.push({
				kind: 'context',
				oldLine: oldLine++,
				newLine: newLine++,
				text: rawLine.slice(1),
			});
			continue;
		}
		if (rawLine.trim().length > 0) {
			rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: rawLine });
		}
	}

	return {
		filePath,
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

	const exitMatch = cleanOutput.match(/(?:\r?\n)*\[exit code (\d+)\]\s*$/i);
	if (exitMatch) {
		exitCode = Number(exitMatch[1]);
		cleanOutput = cleanOutput.slice(0, exitMatch.index).replace(/\s+$/, '');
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

	for (const line of lines) {
		// Match `path/to/file.ts:42:matched text` (skip Windows drive letter `C:\`)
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

	return {
		query,
		scope,
		groups: [],
		totalMatches: lines.length,
		isEmpty: false,
		rawText,
	};
}

/** Compact a long shell command for the collapsed row without blindly cutting the end. */
function formatBashRowTarget(command: string, description?: string): string {
	if (description && description.length <= 80) return toSingleLine(description, 80);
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
			const rawPath =
				parsed?.filePath ?? getStr(rec, 'path', 'file_path', 'filePath', 'file') ?? '';
			const cleanPath = rawPath ? splitPathAndRange(rawPath).path : '';
			const diffCounts =
				parsed && (parsed.added > 0 || parsed.removed > 0)
					? { added: parsed.added, removed: parsed.removed }
					: undefined;
			return {
				archetype,
				verb: isRunning ? 'Editing' : isFailed ? 'Edit failed' : 'Edited',
				target: cleanPath ? compactDisplayPath(cleanPath) : 'file',
				targetFilePath: cleanPath || undefined,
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
				target: formatBashRowTarget(parsed.command, parsed.description),
				facts,
				exitCode: parsed.exitCode,
				errorSummary: isFailed ? parsed.firstErrorLine : undefined,
			};
		}

		case 'eval': {
			const code = getStr(rec, 'code') ?? '';
			const desc = getStr(rec, 'description');
			const ops = extractEvalInnerOps(code);
			const lineCount = rawOutput ? rawOutput.split(/\r?\n/).length : 0;
			const facts =
				!isRunning && !isFailed && lineCount > 0
					? [lineCount === 1 ? '1 line' : `${lineCount} lines`]
					: [];

			if (desc) {
				return {
					archetype,
					verb: isRunning ? 'Running' : isFailed ? 'Failed' : 'Ran',
					target: toSingleLine(desc, 90),
					facts,
					evalOps: ops,
					errorSummary: isFailed ? firstOutputLine : undefined,
				};
			}

			if (ops.length > 0) {
				const allSameOp = ops.every((o) => o.op === ops[0].op);
				if (allSameOp && ops[0].op === 'read') {
					const targets = ops
						.map((o) => (o.target ? compactDisplayPath(splitPathAndRange(o.target).path) : ''))
						.filter(Boolean);
					return {
						archetype,
						verb: isRunning ? 'Reading' : isFailed ? 'Read failed' : 'Read',
						target: targets.join(', ') || `${ops.length} files`,
						targetFilePath:
							ops.length === 1 && ops[0].target ? splitPathAndRange(ops[0].target).path : undefined,
						facts,
						evalOps: ops,
						errorSummary: isFailed ? firstOutputLine : undefined,
					};
				}
				const summary = ops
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

		case 'search': {
			const parsed = parseSearchResult(input, output);
			const target = parsed.query
				? parsed.scope
					? `"${parsed.query}" in ${compactDisplayPath(parsed.scope)}`
					: `"${parsed.query}"`
				: parsed.scope
					? compactDisplayPath(parsed.scope)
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

/** Format a compact elapsed duration like `14s` or `1m 12s`. */
export function formatCompactDuration(ms: number): string {
	const totalSec = Math.max(0, Math.round(ms / 1000));
	if (totalSec < 1) return '<1s';
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Summarize an entire turn's activity (thinking + tool calls) for `StudioTurnActivityFold`. */
export function summarizeTurnActivity(
	logs: LogEntry[],
	options?: { isTurnRunning?: boolean; durationMs?: number }
): TurnActivitySummary {
	let thinkingCount = 0;
	let toolCount = 0;
	let failedCount = 0;
	let hasRunning = false;
	let runningLabel: string | undefined;

	let reads = 0;
	let edits = 0;
	let editedFile: string | undefined;
	let writes = 0;
	let commands = 0;
	let searches = 0;
	let otherTools = 0;

	for (const log of logs) {
		if (log.source === 'thinking') {
			thinkingCount++;
			continue;
		}
		if (log.source !== 'tool') continue;
		toolCount++;
		const status = log.metadata?.toolState?.status;
		const desc = describeToolRow(
			log.text,
			log.metadata?.toolState?.input,
			log.metadata?.toolState?.output,
			status
		);
		if (status === 'running') {
			hasRunning = true;
			runningLabel = desc.target ? `${desc.verb} ${desc.target}` : `${desc.verb}...`;
		} else if (status === 'failed' || status === 'error') {
			failedCount++;
		}

		switch (desc.archetype) {
			case 'read':
				reads++;
				break;
			case 'edit':
				edits++;
				if (!editedFile && desc.target && desc.target !== 'file') editedFile = desc.target;
				break;
			case 'write':
				writes++;
				break;
			case 'bash':
				commands++;
				break;
			case 'search':
				searches++;
				break;
			case 'eval': {
				// Count inner ops if present so `eval` reads like real work
				if (desc.evalOps && desc.evalOps.length > 0) {
					for (const inner of desc.evalOps) {
						if (inner.op === 'read') reads++;
						else if (inner.op === 'edit') edits++;
						else if (inner.op === 'write') writes++;
						else if (inner.op === 'bash') commands++;
						else if (inner.op === 'grep' || inner.op === 'glob' || inner.op === 'find') searches++;
						else otherTools++;
					}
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

	const onlyThinking = thinkingCount > 0 && toolCount === 0;
	const stepCount = toolCount + thinkingCount;
	const durationMs = options?.durationMs;
	const durStr =
		durationMs !== undefined && durationMs >= 1000 ? formatCompactDuration(durationMs) : undefined;

	// Build human work summary parts
	const parts: string[] = [];
	if (reads > 0) parts.push(`Read ${reads} ${reads === 1 ? 'file' : 'files'}`);
	if (edits === 1 && editedFile) parts.push(`Edited ${editedFile}`);
	else if (edits > 0) parts.push(`Edited ${edits} ${edits === 1 ? 'file' : 'files'}`);
	if (writes > 0) parts.push(`Wrote ${writes} ${writes === 1 ? 'file' : 'files'}`);
	if (searches > 0) parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`);
	if (commands > 0) parts.push(`Ran ${commands} ${commands === 1 ? 'command' : 'commands'}`);
	if (otherTools > 0) parts.push(`${otherTools} ${otherTools === 1 ? 'tool' : 'tools'}`);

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
		label = durStr ? `Worked for ${durStr} · ${workText}` : workText;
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
		durationMs,
		onlyThinking,
	};
}

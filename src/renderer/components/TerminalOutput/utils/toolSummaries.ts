import type { ToolSummary } from '../types';

/** Structured input section for expandable tool call drawers. */
export interface ToolInputSection {
	label: string;
	/** Optional compact inline metadata rendered in the section header (e.g. "timeout 10s"). */
	subtitle?: string;
	content: string;
	isCode?: boolean;
	/** Render `+`/`-` diff line highlighting for patch bodies. */
	isDiff?: boolean;
	/** Tint every line of a Before/After block as a removal or addition. */
	diffTone?: 'add' | 'remove';
}

/** Handle command values that may be strings or string arrays (Codex uses arrays). */
const safeCommand = (v: unknown): string | null => {
	if (typeof v === 'string') return v;
	if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) {
		return v.join(' ');
	}
	return null;
};

/** Collapse multiline text into a single scannable line for compact row previews. */
const toSingleLine = (text: string, maxLen = 160): string => {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	if (collapsed.length <= maxLen) return collapsed;
	return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
};

/** Pick the first non-empty line from a potentially multiline code/text snippet. */
const firstNonEmptyLine = (text: string): string => {
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return '';
};

/** Detect OMP hashline patches (`*** Begin Patch` / `[file#hash]`) or unified diffs. */
const isPatchText = (text: string): boolean => {
	const trimmed = text.trimStart();
	return (
		trimmed.startsWith('*** Begin Patch') ||
		trimmed.startsWith('--- ') ||
		trimmed.startsWith('diff --git ') ||
		/^\[[^\]\r\n]+#[0-9A-Fa-f]{3,}\]/m.test(trimmed)
	);
};

/** Extract target file paths from an OMP hashline or apply_patch string. */
const extractPatchTargetFiles = (patch: string): string[] => {
	const targets: string[] = [];
	const seen = new Set<string>();
	const add = (candidate: string) => {
		const clean = candidate.trim().replace(/^["']|["']$/g, '');
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			targets.push(clean);
		}
	};

	// OMP hashline headers: [path/to/file.ts#7155]
	for (const match of patch.matchAll(/^\[([^\]#\r\n]+)#[0-9A-Fa-f]{2,}\]/gm)) {
		add(match[1]);
	}
	// Codex/apply_patch headers: *** Update File: path, *** Add File: path, *** Delete File: path
	for (const match of patch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
		add(match[1]);
	}
	// Unified diff headers: +++ b/path
	if (targets.length === 0) {
		for (const match of patch.matchAll(/^\+\+\+\s+(?:b\/)?(.+)$/gm)) {
			if (match[1].trim() !== '/dev/null') add(match[1]);
		}
	}
	return targets;
};

/**
 * Summarize OMP `eval` (codeMode) scripts that batch `tool.<op>(...)` calls
 * into a concise human-scannable preview like `js · read(package.json), bash(git status -sb)`.
 */
const summarizeEvalInnerTools = (code: string, lang?: string): string | null => {
	const calls: string[] = [];
	const toolCallPattern = /tool\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
	for (const match of code.matchAll(toolCallPattern)) {
		const op = match[1];
		const body = match[2];
		const targetMatch = body.match(
			/\b(?:path|file_path|filePath|command|cmd|pattern|query|url)\s*:\s*(['"`])((?:\\.|(?!\1).)+)\1/
		);
		const target = targetMatch?.[2]?.trim();
		calls.push(target ? `${op}(${toSingleLine(target, 42)})` : `${op}()`);
		if (calls.length >= 4) break;
	}
	if (calls.length === 0) return null;
	const prefix = lang ? `${lang} · ` : '';
	return toSingleLine(`${prefix}${calls.join(', ')}`);
};

/**
 * Unwrap structured tool results into readable plain text.
 * Handles MCP / OMP / Pi `{ content: [{ type: 'text', text }] }` wrappers and
 * OMP `{ details: { displayContent: { text } } }` payloads so expanded drawers
 * and inline previews show the real output instead of escaped raw JSON.
 */
export const extractReadableToolOutput = (output: unknown): string | null => {
	if (output === undefined || output === null) return null;
	if (typeof output === 'string') {
		const trimmed = output.trim();
		return trimmed || null;
	}
	if (typeof output === 'object' && !Array.isArray(output)) {
		const record = output as {
			content?: unknown;
			details?: { displayContent?: { text?: unknown } };
			text?: unknown;
			output?: unknown;
			stdout?: unknown;
			stderr?: unknown;
		};
		if (Array.isArray(record.content)) {
			const texts = record.content
				.filter(
					(block): block is { type?: string; text: string } =>
						!!block &&
						typeof block === 'object' &&
						(block as { type?: unknown }).type === 'text' &&
						typeof (block as { text?: unknown }).text === 'string'
				)
				.map((block) => block.text)
				.filter((text) => text.trim().length > 0);
			if (texts.length > 0) {
				return texts.join('\n').trim();
			}
		}
		if (
			typeof record.details?.displayContent?.text === 'string' &&
			record.details.displayContent.text.trim()
		) {
			return record.details.displayContent.text.trim();
		}
		if (typeof record.text === 'string' && record.text.trim()) {
			return record.text.trim();
		}
		if (typeof record.output === 'string' && record.output.trim()) {
			return record.output.trim();
		}
		if (typeof record.stdout === 'string' || typeof record.stderr === 'string') {
			const combined = [record.stdout, record.stderr]
				.filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
				.join('\n')
				.trim();
			if (combined) return combined;
		}
	}
	try {
		const serialized = JSON.stringify(output, null, 2);
		const trimmed = serialized?.trim() ?? '';
		return trimmed || null;
	} catch {
		return null;
	}
};

/**
 * Summarize tool input generically - no per-tool extractors needed.
 * Returns structured data so the renderer can display description and command
 * with proper visual hierarchy.
 *
 * Tool logs are only emitted when thinking is enabled, so we show the full
 * command text without truncation to give complete visibility into agent actions.
 */
export const summarizeToolInput = (input: unknown): ToolSummary | null => {
	// Some agents (notably Copilot/Codex apply_patch) deliver the tool argument
	// as a raw string instead of an object - Object.entries on a string would
	// iterate it character-by-character and produce garbled, space-separated
	// output, so surface the string as-is.
	if (typeof input === 'string') {
		return input ? { detail: input } : null;
	}
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		return null;
	}
	const inputRecord = input as Record<string, unknown>;

	// Extract description field separately for structured display
	const description =
		typeof inputRecord.description === 'string' && inputRecord.description
			? inputRecord.description
			: undefined;

	// Collect displayable values (skip huge blobs)
	const parts: string[] = [];
	for (const [key, val] of Object.entries(inputRecord)) {
		if (val === undefined || val === null || val === '') continue;
		// Skip description - rendered separately
		if (key === 'description') continue;
		// Command arrays (Codex)
		const cmd = safeCommand(val);
		if (cmd) {
			parts.push(cmd);
			continue;
		}
		// Arrays: show count
		if (Array.isArray(val)) {
			parts.push(`${key}: [${val.length}]`);
			continue;
		}
		// Objects: skip (too noisy)
		if (typeof val === 'object') continue;
		// Booleans/numbers: show as key=value
		if (typeof val === 'boolean' || typeof val === 'number') {
			parts.push(`${key}=${val}`);
			continue;
		}
	}
	const detail = parts.length > 0 ? parts.join('  ') : undefined;
	if (!detail && !description) return null;
	return { description, detail: detail ?? '' };
};

/**
 * Produce a concise, scannable single-line preview for Studio's collapsed tool row.
 * Prioritizes the most informative argument (description, file path, patch target,
 * command, search pattern, or eval inner tool calls) without dumping raw JSON noise.
 */
export const formatToolPreviewLine = (toolName: string, input: unknown): string | null => {
	if (input === undefined || input === null) return null;
	if (typeof input === 'string') {
		if (isPatchText(input)) {
			const files = extractPatchTargetFiles(input);
			if (files.length > 0) return toSingleLine(files.join(', '));
		}
		const line = firstNonEmptyLine(input);
		return line ? toSingleLine(line) : null;
	}
	if (typeof input !== 'object' || Array.isArray(input)) {
		return null;
	}

	const rec = input as Record<string, unknown>;
	const name = toolName.trim().toLowerCase();

	const str = (key: string): string | undefined => {
		const v = rec[key];
		return typeof v === 'string' && v.trim() ? v.trim() : undefined;
	};

	const pathVal = str('path') ?? str('file_path') ?? str('filePath') ?? str('file');
	const patchVal =
		str('patch') ?? (str('input') && isPatchText(str('input')!) ? str('input') : undefined);
	const commandVal = safeCommand(rec.command) ?? safeCommand(rec.cmd);
	const patternVal = str('pattern') ?? str('query') ?? str('regex') ?? str('glob');
	const urlVal = str('url');
	const descVal = str('description');
	const codeVal = str('code');
	const langVal = str('language') ?? str('lang');

	// Hashline / apply_patch edits: show the patched file path(s) cleanly.
	if (patchVal) {
		const files = extractPatchTargetFiles(patchVal);
		if (files.length > 0) return toSingleLine(files.join(', '));
	}

	// File operations: the target path is always the clearest anchor.
	if (pathVal && (name === 'read' || name === 'edit' || name === 'write' || name === 'multiedit')) {
		return toSingleLine(pathVal);
	}

	// Shell / bash: prefer explicit description if concise, else the command.
	if (commandVal) {
		if (descVal && descVal.length <= 90) {
			return toSingleLine(descVal);
		}
		return toSingleLine(firstNonEmptyLine(commandVal));
	}

	// Search / grep / find / glob: pattern + optional target path.
	if (patternVal) {
		return toSingleLine(pathVal ? `${patternVal} in ${pathVal}` : patternVal);
	}

	// Eval / code runner (OMP eval tool): prefer description, else inner tool ops, else lang + first line.
	if (codeVal) {
		if (descVal) return toSingleLine(descVal);
		const innerOps = summarizeEvalInnerTools(codeVal, langVal);
		if (innerOps) return innerOps;
		const firstLine = firstNonEmptyLine(codeVal);
		if (langVal && firstLine) return toSingleLine(`${langVal} · ${firstLine}`);
		return toSingleLine(firstLine || langVal || '');
	}

	if (urlVal) return toSingleLine(urlVal);
	if (pathVal) return toSingleLine(pathVal);
	if (descVal) return toSingleLine(descVal);

	const fallback = summarizeToolInput(input);
	const raw = fallback?.description || fallback?.detail;
	return raw ? toSingleLine(raw) : null;
};

/**
 * Format full tool input into structured sections for Studio's expanded drawer.
 * Unlike `summarizeToolInput`, preserves nested objects/arrays, patches, and
 * code blocks cleanly so nothing is silently hidden when the user expands a call.
 */
export const formatToolInputSections = (input: unknown): ToolInputSection[] => {
	if (input === undefined || input === null) return [];
	if (typeof input === 'string') {
		const trimmed = input.trim();
		if (!trimmed) return [];
		if (isPatchText(trimmed)) {
			const files = extractPatchTargetFiles(trimmed);
			return [
				{
					label: 'Patch',
					subtitle: files.length > 0 ? files.join(', ') : undefined,
					content: trimmed,
					isCode: true,
					isDiff: true,
				},
			];
		}
		return [{ label: 'Input', content: trimmed, isCode: true }];
	}
	if (typeof input !== 'object') {
		return [{ label: 'Input', content: String(input), isCode: true }];
	}
	if (Array.isArray(input)) {
		if (input.length === 0) return [];
		try {
			return [{ label: 'Arguments', content: JSON.stringify(input, null, 2), isCode: true }];
		} catch {
			return [];
		}
	}

	const rec = input as Record<string, unknown>;
	const sections: ToolInputSection[] = [];
	const consumed = new Set<string>();

	const takeString = (key: string): string | undefined => {
		const v = rec[key];
		if (typeof v === 'string' && v.trim()) {
			consumed.add(key);
			return v;
		}
		return undefined;
	};

	const description = takeString('description');
	if (description) {
		sections.push({ label: 'Description', content: description.trim(), isCode: false });
	}

	const pathVal =
		takeString('path') ?? takeString('file_path') ?? takeString('filePath') ?? takeString('file');
	if (pathVal) {
		sections.push({ label: 'Path', content: pathVal.trim(), isCode: true });
	}

	// Patch payloads (OMP hashline edit `{ input: "*** Begin Patch..." }` or `{ patch: "..." }`)
	const rawPatchCandidate =
		typeof rec.patch === 'string' && rec.patch.trim()
			? { key: 'patch', value: rec.patch }
			: typeof rec.input === 'string' && isPatchText(rec.input)
				? { key: 'input', value: rec.input }
				: null;
	if (rawPatchCandidate) {
		consumed.add(rawPatchCandidate.key);
		const files = extractPatchTargetFiles(rawPatchCandidate.value);
		sections.push({
			label: 'Patch',
			subtitle: files.length > 0 && !pathVal ? files.join(', ') : undefined,
			content: rawPatchCandidate.value.trim(),
			isCode: true,
			isDiff: true,
		});
	}

	const cmdVal = safeCommand(rec.command) ?? safeCommand(rec.cmd);
	if (cmdVal && cmdVal.trim()) {
		if (rec.command !== undefined) consumed.add('command');
		if (rec.cmd !== undefined) consumed.add('cmd');
		// Fold compact scalar bash options (timeout, cwd, pty, async) into the
		// Command header instead of burning a separate Parameters card on every shell call.
		const inlineHints: string[] = [];
		if (typeof rec.timeout === 'number' && Number.isFinite(rec.timeout)) {
			consumed.add('timeout');
			inlineHints.push(`timeout ${rec.timeout}s`);
		}
		if (typeof rec.cwd === 'string' && rec.cwd.trim()) {
			consumed.add('cwd');
			inlineHints.push(rec.cwd.trim());
		}
		if (typeof rec.pty === 'boolean') {
			consumed.add('pty');
			if (rec.pty) inlineHints.push('pty');
		}
		if (typeof rec.async === 'boolean') {
			consumed.add('async');
			if (rec.async) inlineHints.push('async');
		}
		sections.push({
			label: 'Command',
			subtitle: inlineHints.length > 0 ? inlineHints.join(' · ') : undefined,
			content: cmdVal.trim(),
			isCode: true,
		});
	}

	const codeVal = takeString('code');
	if (codeVal) {
		const lang = takeString('language') ?? takeString('lang');
		sections.push({
			label: lang ? `Code (${lang.trim()})` : 'Code',
			content: codeVal,
			isCode: true,
		});
	}

	const oldStr = takeString('old_string') ?? takeString('oldText');
	const newStr = takeString('new_string') ?? takeString('newText');
	if (oldStr !== undefined) {
		sections.push({ label: 'Before', content: oldStr, isCode: true, diffTone: 'remove' });
	}
	if (newStr !== undefined) {
		sections.push({ label: 'After', content: newStr, isCode: true, diffTone: 'add' });
	}

	const contentVal = takeString('content');
	if (contentVal !== undefined) {
		sections.push({ label: 'Content', content: contentVal, isCode: true });
	}

	// Collect any remaining parameters (including arrays & nested objects).
	const remaining: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(rec)) {
		if (consumed.has(key) || val === undefined || val === null || val === '') continue;
		remaining[key] = val;
	}
	const remainingKeys = Object.keys(remaining);
	if (remainingKeys.length > 0) {
		const allSimple = remainingKeys.every((k) => {
			const v = remaining[k];
			return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
		});
		if (allSimple) {
			const lines = remainingKeys.map((k) => `${k}: ${String(remaining[k])}`);
			sections.push({
				label: sections.length === 0 ? 'Arguments' : 'Parameters',
				content: lines.join('\n'),
				isCode: true,
			});
		} else {
			try {
				sections.push({
					label: sections.length === 0 ? 'Arguments' : 'Parameters',
					content: JSON.stringify(remaining, null, 2),
					isCode: true,
				});
			} catch {
				// Ignore unserializable metadata
			}
		}
	}

	return sections;
};

/** Max lines of tool output to preview inline before truncating (Classic mode). */
const TOOL_OUTPUT_PREVIEW_LINES = 8;

/**
 * Full readable tool output for expanded tool drawers (no 8-line cap).
 */
export const formatFullToolOutput = (output: unknown): string | null =>
	extractReadableToolOutput(output);

/**
 * Summarize tool output for inline display. MCP/OMP tools return their result
 * in `toolState.output`; extract readable text first, then cap to a short
 * preview so large results don't flood Classic chat.
 */
export const summarizeToolOutput = (output: unknown): string | null => {
	const text = extractReadableToolOutput(output);
	if (!text) return null;
	const lines = text.split('\n');
	if (lines.length > TOOL_OUTPUT_PREVIEW_LINES) {
		return lines.slice(0, TOOL_OUTPUT_PREVIEW_LINES).join('\n') + '\n…';
	}
	return text;
};

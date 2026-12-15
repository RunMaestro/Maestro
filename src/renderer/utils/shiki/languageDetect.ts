/**
 * Lightweight, zero-dependency language auto-detection for untagged code fences.
 *
 * Shiki has no built-in guesser. Historically this module lazily imported 24
 * `highlight.js` chunks and applied a strict confidence gate (`MIN_RELEVANCE = 10`,
 * `MIN_LEAD = 2`) that in practice only accepted unambiguous snippets (JSON,
 * bash/shell, SQL, PHP, CSS, INI/env) while intentionally falling back to plain
 * text for ambiguous prose, logs, stack traces, and short C-like snippets.
 *
 * Crisp structural heuristics match that exact high-precision contract in
 * microseconds with zero extra bundle chunks.
 */

import { captureException } from '../sentry';
import { resolveLanguage } from './highlighterManager';

export interface DetectionResult {
	/** Canonical Shiki language id, e.g. `'typescript'`. */
	language: string;
}

/** Maximum number of characters scanned by language heuristics to keep detection O(1) on huge fences. */
const MAX_SAMPLE_CHARS = 4_096;

/** Maximum number of lines scanned by language heuristics. */
const MAX_SAMPLE_LINES = 80;

/** Upper bound for exact JSON.parse validation so multi-MB blocks never stall the renderer. */
const MAX_JSON_PARSE_CHARS = 65_536;

/**
 * A line drawn by `tree`-style output: optional indent, then a box-drawing
 * branch glyph. No language puts these at the start of a line, so a block
 * that has one is a listing, not code.
 */
const TREE_LINE_REGEX = /^[\s│]*[├└│]/m;

/** Timestamped log line (e.g. `2026-10-06 10:35:00 INFO ...`), never code or INI. */
const LOG_TIMESTAMP_LINE_REGEX = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

/**
 * Extract a bounded leading prefix (at most `MAX_SAMPLE_CHARS` characters and
 * `MAX_SAMPLE_LINES` lines) without copying or trimming the full input string.
 */
function extractDetectionSample(code: string): string {
	const len = code.length;
	let start = 0;
	while (start < len && code.charCodeAt(start) <= 32) {
		start++;
	}
	if (start >= len) return '';

	const charLimit = Math.min(len, start + MAX_SAMPLE_CHARS);
	let end = start;
	let lines = 1;
	while (end < charLimit) {
		if (code.charCodeAt(end) === 10) {
			if (lines >= MAX_SAMPLE_LINES) break;
			lines++;
		}
		end++;
	}
	// If truncated mid-line on a multi-line snippet, trim back to the last full line
	// so line-based checks (e.g. INI) never see a half-cut trailing line.
	if (end < len && code.charCodeAt(end) !== 10 && code.charCodeAt(end) !== 13) {
		const lastNewline = code.lastIndexOf('\n', end - 1);
		if (lastNewline > start) {
			end = lastNewline;
		}
	}
	return code.slice(start, end).trimEnd();
}

/** Single forward regex search starting at `fromIndex`; returns end offset or -1. */
function findFrom(text: string, regex: RegExp, fromIndex: number): number {
	regex.lastIndex = fromIndex;
	const match = regex.exec(text);
	return match ? match.index + match[0].length : -1;
}

/** True when `text` is a JSON object or array. A parse is proof; no guess needed. */
function isJsonDocument(fullCode: string, sample: string): boolean {
	const first = sample[0];
	if (first !== '{' && first !== '[') return false;
	if (fullCode.length > MAX_JSON_PARSE_CHARS) return false;
	const trimmed = fullCode.length <= MAX_SAMPLE_CHARS ? sample : fullCode.trim();
	const last = trimmed[trimmed.length - 1];
	if ((first === '{' && last !== '}') || (first === '[' && last !== ']')) {
		return false;
	}
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
}

/** True when `text` starts with a PHP opening tag and carries PHP syntax. */
function isPhpSnippet(text: string): boolean {
	if (!/^<\?(?:php\b|=)/i.test(text)) return false;
	return /\$[A-Za-z_]\w*|\becho\b|\bfunction\b|->|=>|\?>/.test(text);
}

/** Single forward scan for `for <ident> in ... do ... done` (no multiline backtracking). */
function hasBashForLoop(text: string): boolean {
	const afterForIn = findFrom(text, /\bfor[ \t]+[A-Za-z_]\w*[ \t]+in\b/g, 0);
	if (afterForIn < 0) return false;
	const afterDo = findFrom(text, /\bdo\b/g, afterForIn);
	if (afterDo < 0) return false;
	return findFrom(text, /\bdone\b/g, afterDo) >= 0;
}

/** Single forward scan for `if [ ... ]; then ... fi` (no multiline backtracking). */
function hasBashIfBlock(text: string): boolean {
	const afterIf = findFrom(text, /\bif[ \t]+\[\[?/g, 0);
	if (afterIf < 0) return false;
	const afterThen = findFrom(text, /\]\]?[ \t]*(?:;|\r?\n)[ \t]*then\b/g, afterIf);
	if (afterThen < 0) return false;
	return findFrom(text, /\bfi\b/g, afterThen) >= 0;
}

/**
 * True when `text` is clearly a POSIX/Bash shell script:
 * - starts with a shell shebang (`#!/bin/bash`, `#!/usr/bin/env zsh`, etc.), or
 * - combines unambiguous shell control/builtin syntax across lines.
 */
function isBashSnippet(text: string): boolean {
	if (/^#![ \t]*(?:\/\S*\/)?(?:env[ \t]+)?(?:ba|z|da|k|a)?sh\b/m.test(text)) {
		return true;
	}
	let signals = 0;
	if (/^[ \t]*set[ \t]+-[a-zA-Z]*[euo]/m.test(text)) signals += 2;
	if (hasBashForLoop(text)) signals += 2;
	if (hasBashIfBlock(text)) signals += 2;
	if (/^[ \t]*export[ \t]+[A-Z_][A-Z0-9_]*=/m.test(text)) signals += 1;
	if (/^[ \t]*(?:echo|printf|curl|chmod|mkdir|grep|awk|sed)[ \t]+/m.test(text)) signals += 1;
	if (/\$\{[A-Za-z_]\w*[^}]*\}|\$\([^)]+\)/.test(text)) signals += 1;
	return signals >= 3;
}

/** Single forward scan for `INSERT INTO <table> ... VALUES|SELECT`. */
function hasSqlInsert(text: string): boolean {
	const afterInsert = findFrom(text, /^[ \t]*INSERT[ \t]+INTO[ \t]+\S+/gim, 0);
	if (afterInsert < 0) return false;
	return findFrom(text, /\b(?:VALUES|SELECT)\b/gi, afterInsert) >= 0;
}

/** Single forward scan for `[WITH name AS (...)] SELECT ... FROM <table>`. */
function hasSqlSelectFrom(text: string): boolean {
	let afterSelect = -1;
	const withOpenEnd = findFrom(text, /^[ \t]*WITH[ \t]+[A-Za-z_]\w*[ \t]+AS[ \t]*\(/gim, 0);
	if (withOpenEnd >= 0) {
		let depth = 1;
		let i = withOpenEnd;
		while (i < text.length && depth > 0) {
			const ch = text.charCodeAt(i);
			if (ch === 40) depth++;
			else if (ch === 41) depth--;
			i++;
		}
		if (depth === 0) {
			afterSelect = findFrom(text, /\bSELECT\s+/gi, i);
		}
	}
	if (afterSelect < 0) {
		afterSelect = findFrom(text, /^[ \t]*SELECT\s+/gim, 0);
	}
	if (afterSelect < 0) return false;
	return findFrom(text, /\bFROM\s+[A-Za-z_"`[\]]/gi, afterSelect) >= 0;
}

/**
 * True when `text` is clearly SQL (DDL or DML statement with structural SQL clauses).
 * Case-insensitive, anchored to statement starts so English prose containing words
 * like "select" or "from" never triggers.
 */
function isSqlSnippet(text: string): boolean {
	// Reject stack traces / Java / JS / Python
	if (/^[ \t]*(?:public|private|class|function|def|import|const|let|var)\b/m.test(text)) {
		return false;
	}
	if (
		/^[ \t]*(?:CREATE|ALTER|DROP)[ \t]+(?:OR[ \t]+REPLACE[ \t]+)?(?:TABLE|VIEW|INDEX|DATABASE|SCHEMA|TRIGGER|FUNCTION|PROCEDURE)\b/im.test(
			text
		)
	) {
		return true;
	}
	if (hasSqlInsert(text)) {
		return true;
	}
	if (/^[ \t]*UPDATE[ \t]+\S+[ \t]+SET[ \t]+\S+[ \t]*=/im.test(text)) {
		return true;
	}
	if (/^[ \t]*DELETE[ \t]+FROM[ \t]+\S+/im.test(text)) {
		return true;
	}
	if (hasSqlSelectFrom(text)) {
		// Require at least one additional SQL clause or semicolon to avoid English sentences.
		return /\b(?:WHERE|JOIN|GROUP[ \t]+BY|ORDER[ \t]+BY|HAVING|LIMIT|UNION|DISTINCT|INNER|LEFT|RIGHT|OUTER|ON)\b|;[ \t]*$/im.test(
			text
		);
	}
	return false;
}

/**
 * True when `text` is clearly CSS/SCSS rules (selector blocks with CSS `prop: value;`
 * declarations, or `@media` / `@keyframes` / `:hover` rules).
 */
function isCssSnippet(text: string): boolean {
	// Reject JS/TS/Java/C-like code that also uses braces and colons.
	if (
		/^[ \t]*(?:public|private|protected|class|function|const|let|var|import|export|def|return)\b/m.test(
			text
		)
	) {
		return false;
	}
	const declMatches = text.match(/^[ \t]*(?:--[\w-]+|[a-z]+(?:-[a-z]+)*)[ \t]*:[ \t]*[^;{}\n]+;/gm);
	if (!declMatches || declMatches.length < 2) return false;
	const hasRuleSelector =
		/(?:^|\n)[ \t]*(?:[.#@][A-Za-z_-][\w-]*|[a-z][a-z0-9-]*(?:::[a-z-]+|:[a-z-]+|[ \t]*[>,+~][ \t]*[.#a-z]))[^{}\n]*\{/m.test(
			text
		);
	if (!hasRuleSelector) return false;
	// Require at least one unambiguous CSS property or at-rule so object literals / logs don't match.
	return (
		/@(?:media|keyframes|supports|layer|import|font-face)\b/.test(text) ||
		/\b(?:display|padding|margin|background(?:-color)?|border(?:-radius)?|box-shadow|transform|font-(?:size|family|weight)|flex(?:-direction)?|grid-template|color|position|z-index|opacity|transition|width|height)[ \t]*:/.test(
			text
		)
	);
}

/**
 * True when `text` is clearly an INI / TOML / `.env` configuration block:
 * at least 3 meaningful lines where every non-empty, non-comment line is either
 * a `[section]` header or a `KEY=VALUE` / `key = value` assignment, with no
 * log timestamps.
 */
function isIniSnippet(text: string): boolean {
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith(';'));
	if (lines.length < 3) return false;
	let sections = 0;
	let assignments = 0;
	for (const line of lines) {
		if (LOG_TIMESTAMP_LINE_REGEX.test(line)) return false;
		if (/^\[[A-Za-z0-9_.: -]+\]$/.test(line)) {
			sections++;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=[ \t]*\S*/.test(line)) {
			assignments++;
			continue;
		}
		return false;
	}
	return assignments >= 2 && (sections >= 1 || assignments >= 3);
}

function heuristicGuess(fullCode: string, sample: string): string | null {
	if (isJsonDocument(fullCode, sample)) return 'json';
	if (isPhpSnippet(sample)) return 'php';
	if (isBashSnippet(sample)) return 'bash';
	if (isSqlSnippet(sample)) return 'sql';
	if (isCssSnippet(sample)) return 'css';
	if (isIniSnippet(sample)) return 'ini';
	return null;
}

/**
 * Guess a Shiki-compatible language id for `code`. Returns null (render as
 * plain text) unless the guess is near certain, or if the pick has no grammar
 * Shiki ships.
 */
export async function detectLanguage(code: string): Promise<DetectionResult | null> {
	const sample = extractDetectionSample(code);
	if (sample.length < 8) return null;
	if (TREE_LINE_REGEX.test(sample)) return null;
	try {
		const guess = heuristicGuess(code, sample);
		if (!guess) return null;
		const shikiLang = await resolveLanguage(guess);
		return shikiLang ? { language: shikiLang } : null;
	} catch (err) {
		captureException(err, { extra: { component: 'shikiLanguageDetect' } });
		return null;
	}
}

/** Test-only reset hook retained for backwards compatibility with callers. */
export function __resetForTests(): void {
	// Heuristic detector is stateless; nothing to reset.
}

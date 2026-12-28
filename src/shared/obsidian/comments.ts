/**
 * Obsidian comments: text between two `%%` marks, on one line or over many, that a
 * reader does not see. The Dataview index already leaves them out (`metadata.ts`).
 */

import { findFrontmatter } from './frontmatter';
import { forEachMarkdownLine } from '../markdownTaskScan';

const MARK = '%%';
/** What decides where a comment can open: a run of backticks, or the mark itself. */
const BACKTICKS_OR_MARK = /`+|%%/g;

interface Position {
	line: number;
	column: number;
}

/** Where the code span opened by `ticks` at `start` ends, or null when it does not close on the line. */
function codeSpanEnd(line: string, start: number, ticks: string): number | null {
	const run = /`+/g;
	run.lastIndex = start + ticks.length;
	for (let match = run.exec(line); match; match = run.exec(line)) {
		if (match[0].length === ticks.length) return run.lastIndex;
	}
	return null;
}

/**
 * `source` without its Obsidian comments. Every line stays, so a line number means the same before and
 * after. Frontmatter, fenced code (a Mermaid `%%` line included), and code spans are never touched, and a
 * `%%` with no partner stays visible.
 */
export function stripObsidianComments(source: string): string {
	if (!source.includes(MARK)) return source;

	const lines = source.replace(/\r\n?/g, '\n').split('\n');
	const bodyStart = (findFrontmatter(lines)?.endLine ?? -1) + 1;
	const comments: Array<{ from: Position; to: Position }> = [];
	let opened: Position | null = null;

	forEachMarkdownLine(lines.join('\n'), (line, index) => {
		if (index < bodyStart) return;
		let column = 0;
		while (column < line.length) {
			if (opened) {
				const close = line.indexOf(MARK, column);
				if (close < 0) return;
				column = close + MARK.length;
				comments.push({ from: opened, to: { line: index, column } });
				opened = null;
				continue;
			}
			BACKTICKS_OR_MARK.lastIndex = column;
			const next = BACKTICKS_OR_MARK.exec(line);
			if (!next) return;
			column = next.index + next[0].length;
			if (next[0] === MARK) opened = { line: index, column: next.index };
			else column = codeSpanEnd(line, next.index, next[0]) ?? column;
		}
	});

	// Last first, so an earlier comment's columns stay true.
	for (const { from, to } of comments.reverse()) {
		const before = lines[from.line].slice(0, from.column);
		const after = lines[to.line].slice(to.column);
		for (let line = from.line; line <= to.line; line++) lines[line] = '';
		lines[to.line] = after;
		// Spaces left at the end of a line would read as a hard line break.
		if (from.line === to.line) lines[to.line] = after.trim() ? before + after : before.trimEnd();
		else lines[from.line] = before.trimEnd();
	}
	return lines.join('\n');
}

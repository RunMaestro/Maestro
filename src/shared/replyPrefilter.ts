/**
 * The cheap first look at a finished reply, before a model is asked about it.
 *
 * Several features read the end of every turn (a declined step, Auto Drive), and
 * running a local model on all of them costs seconds of GPU per turn. A pattern
 * set decides in microseconds which replies are worth a model's time. The sets
 * are WIDE on purpose: a false hit costs one model call, which then says no; a
 * miss is silent.
 *
 * This module is the scanner only. Each feature owns its patterns and what a
 * miss means: `proseRefusal.ts` lets an unflagged reply go, and
 * `autoDrivePrefilter.ts` skips a reply only on positive evidence.
 *
 * Pure. Every pattern's gaps must be bounded, so a scan is linear.
 */

import { forEachMarkdownLine } from './markdownTaskScan';

export interface ReplyPattern {
	/** Written to the log when it hits, so a miss can be traced. Never reply text. */
	id: string;
	/** Case-insensitive, no `g` flag. Apostrophes in the reply are already straight. */
	pattern: RegExp;
	/** Only hits that start in this many first characters count: how the reply OPENS. */
	within?: number;
}

export interface ReplyPatternHit {
	id: string;
	/** The line the pattern hit, trimmed. Private text: for the model, never for a log. */
	passage: string;
	/** Where the hit is in {@link readableReply}, for {@link passagesAround}. */
	start: number;
	end: number;
}

export interface ScanReplyOptions {
	/** Pass over what the reply shows or repeats: see {@link blankQuoted}. */
	skipQuoted?: boolean;
	/** Hits kept per pattern. One is enough to know THAT it hit. */
	maxPerPattern?: number;
}

/** Longest passage kept per hit. */
const PASSAGE_MAX_CHARS = 400;

/** Curly apostrophes read as straight ones, so `can’t` and `can't` are one word. */
export function straightenApostrophes(text: string): string {
	return text.replace(/[\u2018\u2019\u02BC]/g, "'");
}

/** The reply as it is scanned: `\n` line ends and straight apostrophes. Hit offsets index this. */
export function readableReply(reply: string): string {
	return straightenApostrophes(reply.replace(/\r\n?/g, '\n'));
}

const spaces = (text: string) => ' '.repeat(text.length);

/**
 * Only what the reply says in its own voice. Fenced code, blockquotes, inline
 * code and "quoted speech" become spaces, so every offset still holds.
 */
function blankQuoted(text: string): string {
	const lines = text.split('\n');
	const own = lines.map(spaces);
	forEachMarkdownLine(text, (line, index) => {
		if (/^\s*>/.test(line)) return;
		own[index] = line
			.replace(/`[^`]+`/g, spaces)
			.replace(/["\u201C][^"\u201C\u201D]{3,400}["\u201D]/g, spaces);
	});
	return own.join('\n');
}

/** Every pattern that hits the reply, in pattern order, with the line it hit. */
export function scanReply(
	reply: string,
	patterns: readonly ReplyPattern[],
	{ skipQuoted = false, maxPerPattern = 1 }: ScanReplyOptions = {}
): ReplyPatternHit[] {
	const readable = readableReply(reply);
	const text = skipQuoted ? blankQuoted(readable) : readable;
	const hits: ReplyPatternHit[] = [];
	for (const { id, pattern, within } of patterns) {
		let kept = 0;
		for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
			if (within !== undefined && match.index >= within) break;
			const start = match.index;
			const end = start + match[0].length;
			const lineStart = text.lastIndexOf('\n', start) + 1;
			const lineEnd = text.indexOf('\n', end);
			const line = readable.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
			// A very long line is cut around the hit, not from its start.
			const from = Math.max(0, start - lineStart - PASSAGE_MAX_CHARS / 2);
			hits.push({ id, passage: line.slice(from, from + PASSAGE_MAX_CHARS).trim(), start, end });
			if (++kept >= maxPerPattern) break;
		}
	}
	return hits;
}

/**
 * The text around the hits, in reply order, each hit with `reach` characters on
 * both sides. Overlapping passages are one. A reply can be long; what decides a
 * question about a hit is next to it, so this is what a model reads.
 */
export function passagesAround(
	reply: string,
	hits: readonly ReplyPatternHit[],
	{ reach, maxChars }: { reach: number; maxChars: number }
): string {
	const text = readableReply(reply);
	const spans: { from: number; to: number }[] = [];
	for (const { start, end } of [...hits].sort((a, b) => a.start - b.start)) {
		const from = Math.max(0, start - reach);
		const to = Math.min(text.length, end + reach);
		const last = spans[spans.length - 1];
		if (last && from <= last.to) last.to = Math.max(last.to, to);
		else spans.push({ from, to });
	}
	return spans
		.map(({ from, to }) => text.slice(from, to).trim())
		.join('\n[...]\n')
		.slice(0, maxChars);
}

/** The ids of the patterns that hit, for a log line. */
export function patternIds(hits: readonly ReplyPatternHit[]): string[] {
	return [...new Set(hits.map((hit) => hit.id))];
}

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
}

export interface ReplyPatternHit {
	id: string;
	/** The line the pattern hit, trimmed. Private text: for the model, never for a log. */
	passage: string;
}

/** Longest passage kept per hit. */
const PASSAGE_MAX_CHARS = 400;

/** Curly apostrophes read as straight ones, so `can’t` and `can't` are one word. */
export function straightenApostrophes(text: string): string {
	return text.replace(/[\u2018\u2019\u02BC]/g, "'");
}

/** The lines a reply says itself: no fenced code, no blockquotes. */
function ownWords(reply: string): string {
	const lines: string[] = [];
	forEachMarkdownLine(reply, (line) => {
		if (!/^\s*>/.test(line)) lines.push(line);
	});
	return lines.join('\n');
}

/**
 * Every pattern that hits the reply, in pattern order, with the line it hit.
 * `skipQuoted` leaves out fenced code and blockquotes, for a feature that only
 * cares what the reply says in its own voice.
 */
export function scanReply(
	reply: string,
	patterns: readonly ReplyPattern[],
	options: { skipQuoted?: boolean } = {}
): ReplyPatternHit[] {
	const text = straightenApostrophes(options.skipQuoted ? ownWords(reply) : reply);
	const hits: ReplyPatternHit[] = [];
	for (const { id, pattern } of patterns) {
		const match = pattern.exec(text);
		if (!match) continue;
		const start = text.lastIndexOf('\n', match.index) + 1;
		const end = text.indexOf('\n', match.index + match[0].length);
		const line = text.slice(start, end === -1 ? text.length : end);
		// A very long line is cut around the hit, not from its start.
		const from = Math.max(0, match.index - start - PASSAGE_MAX_CHARS / 2);
		hits.push({ id, passage: line.slice(from, from + PASSAGE_MAX_CHARS).trim() });
	}
	return hits;
}

/** The ids of the hits, for a log line. */
export function patternIds(hits: readonly ReplyPatternHit[]): string[] {
	return hits.map((hit) => hit.id);
}

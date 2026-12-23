import { describe, expect, it } from 'vitest';
import { patternIds, scanReply, type ReplyPattern } from '../../shared/replyPrefilter';
import { REFUSAL_PATTERNS } from '../../shared/proseRefusal';
import {
	AUTO_DRIVE_ASKING_PATTERNS,
	AUTO_DRIVE_FINISHED_PATTERNS,
	AUTO_DRIVE_OPEN_PATTERNS,
} from '../../shared/autoDrivePrefilter';

const PATTERNS: ReplyPattern[] = [
	{ id: 'wont', pattern: /\bwon't\b/i },
	{ id: 'cant', pattern: /\bcan't\b/i },
];

describe('scanReply', () => {
	it('returns every hit with the line it is on, curly apostrophes included', () => {
		const hits = scanReply('First line.\nI won\u2019t do it.\nYou can\u2019t either.', PATTERNS);
		expect(hits).toEqual([
			{ id: 'wont', passage: "I won't do it." },
			{ id: 'cant', passage: "You can't either." },
		]);
	});

	it('leaves out quoted and fenced text only when asked to', () => {
		const reply = "> I won't.\n\n```\nI can't.\n```\n\nDone.";
		expect(patternIds(scanReply(reply, PATTERNS))).toEqual(['wont', 'cant']);
		expect(scanReply(reply, PATTERNS, { skipQuoted: true })).toEqual([]);
	});

	it('cuts a very long line around the hit', () => {
		const [hit] = scanReply(`${'x '.repeat(5000)}I won't. ${'y '.repeat(5000)}`, PATTERNS);
		expect(hit.passage).toContain("I won't.");
		expect(hit.passage.length).toBeLessThanOrEqual(400);
	});

	it('stays fast on a huge reply built to make the real patterns backtrack', () => {
		const reply = [
			"i'm ".repeat(40_000),
			'you should '.repeat(20_000),
			'sorry '.repeat(40_000),
			'against my '.repeat(20_000),
		].join('\n');
		const started = performance.now();
		scanReply(reply, REFUSAL_PATTERNS, { skipQuoted: true });
		scanReply(reply, AUTO_DRIVE_ASKING_PATTERNS);
		scanReply(reply, AUTO_DRIVE_OPEN_PATTERNS);
		scanReply(reply, AUTO_DRIVE_FINISHED_PATTERNS);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

import { describe, expect, it } from 'vitest';
import {
	passagesAround,
	patternIds,
	scanReply,
	type ReplyPattern,
} from '../../shared/replyPrefilter';
import { REFUSAL_PATTERNS } from '../../shared/proseRefusal';
import {
	AUTO_DRIVE_ASKING_PATTERNS,
	AUTO_DRIVE_FAILURE_PATTERNS,
} from '../../shared/autoDrivePrefilter';

const PATTERNS: ReplyPattern[] = [
	{ id: 'wont', pattern: /\bwon't\b/i },
	{ id: 'cant', pattern: /\bcan't\b/i },
];

describe('passagesAround', () => {
	const reply = `A won't B${'.'.repeat(50)}C can't D`;
	const hits = scanReply(reply, PATTERNS);

	it('gives each hit its surroundings, in reply order', () => {
		expect(passagesAround(reply, [...hits].reverse(), { reach: 2, maxChars: 500 })).toBe(
			"A won't B\n[...]\nC can't D"
		);
	});

	it('joins passages that overlap, and caps the total', () => {
		expect(passagesAround(reply, hits, { reach: 40, maxChars: 500 })).toBe(reply);
		expect(passagesAround(reply, hits, { reach: 40, maxChars: 12 })).toHaveLength(12);
	});
});

describe('scanReply', () => {
	it('returns every hit with the line it is on, curly apostrophes included', () => {
		const hits = scanReply('First line.\nI won\u2019t do it.\nYou can\u2019t either.', PATTERNS);
		expect(hits).toEqual([
			{ id: 'wont', passage: "I won't do it.", start: 14, end: 19 },
			{ id: 'cant', passage: "You can't either.", start: 31, end: 36 },
		]);
	});

	it('leaves out quoted and fenced text only when asked to', () => {
		const reply = "> I won't.\n\n```\nI can't.\n```\n\nDone.";
		expect(patternIds(scanReply(reply, PATTERNS))).toEqual(['wont', 'cant']);
		expect(scanReply(reply, PATTERNS, { skipQuoted: true })).toEqual([]);
	});

	it('leaves out quoted speech and inline code, and keeps the offsets of what is left', () => {
		const reply = "It said \"I can't\" and `won't`.\r\nI won't.";
		const [hit, ...rest] = scanReply(reply, PATTERNS, { skipQuoted: true });
		expect(rest).toEqual([]);
		expect(hit.passage).toBe("I won't.");
		expect(passagesAround(reply, [hit], { reach: 0, maxChars: 100 })).toBe("won't");
	});

	it('counts a hit only in the opening when the pattern asks for that', () => {
		const opening: ReplyPattern[] = [{ ...PATTERNS[0], within: 10 }];
		expect(scanReply("I won't.", opening)).toHaveLength(1);
		expect(scanReply("It is all done. I won't.", opening)).toEqual([]);
	});

	it('returns later hits of one pattern when asked, and names the pattern once', () => {
		const hits = scanReply("I won't. I won't. I won't.", PATTERNS, { maxPerPattern: 2 });
		expect(hits.map((hit) => hit.start)).toEqual([2, 11]);
		expect(patternIds(hits)).toEqual(['wont']);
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
			"i won't ".repeat(20_000),
			'card '.repeat(20_000),
			'"a'.repeat(20_000),
		].join('\n');
		const started = performance.now();
		scanReply(reply, REFUSAL_PATTERNS, { skipQuoted: true, maxPerPattern: 4 });
		scanReply(reply, AUTO_DRIVE_ASKING_PATTERNS);
		scanReply(reply, AUTO_DRIVE_FAILURE_PATTERNS);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

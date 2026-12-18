/**
 * @file acappella-thought-end.test.ts
 *
 * The words-alone reader that moves the composer's wait, and the wait it
 * produces. A table, because the rule is a table: each sentence is one way a
 * person actually trails off, finishes, or neither.
 */

import { describe, it, expect } from 'vitest';
import {
	settleMsForThought,
	thoughtEnd,
	thoughtEndFromProbability,
	wantsThoughtJudge,
	type ThoughtEnd,
} from '../../shared/acappella/thought-end';
import {
	CLOSED_THOUGHT_MIN_WAIT_MS,
	OPEN_THOUGHT_MAX_WAIT_MS,
} from '../../shared/acappella/voice-controls';

const CASES: ReadonlyArray<[string, ThoughtEnd]> = [
	// A conjunction leaves the sentence hanging.
	['look at the auth module and', 'open'],
	['fix the tests but', 'open'],
	['rename it to foo or', 'open'],
	['the build is red so', 'open'],
	['skip that file because', 'open'],
	['run the linter then', 'open'],
	// A preposition.
	['send the summary to', 'open'],
	['compare this branch with', 'open'],
	['write a test for', 'open'],
	['find the bug in', 'open'],
	['put a comment on', 'open'],
	['give me a list of', 'open'],
	['pull the numbers from', 'open'],
	['tell me about', 'open'],
	// An article or determiner.
	['open the', 'open'],
	['add a', 'open'],
	['create an', 'open'],
	['look at this', 'open'],
	['can you check my', 'open'],
	// A relative or conditional word.
	['find the function which', 'open'],
	['ask the agent who', 'open'],
	['stop the run if', 'open'],
	['ping me when', 'open'],
	['keep watching the logs while', 'open'],
	// An auxiliary.
	['the problem is', 'open'],
	['the tests are', 'open'],
	['the last deploy was', 'open'],
	['the new version will', 'open'],
	['tell me if it can', 'open'],
	['decide whether we should', 'open'],
	// A filler.
	['refactor the parser um', 'open'],
	['and then uh', 'open'],
	['make it look like', 'open'],
	// The recogniser heard the voice carry on: a comma or an ellipsis.
	['look at the failing test,', 'open'],
	['first check the logs...', 'open'],
	['first check the logs\u2026', 'open'],
	['Open the settings, ', 'open'],
	// Casing and a recogniser's full stop do not hide a hanging word.
	['Look at the auth module AND.', 'open'],
	// An explicit closing phrase at the end.
	["fix the flaky test that's it", 'closed'],
	["That's all.", 'closed'],
	['run the whole suite thanks', 'closed'],
	['summarize the PR thank you', 'closed'],
	['open the release notes please', 'closed'],
	['thats it', 'closed'],
	['Please.', 'closed'],
	// A courtesy word after the words that only START a request closes nothing.
	['can you please', 'open'],
	['Could you please.', 'open'],
	['and please', 'open'],
	// Neither: keep the wait the user chose.
	['run the tests', 'unsure'],
	['fix the bug in the parser.', 'unsure'],
	['what changed since yesterday?', 'unsure'],
	['look at the auth module.', 'unsure'],
	['open the release notes', 'unsure'],
	// A closing word that does not END the sentence closes nothing.
	['thanks for fixing the build', 'unsure'],
	['please run the tests', 'unsure'],
	// A word only LOOKS like an open one when it is part of another.
	['add another band', 'unsure'],
	['update the brand', 'unsure'],
	['', 'unsure'],
	['   ', 'unsure'],
	['...', 'unsure'],
];

describe('thoughtEnd', () => {
	it('covers at least forty sentences across all three verdicts', () => {
		expect(CASES.length).toBeGreaterThanOrEqual(40);
		const verdicts = new Set(CASES.map(([, verdict]) => verdict));
		expect(verdicts).toEqual(new Set(['open', 'unsure', 'closed']));
	});

	it.each(CASES)('reads %j as %s', (text, verdict) => {
		expect(thoughtEnd(text)).toBe(verdict);
	});
});

describe('settleMsForThought', () => {
	it('keeps the base wait when unsure', () => {
		expect(settleMsForThought('unsure', 900)).toBe(900);
		expect(settleMsForThought('unsure', 0)).toBe(0);
	});

	it('stretches an open thought to 2.5 times the base', () => {
		expect(settleMsForThought('open', 900)).toBe(2250);
		expect(settleMsForThought('open', 1200)).toBe(3000);
	});

	it('stretches an open thought by at least 600 ms', () => {
		// 2.5 x 300 is 750, less than 300 + 600.
		expect(settleMsForThought('open', 300)).toBe(900);
		expect(settleMsForThought('open', 0)).toBe(600);
	});

	it('never stretches an open thought past four seconds', () => {
		expect(settleMsForThought('open', 2000)).toBe(OPEN_THOUGHT_MAX_WAIT_MS);
		expect(settleMsForThought('open', 3000)).toBe(OPEN_THOUGHT_MAX_WAIT_MS);
	});

	it('never shortens an open thought below a base already past four seconds', () => {
		expect(settleMsForThought('open', 10_000)).toBe(10_000);
	});

	it('shortens a closed thought to 0.4 times the base', () => {
		expect(settleMsForThought('closed', 900)).toBe(360);
		expect(settleMsForThought('closed', 3000)).toBe(1200);
	});

	it('never shortens a closed thought below 250 ms', () => {
		expect(settleMsForThought('closed', 500)).toBe(CLOSED_THOUGHT_MIN_WAIT_MS);
	});

	it('never lengthens a closed thought past a base already under 250 ms', () => {
		expect(settleMsForThought('closed', 100)).toBe(100);
		expect(settleMsForThought('closed', 0)).toBe(0);
	});

	it('reads a negative or fractional base as a whole, non-negative wait', () => {
		expect(settleMsForThought('unsure', -50)).toBe(0);
		expect(settleMsForThought('unsure', 900.4)).toBe(900);
	});
});

describe('wantsThoughtJudge', () => {
	it.each([
		['run the whole test suite', true],
		['open the file called notes', true],
		['run the tests', false],
		['look at the auth module and', false],
		['fix the flaky test thanks', false],
		['', false],
	])('"%s" -> %s', (text, expected) => {
		expect(wantsThoughtJudge(text)).toBe(expected);
	});
});

describe('thoughtEndFromProbability', () => {
	it.each([
		[1, 'closed'],
		[0.85, 'closed'],
		[0.84, null],
		[0.5, null],
		[0.31, null],
		[0.3, 'open'],
		[0, 'open'],
		[null, null],
		[Number.NaN, null],
		[1.5, null],
		[-0.1, null],
	] as const)('%s -> %s', (probability, expected) => {
		expect(thoughtEndFromProbability(probability)).toBe(expected);
	});
});

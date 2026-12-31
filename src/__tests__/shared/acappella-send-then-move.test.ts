/**
 * @file acappella-send-then-move.test.ts
 *
 * Which lines are "send this, then move". A wrong yes cuts a message short and
 * takes the user off the tab, so most of these are lines that must stay whole.
 */

import { describe, expect, it } from 'vitest';
import { MOVE_PHRASES, splitSendThenMove } from '../../shared/acappella/send-then-move';
import { matchOperatorCommand } from '../../shared/acappella/operator';

describe('splitSendThenMove', () => {
	it.each([
		['a comma', ['Tell it to run the tests, next unread.'], 'Tell it to run the tests'],
		['a pause', ['run the tests', 'next unread'], 'run the tests'],
		['a pause a recogniser punctuated', ['Run the tests.', 'Next unread.'], 'Run the tests.'],
		['a new sentence', ['Did the tests pass? Next unread.'], 'Did the tests pass?'],
		['commas in the message', ['Fix it, push it, next unread'], 'Fix it, push it'],
		[
			'a comma after a pause',
			['Fix the bug', 'and push it, next unread'],
			'Fix the bug and push it',
		],
		['an object at the end', ['fix that', 'next unread'], 'fix that'],
		['a misheard word', ['run the tests, nexon red'], 'run the tests'],
	])('takes the move after %s', (_case, parts, message) => {
		expect(splitSendThenMove(parts)?.message).toBe(message);
	});

	it.each([
		['neither a pause nor a comma', ['run the tests next unread']],
		['a message that ends in the words', ['explain what the button does for next unread']],
		['a pause inside that message', ['Explain what the button does for.', 'Next unread.']],
		['a trailing thought', ['I think...', 'next unread']],
		['the words in the middle', ['when I say, next unread, it should move']],
		['more words after the pause', ['fix the label', 'next unread is wrong']],
		['a list of controls', ['add buttons for previous tab, next tab']],
		['a shortened list of controls', ['add buttons for previous, next tab']],
		['an abbreviation', ['compare previous vs. next tab']],
		['a step told to the agent', ['when I press enter, go to the next tab']],
		['a phrase not on the list', ['fix it, next']],
		['the command alone', ['next unread']],
		['a command said in two halves', ['next', 'unread']],
		['no words before the mark', ['..., next unread']],
		['nothing', []],
	])('leaves the line whole: %s', (_case, parts) => {
		expect(splitSendThenMove(parts)).toBeNull();
	});

	it('lists only commands Tab mode takes on their own', () => {
		for (const phrase of MOVE_PHRASES) {
			expect(matchOperatorCommand(phrase, []), phrase).toMatchObject({ kind: 'navigate' });
		}
	});
});

import { describe, expect, it } from 'vitest';
import { AUTO_DRIVE_DEFAULT_INSTRUCTIONS } from '../../shared/autoDrive';
import { prefilterAutoDriveReply } from '../../shared/autoDrivePrefilter';
import { readAutoDriveFilter } from '../../shared/autoDriveFilter';
import { PR_FILTER, PR_INSTRUCTIONS } from '../helpers/autoDriveFilterFixture';
import { FINISHED_REPLIES, UNCLEAR_REPLIES, WAITING_REPLIES } from '../helpers/replyFixtures';

const INSTRUCTIONS = 'If you ask for permission, say yes.';
const sort = (reply: string, instructions = INSTRUCTIONS) =>
	prefilterAutoDriveReply(reply, instructions).class;

describe('prefilterAutoDriveReply', () => {
	it.each(FINISHED_REPLIES)('skips finished work: %s', (reply) => {
		expect(sort(reply)).toBe('finished');
	});

	// The one that matters: a turn Auto Drive had to answer must never be skipped.
	it.each([...WAITING_REPLIES, ...UNCLEAR_REPLIES])('sends to the model: %s', (reply) => {
		expect(sort(reply)).not.toBe('finished');
	});

	it('sends everything when the instructions act on finished work', () => {
		for (const reply of FINISHED_REPLIES) {
			expect(sort(reply, 'When you are done, run the linter.')).toBe('standing');
		}
	});

	it('names the patterns behind a class, for the log', () => {
		expect(prefilterAutoDriveReply('All done. Shall I push?', INSTRUCTIONS)).toEqual({
			class: 'waiting',
			patterns: expect.arrayContaining(['question', 'asks-for-word']),
		});
	});

	it('still skips finished work under the default instructions, which act on errors', () => {
		expect(sort('Fixed.', AUTO_DRIVE_DEFAULT_INSTRUCTIONS)).toBe('finished');
		expect(sort('Fixed one. The other failed.', AUTO_DRIVE_DEFAULT_INSTRUCTIONS)).toBe('waiting');
	});
});

describe("prefilterAutoDriveReply with the agent's own filter", () => {
	const reading = readAutoDriveFilter(PR_FILTER);
	if (!reading.ok) throw new Error(reading.problems.join(' '));
	const sortOwn = (reply: string) =>
		prefilterAutoDriveReply(reply, PR_INSTRUCTIONS, reading.patterns);

	it('sends finished work the instructions are about, and names the pattern', () => {
		expect(sortOwn('Done. Opened PR #412.')).toEqual({
			class: 'named',
			patterns: ['own:pull-request'],
		});
	});

	it('skips finished work they are not about, which the word list alone could not', () => {
		expect(sort('Done. The button is blue on hover.', PR_INSTRUCTIONS)).toBe('standing');
		expect(sortOwn('Done. The button is blue on hover.').class).toBe('finished');
	});

	// The floor: a generated filter that says nothing about a reply cannot hide it.
	it.each([...WAITING_REPLIES, ...UNCLEAR_REPLIES])('still sends: %s', (reply) => {
		expect(sortOwn(reply).class).not.toBe('finished');
	});

	it('logs its own hits beside the built-in ones', () => {
		expect(sortOwn('Opened PR #412. Shall I merge it?').patterns).toEqual(
			expect.arrayContaining(['question', 'own:pull-request'])
		);
	});

	// "Fixed the menu" is finished work that no list of words for "done" catches.
	it('skips nothing when the filter is about finished work in general', () => {
		const own = [{ id: 'done', pattern: /\b(?:done|finished)\b/iu }];
		const german = 'Wenn du fertig bist, teste es.';
		expect(prefilterAutoDriveReply('Fixed the menu. All tests pass.', german, own).class).toBe(
			'standing'
		);
	});
});

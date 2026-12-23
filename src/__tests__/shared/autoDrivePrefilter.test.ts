import { describe, expect, it } from 'vitest';
import { AUTO_DRIVE_DEFAULT_INSTRUCTIONS } from '../../shared/autoDrive';
import { prefilterAutoDriveReply } from '../../shared/autoDrivePrefilter';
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

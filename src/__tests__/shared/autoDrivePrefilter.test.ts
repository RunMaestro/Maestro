import { describe, expect, it } from 'vitest';
import { AUTO_DRIVE_DEFAULT_INSTRUCTIONS } from '../../shared/autoDrive';
import { prefilterAutoDriveReply } from '../../shared/autoDrivePrefilter';
import { readAutoDriveFilter, type AutoDriveFilter } from '../../shared/autoDriveFilter';
import {
	COST_FILTER,
	COST_INSTRUCTIONS,
	PR_FILTER,
	PR_INSTRUCTIONS,
} from '../helpers/autoDriveFilterFixture';
import { ASKING_REPLIES, FINISHED_REPLIES, REPORTING_REPLIES } from '../helpers/replyFixtures';

const INSTRUCTIONS = 'If you ask for permission, say yes.';

function patternsOf(filter: AutoDriveFilter) {
	const reading = readAutoDriveFilter(filter);
	if (!reading.ok) throw new Error(reading.problems.join(' '));
	return reading.patterns;
}

describe('prefilterAutoDriveReply', () => {
	const sort = (reply: string) => prefilterAutoDriveReply(reply, INSTRUCTIONS, []);

	// The one that matters: a skipped question leaves the agent waiting, unseen.
	it.each(ASKING_REPLIES)('sends a reply that asks: %s', (reply) => {
		expect(sort(reply)).toMatchObject({ class: 'asking', send: true });
	});

	it.each([...FINISHED_REPLIES, ...REPORTING_REPLIES])('skips a report: %s', (reply) => {
		expect(sort(reply)).toEqual({ class: 'quiet', send: false, patterns: [] });
	});

	it('looks for a question where a reply ends, not in the report it gives', () => {
		const report = ['Fixed the form.', 'It asked "Are you sure?" twice.', 'One.', 'Two.', 'Three.'];
		expect(sort(report.join('\n\n')).send).toBe(false);
		expect(sort([...report, 'Shall I push it?'].join('\n\n')).send).toBe(true);
	});

	it('sends a reply the English patterns cannot read', () => {
		expect(sort('La página está lista. Falta subir las fotos.')).toMatchObject({
			class: 'unread',
			send: true,
		});
	});

	it('names the patterns behind a class, for the log', () => {
		expect(sort('All done. Shall I push?').patterns).toEqual(
			expect.arrayContaining(['question', 'offers'])
		);
	});
});

describe('prefilterAutoDriveReply before the agent has a filter', () => {
	it('sends a failure, which the default instructions act on', () => {
		const sort = (reply: string) => prefilterAutoDriveReply(reply, AUTO_DRIVE_DEFAULT_INSTRUCTIONS);
		expect(sort('The upload timed out. The first two files are there.').send).toBe(true);
		expect(sort('Fixed. The tests pass with no errors.').send).toBe(false);
	});

	it('sends everything when the instructions look like they act on finished work', () => {
		for (const reply of [...FINISHED_REPLIES, ...REPORTING_REPLIES]) {
			expect(prefilterAutoDriveReply(reply, 'When you are done, run the linter.')).toMatchObject({
				class: 'standing',
				send: true,
			});
		}
	});
});

describe("prefilterAutoDriveReply with the agent's own filter", () => {
	const pr = patternsOf(PR_FILTER);
	const cost = patternsOf(COST_FILTER);

	it('sends work the instructions act on without a question, and names the pattern', () => {
		expect(prefilterAutoDriveReply('Done. Opened PR #412.', PR_INSTRUCTIONS, pr)).toEqual({
			class: 'named',
			send: true,
			patterns: ['own:pull-request'],
		});
		expect(prefilterAutoDriveReply('The button is blue.', PR_INSTRUCTIONS, pr).send).toBe(false);
	});

	it('still sends every question when no pattern narrows them', () => {
		expect(prefilterAutoDriveReply('Shall I rename it?', PR_INSTRUCTIONS, pr).send).toBe(true);
	});

	it('skips a question about something else when the instructions only cover one subject', () => {
		const sort = (reply: string) => prefilterAutoDriveReply(reply, COST_INSTRUCTIONS, cost);
		expect(sort('Shall I rename it?')).toMatchObject({ class: 'off-topic', send: false });
		// A price nobody asks about is a report.
		expect(sort('Done. The run came to $2.')).toMatchObject({ class: 'quiet', send: false });
		// The price may be far above the question it belongs to.
		const long = ['The plan is ready.', 'It costs $3.', 'One.', 'Two.', 'Three.', 'Shall I start?'];
		expect(sort(long.join('\n\n'))).toMatchObject({
			class: 'asking',
			patterns: expect.arrayContaining(['question', 'own:states-a-price']),
		});
	});

	// "Fixed the menu" is finished work that no list of words for "done" catches.
	it('skips nothing when the filter is about finished work in general', () => {
		const own = [{ id: 'done', when: 'always' as const, pattern: /\b(?:done|finished)\b/iu }];
		const german = 'Wenn du fertig bist, teste es.';
		expect(prefilterAutoDriveReply('Fixed the menu. All tests pass.', german, own)).toMatchObject({
			class: 'standing',
			send: true,
		});
	});
});

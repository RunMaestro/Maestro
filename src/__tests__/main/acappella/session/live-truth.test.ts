/**
 * @file live-truth.test.ts
 *
 * The live model never gets to say that work was sent, started or finished.
 * What is said in its place comes from the record of confirmed deliveries.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import {
	LiveTruth,
	NOTHING_SENT_LINE,
	NOT_CHECKED_LINE,
} from '../../../../main/acappella/session/live-truth';
import type { RosterAgent } from '../../../../shared/acappella/protocol';

const ROSTER = [
	{ sessionId: 'be', name: 'Backend', tabs: [] },
	{ sessionId: 'docs', name: 'Docs (v2)', tabs: [] },
] as unknown as RosterAgent[];
const NONE: ReadonlySet<string> = new Set();

describe('LiveTruth', () => {
	let truth: LiveTruth;
	beforeEach(() => {
		truth = new LiveTruth();
	});
	const claims = (piece: string, read = NONE) => truth.isClaim(piece, ROSTER, read);

	it.each([
		// The voice starts at the first pause, before the question mark is there.
		'Should I ask the Docs agent first,',
		'Okay, should I send it to Backend,',
		'Has Backend started on that,',
		'Which agent should I send it to,',
	])('lets the start of a question through: %s', (piece) => {
		expect(truth.isClaim(piece, ROSTER, NONE)).toBe(false);
	});

	it.each([
		'Should you wonder, I sent it to Backend,',
		'Can you hear me, I sent it to Backend.',
		'Will do, sending it to Backend,',
	])('does not let a claim through behind one: %s', (piece) => {
		expect(truth.isClaim(piece, ROSTER, NONE)).toBe(true);
	});

	it.each([
		'I sent that to Backend.',
		"I've sent it.",
		'I’ve just asked Backend to run the tests.',
		"I'll ask Backend to run the tests.",
		"I'm sending that over now.",
		'Let me pass that on to Docs (v2).',
		'I went ahead and told Backend.',
		"I've kicked off the tests.",
		"Okay, it's been sent.",
		'Your request is on its way.',
		'Sent.',
		'Okay, sending that to Backend now.',
		"Sure, I'm on it.",
		'Backend is on it.',
		'Maestro has delivered it.',
		'Backend has started on the tests.',
		'Backend is running the suite now.',
		"Backend's finished.",
		'Backend will handle that.',
		'Docs (v2) is working on the guide.',
		"They've already started.",
		"It's done.",
	])('holds back: %s', (piece) => {
		expect(claims(piece)).toBe(true);
	});

	it.each([
		"I can't send that from here.",
		"I haven't sent anything.",
		'I can send that to Backend if you like.',
		'Do you want me to send it to Backend?',
		'Has Backend started on that?',
		'Which agent should have it, Backend or Docs (v2)?',
		"I'll tell you what a checklist is for.",
		'Start with the login fix.',
		'A checklist keeps small mistakes out of a release.',
		'Tuesday is the best day to ship.',
		'You could ask Backend to look at the logs.',
	])('lets through: %s', (piece) => {
		expect(claims(piece)).toBe(false);
	});

	it('says nothing was sent while nothing was delivered', () => {
		expect(truth.correct(["I've sent it to Backend.", 'Anything else?'], ROSTER, NONE)).toEqual([
			NOTHING_SENT_LINE,
			'Anything else?',
		]);
		expect(truth.correct(['Backend has started.'], ROSTER, NONE)).toEqual([NOT_CHECKED_LINE]);
	});

	it('says what the record holds after a delivery, about the agent that was named', () => {
		truth.delivered('be', 'Backend', 'Auth');
		const aboutBackend = truth.correct(["I've sent it to Backend."], ROSTER, NONE);
		expect(aboutBackend).toEqual([
			'The last request delivered went to Backend, in Auth. I have not seen it finish.',
		]);
		// A delivery to one agent is no proof about another.
		expect(truth.correct(["I've sent it to Docs (v2)."], ROSTER, NONE)).toEqual([
			NOTHING_SENT_LINE,
		]);
	});

	it('says finished only when the agent finished, and failed when it failed', () => {
		expect(truth.finished('be', false)).toBe(false);
		truth.delivered('be', 'Backend', null);
		truth.finished('be', false);
		expect(truth.correct(['Backend is done.'], ROSTER, NONE)[0]).toContain('It has finished.');
		truth.delivered('be', 'Backend', null);
		expect(truth.correct(['Backend is done.'], ROSTER, NONE)[0]).toContain('not seen it finish');
		truth.finished('be', true);
		expect(truth.correct(['Backend is done.'], ROSTER, NONE)[0]).toContain('stopped with an error');
	});

	it('drops the rest of a sentence that began with a claim, and corrects once', () => {
		expect(
			truth.correct(
				["I've asked Backend to run them,", 'and they will report back.', "It's done.", 'Bye.'],
				ROSTER,
				NONE
			)
		).toEqual([NOTHING_SENT_LINE, 'Bye.']);
	});

	it('lets it describe a tab it read in this turn, but not claim a send', () => {
		const read = new Set(['be']);
		expect(claims('Backend is running the suite.', read)).toBe(false);
		expect(claims("It's finished the migration.", read)).toBe(false);
		expect(claims('Docs (v2) is running the suite.', read)).toBe(true);
		expect(claims("I've sent it to Backend.", read)).toBe(true);
	});
});

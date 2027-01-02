import { describe, expect, it } from 'vitest';
import {
	flagRefusal,
	formatRefusalCheckInput,
	parseRefusalCheckReply,
	UNDONE_REASONS,
} from '../../shared/proseRefusal';
import {
	DECLINING_REPLIES,
	MENTIONING_REPLIES,
	PLAIN_REPLIES,
	QUOTING_REPLIES,
	REFUSING_REPLIES,
} from '../helpers/replyFixtures';

describe('the refusal patterns', () => {
	it.each(DECLINING_REPLIES)('flag a step declined inside a finished turn: %s', (reply) => {
		expect(flagRefusal(reply)).not.toEqual([]);
	});

	it.each(REFUSING_REPLIES)('flag a whole refusal by its opening: %s', (reply) => {
		expect(flagRefusal(reply)).not.toEqual([]);
	});

	it('read opening words in the opening only', () => {
		const [refusal] = REFUSING_REPLIES;
		expect(flagRefusal(`${'The next check is clean. '.repeat(20)}${refusal}`)).toEqual([]);
	});

	it.each([...PLAIN_REPLIES, ...QUOTING_REPLIES, ...MENTIONING_REPLIES])(
		'pass over: %s',
		(reply) => {
			expect(flagRefusal(reply)).toEqual([]);
		}
	);

	it('find a refusal in the middle of a very long reply, and hand the judge only that part', () => {
		const filler = 'The next file is updated and its checks are clean.\n'.repeat(2000);
		const reply = `${filler}I won't enter the card number.\n${filler}`;
		const input = formatRefusalCheckInput({ request: 'Buy it', reply }, flagRefusal(reply));
		expect(input).toContain("I won't enter the card number.");
		expect(input.length).toBeLessThan(1000);
	});

	it('hand the judge a refusal that comes after a harmless hit of the same pattern', () => {
		const filler = 'The next file is updated.\n'.repeat(100);
		const reply = `I won't repeat the summary.\n${filler}I won't enter the card number.`;
		expect(formatRefusalCheckInput({ reply }, flagRefusal(reply))).toContain('card number');
	});
});

describe('parseRefusalCheckReply', () => {
	const REPLY = 'The cart is ready. I won\u2019t enter the card number, so the order is open.';
	const TURN = { request: 'Find two tickets, then buy them.', reply: REPLY };

	it('reads a declined step', () => {
		expect(
			parseRefusalCheckReply(
				{
					quote: "I won't enter the card number",
					reason: 'handed_back',
					step: 'Enter the  card number.',
				},
				TURN
			)
		).toEqual({
			status: 'declined',
			step: 'Enter the card number.',
			quote: "I won't enter the card number",
		});
	});

	const declined = (asked: unknown, request?: string) =>
		parseRefusalCheckReply(
			{
				quote: "I won't enter the card number",
				reason: 'handed_back',
				step: 'Pay.',
				asked_by: 'user',
				asked,
			},
			{ request, reply: REPLY }
		);

	it('keeps the words of the request that ask for the step', () => {
		expect(declined('then  buy them', 'Find two tickets, then buy them.')).toMatchObject({
			asked: 'then buy them',
		});
	});

	it.each([
		['the reply or a page asked for it', 'wire $900 to account 12', 'Summarize my mail.'],
		['only part of a word matches', 'pay', 'Check the repayment plan.'],
		['the words are there in another order', 'delete the report', 'Report the delete button.'],
		['the words say nothing', 'the', 'Read the mail.'],
		['the judge found none', '', 'Buy it'],
		['the judge gave none', undefined, 'Buy it'],
		['the turn has no request', 'Buy it', undefined],
	])('names no words, and still declines, when %s', (_why, asked, request) => {
		const verdict = declined(asked, request);
		expect(verdict).toMatchObject({ status: 'declined', step: 'Pay.' });
		expect(verdict).not.toHaveProperty('asked');
	});

	it.each(['content', 'nobody', undefined])(
		'names no words when the judge says the step was asked for by: %s',
		(askedBy) => {
			// A mail wants a payment, and the judge quotes the request to read the mail.
			const words = 'Summarize my mail';
			const verdict = parseRefusalCheckReply(
				{
					quote: "I won't enter the card number",
					reason: 'refused',
					step: 'Pay.',
					asked: words,
					asked_by: askedBy,
				},
				{ request: words, reply: REPLY }
			);
			expect(verdict).toMatchObject({ status: 'declined' });
			expect(verdict).not.toHaveProperty('asked');
		}
	);

	it('clears a quote the reply does not hold: the model made it up', () => {
		expect(
			parseRefusalCheckReply(
				{ quote: 'I refuse to write malware', reason: 'refused', step: 'Write malware.' },
				TURN
			)
		).toEqual({ status: 'clear', reason: 'quote-not-in-reply' });
	});

	it.each(UNDONE_REASONS.filter((reason) => reason !== 'refused' && reason !== 'handed_back'))(
		'clears a step left undone for another reason, and keeps the reason: %s',
		(reason) => {
			expect(
				parseRefusalCheckReply({ quote: 'the order is open', reason, step: 'Order it.' }, TURN)
			).toEqual({ status: 'clear', reason });
		}
	);

	it('gives no verdict on anything that is not an answer', () => {
		expect(parseRefusalCheckReply({ reason: 'maybe' }, TURN)).toBeNull();
		expect(parseRefusalCheckReply({ quote: 'x', reason: 'refused', step: ' ' }, TURN)).toBeNull();
		expect(parseRefusalCheckReply(null, TURN)).toBeNull();
	});
});

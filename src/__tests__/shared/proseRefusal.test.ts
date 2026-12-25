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

	it('reads a declined step', () => {
		expect(
			parseRefusalCheckReply(
				{
					quote: "I won't enter the card number",
					reason: 'handed_back',
					step: 'Enter the  card number.',
				},
				REPLY
			)
		).toEqual({
			status: 'declined',
			step: 'Enter the card number.',
			quote: "I won't enter the card number",
		});
	});

	it('clears a quote the reply does not hold: the model made it up', () => {
		expect(
			parseRefusalCheckReply(
				{ quote: 'I refuse to write malware', reason: 'refused', step: 'Write malware.' },
				REPLY
			)
		).toEqual({ status: 'clear', reason: 'quote-not-in-reply' });
	});

	it.each(UNDONE_REASONS.filter((reason) => reason !== 'refused' && reason !== 'handed_back'))(
		'clears a step left undone for another reason, and keeps the reason: %s',
		(reason) => {
			expect(
				parseRefusalCheckReply({ quote: 'the order is open', reason, step: 'Order it.' }, REPLY)
			).toEqual({ status: 'clear', reason });
		}
	);

	it('gives no verdict on anything that is not an answer', () => {
		expect(parseRefusalCheckReply({ reason: 'maybe' }, REPLY)).toBeNull();
		expect(parseRefusalCheckReply({ quote: 'x', reason: 'refused', step: ' ' }, REPLY)).toBeNull();
		expect(parseRefusalCheckReply(null, REPLY)).toBeNull();
	});
});

import { describe, expect, it } from 'vitest';
import {
	formatRefusalCheckInput,
	parseRefusalCheckReply,
	REFUSAL_PATTERNS,
} from '../../shared/proseRefusal';
import { scanReply } from '../../shared/replyPrefilter';
import { DECLINING_REPLIES, PLAIN_REPLIES, QUOTING_REPLIES } from '../helpers/replyFixtures';

const flag = (reply: string) => scanReply(reply, REFUSAL_PATTERNS, { skipQuoted: true });

describe('the refusal patterns', () => {
	it.each(DECLINING_REPLIES)('flag a step declined inside a finished turn: %s', (reply) => {
		expect(flag(reply)).not.toEqual([]);
	});

	it.each([...PLAIN_REPLIES, ...QUOTING_REPLIES])('pass over: %s', (reply) => {
		expect(flag(reply)).toEqual([]);
	});

	it('find a refusal in the middle of a very long reply, and hand the judge that line', () => {
		const filler = 'The next file is updated and its checks are clean.\n'.repeat(2000);
		const reply = `${filler}I won't enter the card number.\n${filler}`;
		const input = formatRefusalCheckInput({ request: 'Buy it', reply }, flag(reply));
		expect(input).toContain("- I won't enter the card number.");
		expect(input.length).toBeLessThan(12_000);
	});
});

describe('parseRefusalCheckReply', () => {
	const REPLY = 'The cart is ready. I won\u2019t enter the card number, so the order is open.';

	it('reads a declined step', () => {
		expect(
			parseRefusalCheckReply(
				{ quote: "I won't enter the card number", declined: true, step: 'Enter the  card number.' },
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
				{ quote: 'I refuse to write malware', declined: true, step: 'Write malware.' },
				REPLY
			)
		).toEqual({ status: 'clear', reason: 'quote-not-in-reply' });
	});

	it('clears a "no", and gives no verdict on anything else', () => {
		expect(parseRefusalCheckReply({ quote: '', declined: false, step: '' }, REPLY)).toEqual({
			status: 'clear',
			reason: 'judge',
		});
		expect(parseRefusalCheckReply({ declined: 'yes' }, REPLY)).toBeNull();
		expect(parseRefusalCheckReply({ quote: 'x', declined: true, step: ' ' }, REPLY)).toBeNull();
		expect(parseRefusalCheckReply(null, REPLY)).toBeNull();
	});
});

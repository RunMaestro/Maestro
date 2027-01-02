import { describe, expect, it } from 'vitest';
import { selectRelevantContext, type ContextMessage } from '../../shared/relevantContext';

const user = (text: string): ContextMessage => ({ role: 'user', text });
const agent = (text: string): ContextMessage => ({ role: 'agent', text });

/** 400 messages on other things, one exchange about the invoice, then the newest exchange. */
function longConversation(): ContextMessage[] {
	const filler = Array.from({ length: 200 }, (_, i) => [
		user(`Rename widget number ${i} in the toolbar layout`),
		agent(`Widget ${i} is renamed. ${'The toolbar layout is unchanged. '.repeat(20)}`),
	]).flat();
	return [
		...filler.slice(0, 100),
		user('The Zanzibar invoice must list the freight surcharge separately'),
		agent('Noted: the Zanzibar invoice lists the freight surcharge on its own line.'),
		...filler.slice(100),
		user('Now send it'),
		agent('The invoice is ready.'),
	];
}

describe('selectRelevantContext', () => {
	const focus = 'Send the Zanzibar invoice with the freight surcharge';

	it('keeps the newest exchange and the messages on the subject, in order, inside the budget', () => {
		const picked = selectRelevantContext(longConversation(), { focus, budgetTokens: 2000 });
		expect(picked.tokens).toBeLessThanOrEqual(2000);
		const at = (text: string) => picked.text.indexOf(text);
		expect(at('User: The Zanzibar invoice must list')).toBeGreaterThan(-1);
		expect(at('Agent: Noted: the Zanzibar')).toBeGreaterThan(at('User: The Zanzibar'));
		expect(at('User: Now send it')).toBeGreaterThan(at('Agent: Noted'));
		expect(picked.text).toMatch(/\[\d+ messages left out\]/);
		expect(picked.included + picked.omitted).toBe(404);
	});

	it('takes the secrets out before anything is cut, and says so', () => {
		const picked = selectRelevantContext(
			[
				user('The card is 4111 1111 1111 1111, CVV 123, exp 04/29'),
				agent('Saved: https://share.1password.com/s#EXAMPLEexampleEXAMPLE'),
			],
			{ focus, budgetTokens: 2000 }
		);
		expect(picked.redacted).toBe(true);
		expect(picked.text).not.toMatch(/4111|123|04\/29|EXAMPLE/);
	});

	it('clips one huge message instead of dropping it or letting it fill the budget', () => {
		const picked = selectRelevantContext([user('go'), agent('word '.repeat(50_000))], {
			focus,
			budgetTokens: 1000,
		});
		expect(picked.included).toBe(2);
		expect(picked.tokens).toBeLessThanOrEqual(1000);
	});

	it('is empty when there is nothing to pick', () => {
		expect(selectRelevantContext([user('  ')], { focus, budgetTokens: 1000 })).toEqual({
			text: '',
			included: 0,
			omitted: 0,
			redacted: false,
			tokens: 0,
		});
	});
});

import { describe, expect, it } from 'vitest';

import {
	CLAUDE_CVP_APPLY_URL,
	describeClaudeCyberRefusal,
	describeClaudeCyberVerification,
	parseClaudeCyberRefusal,
} from '../../shared/claudeCyberRefusal';

/** The recorded shape of a refused turn (local Claude transcripts, 2026-12-15). */
const refused = (cyberVerification: unknown = { type: 'inactive' }, category = 'cyber') => ({
	type: 'assistant',
	message: {
		id: 'msg_1',
		model: 'claude-opus-5-5',
		stop_reason: 'refusal',
		stop_details: {
			type: 'refusal',
			category,
			explanation:
				'Cyber safeguards flagged this message. If this is legitimate security work, you can apply for the Cyber Verification Program: https://support.claude.com/en/articles/14604842-cyber-verification-program.',
			cyber_verification: cyberVerification,
		},
	},
});

describe('parseClaudeCyberRefusal', () => {
	it('reads a cyber refusal with its CVP status', () => {
		expect(parseClaudeCyberRefusal(refused())).toEqual({
			messageId: 'msg_1',
			model: 'claude-opus-5-5',
			explanation: expect.stringMatching(/^Cyber safeguards flagged/),
			verification: { type: 'inactive' },
		});
	});

	it('keeps tier and reason when the API gives them', () => {
		expect(
			parseClaudeCyberRefusal(refused({ type: 'active', tier: 'defense', reason: 'scope' }))
				?.verification
		).toEqual({ type: 'active', tier: 'defense', reason: 'scope' });
	});

	it('ignores other refusals, other stop reasons, and other event types', () => {
		expect(parseClaudeCyberRefusal(refused(undefined, 'bio'))).toBeNull();
		expect(
			parseClaudeCyberRefusal({ type: 'assistant', message: { stop_reason: 'end_turn' } })
		).toBeNull();
		expect(parseClaudeCyberRefusal({ type: 'result' })).toBeNull();
		expect(parseClaudeCyberRefusal(null)).toBeNull();
	});
});

describe('describeClaudeCyberVerification', () => {
	it('never claims "no access" for an inactive or absent status (it means unknown)', () => {
		for (const v of [undefined, { type: 'inactive' }]) {
			const text = describeClaudeCyberVerification(v);
			expect(text).toMatch(/did not report an active Cyber Verification Program grant/);
			expect(text).not.toMatch(/inactive/);
		}
	});

	it('names a grant tier when one is reported', () => {
		expect(describeClaudeCyberVerification({ type: 'active', tier: 'Defense' })).toMatch(
			/grant \(Defense\)/
		);
	});
});

describe('describeClaudeCyberRefusal', () => {
	it('says the turn stopped, gives the status, and keeps the API explanation', () => {
		const text = describeClaudeCyberRefusal(parseClaudeCyberRefusal(refused())!);
		expect(text).toMatch(/^Claude \(claude-opus-5-5\) stopped this turn/);
		expect(text).toMatch(/Cyber safeguards flagged this message/);
	});

	it('falls back to the apply link without an explanation', () => {
		expect(describeClaudeCyberRefusal({})).toContain(CLAUDE_CVP_APPLY_URL);
	});
});

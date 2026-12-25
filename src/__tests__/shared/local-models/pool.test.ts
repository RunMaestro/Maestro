/**
 * The shared rules of the Maestro Pool: what a stored setting reads as, what a
 * machine accepts off the wire, and which member a job goes to.
 */

import { describe, it, expect } from 'vitest';
import {
	isPoolEndpointRef,
	offeredPoolModel,
	parsePoolJob,
	parsePoolJobReply,
	parsePoolOffer,
	parsePoolSettings,
	POOL_MAX_PROMPT_CHARS,
	poolMemberState,
	rankPoolMembers,
	withPoolMember,
	type PoolMemberAnswer,
	type PoolOffer,
} from '../../../shared/local-models/pool';

const MODEL = { id: 'qwen', digest: 'aaa' };

function offer(overrides: Partial<PoolOffer> = {}): PoolMemberAnswer {
	return {
		kind: 'offer',
		offer: {
			sharing: true,
			onBattery: false,
			busy: false,
			models: [{ ...MODEL, loaded: false }],
			...overrides,
		},
	};
}

const JOB = { jobId: 'j1', model: 'qwen', digest: 'aaa', prompt: 'hi', maxTokens: 8 };

describe('pool settings', () => {
	it.each([undefined, null, 'on', [], { share: 'yes', members: 'studio' }])(
		'reads %j as not sharing with no members',
		(value) => {
			expect(parsePoolSettings(value)).toEqual({ share: false, members: [] });
		}
	);

	it('drops repeats, blanks and paired devices from the members', () => {
		expect(
			parsePoolSettings({ share: true, members: ['a', 'a', ' ', 7, 'paired:phone', 'b'] }).members
		).not.toContain(' ');
		expect(parsePoolSettings({ share: true, members: ['a', 'a', 'b', 7] })).toEqual({
			share: true,
			members: ['a', 'b'],
		});
	});

	it('adds and removes a member without touching the rest', () => {
		const one = withPoolMember({ share: true, members: ['a'] }, 'b', true);
		expect(one).toEqual({ share: true, members: ['a', 'b'] });
		expect(withPoolMember(one, 'a', false)).toEqual({ share: true, members: ['b'] });
		expect(withPoolMember(one, 'gone', false)).toEqual(one);
	});

	it('knows the built-in endpoint by id or name', () => {
		expect(isPoolEndpointRef('maestro-pool')).toBe(true);
		expect(isPoolEndpointRef(' Maestro Pool ')).toBe(true);
		expect(isPoolEndpointRef('maestro-server')).toBe(false);
	});
});

describe('reading the wire', () => {
	it('keeps only the well-formed models of an offer', () => {
		expect(
			parsePoolOffer({
				sharing: true,
				models: [{ ...MODEL, loaded: true }, { id: 'no-digest' }, null],
			})
		).toEqual({
			sharing: true,
			onBattery: false,
			busy: false,
			models: [{ ...MODEL, loaded: true }],
		});
		expect(parsePoolOffer({ type: 'pool_offer' })).toBeNull();
	});

	it('accepts a job and defaults its temperature', () => {
		expect(parsePoolJob(JOB)).toEqual({ ...JOB, temperature: 0 });
	});

	it.each([
		['no digest', { digest: '' }],
		['no prompt', { prompt: '' }],
		['a token limit of zero', { maxTokens: 0 }],
		['a negative temperature', { temperature: -1 }],
		['a schema that is not an object', { jsonSchema: ['x'] }],
		['a system prompt that is not text', { system: 4 }],
		['an oversized prompt', { prompt: 'x'.repeat(POOL_MAX_PROMPT_CHARS), system: 'y' }],
	])('refuses a job with %s', (_name, change) => {
		expect(parsePoolJob({ ...JOB, ...change })).toBeNull();
	});

	it('reads an answer it does not understand as a failure, never as text', () => {
		expect(parsePoolJobReply({ ok: true })).toMatchObject({ ok: false, refusal: 'failed' });
		expect(parsePoolJobReply({ ok: false, refusal: 'made-up', message: 'x' })).toEqual({
			ok: false,
			refusal: 'failed',
			message: 'x',
		});
		expect(parsePoolJobReply({ ok: true, text: '' })).toEqual({ ok: true, text: '' });
	});
});

describe('choosing a member', () => {
	it.each([
		['ready', offer()],
		['busy', offer({ busy: true })],
		['on-battery', offer({ onBattery: true, busy: true })],
		['not-sharing', offer({ sharing: false })],
		['offline', { kind: 'offline', message: 'x' } as PoolMemberAnswer],
		['unsupported', { kind: 'unsupported' } as PoolMemberAnswer],
	])('names the state %s', (state, answer) => {
		expect(poolMemberState(answer)).toBe(state);
	});

	it('never treats a different file under the same id as the same model', () => {
		const other = offer({ models: [{ id: 'qwen', digest: 'bbb', loaded: true }] });
		expect(offeredPoolModel(other, MODEL)).toBeNull();
		expect(rankPoolMembers([{ answer: other }], MODEL)).toEqual([]);
	});

	it('puts a member with the model loaded first, then keeps the order the user gave', () => {
		const members = [
			{ name: 'a', answer: offer() },
			{ name: 'battery', answer: offer({ onBattery: true }) },
			{ name: 'b', answer: offer() },
			{ name: 'warm', answer: offer({ models: [{ ...MODEL, loaded: true }] }) },
			{ name: 'busy', answer: offer({ busy: true }) },
		];
		expect(rankPoolMembers(members, MODEL).map(({ name }) => name)).toEqual(['warm', 'a', 'b']);
	});
});

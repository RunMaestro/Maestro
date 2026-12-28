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
	POOL_MAX_AUDIO_CHARS,
	POOL_MAX_TEXT_CHARS,
	poolMemberState,
	poolWorkFits,
	rankPoolMembers,
	withPoolMember,
	type PoolMemberAnswer,
	type PoolOffer,
	type PoolWork,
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

const TEXT = { kind: 'text-gen', prompt: 'hi', maxTokens: 8 } as const;
const JOB = { jobId: 'j1', model: 'qwen', digest: 'aaa', work: TEXT };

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

	it('knows the old pool endpoint by id or name', () => {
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

	it('accepts text work and defaults its temperature', () => {
		expect(parsePoolJob(JOB)).toEqual({ ...JOB, work: { ...TEXT, temperature: 0 } });
	});

	it.each<PoolWork>([
		{ kind: 'embedding', mode: 'query', texts: ['a', ''] },
		{ kind: 'classifier', text: 'a' },
		{ kind: 'stt', audio: 'UklGRg==', language: 'de', vocabulary: ['Maestro'] },
	])('accepts $kind work as it was sent', (work) => {
		expect(parsePoolJob({ ...JOB, work })).toEqual({ ...JOB, work });
	});

	it('refuses a job with no digest', () => {
		expect(parsePoolJob({ ...JOB, digest: '' })).toBeNull();
	});

	it.each([
		['no prompt', { ...TEXT, prompt: '' }],
		['a token limit of zero', { ...TEXT, maxTokens: 0 }],
		['a negative temperature', { ...TEXT, temperature: -1 }],
		['a schema that is not an object', { ...TEXT, jsonSchema: ['x'] }],
		['a system prompt that is not text', { ...TEXT, system: 4 }],
		['an oversized prompt', { ...TEXT, prompt: 'x'.repeat(POOL_MAX_TEXT_CHARS), system: 'y' }],
		['nothing to embed', { kind: 'embedding', mode: 'query', texts: [] }],
		['an embedding mode it does not know', { kind: 'embedding', mode: 'x', texts: ['a'] }],
		['no audio', { kind: 'stt', audio: '' }],
		['a kind it does not know', { kind: 'tts', text: 'hi' }],
		['no work', undefined],
	])('refuses a job with %s', (_name, work) => {
		expect(parsePoolJob({ ...JOB, work })).toBeNull();
	});

	it('measures a job over all of its text, and a clip by its own limit', () => {
		const half = 'x'.repeat(POOL_MAX_TEXT_CHARS / 2);
		expect(poolWorkFits({ kind: 'embedding', mode: 'document', texts: [half, half] })).toBe(true);
		expect(poolWorkFits({ kind: 'embedding', mode: 'document', texts: [half, half, 'y'] })).toBe(
			false
		);
		const clip = (length: number): PoolWork => ({ kind: 'stt', audio: 'A'.repeat(length) });
		expect(poolWorkFits(clip(POOL_MAX_TEXT_CHARS + 1))).toBe(true);
		expect(poolWorkFits(clip(POOL_MAX_AUDIO_CHARS + 1))).toBe(false);
	});

	it('reads an answer it does not understand as a failure, never as text', () => {
		expect(parsePoolJobReply({ ok: true })).toMatchObject({ ok: false, refusal: 'failed' });
		expect(parsePoolJobReply({ ok: false, refusal: 'made-up', message: 'x' })).toEqual({
			ok: false,
			refusal: 'failed',
			message: 'x',
		});
		expect(parsePoolJobReply({ ok: true, output: { kind: 'text-gen' } })).toMatchObject({
			ok: false,
		});
		const output = { kind: 'text-gen', text: '' };
		expect(parsePoolJobReply({ ok: true, output })).toEqual({ ok: true, output });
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

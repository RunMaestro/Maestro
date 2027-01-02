import { describe, it, expect } from 'vitest';
import {
	collectPromptFileRefs,
	isForeignSubscription,
	partitionForeignSubscriptions,
} from '../../../shared/cue/foreign-subscriptions';

const known = new Set(['local-1', 'local-2']);

describe('isForeignSubscription', () => {
	it('decides by agent_id when one is set', () => {
		expect(isForeignSubscription({ agent_id: 'local-1' }, known)).toBe(false);
		expect(isForeignSubscription({ agent_id: 'other-mac' }, known)).toBe(true);
	});

	it('an agent_id decides even when the upstream ids are foreign', () => {
		// A local agent chaining from a foreign one is a local (error) pipeline,
		// not another install's subscription.
		expect(
			isForeignSubscription({ agent_id: 'local-1', source_session_ids: 'other-mac' }, known)
		).toBe(false);
	});

	it('without an agent_id, foreign only when every upstream id is foreign', () => {
		expect(isForeignSubscription({ source_session_ids: 'other-mac' }, known)).toBe(true);
		expect(isForeignSubscription({ source_session_ids: ['other-mac', 'gone'] }, known)).toBe(true);
		expect(isForeignSubscription({ source_session_ids: ['other-mac', 'local-2'] }, known)).toBe(
			false
		);
	});

	it('a legacy sub with no ids at all is shared, so local', () => {
		expect(isForeignSubscription({ name: 'legacy', event: 'app.startup' }, known)).toBe(false);
		expect(isForeignSubscription({ agent_id: '' }, known)).toBe(false);
		expect(isForeignSubscription(null, known)).toBe(false);
	});
});

describe('partitionForeignSubscriptions', () => {
	it('splits in file order', () => {
		const a = { name: 'a', agent_id: 'other-mac' };
		const b = { name: 'b', agent_id: 'local-1' };
		const c = { name: 'c', agent_id: 'other-mac' };
		expect(partitionForeignSubscriptions([a, b, c], known)).toEqual({
			local: [b],
			foreign: [a, c],
		});
	});
});

describe('collectPromptFileRefs', () => {
	it('collects every prompt reference, relative or absolute', () => {
		const refs = collectPromptFileRefs([
			{
				prompt_file: '.maestro/prompts/a.md',
				output_prompt_file: '.maestro/prompts/a-out.md',
				fan_out_prompt_files: ['.maestro/prompts/f1.md', 42, '/abs/f2.md'],
			},
			{ prompt_file: 'C:\\prompts\\win.md' },
			{ prompt_file: '/etc/abs.md' },
			null,
		]);
		expect([...refs].sort()).toEqual([
			'.maestro/prompts/a-out.md',
			'.maestro/prompts/a.md',
			'.maestro/prompts/f1.md',
			'/abs/f2.md',
			'/etc/abs.md',
			'C:\\prompts\\win.md',
		]);
	});
});

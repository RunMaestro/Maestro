/** What a host may ask again after a refusal, decided from the turn alone. */

import { describe, expect, it, vi } from 'vitest';

import type { ModelRefusal } from '../../../modelRefusal';
import type { RefusalChain } from '../../../refusalSideStep';
import {
	decideRefusalSideStep,
	type RefusalReaskModel,
	type RefusalReaskPlan,
	type RefusedTurn,
	type SideStepEntry,
	type SideStepItem,
} from '../side-step';

type Item = SideStepItem & { turnSettings?: object };

const REFUSAL = { model: 'claude-opus' } as ModelRefusal;
const model = (modelId: string, window = 200_000): RefusalReaskModel<object> => ({
	slot: { type: 'provider', agentId: 'claude-code', modelId },
	settings: { model: modelId },
	toModel: modelId,
	window,
});
const CHAIN: RefusalChain = { turn: { provider: 'claude-code', model: 'claude-opus' }, asked: [] };
const PLAN: RefusalReaskPlan<object> = {
	ok: true,
	models: [model('claude-sonnet')],
	chain: CHAIN,
};

function turn(plan: RefusalReaskPlan<object> = PLAN, sent?: Item) {
	const logs: SideStepEntry[] = [{ id: 'm1', source: 'user', text: 'Explain this exploit' }];
	const buildItem = vi.fn(
		(message: SideStepEntry): Item => ({
			id: message.id,
			text: message.text,
		})
	);
	const refused: RefusedTurn<Item, SideStepEntry> = {
		where: { tabId: 't1' },
		logs,
		sent,
		relevantOnly: false,
		plan: () => plan,
		contextUsage: () => undefined,
		buildItem,
		isAnswer: (entry) => entry.source === 'ai',
		modelName: (model) => model,
		log: { info: vi.fn() },
	};
	return { refused, buildItem };
}

describe('decideRefusalSideStep', () => {
	it('asks the refused message again on a Refusal model', () => {
		const { refused, buildItem } = turn();
		expect(decideRefusalSideStep(refused, REFUSAL)).toMatchObject({
			kind: 'go',
			rebuilt: true,
			steps: [{ messageId: 'm1', settings: { model: 'claude-sonnet' } }],
		});
		expect(buildItem).toHaveBeenCalled();
	});

	it('leaves the refusal when no Refusal model is set', () => {
		const { refused } = turn({ ok: false, reason: 'not-set', message: 'None is set.' });
		expect(decideRefusalSideStep(refused, REFUSAL).kind).not.toBe('go');
	});

	it('asks again when a message was steered into the refused turn', () => {
		const sent = { id: 'm1', text: 'Explain this exploit' };
		const { refused } = turn(PLAN, sent);
		const logs: SideStepEntry[] = [
			...refused.logs,
			{ id: 's1', source: 'user', text: 'Keep it short', steered: true, steerState: 'absorbed' },
			{ id: 'r1', source: 'ai', text: 'Refused.' },
		];
		expect(decideRefusalSideStep({ ...refused, logs }, REFUSAL)).toMatchObject({
			kind: 'go',
			item: sent,
			rebuilt: false,
		});
	});

	it('asks a steered command again as the text it expanded to', () => {
		const { refused } = turn(PLAN, { id: 'q1', command: '/explain' });
		const logs: SideStepEntry[] = [
			{ ...refused.logs[0], queuedItemId: 'q1', aiCommand: { command: '/explain' } },
			{ id: 's1', source: 'user', text: 'Keep it short', steered: true, steerState: 'absorbed' },
		];
		const decision = decideRefusalSideStep({ ...refused, logs }, REFUSAL);
		expect(decision).toMatchObject({
			kind: 'go',
			rebuilt: true,
			item: { id: 'q1', text: 'Explain this exploit' },
		});
	});

	it('leaves the refusal when the agent runs a steer as a turn of its own', () => {
		const { refused } = turn();
		const logs: SideStepEntry[] = [
			...refused.logs,
			{ id: 's1', source: 'user', text: 'Keep it short', steered: true, steerState: 'queued' },
			{ id: 'r1', source: 'ai', text: 'Refused.' },
		];
		expect(decideRefusalSideStep({ ...refused, logs }, REFUSAL).kind).toBe('blocked');
	});

	it('has a step for each model, with what fits that model', () => {
		const { refused } = turn({
			ok: true,
			models: [model('big', 1_000_000), model('small', 32_000)],
			chain: CHAIN,
		});
		const decision = decideRefusalSideStep(
			{ ...refused, contextUsage: () => ({ tokens: 100_000, window: 200_000 }) },
			REFUSAL
		);
		if (decision.kind !== 'go') throw new Error(decision.kind);
		const [big, small] = decision.steps;
		expect(big.excerpt).toBeUndefined();
		expect(small.excerpt).toBeDefined();
		expect(big.chain.asked).toEqual(['provider:claude-code:big']);
		expect(small.chain.asked).toEqual(['provider:claude-code:small']);
	});

	it('asks the next model when a Refusal model refused, with the own context of the message', () => {
		const chain = { ...CHAIN, asked: ['provider:claude-code:first'], ownContext: 'Page text' };
		const { refused } = turn(
			{ ok: true, models: [model('second')], chain },
			{ id: 'm1', text: 'Explain this exploit', refusalReask: true, agentContext: 'Excerpt' }
		);
		expect(decideRefusalSideStep({ ...refused, chain, detached: true }, REFUSAL)).toMatchObject({
			kind: 'go',
			steps: [
				{
					detached: true,
					chain: {
						asked: ['provider:claude-code:first', 'provider:claude-code:second'],
						ownContext: 'Page text',
					},
				},
			],
		});
	});

	it('leaves the last refusal as written when every model was asked', () => {
		const chain = { ...CHAIN, asked: ['provider:claude-code:first'] };
		const { refused } = turn(
			{ ok: false, reason: 'all-asked', message: 'All asked.' },
			{ id: 'm1', text: 'Explain this exploit', refusalReask: true }
		);
		expect(decideRefusalSideStep({ ...refused, chain }, REFUSAL).kind).toBe('ignore');
	});

	it('leaves a re-ask alone when nothing says which models it was asked on', () => {
		const { refused } = turn(PLAN, {
			id: 'm1',
			text: 'Explain this exploit',
			refusalReask: true,
		});
		expect(decideRefusalSideStep(refused, REFUSAL).kind).not.toBe('go');
	});
});

/** What a host may ask again after a refusal, decided from the turn alone. */

import { describe, expect, it, vi } from 'vitest';

import type { ModelRefusal } from '../../../modelRefusal';
import {
	decideRefusalSideStep,
	type RefusalReaskPlan,
	type RefusedTurn,
	type SideStepEntry,
	type SideStepItem,
} from '../side-step';

type Item = SideStepItem & { turnSettings?: object };

const REFUSAL = { model: 'claude-opus' } as ModelRefusal;
const PLAN: RefusalReaskPlan<object> = {
	ok: true,
	settings: { model: 'claude-sonnet' },
	toModel: 'Sonnet',
	window: 200_000,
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
	it('asks the refused message again on the Refusal model', () => {
		const { refused, buildItem } = turn();
		expect(decideRefusalSideStep(refused, REFUSAL)).toMatchObject({
			kind: 'go',
			rebuilt: true,
			step: { messageId: 'm1', settings: { model: 'claude-sonnet' } },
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

	it('never asks the same message a third time', () => {
		const { refused } = turn(PLAN, {
			id: 'm1',
			text: 'Explain this exploit',
			refusalReask: true,
		});
		expect(decideRefusalSideStep(refused, REFUSAL).kind).not.toBe('go');
	});
});

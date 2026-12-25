/**
 * @file pianola-dismiss.test.ts
 * @description Dismissing an ask closes it in the audit log and sends nothing.
 */

import { describe, expect, it, vi } from 'vitest';
import { resolvePianolaDecision } from '../../../main/pianola/pianola-decisions';
import { explainDecision } from '../../../shared/pianola/decision-explain';
import { isAwaitingHuman } from '../../../shared/pianola/pianola-decision-lifecycle';
import type {
	PianolaDecisionLifecycle,
	PianolaDecisionRecord,
} from '../../../shared/pianola/storage';

const human = { kind: 'human', actorId: 'desktop', principal: 'owner' } as const;

function setup(life: Partial<PianolaDecisionLifecycle> = {}) {
	const records = [
		{
			id: 'ask',
			agentId: 'agent',
			tabId: 'tab',
			dryRun: false,
			lifecycle: {
				status: 'waiting_human',
				nextActor: 'human',
				phase: 'none',
				delivery: 'not_sent',
				updatedAt: '2026-01-01T00:00:00.000Z',
				source: { kind: 'unknown' },
				...life,
			},
		} as PianolaDecisionRecord,
	];
	const store = {
		readDecisions: () => records,
		appendDecision: (record: PianolaDecisionRecord) => void (records[0] = record),
	} as never;
	const executeCommand = vi.fn();
	const dismiss = (actor: Parameters<typeof resolvePianolaDecision>[2] = human, extra = {}) =>
		resolvePianolaDecision(
			{ executeCommand } as never,
			{ decisionId: 'ask', dismiss: true, ...extra },
			actor,
			store
		);
	return { records, executeCommand, dismiss };
}

describe('dismissing an ask', () => {
	it.each([
		['an open ask', {}],
		['an ask whose answer the chat refused', { phase: 'answer', delivery: 'rejected' }],
		['an ask from a paused watch', { status: 'paused' }],
		[
			'a rule answer that never got through',
			{ status: 'blocked', phase: 'answer', delivery: 'rejected' },
		],
		[
			'an ask the manager never settled',
			{ status: 'mira_processing', phase: 'judgment', delivery: 'accepted' },
		],
	] as const)('closes %s as the human and sends nothing', async (_name, life) => {
		const { records, executeCommand, dismiss } = setup(life);
		await expect(dismiss()).resolves.toEqual({ status: 'accepted' });
		expect(records[0].lifecycle).toMatchObject({
			status: 'done',
			source: { kind: 'human', actorId: 'desktop' },
		});
		expect(isAwaitingHuman(records[0], Date.now())).toBe(false);
		expect(executeCommand).not.toHaveBeenCalled();
		await expect(dismiss()).rejects.toThrow('no longer pending');
	});

	it('closes a single-chat question whose rule answer never went out, and keeps it closed', async () => {
		const { records, executeCommand, dismiss } = setup();
		delete records[0].lifecycle;
		records[0].dispatched = false;
		records[0].classification = { topic: 'Go on?' } as never;
		records[0].decision = {
			action: 'auto_answer',
			answer: 'Yes.',
			matchedRuleId: 'rule',
			reason: 'matched auto-answer rule',
		};
		await expect(dismiss()).resolves.toEqual({ status: 'accepted' });
		expect(explainDecision(records[0]).outcome).toBe('dismissed');
		expect(executeCommand).not.toHaveBeenCalled();
		await expect(dismiss()).rejects.toThrow();
	});

	it('settles a question whose chat went on unanswered, but never one with an answer on record', async () => {
		const closed = (life: object) => {
			const entry = setup({ status: 'done', acknowledgedAt: '2026-01-01T00:01:00.000Z', ...life });
			entry.records[0].decision = { action: 'escalate', matchedRuleId: null, reason: 'high risk' };
			return entry;
		};
		const open = closed({});
		await expect(open.dismiss()).resolves.toEqual({ status: 'accepted' });
		expect(open.records[0].lifecycle).toMatchObject({ status: 'done', source: { kind: 'human' } });
		expect(open.executeCommand).not.toHaveBeenCalled();
		await expect(open.dismiss()).rejects.toThrow('no longer pending');
		await expect(closed({ answerMessageId: 'reply' }).dismiss()).rejects.toThrow(
			'no longer pending'
		);
	});

	it('is refused to the manager agent, and while an answer may still arrive', async () => {
		const open = setup();
		await expect(
			open.dismiss({ kind: 'manager', agentId: 'manager', tabId: 'tab' })
		).rejects.toThrow('Only the human');
		await expect(open.dismiss(human, { answer: 'Yes' })).rejects.toThrow('no answer');
		const sent = setup({ status: 'blocked', phase: 'answer', delivery: 'unknown' });
		await expect(sent.dismiss()).rejects.toThrow('already on its way');
		expect(isAwaitingHuman(sent.records[0], Date.now())).toBe(true);
	});
});

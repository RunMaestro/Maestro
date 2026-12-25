import { describe, expect, it } from 'vitest';
import {
	currentTurnMessages,
	type CurrentTurnMessage,
	type CurrentTurnRead,
} from '../../../shared/currentTurn';
import { classifyMessages } from '../../../shared/pianola/pianola-classifier';
import { reconcilePianolaDecision } from '../../../shared/pianola/pianola-decision-lifecycle';
import { decide } from '../../../shared/pianola/pianola-policy';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';

const row = (id: string, source: string, text: string, extra = {}): CurrentTurnMessage => ({
	id,
	source,
	text,
	timestamp: 1,
	...extra,
});
const turn = (...rows: CurrentTurnMessage[]) =>
	currentTurnMessages({ messages: [row('ask', 'user', 'Inspect it'), ...rows] } as CurrentTurnRead);

// What a real reply row carries beside its text
const EXTRA = { modelUsed: 'opus', effortUsed: 'high' };
const ASK = 'Should I run `git status`?';

describe('messages of a natively observed turn', () => {
	it('matches an exact-question rule on the words the agent wrote', () => {
		const classification = classifyMessages(turn(row('q', 'ai', ASK, EXTRA)));
		expect(classification.questionText).toBe(ASK);
		const rule = {
			id: 'rule',
			enabled: true,
			scope: 'global',
			match: { exactQuestion: ASK },
			action: 'auto_answer',
			answer: 'Yes.',
			priority: 1,
			createdAt: 1,
			updatedAt: 1,
		} as PianolaRule;
		expect(decide(classification, [rule], { agentId: 'agent', tabId: 'tab' })).toMatchObject({
			action: 'auto_answer',
			answer: 'Yes.',
		});
	});

	it('sees a question that only its closing question mark gives away', () => {
		expect(classifyMessages(turn(row('q', 'ai', 'Tabs or spaces?', EXTRA)))).toMatchObject({
			kind: 'question',
			questionText: 'Tabs or spaces?',
		});
	});

	it('credits a delivered answer to whoever gave it', () => {
		const human = { kind: 'human', actorId: 'desktop' };
		const record = {
			id: 'decision',
			decision: { action: 'auto_answer', answer: 'Yes.' },
			lifecycle: {
				guard: { messageId: 'q' },
				status: 'blocked',
				phase: 'answer',
				delivery: 'accepted',
				source: human,
			},
		} as unknown as PianolaDecisionRecord;
		const messages = turn(row('q', 'ai', ASK), row('reply', 'user', 'Yes.', { delivered: true }));
		expect(
			reconcilePianolaDecision(record, { busy: true } as never, messages, '2026-01-01T00:00:00Z')
				.lifecycle
		).toMatchObject({ status: 'agent_running', source: human });
	});

	describe('a reply that opened the next turn', () => {
		// A native read covers one turn, so the question is no longer in it
		const settle = (reply: string, over: Record<string, unknown> = {}) =>
			reconcilePianolaDecision(
				{
					id: 'decision',
					decision: { action: 'auto_answer', answer: 'Yes.' },
					lifecycle: {
						guard: { messageId: 'q', cursor: { native: { turnId: 'ask' } } },
						status: 'blocked',
						phase: 'answer',
						delivery: 'accepted',
						source: { kind: 'human', actorId: 'desktop' },
						...over,
					},
				} as unknown as PianolaDecisionRecord,
				{ busy: true, cursor: { native: { turnId: 'reply' } } } as never,
				currentTurnMessages({
					messages: [row('reply', 'user', reply)],
				} as CurrentTurnRead),
				'2026-01-01T00:00:00Z'
			).lifecycle;

		it('settles the decision, so the chat is watched again', () => {
			expect(settle('Yes.')).toMatchObject({
				status: 'agent_running',
				acknowledgedAt: '2026-01-01T00:00:00Z',
				answerMessageId: 'reply',
				source: { kind: 'human', actorId: 'desktop' },
			});
		});

		it('does not name an author when someone else wrote it', () => {
			expect(settle('Do something else.')).toMatchObject({
				status: 'agent_running',
				source: { kind: 'unknown' },
			});
		});

		it('leaves the decision open while the chat is still in the turn that asked', () => {
			const guard = { messageId: 'q', cursor: { native: { turnId: 'reply' } } };
			expect(settle('Yes.', { guard, delivery: 'not_sent' })?.acknowledgedAt).toBeUndefined();
		});
	});

	it('still rates the risk of a tool call the reply does not mention', () => {
		const tool = row('t', 'tool', 'Bash', {
			metadata: { toolState: { input: { command: 'rm -rf /srv/data' } } },
		});
		expect(classifyMessages(turn(tool, row('q', 'ai', 'Ready to continue?')))).toMatchObject({
			kind: 'question',
			risk: 'high',
		});
	});
});

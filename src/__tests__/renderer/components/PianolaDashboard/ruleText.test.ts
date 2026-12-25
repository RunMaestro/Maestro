/**
 * @file ruleText.test.ts
 * @description A rule's preview and draft must say what the policy engine does.
 */

import { describe, expect, it } from 'vitest';
import {
	describeUsage,
	previewRule,
	repeatedAsks,
	ruleFromAsk,
	ruleUsage,
	ruleWhen,
} from '../../../../renderer/components/PianolaDashboard/ruleText';
import {
	inRuleOrder,
	moveInOrder,
} from '../../../../renderer/components/PianolaDashboard/usePianolaRules';
import { decide } from '../../../../shared/pianola/pianola-policy';
import type { PianolaDecisionRecord } from '../../../../shared/pianola/storage';
import type { PianolaRisk, PianolaRule } from '../../../../shared/pianola/types';
import { decision, lifecycle } from './fixtures';

const ask = (topic: string, risk: PianolaRisk = 'low', agent = 'a'): PianolaDecisionRecord => {
	const record = decision(agent, topic);
	return { ...record, classification: { ...record.classification, risk } };
};
const noGroup = (): null => null;
const rule = (over: Partial<PianolaRule> = {}): PianolaRule => ({
	id: 'draft',
	enabled: true,
	scope: 'global',
	match: { maxRisk: 'low', topicIncludes: ['run the tests'] },
	action: 'auto_answer',
	answer: 'Yes.',
	priority: 100,
	createdAt: 1,
	updatedAt: 1,
	...over,
});

describe('ruleUsage', () => {
	it('never counts a reply that did not arrive as an answer', () => {
		const used = (dispatched: boolean) =>
			decision('a', 'Run the tests?', {
				decision: {
					action: 'auto_answer',
					answer: 'Yes.',
					matchedRuleId: 'draft',
					reason: 'matched auto-answer rule',
				},
				dispatched,
			});
		const usage = ruleUsage([used(true), used(true), used(false)]).get('draft');
		expect(usage).toMatchObject({ answered: 2, undelivered: 1 });
		expect(describeUsage(usage)).toMatch(/^Answered 2 times, 1 not delivered, last /);
	});
});

describe('previewRule', () => {
	const history = [
		ask('Should I run the tests?'),
		ask('Should I run the tests?'),
		ask('Install a package, then run the tests?', 'medium'),
		ask('Deploy, then run the tests?', 'high'),
		ask('Rename the field?'),
	];

	it('separates what the rule answers from what still comes to the user, and why', () => {
		const rows = previewRule(rule(), [], history, noGroup);
		expect(
			Object.fromEntries(
				rows.map((row) => [row.record.classification.topic, [row.verdict, row.note, row.count]])
			)
		).toEqual({
			'Should I run the tests?': ['answers', undefined, 2],
			'Install a package, then run the tests?': ['yours', 'Medium risk', 1],
			'Deploy, then run the tests?': ['yours', 'High risk', 1],
		});
	});

	it('shows when an earlier rule gets there first', () => {
		const earlier = rule({ id: 'earlier', priority: 1 });
		expect(previewRule(rule(), [earlier], history.slice(0, 1), noGroup)[0].verdict).toBe(
			'other-rule'
		);
	});
});

describe('ruleFromAsk', () => {
	it('drafts a rule that answers the same ask from the same agent, and no riskier one', () => {
		const record = ask(`${'x'.repeat(137)}...`);
		const draft = ruleFromAsk(record, 'Yes.', []);
		expect(decide(record.classification, [draft], { agentId: 'a' }).action).toBe('auto_answer');
		expect(decide(record.classification, [draft], { agentId: 'b' }).action).toBe('escalate');
		expect(
			decide({ ...record.classification, risk: 'medium' }, [draft], { agentId: 'a' }).action
		).toBe('escalate');
	});
});

describe('ruleWhen', () => {
	it('spells out an exact-question rule instead of making it sound broad', () => {
		const text = ruleWhen(rule({ match: { exactQuestion: 'May I run `git status`?' } }));
		expect(text).toBe('asks something worded exactly "May I run `git status`?"');
	});
});

describe('repeatedAsks', () => {
	it('offers asks that keep coming back, with the last answer, but none a rule covers or high risk', () => {
		const answered = {
			...ask('Update the snapshots?'),
			decision: { action: 'auto_answer', answer: 'Yes, both.', matchedRuleId: null, reason: '' },
			lifecycle: lifecycle({ status: 'done', source: { kind: 'human' } }),
		} as PianolaDecisionRecord;
		const repeated = repeatedAsks(
			[
				ask('Update the snapshots?'),
				answered,
				ask('Should I run the tests?'),
				ask('Should I run the tests?'),
				ask('Deploy it?', 'high'),
				ask('Deploy it?', 'high'),
				ask('Asked once?'),
			],
			[rule()],
			noGroup
		);
		expect(repeated).toEqual([
			expect.objectContaining({ record: answered, count: 2, lastAnswer: 'Yes, both.' }),
		]);
	});
});

describe('moveInOrder', () => {
	it('moves a rule past its neighbor even when both share a priority', () => {
		const rules = ['a', 'b', 'c'].map((id, index) => rule({ id, createdAt: index }));
		const order = (list: PianolaRule[]) => inRuleOrder(list).map((entry) => entry.id);
		const moved = moveInOrder(rules, 'c', -1);
		expect(order(moved)).toEqual(['a', 'c', 'b']);
		expect(order(moveInOrder(moved, 'a', -1))).toEqual(['a', 'c', 'b']);
	});
});

/**
 * @file history.test.ts
 * @description The decision log in plain words: outcome, author, rule, and
 * program-loop ticks.
 */

import { describe, expect, it } from 'vitest';
import {
	deriveHistory,
	filterHistory,
} from '../../../../renderer/components/PianolaDashboard/history';
import type { PianolaProgram } from '../../../../shared/pianola/pianola-programs';
import type { PianolaDecisionRecord } from '../../../../shared/pianola/storage';
import type { PianolaRule } from '../../../../shared/pianola/types';
import { decision, lifecycle, session } from './fixtures';

const rule: PianolaRule = {
	id: 'r1',
	enabled: true,
	scope: 'global',
	match: { topicIncludes: ['fix the typos'] },
	action: 'auto_answer',
	answer: 'Yes.',
	priority: 1,
	createdAt: 1,
	updatedAt: 1,
	description: 'Fix typos',
};
const answered = {
	action: 'auto_answer',
	answer: 'Yes.',
	matchedRuleId: null,
	reason: 'Explicit human answer',
} as const;
const byRule = { ...answered, matchedRuleId: 'r1', reason: 'matched auto-answer rule' };
const outcomeOf = (over: Partial<PianolaDecisionRecord>, rules = [rule]) =>
	deriveHistory([decision('a', 'Fix the typos?', over)], [session({ id: 'a' })], { rules })[0];

describe('deriveHistory', () => {
	it('lists newest first and tells a manager handoff from a plain escalation', () => {
		const rows = deriveHistory(
			[
				decision('a', 'plain'),
				decision('a', 'judged', {
					decision: {
						action: 'escalate',
						matchedRuleId: null,
						reason: 'handed off to Pianola for profile-based judgment',
					},
				}),
			],
			[session({ id: 'a' })]
		);
		expect(rows.map((row) => [row.record.classification.topic, row.outcome])).toEqual([
			['judged', 'deciding'],
			['plain', 'moved-on'],
		]);
	});

	it('names the rule that answered, even after the rule is gone', () => {
		const life = lifecycle({ status: 'done', phase: 'answer', source: { kind: 'rule' } });
		const row = outcomeOf({ decision: byRule, lifecycle: life });
		expect(row).toMatchObject({ outcome: 'answered-by-rule', sent: 'Yes.', rule: { id: 'r1' } });
		expect(row.why).toContain('"Fix typos"');
		expect(outcomeOf({ decision: byRule, lifecycle: life }, []).why).toContain('since deleted');
	});

	it.each([
		[
			'your own answer is not a rule answer',
			'answered-by-you',
			{
				decision: answered,
				lifecycle: lifecycle({ status: 'done', phase: 'answer', source: { kind: 'human' } }),
			},
		],
		[
			'a dismissal',
			'dismissed',
			{ lifecycle: lifecycle({ status: 'done', source: { kind: 'human' } }) },
		],
		[
			'a reply typed in the chat claims no author',
			'moved-on',
			{ lifecycle: lifecycle({ status: 'done' }) },
		],
		[
			'an answer nobody can confirm',
			'unconfirmed',
			{
				decision: answered,
				lifecycle: lifecycle({
					status: 'blocked',
					phase: 'answer',
					delivery: 'unknown',
					source: { kind: 'human' },
				}),
			},
		],
		['a rule answer that was not delivered', 'failed', { decision: byRule, dispatched: false }],
		['a dry run', 'dry-run', { decision: byRule, dryRun: true }],
	] as const)('reports %s', (_name, outcome, over) => {
		expect(outcomeOf(over as Partial<PianolaDecisionRecord>).outcome).toBe(outcome);
	});

	it('says "waiting" only while the question is still open', () => {
		const record = decision('a', 'Fix the typos?');
		const outcome = (openIds: Set<string>) =>
			deriveHistory([record], [session({ id: 'a' })], { openIds })[0].outcome;
		expect(outcome(new Set([record.id]))).toBe('waiting');
		expect(outcome(new Set())).toBe('moved-on');
	});

	it('says how a question ended, from the chat when the log does not know', () => {
		const record = decision('a', 'Fix the typos?');
		const reply = (logs: object[]) =>
			deriveHistory(
				[record],
				[session({ id: 'a', aiTabs: [{ id: record.tabId, logs }] as never })]
			)[0].reply;
		const at = Date.parse(record.timestamp);
		expect(reply([{ source: 'user', timestamp: at + 1, text: 'Only the first two.' }])).toBe(
			'Answered in the chat: Only the first two.'
		);
		// An older message of the user is not an answer to this question.
		expect(reply([{ source: 'user', timestamp: at - 1, text: 'Proofread it.' }])).toContain(
			'No answer on record'
		);
	});

	it('says "waiting" for a handoff once it is back with the user', () => {
		const record = decision('a', 'Fix the typos?', {
			lifecycle: lifecycle({ status: 'mira_processing', phase: 'judgment' }),
		});
		const row = deriveHistory([record], [session({ id: 'a' })], {
			openIds: new Set([record.id]),
		})[0];
		expect(row.outcome).toBe('waiting');
	});

	it('marks decisions for closed agents as not openable', () => {
		expect(deriveHistory([decision('ghost', 'orphan')], [])[0].canOpen).toBe(false);
	});

	it('finds rows by what was asked, who asked and what was sent', () => {
		const rows = deriveHistory(
			[
				decision('a', 'Rename it?'),
				decision('b', 'Ship it?', { decision: byRule, dispatched: true }),
			],
			[session({ id: 'a', name: 'Checkout' }), session({ id: 'b', name: 'Docs' })],
			{ rules: [rule] }
		);
		const find = (query: string) => filterHistory(rows, 'all', query).map((row) => row.agentName);
		expect(find('rename')).toEqual(['Checkout']);
		expect(find('docs')).toEqual(['Docs']);
		expect(find('yes')).toEqual(['Docs']);
		expect(filterHistory(rows, 'answered', '').map((row) => row.agentName)).toEqual(['Docs']);
	});

	describe('program-loop records', () => {
		const programs = [
			{ id: 'alpha', title: 'Alpha App', root: '/repos/alpha' },
			{ id: 'beta', title: 'Beta App', root: '/repos/beta' },
		] as PianolaProgram[];
		const loopTick = (reason: string, projectPath?: string): PianolaDecisionRecord =>
			decision('lead', '', {
				...(projectPath ? { projectPath } : {}),
				classification: {
					kind: 'none',
					risk: 'low',
					topic: '',
					confidence: 'high',
					evidence: { messageId: null, reason: 'program loop', structured: false },
				},
				decision: { action: 'ignore', matchedRuleId: null, reason },
			});

		it('names the program from projectPath, else the id in the reason, and keeps the action', () => {
			const rows = deriveHistory(
				[
					loopTick('program-loop: alpha woke lead (idle)', '/repos/alpha'),
					loopTick('program-loop: beta no-op (busy lead)'),
					loopTick('program-loop: gamma woke lead (plan finished)'),
				],
				[],
				{ programs }
			);
			expect(rows.map((row) => row.loop)).toEqual([
				{ programTitle: 'gamma', action: 'woke lead (plan finished)' },
				{ programTitle: 'Beta App', action: 'no-op (busy lead)' },
				{ programTitle: 'Alpha App', action: 'woke lead (idle)' },
			]);
		});

		it('collapses a run of the same loop action for one program to its newest line', () => {
			const rows = deriveHistory(
				[
					loopTick('program-loop: alpha no-op (busy lead)'),
					loopTick('program-loop: alpha no-op (busy lead)'),
					loopTick('program-loop: alpha woke lead (idle)'),
					loopTick('program-loop: beta no-op (busy lead)'),
					loopTick('program-loop: alpha no-op (busy lead)'),
				],
				[],
				{ programs }
			);
			expect(rows.map((row) => `${row.loop?.programTitle}: ${row.loop?.action}`)).toEqual([
				'Alpha App: no-op (busy lead)',
				'Beta App: no-op (busy lead)',
				'Alpha App: woke lead (idle)',
				'Alpha App: no-op (busy lead)',
			]);
		});
	});
});

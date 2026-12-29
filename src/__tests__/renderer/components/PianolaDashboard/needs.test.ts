/**
 * @file needs.test.ts
 * @description What counts as "needs you": it must never hide a stuck agent,
 * and never keep listing a question somebody already answered.
 */

import { describe, expect, it } from 'vitest';
import {
	applyPianolaAttention,
	NO_ATTENTION,
	readPianolaAttentionChange,
} from '../../../../shared/pianola/pianola-attention';
import {
	choicesFor,
	countNeeds,
	deriveNeeds,
} from '../../../../renderer/components/PianolaDashboard/needs';
import type { LogEntry } from '../../../../renderer/types';
import type { PianolaDecisionRecord } from '../../../../shared/pianola/storage';
import { createMockAITab } from '../../../helpers/mockTab';
import { decision, lifecycle, session } from './fixtures';

const at = (minute: number): number => Date.UTC(2026, 0, 1, 0, minute);
const ask: LogEntry = {
	id: 'question',
	timestamp: at(1),
	source: 'ai',
	text: 'Which option should I choose?',
};
const reply: LogEntry = { id: 'answer', timestamp: at(3), source: 'user', text: 'Stripe' };
const origin = createMockAITab({ id: 'origin', state: 'idle', logs: [ask] });

const recorded = (over: Partial<PianolaDecisionRecord> = {}): PianolaDecisionRecord => ({
	...decision('lead', 'Choose provider', over),
	tabId: 'origin',
	timestamp: new Date(at(2)).toISOString(),
});
const questions = (record: PianolaDecisionRecord, tab = origin, sessionId = 'lead') =>
	deriveNeeds([session({ id: sessionId, activeTabId: 'other', aiTabs: [tab] })], [record], {
		now: at(4),
	}).questions;

describe('deriveNeeds', () => {
	it.each(['ai', 'stdout'] as const)('lists a question whose reply is stored as %s', (source) => {
		const tab = { ...origin, logs: [{ ...ask, source }] };
		expect(questions(recorded(), tab)).toEqual([
			expect.objectContaining({ agentId: 'lead', tabId: 'origin', reply: 'message' }),
		]);
	});

	it.each([
		['the user replied', { ...origin, logs: [ask, reply] }],
		[
			'the chat finished',
			{
				...origin,
				logs: [ask, { ...ask, id: 'done', timestamp: at(3), text: 'Checkout is complete.' }],
			},
		],
		[
			'it asks something newer',
			{ ...origin, logs: [ask, reply, { ...ask, id: 'next', timestamp: at(4) }] },
		],
		['a turn is running', { ...origin, state: 'busy' as const }],
		['the chat is closed', { ...origin, id: 'another' }],
	])('drops an untracked question once %s', (_why, tab) => {
		expect(questions(recorded(), tab)).toEqual([]);
	});

	it('lists a turn that asked nothing once Pianola left it to the person, and no other', () => {
		const silent = (outcome: 'person' | 'done', status: 'waiting_human' | 'done') =>
			recorded({
				classification: {
					kind: 'none',
					risk: 'low',
					topic: 'It does not start.',
					confidence: 'high',
				},
				lifecycle: lifecycle({ status }),
				drive: {
					version: 1,
					outcome,
					reason: 'The last 3 exchanges changed nothing.',
					stuck: true,
				},
			} as Partial<PianolaDecisionRecord>);
		expect(questions(silent('person', 'waiting_human'))).toHaveLength(1);
		expect(questions(silent('done', 'done'))).toEqual([]);
	});

	it('answers a tracked question through Pianola, and by plain message once that proof is gone', () => {
		const record = recorded({ lifecycle: lifecycle() });
		expect(questions(record)[0].reply).toBe('tracked');
		const sessions = [session({ id: 'lead', aiTabs: [origin] })];
		const untracked = deriveNeeds(sessions, [record], {
			now: at(4),
			untrackedTabIds: new Set(['origin']),
		});
		expect(untracked.questions[0].reply).toBe('message');
		expect(questions(recorded({ lifecycle: lifecycle({ status: 'paused' }) }))[0].reply).toBe(
			'message'
		);
	});

	it('keeps a question whose manager never decided, and one from a process still waiting', () => {
		const lapsed = recorded({
			decision: {
				action: 'escalate',
				matchedRuleId: null,
				reason: 'handed off to Pianola for profile-based judgment',
			},
			lifecycle: lifecycle({ phase: 'judgment', delivery: 'accepted' }),
		});
		expect(questions(lapsed)).toHaveLength(1);
		const native = recorded({
			lifecycle: lifecycle({
				guard: { nativeQuestion: { options: ['Stripe', 'Adyen'] } } as never,
			}),
		});
		expect(questions(native, { ...origin, state: 'busy' })[0]).toMatchObject({
			choices: [{ text: 'Stripe' }, { text: 'Adyen' }],
			reply: 'tracked',
		});
	});

	it('warns about an unconfirmed answer only once its receipt is overdue, and offers no second send', () => {
		const sent = (updatedAt: number) =>
			recorded({
				lifecycle: lifecycle({
					status: 'blocked',
					phase: 'answer',
					delivery: 'unknown',
					updatedAt: new Date(updatedAt).toISOString(),
				}),
			});
		expect(questions(sent(at(4) - 1000))).toEqual([]);
		expect(questions(sent(at(3)))[0].reply).toBe('chat');
	});

	it.each([
		[
			'a handoff nobody settled',
			{ status: 'mira_processing', phase: 'judgment', delivery: 'accepted' },
		],
		['an ask whose chat was briefly gone', { status: 'blocked' }],
	] as const)('brings %s back to the user', (_what, life) => {
		expect(questions(recorded({ lifecycle: lifecycle(life) }))[0].reply).toBe('message');
	});

	it('brings back a single-chat handoff or rule answer that went quiet, but not a fresh one', () => {
		const handedOff = {
			action: 'escalate',
			matchedRuleId: null,
			reason: 'handed off to Pianola for profile-based judgment',
		} as const;
		const undelivered = {
			action: 'auto_answer',
			answer: 'Stripe',
			matchedRuleId: 'r1',
			reason: 'matched auto-answer rule',
		} as const;
		for (const decision of [handedOff, undelivered]) {
			expect(questions(recorded({ decision }))).toHaveLength(1);
			expect(
				questions({ ...recorded({ decision }), timestamp: new Date(at(3)).toISOString() })
			).toEqual([]);
		}
	});

	it('is not misled by a rehearsal or a program tick recorded after the question', () => {
		const open = recorded({ lifecycle: lifecycle() });
		const rehearsal = recorded({ dryRun: true });
		const tick = recorded();
		const later = [
			rehearsal,
			{ ...tick, classification: { ...tick.classification, kind: 'none' as const } },
		];
		const sessions = [session({ id: 'lead', aiTabs: [origin] })];
		expect(deriveNeeds(sessions, [open, ...later], { now: at(4) }).questions).toHaveLength(1);
		// A question only a rehearsal has seen is still nobody's but the user's.
		const seen = {
			...rehearsal,
			classification: {
				...rehearsal.classification,
				evidence: { ...rehearsal.classification.evidence, messageId: ask.id },
			},
		};
		expect(
			deriveNeeds(sessions, [seen], { now: at(4), watchedAgentIds: new Set(['lead']) }).earlier
		).toHaveLength(1);
	});

	it('does not let one chat of an agent hide what another chat waits on', () => {
		const second = createMockAITab({
			id: 'second',
			state: 'idle',
			logs: [{ ...ask, id: 'weak', text: 'Both work. Let me know how to proceed.' }],
		});
		const needs = deriveNeeds(
			[session({ id: 'lead', state: 'waiting_input', aiTabs: [origin, second] })],
			[recorded({ lifecycle: lifecycle() })],
			{ now: at(4), watchedAgentIds: new Set(['lead']) }
		);
		expect(needs.questions.map((question) => question.tabId)).toEqual(['origin']);
		expect(needs.prompts).toHaveLength(1);
		expect(needs.earlier.map((chat) => chat.tabId)).toEqual(['second']);
	});

	it('asks for a background chat it has no text for, then judges it by that text', () => {
		const record = recorded({ lifecycle: lifecycle({ status: 'paused' }) });
		const sessions = [
			session({
				id: 'lead',
				aiTabs: [{ ...origin, logs: [] }],
				deferredContent: { tabIds: ['origin'] },
			}),
		];
		const needs = (logs?: LogEntry[]) =>
			deriveNeeds(sessions, [record], {
				now: at(4),
				transcripts: new Map(logs ? [['origin', logs]] : []),
			});
		// Until the text arrives, a possible ask is shown rather than hidden.
		expect(needs()).toMatchObject({
			questions: [{ id: record.id }],
			unread: [{ agentId: 'lead', tabId: 'origin' }],
		});
		expect(needs([ask])).toMatchObject({ questions: [{ id: record.id }], unread: [] });
		expect(needs([ask, reply])).toMatchObject({ questions: [], unread: [] });
	});

	it('names a watched agent, or the judge, that cannot sign in', () => {
		const failed = (over: object = {}) =>
			createMockAITab({
				id: 'failed',
				state: 'idle',
				logs: [
					{ ...reply, text: 'Go on' },
					{
						id: 'error',
						timestamp: at(4),
						source: 'error',
						text: 'Authentication failed.',
						agentError: { type: 'auth_expired', message: 'Authentication failed.' } as never,
						...over,
					},
				],
			});
		const sessions = [
			session({ id: 'lead', name: 'Parser', toolType: 'claude-code', aiTabs: [failed()] }),
			session({ id: 'judge', toolType: 'claude-code', isPianola: true, aiTabs: [failed()] }),
			session({ id: 'stranger', toolType: 'claude-code', aiTabs: [failed()] }),
		];
		const options = { watchedAgentIds: new Set(['lead']), judgeIds: new Set(['judge']) };
		const needs = deriveNeeds(sessions, [], options);
		// One sign-in to fix is one thing to do, however many agents share it.
		expect(needs.stopped.map(({ chats }) => chats)).toEqual([
			[
				expect.objectContaining({
					agentName: 'Parser',
					provider: 'Claude Code',
					signedOut: true,
					judges: false,
				}),
				expect.objectContaining({ agentId: 'judge', judges: true }),
			],
		]);
		expect(countNeeds(needs)).toBe(1);
		// The next good turn is all it takes, unless the CLI only printed its refusal late.
		const later = { ...failed(), logs: [...failed().logs, { ...ask, timestamp: at(5) }] };
		const stopped = (over: object) =>
			deriveNeeds([session({ id: 'lead', toolType: 'claude-code', aiTabs: [later] })], [], {
				...options,
				...over,
			}).stopped.flatMap(({ chats }) => chats);
		expect(stopped({})).toEqual([]);
		expect(stopped({ signedOutTabIds: new Set(['failed']) })).toMatchObject([{ signedOut: true }]);
		// Printed milliseconds after the error, it is the same failure.
		later.logs[later.logs.length - 1].timestamp = at(4) + 8;
		expect(stopped({})).toMatchObject([{ signedOut: true }]);
	});

	it('brings back a rule reply that was refused, but never offers one that may have arrived', () => {
		const answered = (delivery: 'rejected' | 'unknown') =>
			recorded({
				decision: {
					action: 'auto_answer',
					answer: 'Stripe',
					matchedRuleId: 'r',
					reason: 'matched auto-answer rule',
				},
				lifecycle: lifecycle({
					status: 'blocked',
					phase: 'answer',
					delivery,
					source: { kind: 'rule' } as never,
				}),
			});
		expect(questions(answered('rejected'))).toMatchObject([
			{ reply: 'tracked', earlierReply: { text: 'Stripe', from: 'rule', fate: 'refused' } },
		]);
		expect(questions(answered('unknown'))).toMatchObject([
			{ reply: 'chat', earlierReply: { fate: 'uncertain' } },
		]);
	});

	it('keeps a high-risk question to check until an answer or the user settles it', () => {
		const high = (over: Partial<PianolaDecisionRecord> = {}): PianolaDecisionRecord => {
			const record = recorded(over);
			return { ...record, classification: { ...record.classification, risk: 'high' } };
		};
		const wentOn: LogEntry = {
			...ask,
			id: 'later',
			timestamp: at(3),
			text: 'The backups are gone.',
		};
		const check = (record: PianolaDecisionRecord, logs: LogEntry[], now = at(4)) =>
			deriveNeeds([session({ id: 'lead', aiTabs: [{ ...origin, logs }] })], [record], { now });
		const closed = (over: object = {}) =>
			high({ lifecycle: lifecycle({ status: 'done', ...over } as never) });

		const needs = check(high(), [ask, wentOn]);
		expect(needs.unaccounted).toMatchObject([{ agentId: 'lead', tabId: 'origin' }]);
		// Nothing to answer any more, but it counts.
		expect(needs.questions).toEqual([]);
		expect(countNeeds(needs)).toBe(1);
		expect(check(closed(), [ask, wentOn]).unaccounted).toHaveLength(1);

		const settled = [
			check(high(), [ask, reply, wentOn]),
			check(closed({ answerMessageId: 'answer' }), [ask, wentOn]),
			check(closed({ source: { kind: 'human' } }), [ask, wentOn]),
			// A prompt held by the process closes only by being answered, unseen by the chat.
			check(closed({ guard: { nativeQuestion: { options: [] } } }), [ask, wentOn]),
			check(recorded(), [ask, wentOn]),
			// An old install must not wake up to everything it ever asked.
			check(high(), [ask, wentOn], at(4) + 8 * 86_400_000),
		];
		expect(settled.map(({ unaccounted }) => unaccounted.length)).toEqual([0, 0, 0, 0, 0, 0]);
		// Still open is a question to answer, not one to look into.
		expect(check(high(), [ask])).toMatchObject({
			questions: [{ highRisk: true }],
			unaccounted: [],
		});
	});

	it('does not offer a question again whose reply waits for the agent to be free', () => {
		const sessions = (queue: object[]) => [
			session({ id: 'lead', aiTabs: [origin], executionQueue: queue as never }),
		];
		const open = (queue: object[]) =>
			deriveNeeds(sessions(queue), [recorded()], { now: at(4) }).questions.length;
		expect(open([{ id: 'q', type: 'message', tabId: 'origin', text: 'Stripe' }])).toBe(0);
		expect(open([{ id: 'q', type: 'message', tabId: 'another', text: 'Go on' }])).toBe(1);
	});

	it.each([
		['Should I run `git push --force`?', true, ['No, do not do that', 'Yes, go ahead']],
		[
			'Six typos found. Do you want me to fix them?',
			false,
			['Yes, go ahead', 'No, do not do that'],
		],
		['Is the staging key still valid?', false, ['Yes', 'No']],
		['Should I use Postgres or Redis?', false, []],
		['Can you confirm the tax rate for Quebec?', false, []],
		['Which one should I keep?', false, []],
		['Should I start? And which branch?', false, []],
	])('offers yes and no only where they answer %s', (text, highRisk, replies) => {
		const choices = choicesFor(text, [], highRisk);
		expect(choices.map((choice) => choice.text)).toEqual(replies);
		// Letting a high-risk step go ahead is marked, and never comes first.
		expect(choices.findIndex((choice) => choice.risky)).toBe(highRisk ? 1 : -1);
	});

	it('separates questions asked before watching began, for watched agents only', () => {
		const sessions = [
			session({ id: 'watched', aiTabs: [origin] }),
			session({ id: 'other', aiTabs: [{ ...origin, id: 'other-tab' }] }),
		];
		const { questions: open, earlier } = deriveNeeds(sessions, [], {
			watchedAgentIds: new Set(['watched']),
			now: origin.logs.at(-1)!.timestamp + 1000,
		});
		expect(open).toEqual([]);
		expect(earlier.map((chat) => chat.agentId)).toEqual(['watched']);
	});

	it('excludes unwatched waiting_input agents and clears unknown delivery once the user replies', () => {
		const unwatched = session({ id: 'unwatched', state: 'waiting_input', aiTabs: [origin] });
		const watched = session({ id: 'watched', state: 'waiting_input', aiTabs: [origin] });
		const needs = deriveNeeds([unwatched, watched], [], {
			watchedAgentIds: new Set(['watched']),
			now: at(4),
		});
		expect(needs.prompts.map((p) => p.agentId)).toEqual(['watched']);

		const unknownDelivery = recorded({
			lifecycle: lifecycle({
				phase: 'answer',
				delivery: 'unknown',
				status: 'blocked',
				nextActor: 'human',
			}),
		});
		const repliedTab = { ...origin, logs: [ask, reply] };
		const afterReply = deriveNeeds(
			[session({ id: 'lead', aiTabs: [repliedTab] })],
			[unknownDelivery],
			{ watchedAgentIds: new Set(['lead']), now: at(5) }
		);
		expect(afterReply.questions).toEqual([]);
	});

	it('scopes prompt dismissal keys by turn/request identity and supports undismissal', () => {
		const firstWait = session({
			id: 'watched',
			state: 'waiting_input',
			thinkingStartTime: at(1),
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					state: 'busy',
					thinkingStartTime: at(1),
					logs: [
						{
							id: 'tool-1',
							timestamp: at(1),
							source: 'tool',
							text: 'Bash',
							metadata: { toolState: { status: 'running' } },
						} as LogEntry,
					],
				}),
			],
		});
		const secondRequestSameTurn = session({
			...firstWait,
			aiTabs: [
				{
					...firstWait.aiTabs[0],
					logs: [
						...firstWait.aiTabs[0].logs,
						{
							id: 'tool-2',
							timestamp: at(2),
							source: 'tool',
							text: 'Edit',
							metadata: { toolState: { status: 'running' } },
						} as LogEntry,
					],
				},
			],
		});
		const nextTurn = session({
			...firstWait,
			thinkingStartTime: at(5),
			aiTabs: [{ ...firstWait.aiTabs[0], thinkingStartTime: at(5), logs: [] }],
		});
		const [p1] = deriveNeeds([firstWait], [], { watchedAgentIds: new Set(['watched']) }).prompts;
		const [p2] = deriveNeeds([secondRequestSameTurn], [], {
			watchedAgentIds: new Set(['watched']),
		}).prompts;
		const [p3] = deriveNeeds([nextTurn], [], { watchedAgentIds: new Set(['watched']) }).prompts;
		expect(p1.key).not.toBe(p2.key);
		expect(p1.key).not.toBe(p3.key);
		expect(p2.key).not.toBe(p3.key);

		const dismissed = applyPianolaAttention(NO_ATTENTION, { dismiss: p1.key }, at(2));
		expect(dismissed.dismissed[p1.key]).toBe(at(2));
		expect(dismissed.dismissed[p2.key]).toBeUndefined();
		const undismissChange = readPianolaAttentionChange({ undismiss: [p1.key] });
		expect(undismissChange).toEqual({ undismiss: [p1.key] });
		const cleared = applyPianolaAttention(dismissed, undismissChange!, at(3));
		expect(cleared.dismissed[p1.key]).toBeUndefined();
	});

	it('uses pending permission request tabId and avoids guessing when multiple tabs are busy', () => {
		const tabA = createMockAITab({ id: 'tab-a', state: 'busy', thinkingStartTime: at(1) });
		const tabB = createMockAITab({ id: 'tab-b', state: 'busy', thinkingStartTime: at(2) });
		const multiBusy = session({
			id: 'watched',
			state: 'waiting_input',
			activeTabId: 'tab-b',
			aiTabs: [tabA, tabB],
		});
		const [withRequest] = deriveNeeds([multiBusy], [], {
			watchedAgentIds: new Set(['watched']),
			pendingRequests: [{ requestId: 'req-42', sessionId: 'watched-ai-tab-b' }],
		}).prompts;
		expect(withRequest.tabId).toBe('tab-b');
		expect(withRequest.key).toBe('prompt:watched:tab-b:req-42');

		const [withoutRequest] = deriveNeeds([multiBusy], [], {
			watchedAgentIds: new Set(['watched']),
		}).prompts;
		expect(withoutRequest.tabId).toBeUndefined();
	});
});

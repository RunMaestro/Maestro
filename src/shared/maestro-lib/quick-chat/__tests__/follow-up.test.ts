/**
 * Where a message sent mid-reply goes, with a host of plain values: no desktop, no store, no model.
 * The desktop's delivery is tested in `renderer/services/quickChatEngine.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';

import { ROUTE_SHORTLIST_SIZE } from '../../../quickChatRouting';
import {
	needsFollowUpCheck,
	placeFollowUp,
	QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS,
	runsBesideChat,
	type FollowUpHost,
	type QuickChatQuestion,
} from '../follow-up';

const question = (id: string, patch: Partial<QuickChatQuestion> = {}): QuickChatQuestion => ({
	id,
	text: `question ${id}`,
	askedAt: 1,
	answers: [],
	tabId: 'home',
	pending: true,
	...patch,
});
const PERU = question('peru', { text: 'capital of Peru?' });
const MERKLE = question('merkle', { text: 'merkle tree definition', tabId: 'beside' });
const answered = (asked: QuickChatQuestion) => ({ ...asked, pending: false });

describe('runsBesideChat', () => {
	const busy = { quickChat: true, taken: true };

	it.each<[string, string, { quickChat: boolean; taken: boolean }, boolean]>([
		['steps around a Quick Chat tab with work ahead', 'why?', busy, true],
		['goes to a free tab', 'why?', { ...busy, taken: false }, false],
		["waits in a tab of the user's own work", 'why?', { ...busy, quickChat: false }, false],
		['waits with a slash command', '/compact', busy, false],
		['waits with a slash command after spaces', '  /compact', busy, false],
		['steps around for a slash inside the text', 'and/or?', busy, true],
	])('%s', (_what, message, tab, expected) => {
		expect(runsBesideChat(message, tab)).toBe(expected);
	});
});

describe('needsFollowUpCheck', () => {
	it.each<[string, string, QuickChatQuestion[], boolean, boolean]>([
		['a message that points at something said', 'how old is it?', [PERU], false, true],
		['a message that shares a word with the question', 'population of Peru', [PERU], false, true],
		['a message on its own subject', 'merkle tree definition', [PERU], false, false],
		['only answered questions', 'how old is it?', [answered(PERU)], false, false],
		[
			'a word shared only with an answered one',
			'Peru flag',
			[answered(PERU), MERKLE],
			false,
			false,
		],
		['no question of the chat', 'how old is it?', [], false, false],
		['images alone', ' ', [PERU], false, false],
		['an earlier message still being placed', 'how old is it?', [answered(PERU)], true, true],
		['its own subject while another is being placed', 'merkle tree definition', [], true, false],
	])('%s', (_what, message, questions, checking, expected) => {
		expect(needsFollowUpCheck(message, questions, checking)).toBe(expected);
	});
});

describe('placeFollowUp', () => {
	/** A chat whose state can change while the model is asked. */
	function chat(questions: QuickChatQuestion[], answer: number | 'new' | null) {
		const live = { questions, runsBeside: true };
		const whileAsked = vi.fn();
		const pick = vi.fn<FollowUpHost['pick']>(async () => {
			whileAsked();
			return answer;
		});
		const place = () =>
			placeFollowUp({
				homeTabId: 'home',
				questions,
				current: (id) => live.questions.find((asked) => asked.id === id),
				runsBeside: () => live.runsBeside,
				pick,
			});
		return { live, pick, place, whileAsked };
	}

	it.each<[string, number | 'new' | null, unknown]>([
		["waits in the chat's tab for the answer there", 0, { kind: 'home' }],
		['waits in the tab beside it for the answer there', 1, { kind: 'wait', tabId: 'beside' }],
		['starts now when it is about something else', 'new', { kind: 'beside' }],
		['starts now when the model gives no answer', null, { kind: 'beside' }],
		['starts now when the model names a question that does not exist', 7, { kind: 'beside' }],
	])('%s', async (_what, answer, expected) => {
		expect(await chat([PERU, MERKLE], answer).place()).toEqual(expected);
	});

	it('starts now when the question it is about has been answered already', async () => {
		expect(await chat([answered(PERU), MERKLE], 0).place()).toEqual({ kind: 'beside' });
	});

	it('does not ask the model when nothing is unanswered', async () => {
		const { place, pick } = chat([answered(PERU)], 0);
		expect(await place()).toEqual({ kind: 'beside' });
		expect(pick).not.toHaveBeenCalled();
	});

	describe('when the chat changes while the model is asked', () => {
		it('starts now if the answer finished', async () => {
			const { live, place, whileAsked } = chat([PERU, MERKLE], 1);
			whileAsked.mockImplementation(() => (live.questions = [PERU, answered(MERKLE)]));
			expect(await place()).toEqual({ kind: 'beside' });
		});

		it("goes to the chat's tab if that came free", async () => {
			const { live, place, whileAsked } = chat([PERU, MERKLE], 1);
			whileAsked.mockImplementation(() => (live.runsBeside = false));
			expect(await place()).toEqual({ kind: 'home' });
		});

		it('follows a question that moved to another tab', async () => {
			const { live, place, whileAsked } = chat([PERU], 0);
			whileAsked.mockImplementation(() => (live.questions = [{ ...PERU, tabId: 'moved' }]));
			expect(await place()).toEqual({ kind: 'wait', tabId: 'moved' });
		});

		it('starts now if the question is gone', async () => {
			const { live, place, whileAsked } = chat([PERU], 0);
			whileAsked.mockImplementation(() => (live.questions = []));
			expect(await place()).toEqual({ kind: 'beside' });
		});
	});

	it('shows the model the latest questions with their newest answer, the last one as current', async () => {
		const older = Array.from({ length: ROUTE_SHORTLIST_SIZE }, (_, i) => question(`q${i}`));
		const last = question('last', {
			tabId: 'beside',
			answers: [
				{ text: 'first part', timestamp: 5 },
				{ text: 'second part', timestamp: 9 },
			],
		});
		const { pick, place } = chat([...older, last], ROUTE_SHORTLIST_SIZE - 1);

		// The answer is an index into what the model was shown, not into the whole chat.
		expect(await place()).toEqual({ kind: 'wait', tabId: 'beside' });
		const [shortlist, timeoutMs] = pick.mock.calls[0];
		expect(shortlist.map(({ key }) => key)).toEqual(['q1', 'q2', 'q3', 'q4', 'last']);
		expect(shortlist.map(({ current }) => current)).toEqual([false, false, false, false, true]);
		expect(shortlist[0]).toMatchObject({ text: 'question q1', lastActiveAt: 1 });
		expect(shortlist[4].lastActiveAt).toBe(9);
		expect(shortlist[4].text).toBe('question last\nsecond part');
		expect(timeoutMs).toBe(QUICK_CHAT_FOLLOW_UP_TIMEOUT_MS);
	});
});

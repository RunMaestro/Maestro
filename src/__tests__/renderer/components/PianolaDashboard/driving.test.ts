import { describe, expect, it } from 'vitest';
import type { PianolaDecisionRecord } from '../../../../shared/pianola/storage';
import type { Session } from '../../../../renderer/types';
import { deriveDriving } from '../../../../renderer/components/PianolaDashboard/driving';
import { readingToday } from '../../../../renderer/components/PianolaDashboard/Reader';

const NOW = Date.parse('2026-06-10T12:00:00Z');
const T0 = NOW - 600_000;
const log = (source: string, text: string, seconds: number, over = {}) => ({
	id: `${source}${seconds}`,
	source,
	text,
	timestamp: T0 + seconds * 1000,
	...over,
});
const session = (state: string, logs: unknown[]): Session =>
	({
		id: 'a',
		name: 'Storefront',
		state,
		aiTabs: [{ id: 't', name: null, state, logs }],
	}) as unknown as Session;
const decided = (
	id: string,
	seconds: number,
	drive: Partial<PianolaDecisionRecord['drive']>,
	answer?: string
): PianolaDecisionRecord => {
	const timestamp = new Date(T0 + seconds * 1000).toISOString();
	return {
		id,
		tabId: 't',
		agentId: 'a',
		timestamp,
		dispatched: !!answer,
		dryRun: false,
		decision: answer
			? { action: 'auto_answer', answer, matchedRuleId: null, reason: '' }
			: { action: 'ignore', matchedRuleId: null, reason: '' },
		lifecycle: { status: 'done', updatedAt: timestamp },
		drive: { version: 1, reason: 'Because.', ...drive },
	} as unknown as PianolaDecisionRecord;
};

const chat = [
	log('user', '**Finish the hero.**\nWith a logo.', 0),
	log('ai', 'Red or green?', 10),
	log('user', 'Pick one.', 12, { byPianola: 'one' }),
	log('ai', 'I took green, like the buttons.', 20),
];
const pick = decided(
	'one',
	11,
	{ outcome: 'send', kind: 'answer', progressed: true, edited: true, decided: 'Red or green?' },
	'Pick one.'
);

describe('what the page says about driven work', () => {
	it('names the person request as the goal, not what Pianola sent', () => {
		const { moving } = deriveDriving([session('busy', chat)], [pick], NOW);
		expect(moving).toMatchObject([{ goal: 'Finish the hero.', told: 'Pick one.', steps: 1 }]);
	});

	it('lists a choice it made with what the agent then did, and says when nothing was checked', () => {
		const done = decided('two', 21, {
			outcome: 'done',
			diffSummary: '3 files changed, 42 insertions(+)',
			prUrl: 'https://github.com/RunMaestro/Maestro/pull/2504',
			prNumber: 2504,
			prChecks: 'pass',
		});
		const { moving, finished } = deriveDriving([session('idle', chat)], [pick, done], NOW);
		expect(moving).toEqual([]);
		expect(finished).toMatchObject([
			{
				goal: 'Finish the hero.',
				unchecked: true,
				diffSummary: '3 files changed, 42 insertions(+)',
				prUrl: 'https://github.com/RunMaestro/Maestro/pull/2504',
				prNumber: 2504,
				prChecks: 'pass',
				decided: [
					{ id: 'one', question: 'Red or green?', took: 'I took green, like the buttons.' },
				],
			},
		]);
	});

	it('does not call work finished that waits for the person, or a mere answer', () => {
		const waits = { ...decided('two', 21, { outcome: 'person' }) };
		expect(deriveDriving([session('idle', chat)], [pick, waits], NOW).finished).toEqual([]);
		const told = decided('three', 11, { outcome: 'done', progressed: false });
		expect(deriveDriving([session('idle', chat.slice(0, 2))], [told], NOW).finished).toEqual([]);
	});

	it('uses worktreeBranch or current-branch lookup and never guesses from gitBranches[0]', () => {
		const ordinary = {
			...session('busy', chat),
			gitBranches: ['other-branch', 'main'],
		} as unknown as Session;
		expect(deriveDriving([ordinary], [pick], NOW).moving[0].branch).toBeUndefined();
		expect(
			deriveDriving([ordinary], [pick], NOW, (id) => (id === 'a' ? 'feat/current' : undefined))
				.moving[0].branch
		).toBe('feat/current');

		const worktree = {
			...ordinary,
			worktreeBranch: 'feat/worktree',
		} as unknown as Session;
		expect(deriveDriving([worktree], [pick], NOW).moving[0].branch).toBe('feat/worktree');
	});

	it('adds up what reading cost, and does not guess it', () => {
		const read = (cost?: number) => decided('x', 30, { outcome: 'done', read: true, cost });
		expect(readingToday([read(0.01), read(0.02), pick], T0 + 60_000)).toEqual({
			turns: 3,
			read: 2,
			cost: 0.03,
		});
		expect(readingToday([read()], T0 + 60_000).cost).toBeNull();
	});
});

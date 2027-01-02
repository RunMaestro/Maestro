/**
 * Answers to questions about Maestro, from one overview. Which sentence is which
 * question is pinned by the phrase corpus (`fixtures/acappella/voice-lines.ts`);
 * pinned here is that the number is right and the line is short enough to say.
 */

import { describe, expect, it } from 'vitest';
import { ROSTER } from '../fixtures/acappella/voice-lines';
import { normalizeCommandText } from '../../shared/acappella/operator';
import {
	answerWorkspaceQuestion,
	matchWorkspaceQuestion,
} from '../../shared/acappella/workspace-questions';
import {
	describeWorkspaceOverview,
	normalizeWorkspaceOverview,
	type OverviewAgent,
	type WorkspaceOverview,
} from '../../shared/workspaceOverview';

const agent = (id: string, name: string, over: Partial<OverviewAgent> = {}): OverviewAgent => ({
	id,
	name,
	state: 'idle',
	queued: 0,
	tabs: [],
	snoozed: [],
	...over,
});

const OVERVIEW: WorkspaceOverview = {
	activeAgentId: 'a-backend',
	agents: [
		agent('a-backend', 'Backend', {
			state: 'working',
			queued: 2,
			tabs: [
				{ id: 't1', kind: 'ai', name: 'Auth bug', unread: true, working: true },
				{ id: 't2', kind: 'ai', name: null, unread: true },
				{ id: 't3', kind: 'browser', name: 'GitHub' },
			],
		}),
		agent('a-main', 'Maestro', {
			autoRun: true,
			worktrees: 2,
			group: 'Work',
			tabs: [{ id: 't4', kind: 'ai', name: 'Release', unread: true, draft: true }],
			snoozed: [{ id: 's1', name: 'Later' }],
		}),
		agent('a-site', 'RunMaestro.ai', {
			state: 'error',
			tabs: [{ id: 't5', kind: 'ai', name: 'Blog' }],
		}),
	],
	groups: ['Work'],
	groupChats: [],
};

function answer(utterance: string, overview = OVERVIEW): string | null {
	const question = matchWorkspaceQuestion(normalizeCommandText(utterance), ROSTER);
	return question && answerWorkspaceQuestion(question, overview);
}

describe('answerWorkspaceQuestion', () => {
	it.each([
		['How many unread tabs do I have?', '3 unread tabs, on Backend and Maestro.'],
		[
			'What are my unread tabs?',
			'3 unread tabs: Auth bug on Backend, an unnamed tab on Backend and Release on Maestro.',
		],
		['Which agents have unread tabs?', '2 agents with unread tabs: Backend and Maestro.'],
		['How many tabs are open?', '5 tabs, on Backend, Maestro and RunMaestro.ai.'],
		['How many browser tabs do I have?', '1 browser tab, on Backend.'],
		['How many unread tabs are on this agent?', '2 unread tabs on Backend.'],
		['How many unread tabs does RunMaestro.ai have?', 'No unread tabs on RunMaestro.ai.'],
		['How many queued messages do I have?', '2 queued messages, on Backend.'],
		['Do I have any drafts?', '1 draft, on Maestro.'],
		['How many snoozed tabs?', '1 snoozed tab, on Maestro.'],
		['Which agents have errors?', '1 agent with an error: RunMaestro.ai.'],
		['How many group chats do I have?', 'No group chats.'],
		['Which agents have work trees?', '1 agent with worktrees: Maestro.'],
	])('%s', (utterance, spoken) => {
		expect(answer(utterance)).toBe(spoken);
	});

	it('counts the rest instead of reading a long list out', () => {
		const many: WorkspaceOverview = {
			...OVERVIEW,
			agents: Array.from({ length: 8 }, (_, index) =>
				agent(`a-${index}`, `Agent ${index}`, {
					tabs: [{ id: `t-${index}`, kind: 'ai', name: 'Chat', unread: true }],
				})
			),
		};
		expect(answer('How many unread tabs do I have?', many)).toBe('8 unread tabs, on 8 agents.');
		expect(answer('Which agents have unread tabs?', many)).toBe(
			'8 agents with unread tabs: Agent 0, Agent 1, Agent 2, Agent 3, Agent 4 and 3 more.'
		);
	});
});

describe('normalizeWorkspaceOverview', () => {
	it('keeps an overview whole across the wire and refuses what is not one', () => {
		expect(normalizeWorkspaceOverview(JSON.parse(JSON.stringify(OVERVIEW)))).toEqual(OVERVIEW);
		expect(normalizeWorkspaceOverview({ agents: 'many' })).toBeUndefined();
	});
});

describe('describeWorkspaceOverview', () => {
	it('gives the totals, then names what needs a look', () => {
		expect(describeWorkspaceOverview(OVERVIEW)).toEqual([
			'3 agents, 1 working, 1 with an error, 1 on Auto Run, 0 bookmarked, 1 with worktrees, 1 group, 0 group chats',
			'5 open tabs, 3 unread, 0 starred, 1 snoozed, 1 draft, 2 queued messages',
			'Working: Backend',
			'With an error: RunMaestro.ai',
			'With worktrees: Maestro',
			'Unread: Auth bug on Backend, an unnamed tab on Backend and Release on Maestro',
		]);
	});
});

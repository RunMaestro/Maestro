import { describe, expect, it } from 'vitest';
import { synopsisConversation } from '../../../renderer/utils/synopsisConversation';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession } from '../../helpers/mockSession';

const agent = createMockSession({
	id: 'agent-1',
	toolType: 'acp',
	aiTabs: [
		createMockAITab({
			id: 'tab-1',
			agentSessionId: 'chat-1',
			logs: [
				{ id: 'l1', timestamp: 1, source: 'user', text: 'Add a login form' },
				{ id: 'l2', timestamp: 2, source: 'thinking', text: 'private thought' },
				{ id: 'l3', timestamp: 3, source: 'system', text: 'system notice' },
				{ id: 'l4', timestamp: 4, source: 'ai', text: 'The form is in Login.tsx' },
			],
		}),
	],
});

describe('synopsisConversation', () => {
	it('gives an ACP agent the transcript, never the session of the tab', () => {
		const { prompt, agentSessionId } = synopsisConversation(
			[agent],
			'agent-1',
			'acp',
			'chat-1',
			'Sum it up'
		);
		expect(agentSessionId).toBeUndefined();
		expect(prompt).toContain('Add a login form');
		expect(prompt).toContain('The form is in Login.tsx');
		expect(prompt).not.toMatch(/private thought|system notice/);
		expect(prompt.endsWith('Sum it up')).toBe(true);
	});

	it('never reads the tab of another agent that uses the same session id', () => {
		const other = createMockSession({ id: 'agent-2', toolType: 'acp', aiTabs: [] });
		expect(synopsisConversation([agent, other], 'agent-2', 'acp', 'chat-1', 'Sum it up')).toEqual({
			prompt: 'Sum it up',
			agentSessionId: 'chat-1',
		});
	});

	it('resumes a session that no tab holds', () => {
		expect(synopsisConversation([agent], 'agent-1', 'acp', 'auto-run-task', 'Sum it up')).toEqual({
			prompt: 'Sum it up',
			agentSessionId: 'auto-run-task',
		});
	});

	it('resumes the session of any other provider', () => {
		expect(synopsisConversation([agent], 'agent-1', 'claude-code', 'chat-1', 'Sum it up')).toEqual({
			prompt: 'Sum it up',
			agentSessionId: 'chat-1',
		});
	});
});

/**
 * Clearing every error an agent shows, from the Left Bar menu and `maestro-cli clear-error`.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { clearAgentErrors, countAgentErrors } from '../../../renderer/services/agentErrors';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { AgentError, Session } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession } from '../../helpers/mockSession';

const error = (message: string) =>
	({ type: 'agent_crashed', message, recoverable: true, timestamp: 1 }) as AgentError;

function seed(overrides: Partial<Session>): void {
	useSessionStore.getState().setSessions([createMockSession({ id: 'a', ...overrides })]);
}
const agent = () => useSessionStore.getState().sessions[0];

describe('clearAgentErrors', () => {
	beforeEach(() => {
		useModalStore.getState().closeModal('agentError');
	});

	it('clears every failed tab, not only the latest one', () => {
		seed({
			state: 'error',
			agentError: error('two'),
			agentErrorTabId: 't2',
			agentErrorPaused: true,
			aiTabs: [
				createMockAITab({ id: 't1', agentError: error('one') }),
				createMockAITab({ id: 't2', agentError: error('two') }),
				createMockAITab({ id: 't3' }),
			],
		});
		expect(countAgentErrors(agent())).toBe(2);

		expect(clearAgentErrors('a')).toEqual({ success: true, cleared: true, tabIds: ['t1', 't2'] });
		expect(countAgentErrors(agent())).toBe(0);
		expect(agent()).toMatchObject({ state: 'idle', agentErrorPaused: false });
	});

	it('clears an error whose tab is gone', () => {
		seed({
			state: 'error',
			agentError: error('lost'),
			agentErrorTabId: 'closed',
			aiTabs: [createMockAITab({ id: 't1', agentError: error('one') })],
		});

		clearAgentErrors('a');

		expect(agent().agentError).toBeUndefined();
		expect(agent().state).toBe('idle');
	});

	it('changes nothing on an agent with no errors', () => {
		seed({ state: 'connecting', aiTabs: [createMockAITab({ id: 't1' })] });
		const before = agent();

		expect(clearAgentErrors('a')).toEqual({ success: true, cleared: false, tabIds: [] });
		expect(agent()).toBe(before);
	});

	it('closes the error dialog for this agent only', () => {
		const failed = { state: 'error' as const, agentError: error('x'), aiTabs: [] };
		seed(failed);
		useModalStore.getState().openModal('agentError', { sessionId: 'other' });
		clearAgentErrors('a');
		expect(useModalStore.getState().isOpen('agentError')).toBe(true);

		seed(failed);
		useModalStore.getState().openModal('agentError', { sessionId: 'a' });
		clearAgentErrors('a');
		expect(useModalStore.getState().isOpen('agentError')).toBe(false);
	});

	it('reports an unknown agent', () => {
		seed({});
		expect(clearAgentErrors('missing').success).toBe(false);
	});
});
